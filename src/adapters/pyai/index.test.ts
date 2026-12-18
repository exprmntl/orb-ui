import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPyAIAdapter, type PyAIOmniEvent } from './index'
import type { OrbSignal } from '../types'

const audio = vi.hoisted(() => ({
  open: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  clear: vi.fn(),
  playing: false,
  options: undefined as unknown as {
    inputSampleRate: number
    outputSampleRate: number
    onInput(bytes: Uint8Array, rms: number): void
    onPlayback(playing: boolean): void
    onOutputVolume(rms: number): void
  },
  play: vi.fn(),
}))

vi.mock('../azure-voice-live/browser-audio', async (original) => ({
  ...(await original<typeof import('../azure-voice-live/browser-audio')>()),
  createPcmBrowserAudio: (options: typeof audio.options) => {
    audio.options = options
    return {
      open: audio.open,
      close: audio.close,
      clear: audio.clear,
      play: audio.play,
      get hasOutput() {
        return audio.playing
      },
    }
  },
}))

const enc = new TextEncoder()
const dec = new TextDecoder()

function makeFrame(tag: number, body: Uint8Array): ArrayBuffer {
  const buf = new Uint8Array(1 + body.byteLength)
  buf[0] = tag
  buf.set(body, 1)
  return buf.buffer
}

class FakeSocket {
  readyState = 0
  bufferedAmount = 0
  binaryType = 'blob'
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: (() => void) | null = null
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
  })
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  receiveControl(event: PyAIOmniEvent) {
    this.onmessage?.({ data: makeFrame(0x03, enc.encode(JSON.stringify(event))) })
  }
  receiveAudio(pcm: Uint8Array) {
    this.onmessage?.({ data: makeFrame(0x01, pcm) })
  }
  receiveTranscript(text: string) {
    this.onmessage?.({ data: makeFrame(0x02, enc.encode(text)) })
  }
}

function setup() {
  const sockets: FakeSocket[] = []
  const urls: string[] = []
  const protocolCalls: string[][] = []
  const events: PyAIOmniEvent[] = []
  const transcripts: string[] = []
  const signals: OrbSignal[] = []
  const getSessionToken = vi.fn(async () => 'ephemeral_tok_123')
  const createWebSocket = vi.fn((url: string, protocols: string[]) => {
    urls.push(url)
    protocolCalls.push(protocols)
    const s = new FakeSocket()
    sockets.push(s)
    return s as unknown as WebSocket
  })

  const adapter = createPyAIAdapter({
    getSessionToken,
    sampleRate: 16_000,
    sessionLabel: 'agent_clinic',
    configure: { voice_id: 'stock_aria_en', persona: 'Front desk assistant.' },
    createWebSocket,
    onEvent: (e) => events.push(e),
    onTranscript: (d) => transcripts.push(d),
  })
  adapter.subscribe((s) => signals.push(s))
  return { adapter, sockets, urls, protocolCalls, events, transcripts, signals, getSessionToken }
}

describe('createPyAIAdapter', () => {
  beforeEach(() => {
    audio.open.mockClear()
    audio.close.mockClear()
    audio.clear.mockClear()
    audio.play.mockClear()
    audio.playing = false
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens Omni with subprotocol auth, configures, streams audio, and clears on barge_in', async () => {
    const { adapter, sockets, urls, protocolCalls, transcripts, signals } = setup()

    const startPromise = adapter.start()
    await vi.waitFor(() => expect(sockets).toHaveLength(1))

    expect(urls[0]).toBe(
      'wss://api.pyai.com/v1/omni?format=pcm16&rate=16000&session_label=agent_clinic',
    )
    expect(protocolCalls[0]).toEqual(['pyai.v1', 'pyai-key.ephemeral_tok_123'])
    expect(audio.options.inputSampleRate).toBe(16_000)
    expect(audio.options.outputSampleRate).toBe(24_000)

    const sock = sockets[0]
    sock.open()

    // First outbound frame is 0x03 configure control payload
    expect(sock.send).toHaveBeenCalledTimes(1)
    const sentCfg = sock.send.mock.calls[0][0] as Uint8Array
    expect(sentCfg[0]).toBe(0x03)
    expect(JSON.parse(dec.decode(sentCfg.subarray(1)))).toEqual({
      type: 'configure',
      voice_id: 'stock_aria_en',
      persona: 'Front desk assistant.',
    })

    // Mic frames before configured send digital silence (0x01 + zero bytes)
    audio.options.onInput(new Uint8Array([9, 8, 7, 6]), 0.1)
    const preFrame = sock.send.mock.calls[1][0] as Uint8Array
    expect(preFrame[0]).toBe(0x01)
    expect(Array.from(preFrame.subarray(1))).toEqual([0, 0, 0, 0])

    sock.receiveControl({ event: 'hello', audio_out: 'pcm16@24000', session_id: 'sess_42' })
    sock.receiveControl({ event: 'configured', voice_id: 'stock_aria_en' })
    await startPromise

    expect(adapter.sessionId).toBe('sess_42')
    expect(signals.at(-1)?.state).toBe('listening')

    // Mic frames after configured carry real PCM bytes
    audio.options.onInput(new Uint8Array([1, 2, 3, 4]), 0.2)
    const liveFrame = sock.send.mock.calls[2][0] as Uint8Array
    expect(liveFrame[0]).toBe(0x01)
    expect(Array.from(liveFrame.subarray(1))).toEqual([1, 2, 3, 4])

    // Caller transcript 0x02 UTF-8 delta
    sock.receiveTranscript('Can I reschedule?')
    await vi.waitFor(() => expect(transcripts).toEqual(['Can I reschedule?']))

    // Agent 0x01 PCM playback
    const replyPcm = new Uint8Array([10, 20, 30, 40])
    sock.receiveAudio(replyPcm)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing = true
    audio.options.onPlayback(true)
    expect(signals.at(-1)?.state).toBe('speaking')

    // Barge-in clears playback immediately and returns to listening
    sock.receiveControl({ event: 'barge_in' })
    await vi.waitFor(() => expect(audio.clear).toHaveBeenCalledTimes(1))
    expect(signals.at(-1)?.state).toBe('listening')

    // Tool result sends 0x03 control frame
    adapter.sendToolResult('call_1', { booked: true })
    const toolFrame = sock.send.mock.calls.at(-1)?.[0] as Uint8Array
    expect(toolFrame[0]).toBe(0x03)
    expect(JSON.parse(dec.decode(toolFrame.subarray(1)))).toEqual({
      type: 'tool_result',
      call_id: 'call_1',
      result: { booked: true },
    })

    await adapter.stop()
    expect(signals.at(-1)?.state).toBe('idle')
  })

  it('rejects unexpected output audio format in hello frame', async () => {
    const { adapter, sockets, signals } = setup()
    const startPromise = adapter.start()
    await vi.waitFor(() => expect(sockets).toHaveLength(1))
    sockets[0].open()
    sockets[0].receiveControl({ event: 'hello', audio_out: 'pcm16@8000' })

    await expect(startPromise).rejects.toThrow(/unexpected output format/i)
    expect(signals.at(-1)?.state).toBe('error')
  })
})
