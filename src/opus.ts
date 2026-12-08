import { SAMPLE_RATE } from "./protocol.js"

/**
 * Opus for the call's audio, using the browser's own codecs (WebCodecs), so the SDK ships no codec and stays
 * dependency free.
 *
 * Raw audio is 256 kbps each way. Opus carries the same speech in about a tenth of that, which is the difference
 * between a call that holds up on a weak connection and one that stutters. It is negotiated, never assumed: the
 * page asks for it only when this browser can both encode and decode it, and the server says in `session_started`
 * whether it agreed. Otherwise the call is the raw audio it always was.
 *
 * One WebSocket binary frame is one 20 ms packet, in both directions.
 */

/** The pieces of WebCodecs the SDK uses, so a test can stand in for them. */
export interface OpusPlatform {
  AudioEncoder: typeof AudioEncoder
  AudioDecoder: typeof AudioDecoder
  AudioData: typeof AudioData
  EncodedAudioChunk: typeof EncodedAudioChunk
}

export const OPUS_BITRATE = 24_000
const PACKET_US = 20_000

const encoderConfig = (): AudioEncoderConfig => ({
  codec: "opus",
  sampleRate: SAMPLE_RATE,
  numberOfChannels: 1,
  bitrate: OPUS_BITRATE,
  // `application` and `signal` are in the spec and in Chrome but not yet in every TypeScript lib.
  opus: { application: "voip", signal: "voice", frameDuration: PACKET_US } as OpusEncoderConfig,
})

const decoderConfig = (): AudioDecoderConfig => ({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1 })

/** The codecs this browser has, or undefined where WebCodecs is missing (older browsers, non-secure pages). */
export function opusFromGlobals(): OpusPlatform | undefined {
  const g = globalThis as unknown as Record<string, unknown>
  if (!g["AudioEncoder"] || !g["AudioDecoder"] || !g["AudioData"] || !g["EncodedAudioChunk"]) return undefined
  return {
    AudioEncoder: g["AudioEncoder"] as OpusPlatform["AudioEncoder"],
    AudioDecoder: g["AudioDecoder"] as OpusPlatform["AudioDecoder"],
    AudioData: g["AudioData"] as OpusPlatform["AudioData"],
    EncodedAudioChunk: g["EncodedAudioChunk"] as OpusPlatform["EncodedAudioChunk"],
  }
}

/** Whether this browser can really encode and decode Opus at the call's settings: having the classes is not enough. */
export async function opusSupported(p: OpusPlatform): Promise<boolean> {
  try {
    const [enc, dec] = await Promise.all([p.AudioEncoder.isConfigSupported(encoderConfig()), p.AudioDecoder.isConfigSupported(decoderConfig())])
    return enc.supported === true && dec.supported === true
  } catch {
    return false
  }
}

/** Microphone audio in, Opus packets out. */
export class OpusEncoder {
  private readonly encoder: AudioEncoder
  private timestamp = 0

  constructor(
    private readonly p: OpusPlatform,
    onPacket: (packet: ArrayBuffer) => void,
    onError: (error: unknown) => void,
  ) {
    this.encoder = new p.AudioEncoder({
      output: (chunk) => {
        const packet = new ArrayBuffer(chunk.byteLength)
        chunk.copyTo(packet)
        onPacket(packet)
      },
      error: onError,
    })
    this.encoder.configure(encoderConfig())
  }

  /** 16 kHz mono signed 16-bit PCM, any whole number of samples. */
  encode(pcm: ArrayBuffer): void {
    const samples = Math.floor(pcm.byteLength / 2)
    if (samples < 1 || this.encoder.state !== "configured") return
    const data = new this.p.AudioData({
      format: "s16",
      sampleRate: SAMPLE_RATE,
      numberOfFrames: samples,
      numberOfChannels: 1,
      timestamp: this.timestamp,
      data: pcm.byteLength === samples * 2 ? pcm : pcm.slice(0, samples * 2),
    })
    this.timestamp += Math.round((samples / SAMPLE_RATE) * 1_000_000)
    try {
      this.encoder.encode(data)
    } finally {
      data.close()
    }
  }

  close(): void {
    try {
      if (this.encoder.state !== "closed") this.encoder.close()
    } catch {
      // already closed
    }
  }
}

/**
 * Brings a stream down by a whole factor (48 kHz to 16 kHz is 3) with a windowed-sinc low-pass first, so nothing
 * above the new Nyquist frequency folds back into the speech as hiss. It remembers the end of each chunk, so
 * chunks join exactly as if they had been one: no click at the seams, which is why this is not left to the
 * browser, which would resample every 20 ms packet on its own.
 */
export class Decimator {
  private readonly taps: Float32Array
  private rest: Float32Array

  constructor(readonly factor: number) {
    const half = Math.round(12 * factor)
    const length = half * 2 + 1
    const cutoff = 0.45 / factor // of the input rate: 90% of the output's Nyquist frequency
    this.taps = new Float32Array(length)
    let sum = 0
    for (let k = 0; k < length; k++) {
      const d = k - half
      const x = 2 * cutoff * d
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
      const u = k / (length - 1)
      const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u)
      this.taps[k] = sinc * window
      sum += this.taps[k] as number
    }
    for (let k = 0; k < length; k++) this.taps[k] = (this.taps[k] as number) / sum
    this.rest = new Float32Array(length - 1)
  }

  process(input: Float32Array): Float32Array {
    const length = this.taps.length
    const buf = new Float32Array(this.rest.length + input.length)
    buf.set(this.rest, 0)
    buf.set(input, this.rest.length)
    const out = new Float32Array(Math.max(0, Math.floor((buf.length - length) / this.factor) + 1))
    let at = 0
    let n = 0
    for (; at + length <= buf.length; at += this.factor) {
      let v = 0
      for (let k = 0; k < length; k++) v += (buf[at + k] as number) * (this.taps[k] as number)
      out[n++] = v
    }
    this.rest = buf.slice(at)
    return out
  }
}

/** Opus packets in, the agent's voice out as floats at 16 kHz. */
export class OpusDecoder {
  private decoder: AudioDecoder
  private timestamp = 0
  private decimator: Decimator | null = null

  constructor(
    private readonly p: OpusPlatform,
    private readonly onAudio: (samples: Float32Array, sampleRate: number) => void,
    private readonly onError: (error: unknown) => void,
  ) {
    this.decoder = this.make()
  }

  private make(): AudioDecoder {
    const decoder = new this.p.AudioDecoder({
      output: (data) => {
        try {
          const out = new Float32Array(data.numberOfFrames * data.numberOfChannels)
          data.copyTo(out, { planeIndex: 0, format: "f32-planar" })
          // Chrome decodes Opus at 48 kHz whatever rate was asked for. Bring it to the call's rate here, as one
          // continuous stream, rather than leaving each packet to be resampled alone.
          const rate = data.sampleRate
          if (rate > SAMPLE_RATE && rate % SAMPLE_RATE === 0) {
            this.decimator ??= new Decimator(rate / SAMPLE_RATE)
            this.onAudio(this.decimator.process(out), SAMPLE_RATE)
          } else {
            this.onAudio(out, rate)
          }
        } finally {
          data.close()
        }
      },
      error: this.onError,
    })
    decoder.configure(decoderConfig())
    return decoder
  }

  decode(packet: ArrayBuffer): void {
    if (this.decoder.state !== "configured") return
    this.decoder.decode(new this.p.EncodedAudioChunk({ type: "key", timestamp: this.timestamp, data: packet }))
    this.timestamp += PACKET_US
  }

  /** The caller talked over the agent: drop what is still being decoded so stale speech cannot play. */
  reset(): void {
    try {
      this.decoder.close()
    } catch {
      // already closed
    }
    this.decimator = null
    this.decoder = this.make()
  }

  close(): void {
    try {
      if (this.decoder.state !== "closed") this.decoder.close()
    } catch {
      // already closed
    }
  }
}
