import { SAMPLE_RATE, stripRiffHeader } from "./protocol.js"

/** The part of `AudioContext` the player uses, so a test can stand in for it. */
export interface PlaybackContext {
  readonly currentTime: number
  readonly destination: AudioNode
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer
  createBufferSource(): AudioBufferSourceNode
}

/** The smallest cushion, in milliseconds, between a frame arriving and it being played. */
export const MIN_LEAD_MS = 120
/** The largest the cushion grows to on a bad connection. */
export const MAX_LEAD_MS = 600
/** After this much audio plays without running dry, the cushion shrinks a step. */
const SHRINK_AFTER_MS = 5000
const SHRINK_STEP_MS = 20
/** A queue that runs dry for longer than this is a pause between turns, not a network stall. */
const STALL_WINDOW_S = 1

/**
 * Plays the agent's voice as it arrives.
 *
 * Each binary frame is scheduled onto the audio clock right after the previous one, so speech starts within
 * a few tens of milliseconds of the first frame instead of after a whole sentence has been buffered, and
 * consecutive frames join without a gap.
 *
 * It keeps a small adaptive jitter buffer. Speech begins `leadMs` behind the clock, which gives later frames
 * that long to arrive late without the speaker running out. On a slow or jittery connection frames do arrive
 * late; with no cushion every late frame is a hole in the voice, which is what chopped speech sounds like. When
 * the queue does run dry in the middle of speech, the cushion grows, so the next stretch rides out a longer
 * delay. After several seconds of smooth playback it shrinks again, so a good connection keeps the low
 * latency. The buffers are 16 kHz; the browser resamples them to whatever the output device
 * runs at.
 *
 * Network delivery is faster than playback, so the last byte of a sentence arrives while the speaker still has
 * a second of it to say. `remainingMs` is how much is still queued, which is what lets a call that ends
 * with a goodbye let the goodbye finish.
 */
export class PcmPlayer {
  private nextTime = 0
  private lead = MIN_LEAD_MS
  /** Milliseconds played since the queue last ran dry. */
  private smooth = 0
  private sources: AudioBufferSourceNode[] = []
  /** A trailing odd byte: frames are not guaranteed to end on a sample boundary. */
  private carry: Uint8Array | null = null

  constructor(private readonly ctx: PlaybackContext) {}

  feed(chunk: ArrayBuffer): void {
    let data = stripRiffHeader(chunk)
    if (data === null) return
    if (this.carry) {
      const joined = new Uint8Array(this.carry.length + data.byteLength)
      joined.set(this.carry, 0)
      joined.set(new Uint8Array(data), this.carry.length)
      data = joined.buffer
      this.carry = null
    }
    const usable = data.byteLength - (data.byteLength % 2)
    if (usable !== data.byteLength) this.carry = new Uint8Array(data.slice(usable))
    const samples = usable / 2
    if (samples < 1) return

    const pcm = new Int16Array(data.slice(0, usable))
    const floats = new Float32Array(samples)
    for (let i = 0; i < samples; i++) floats[i] = (pcm[i] ?? 0) / 32768
    this.feedFloats(floats)
  }

  /** The same, for audio that is already floats in [-1, 1] (what an Opus decoder produces). */
  feedFloats(floats: Float32Array, sampleRate: number = SAMPLE_RATE): void {
    if (floats.length < 1) return
    const buffer = this.ctx.createBuffer(1, floats.length, sampleRate)
    buffer.copyToChannel(floats as Float32Array<ArrayBuffer>, 0)
    const source = this.ctx.createBufferSource()
    source.buffer = buffer
    source.connect(this.ctx.destination)
    source.onended = () => {
      const i = this.sources.indexOf(source)
      if (i !== -1) this.sources.splice(i, 1)
    }

    const now = this.ctx.currentTime
    if (this.nextTime <= now) {
      // Behind: the first frame, after an interruption, or the queue ran dry. Start `lead` ahead of now so the
      // first sample is not clipped and the frames behind it have time to arrive.
      const ranDry = this.nextTime > 0 && now - this.nextTime < STALL_WINDOW_S
      if (ranDry) this.lead = Math.min(MAX_LEAD_MS, Math.max(this.lead * 1.5, this.lead + 30))
      this.smooth = 0
      this.nextTime = now + this.lead / 1000
    } else {
      this.smooth += buffer.duration * 1000
      if (this.smooth >= SHRINK_AFTER_MS) {
        this.lead = Math.max(MIN_LEAD_MS, this.lead - SHRINK_STEP_MS)
        this.smooth = 0
      }
    }
    source.start(this.nextTime)
    this.sources.push(source)
    this.nextTime += buffer.duration
  }

  /** Stop everything queued, immediately: the caller started talking over the agent. */
  interrupt(): void {
    for (const s of this.sources) {
      try {
        s.stop(0)
      } catch {
        // already finished
      }
    }
    this.sources = []
    this.nextTime = 0
    this.carry = null
  }

  /** The current cushion in milliseconds: how far behind arrival speech starts. Grows on a bad connection. */
  leadMs(): number {
    return this.lead
  }

  /** Whether anything is queued or playing. */
  active(): boolean {
    return this.sources.length > 0
  }

  /** Milliseconds of audio still queued ahead of the audio clock. */
  remainingMs(): number {
    return Math.max(0, (this.nextTime - this.ctx.currentTime) * 1000)
  }
}
