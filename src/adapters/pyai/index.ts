import { PCM_VOLUME_CALIBRATION } from '../volume-presets'
import type { OrbAdapter, OrbSignal, OrbSignalListener, OrbState } from '../types'
import { createVolumeNormalizer, type VolumeCalibrationSource } from '../audio-level'
import {
  createPcmBrowserAudio,
  type PcmBrowserAudio,
  type PcmBrowserAudioOptions,
} from '../azure-voice-live/browser-audio'

const TAG_AUDIO = 0x01
const TAG_TRANSCRIPT = 0x02
const TAG_CONTROL = 0x03

export type PyAIOmniSampleRate = 16_000 | 24_000

/** Inbound JSON control frame delivered on binary tag 0x03. */
export interface PyAIOmniEvent {
  event: string
  audio_in?: string
  audio_out?: string
  voice_id?: string
  session_id?: string
  call_id?: string
  name?: string
  arguments?: Record<string, unknown>
  code?: string
  message?: string
  [key: string]: unknown
}

/** Outbound `configure` control payload sent on binary tag 0x03. */
export interface PyAIOmniConfigure {
  voice_id?: string
  persona?: string
  greeting?: string
  consent_line?: string
  language?: string
  kb_endpoint?: string
  kb_token?: string
  tools?: unknown[]
  [key: string]: unknown
}

export interface PyAIAdapterConfig extends PcmBrowserAudioOptions {
  /**
   * Fetch a short-lived origin-locked browser token minted by your backend via
   * `POST https://api.pyai.com/v1/omni/sessions`. Never pass long-lived API keys
   * in browser code or URL query strings.
   */
  getSessionToken(signal: AbortSignal): Promise<string>
  /** Optional inline Omni configure frame sent right after WebSocket open. */
  configure?: PyAIOmniConfigure
  /** Saved Agent ID or custom session correlation tag passed as `session_label`. */
  sessionLabel?: string
  /** Caller input PCM16 sample rate (16 kHz or 24 kHz; server replies at 24 kHz). Default: 24000. */
  sampleRate?: PyAIOmniSampleRate
  /** WebSocket base URL. Default: `wss://api.pyai.com/v1/omni`. */
  baseUrl?: string
  startTimeoutMs?: number
  createWebSocket?: (url: string, protocols: string[]) => WebSocket
  onEvent?: (event: PyAIOmniEvent) => void
  onTranscript?: (delta: string) => void
  inputVolumeCalibration?: VolumeCalibrationSource
  outputVolumeCalibration?: VolumeCalibrationSource
}

export interface PyAIOrbAdapter extends OrbAdapter {
  start(): Promise<void>
  stop(): Promise<void>
  readonly sessionId: string | undefined
  sendToolResult(callId: string, result: unknown, isError?: boolean): void
}

interface Session {
  abort: AbortController
  socket?: WebSocket
  audio?: PcmBrowserAudio
  disposed: boolean
  ready: boolean
  userSpeaking: boolean
  outputComplete: boolean
  sessionId?: string
  readyResolve?: () => void
  readyReject?: (error: unknown) => void
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function encodeFrame(tag: number, body: Uint8Array): Uint8Array {
  const frame = new Uint8Array(1 + body.byteLength)
  frame[0] = tag
  frame.set(body, 1)
  return frame
}

function encodeControl(payload: Record<string, unknown>): Uint8Array {
  return encodeFrame(TAG_CONTROL, textEncoder.encode(JSON.stringify(payload)))
}

async function toBytes(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer())
  }
  return null
}

/**
 * PyAI Omni realtime speech-to-speech adapter over a native browser WebSocket
 * (`wss://api.pyai.com/v1/omni`) using binary 0x01/0x02/0x03 framing and local PCM16 audio.
 */
export function createPyAIAdapter(config: PyAIAdapterConfig): PyAIOrbAdapter {
  const inputRate = config.sampleRate ?? 24_000
  if (inputRate !== 16_000 && inputRate !== 24_000) {
    throw new Error('PyAI Omni browser adapter requires 16000 or 24000 Hz PCM16 audio.')
  }
  // PyAI Omni replies at 24 kHz PCM16 for both 16 kHz and 24 kHz browser sessions.
  const outputRate = 24_000
  const listeners = new Set<OrbSignalListener>()
  let signal: OrbSignal = { state: 'idle', inputVolume: 0, outputVolume: 0 }
  let active: Session | undefined
  let starting: Promise<void> | undefined
  let stopping: Promise<void> | undefined
  let sessionId: string | undefined
  const input = createVolumeNormalizer(PCM_VOLUME_CALIBRATION, config.inputVolumeCalibration)
  const output = createVolumeNormalizer(PCM_VOLUME_CALIBRATION, config.outputVolumeCalibration)

  function emit(next: OrbSignal) {
    signal = next
    listeners.forEach((listener) => listener(next))
  }

  function state(next: OrbState, error?: unknown) {
    const reset = next === 'idle' || next === 'connecting' || next === 'error'
    if (reset) {
      input.reset()
      output.reset()
    }
    emit({
      state: next,
      inputVolume: reset ? 0 : signal.inputVolume,
      outputVolume: reset ? 0 : signal.outputVolume,
      ...(error === undefined ? {} : { error }),
    })
  }

  function current(session: Session) {
    return active === session && !session.disposed && !session.abort.signal.aborted
  }

  function check(session: Session) {
    if (!current(session)) throw new DOMException('PyAI Omni session canceled.', 'AbortError')
  }

  async function cleanup(session: Session, reason?: unknown) {
    if (session.disposed) return
    session.disposed = true
    const canceled = reason ?? new DOMException('PyAI Omni session canceled.', 'AbortError')
    session.abort.abort(canceled)
    session.readyReject?.(canceled)
    if (active === session) active = undefined
    if (session.socket) {
      session.socket.onopen = null
      session.socket.onmessage = null
      session.socket.onclose = null
      session.socket.onerror = null
      if (session.socket.readyState < 2) session.socket.close(1000, 'session completed')
    }
    await session.audio?.close()
  }

  function fail(session: Session, error: unknown) {
    if (!current(session)) return
    state('error', error)
    session.readyReject?.(error)
    void cleanup(session, error).catch(() => undefined)
  }

  function finishOutput(session: Session) {
    if (session.audio?.hasOutput) return
    output.reset()
    emit({
      ...signal,
      state: session.userSpeaking || session.outputComplete ? 'listening' : 'thinking',
      outputVolume: 0,
    })
  }

  function sendBytes(session: Session, frame: Uint8Array) {
    if (!current(session) || session.socket?.readyState !== 1) {
      throw new Error('PyAI Omni session is not connected.')
    }
    if (session.socket.bufferedAmount > 256 * 1024) {
      throw new Error('PyAI Omni microphone transport is falling behind.')
    }
    session.socket.send(frame)
  }

  function handleControl(session: Session, frame: PyAIOmniEvent) {
    if (!current(session)) return
    const eventName = frame.event
    if (eventName === 'hello') {
      if (frame.audio_out && frame.audio_out !== `pcm16@${outputRate}`) {
        throw new Error(`PyAI Omni returned unexpected output format: ${frame.audio_out}`)
      }
      if (typeof frame.session_id === 'string') {
        sessionId = session.sessionId = frame.session_id
      }
      if (!config.configure && !session.ready) {
        session.ready = true
        state('listening')
        session.readyResolve?.()
      }
    } else if (eventName === 'configured') {
      if (typeof frame.session_id === 'string') {
        sessionId = session.sessionId = frame.session_id
      }
      if (!session.ready) {
        session.ready = true
        state('listening')
        session.readyResolve?.()
      }
    } else if (eventName === 'error') {
      throw new Error(frame.message ?? frame.code ?? 'PyAI Omni session error.')
    } else if (
      eventName === 'barge_in' ||
      eventName === 'flush' ||
      eventName === 'reply_interrupted' ||
      eventName === 'reply_failed'
    ) {
      session.userSpeaking = eventName === 'barge_in' || eventName === 'reply_interrupted'
      session.outputComplete = true
      session.audio?.clear()
      output.reset()
      emit({ ...signal, state: 'listening', outputVolume: 0 })
    } else if (eventName === 'turn' || eventName === 'audio_segment_start') {
      session.userSpeaking = false
      session.outputComplete = false
      if (!session.audio?.hasOutput) state('thinking')
    } else if (eventName === 'reply_generation_done' || eventName === 'reply_playback_done') {
      session.outputComplete = true
      finishOutput(session)
    }
    config.onEvent?.(frame)
  }

  async function handleBinary(session: Session, raw: unknown) {
    if (!current(session)) return
    const bytes = await toBytes(raw)
    if (!bytes || bytes.byteLength === 0) {
      throw new Error('PyAI Omni server frames must use binary 0x01/0x02/0x03 tags.')
    }
    const tag = bytes[0]
    const payload = bytes.subarray(1)
    if (tag === TAG_AUDIO) {
      if (session.ready && !session.userSpeaking && payload.byteLength > 0) {
        session.audio?.play(payload)
      }
      return
    }
    if (tag === TAG_TRANSCRIPT) {
      const delta = textDecoder.decode(payload)
      if (delta) config.onTranscript?.(delta)
      return
    }
    if (tag === TAG_CONTROL) {
      const parsed: unknown = JSON.parse(textDecoder.decode(payload))
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !('event' in parsed) ||
        typeof parsed.event !== 'string'
      ) {
        throw new Error('Invalid PyAI Omni control frame.')
      }
      handleControl(session, parsed as PyAIOmniEvent)
      return
    }
    throw new Error(`Unknown PyAI Omni frame tag: 0x${tag.toString(16)}`)
  }

  async function connect(session: Session) {
    session.audio = createPcmBrowserAudio({
      ...config,
      inputSampleRate: inputRate,
      outputSampleRate: outputRate,
      onInput(bytes, rms) {
        if (!current(session)) return
        emit({ ...signal, inputVolume: input.sample(rms).normalized })
        if (session.socket?.readyState !== 1) return
        try {
          // Stream digital silence before configured to preserve turn-0 opening drain.
          const outbound = session.ready ? bytes : new Uint8Array(bytes.byteLength)
          sendBytes(session, encodeFrame(TAG_AUDIO, outbound))
        } catch (error) {
          fail(session, error)
        }
      },
      onOutputVolume(rms) {
        if (current(session)) emit({ ...signal, outputVolume: output.sample(rms).normalized })
      },
      onPlayback(playing) {
        if (!current(session)) return
        if (playing && !session.userSpeaking) state('speaking')
        if (!playing) finishOutput(session)
      },
      onError(error) {
        fail(session, error)
      },
    })
    // Request mic permission before opening a billed Omni session.
    await session.audio.open()
    check(session)
    const token = await config.getSessionToken(session.abort.signal)
    check(session)
    if (!token.trim()) throw new Error('A PyAI Omni session token is required.')

    const url = new URL(config.baseUrl ?? 'wss://api.pyai.com/v1/omni')
    url.searchParams.set('format', 'pcm16')
    url.searchParams.set('rate', String(inputRate))
    if (config.sessionLabel) url.searchParams.set('session_label', config.sessionLabel)

    const protocols = ['pyai.v1', `pyai-key.${token}`]
    const socket = (config.createWebSocket ?? ((u, p) => new WebSocket(u, p)))(
      url.toString(),
      protocols,
    )
    socket.binaryType = 'arraybuffer'
    session.socket = socket

    await new Promise<void>((resolve, reject) => {
      session.readyResolve = resolve
      session.readyReject = reject
      socket.onopen = () => {
        if (!current(session)) return
        try {
          if (config.configure) {
            sendBytes(session, encodeControl({ type: 'configure', ...config.configure }))
          }
        } catch (error) {
          fail(session, error)
        }
      }
      socket.onmessage = ({ data }) => {
        if (!current(session)) return
        void handleBinary(session, data).catch((error) => fail(session, error))
      }
      socket.onerror = () => fail(session, new Error('PyAI Omni WebSocket connection failed.'))
      socket.onclose = ({ code, reason }) => {
        if (!current(session)) return
        if (!session.ready || code !== 1000) {
          fail(session, new Error(`PyAI Omni session closed (${code}): ${reason}`))
        } else {
          state('idle')
          void cleanup(session).catch(() => undefined)
        }
      }
    })
  }

  return {
    get sessionId() {
      return sessionId
    },
    subscribe(listener) {
      listeners.add(listener)
      listener(signal)
      return () => {
        listeners.delete(listener)
        if (!listeners.size && active) {
          const call = active
          void cleanup(call).catch(() => undefined)
          state('idle')
        }
      }
    },
    start() {
      if (starting && active) return starting
      if (active) return Promise.resolve()
      const session: Session = {
        abort: new AbortController(),
        disposed: false,
        ready: false,
        userSpeaking: false,
        outputComplete: true,
      }
      active = session
      sessionId = undefined
      state('connecting')
      const timeout = setTimeout(
        () => fail(session, new Error('PyAI Omni session readiness timed out.')),
        config.startTimeoutMs ?? 30_000,
      )
      const promise = connect(session)
        .catch((error) => {
          fail(session, error)
          throw error
        })
        .finally(() => {
          clearTimeout(timeout)
          if (starting === promise) starting = undefined
        })
      starting = promise
      return promise
    },
    stop() {
      if (stopping) return stopping
      starting = undefined
      const session = active
      if (!session) {
        state('idle')
        return Promise.resolve()
      }
      const promise = cleanup(session)
        .then(() => state('idle'))
        .finally(() => {
          if (stopping === promise) stopping = undefined
        })
      stopping = promise
      return promise
    },
    sendToolResult(callId, result, isError = false) {
      if (!active || !active.ready) {
        throw new Error('PyAI Omni session is not ready for tool results.')
      }
      sendBytes(
        active,
        encodeControl({
          type: 'tool_result',
          call_id: callId,
          ...(isError ? { error: String(result) } : { result }),
        }),
      )
    },
  }
}
