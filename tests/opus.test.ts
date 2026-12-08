import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DialgemCall, type CallEvents } from "@dialgem/client"
import { fakeOpus, fakePlatform } from "./fakes.js"
import { INIT_FRAME, INIT_FRAME_OPUS } from "../src/protocol.js"

function setup(opusOpts: Parameters<typeof fakeOpus>[0] | null = {}) {
  const h = fakePlatform()
  const opus = opusOpts === null ? null : fakeOpus(opusOpts)
  const call = new DialgemCall({
    accessToken: () => "tok-123",
    platform: { ...h.platform, ...(opus ? { opus: opus.platform } : {}) },
  })
  const seen: { [K in keyof CallEvents]?: CallEvents[K][] } = {}
  for (const name of ["agent_speaking", "interrupted", "error", "ended"] as const) {
    call.on(name, ((p: never) => ((seen[name] ??= []) as unknown[]).push(p)) as never)
  }
  return { h, opus, call, seen }
}

async function connect(a: ReturnType<typeof setup>, serverCodec: "opus" | "pcm16" | undefined) {
  const started = a.call.start()
  await vi.waitFor(() => expect(a.h.sockets).toHaveLength(1))
  const ws = a.h.sockets[0]!
  ws.open()
  await started
  ws.text({ type: "session_started", session_id: "call-1", ...(serverCodec ? { audio_codec: serverCodec } : {}) })
  return ws
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
})
afterEach(() => vi.useRealTimers())

describe("asking for Opus", () => {
  it("asks in the opening frame when the browser has working Opus codecs", async () => {
    const a = setup()
    const ws = await connect(a, "opus")
    expect(ws.texts[0]).toBe(INIT_FRAME_OPUS)
    expect(JSON.parse(ws.texts[0]!)).toEqual({ agent_config: {}, audio_codec: "opus" })
  })

  it("does not ask when the browser has no WebCodecs", async () => {
    const a = setup(null)
    const ws = await connect(a, undefined)
    expect(ws.texts[0]).toBe(INIT_FRAME)
  })

  it("does not ask when the classes exist but Opus is not actually supported", async () => {
    const a = setup({ supported: false })
    const ws = await connect(a, undefined)
    expect(ws.texts[0]).toBe(INIT_FRAME)
    expect(a.opus!.encoders).toHaveLength(0)
  })
})

describe("when the server agrees to Opus", () => {
  it("sends the microphone as packets, not raw audio", async () => {
    const a = setup()
    const ws = await connect(a, "opus")
    a.h.nodes[0]!.capture(640)
    a.h.nodes[0]!.capture(640)
    expect(ws.binaries).toHaveLength(2)
    expect(ws.binaries.every((b) => b.byteLength === 3)).toBe(true)      // packets, not 1280-byte frames
    expect(a.opus!.encoders[0]!.encoded[0]).toMatchObject({ format: "s16", sampleRate: 16000, numberOfFrames: 640, numberOfChannels: 1 })
    expect(a.opus!.encoders[0]!.configured).toMatchObject({ codec: "opus", sampleRate: 16000, numberOfChannels: 1, bitrate: 24000 })
  })

  it("encodes silence while muted, so the server's speech detection keeps its rhythm", async () => {
    const a = setup()
    const ws = await connect(a, "opus")
    a.call.setMuted(true)
    a.h.nodes[0]!.capture(640, 0.5, 5000)
    const data = a.opus!.encoders[0]!.encoded[0]!["data"] as ArrayBuffer
    expect(data.byteLength).toBe(1280)
    expect(new Int16Array(data).every((s) => s === 0)).toBe(true)
    expect(ws.binaries).toHaveLength(1)
  })

  it("decodes the agent's packets and plays them, and says the agent is speaking", async () => {
    const a = setup()
    const ws = await connect(a, "opus")
    const playCtx = a.h.contexts[1]!
    ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer })
    expect(a.opus!.decoders[0]!.packets).toHaveLength(1)
    expect(playCtx.sources).toHaveLength(1)                              // 20 ms scheduled for playback
    expect(a.seen.agent_speaking).toEqual([{ speaking: true }])
    vi.advanceTimersByTime(1000)
    expect(a.seen.agent_speaking).toEqual([{ speaking: true }, { speaking: false }])
  })

  it("throws away what is still being decoded when the caller interrupts", async () => {
    const a = setup()
    const ws = await connect(a, "opus")
    ws.text({ type: "agent_interrupted" })
    expect(a.opus!.decoders).toHaveLength(2)                             // a fresh decoder replaced the first
    expect(a.opus!.decoders[0]!.state).toBe("closed")
    expect(a.opus!.decoders[1]!.state).toBe("configured")
    ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer })
    expect(a.opus!.decoders[1]!.packets).toHaveLength(1)                 // and it is the one that gets the next sentence
  })

  it("closes the codecs when the call ends", async () => {
    const a = setup()
    await connect(a, "opus")
    a.call.stop()
    expect(a.opus!.encoders[0]!.state).toBe("closed")
    expect(a.opus!.decoders[0]!.state).toBe("closed")
  })
})

describe("when the server does not agree", () => {
  it.each([["pcm16"], [undefined]] as const)("stays on raw audio when it answers %s", async (answer) => {
    const a = setup()
    const ws = await connect(a, answer)
    expect(ws.texts[0]).toBe(INIT_FRAME_OPUS)                            // it asked; the server said no
    a.h.nodes[0]!.capture(640)
    expect(ws.binaries[0]!.byteLength).toBe(1280)                        // raw 40 ms of audio
    ws.audio(32 * 100)
    expect(a.h.contexts[1]!.sources).toHaveLength(1)                     // raw audio still plays
    expect(a.opus!.encoders).toHaveLength(0)
    expect(a.opus!.decoders).toHaveLength(0)
  })
})

import { Decimator } from "../src/opus.js"

describe("Decimator (48 kHz to 16 kHz)", () => {
  const tone = (hz: number, rate: number, n: number, from = 0) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * (from + i)) / rate))
  const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length)

  it("keeps speech frequencies at full level and removes what would alias into them", () => {
    const keep = new Decimator(3).process(tone(1000, 48000, 9600))
    expect(keep.length).toBeGreaterThan(3100)
    expect(rms(keep.slice(200))).toBeCloseTo(0.5 / Math.SQRT2, 1)                  // 1 kHz passes untouched
    const alias = new Decimator(3).process(tone(10000, 48000, 9600))               // 10 kHz would fold to 6 kHz
    expect(rms(alias.slice(200))).toBeLessThan(0.01)
  })

  it("joins chunks exactly as if the stream had been one, so packet seams cannot click", () => {
    const whole = new Decimator(3).process(tone(440, 48000, 4800))
    const d = new Decimator(3)
    const parts = [960, 960, 960, 960, 960].map((n, i) => d.process(tone(440, 48000, n, i * 960)))
    const joined = new Float32Array(parts.reduce((s, p) => s + p.length, 0))
    let at = 0
    for (const p of parts) {
      joined.set(p, at)
      at += p.length
    }
    expect(joined.length).toBe(whole.length)
    for (let i = 0; i < whole.length; i++) expect(joined[i]).toBeCloseTo(whole[i] as number, 5)
  })

  it("makes a third as many samples", () => {
    const d = new Decimator(3)
    let total = 0
    for (let i = 0; i < 50; i++) total += d.process(new Float32Array(960)).length
    expect(total).toBeGreaterThan(50 * 320 - 40)
    expect(total).toBeLessThanOrEqual(50 * 320)
  })
})
