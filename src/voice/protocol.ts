/**
 * The realtime voice wire protocol, shared by the host (voiceChat) and its
 * clients (Luca Desktop, browser pages). JSON control messages go as text
 * frames; audio goes as binary frames with a 24-byte header:
 *
 *   0      version (u8)
 *   1      kind (u8: 0x01 input-pcm, 0x02 output-pcm)
 *   2..17  turn id (uuid bytes)
 *   18..21 sample rate (u32 LE)
 *   22..23 flags (u16 LE)
 *   24..   PCM16 LE mono samples
 *
 * Input is 16 kHz. Output is whatever rate the TTS engine speaks, stated in
 * `voice.audio.started` and on every frame. The Swift twin of this file is
 * apps/desktop/Sources/Tiles/Workbench/Voice/VoiceProtocol.swift; change both.
 */
export const VOICE_PROTOCOL_VERSION = 1
export const VOICE_FRAME_HEADER_BYTES = 24
export const VOICE_INPUT_SAMPLE_RATE = 16_000

export type VoiceState =
  | 'idle'
  | 'listening'
  | 'transcribing'
  | 'thinking'
  | 'speaking'
  | 'error'

export type VoiceFrameKind = 'input-pcm' | 'output-pcm'

export type VoiceClientMessage =
  | { type: 'voice.session.start'; protocolVersion: number }
  | { type: 'voice.session.stop' }
  | { type: 'voice.sync.request' }
  | { type: 'voice.input.started'; turnId: string; sampleRate: number }
  /** The user went quiet for a moment. The turn goes on unless the host takes it as a command. */
  | { type: 'voice.input.paused'; turnId: string }
  /** The user talks again after a `voice.input.paused`. */
  | { type: 'voice.input.resumed'; turnId: string }
  | { type: 'voice.input.ended'; turnId: string }
  | { type: 'voice.turn.interrupt'; turnId: string }
  | { type: 'voice.playback.completed'; turnId: string }

export type VoiceServerMessage =
  | { type: 'voice.session.started'; protocolVersion: number; turnId: string | null; state: VoiceState }
  | { type: 'voice.sync'; turnId: string | null; state: VoiceState }
  | { type: 'voice.state'; turnId: string | null; state: VoiceState }
  | { type: 'voice.transcript'; turnId: string; text: string }
  /** The words were a built-in command. `running` ends the recording: send no `voice.input.ended`. */
  | { type: 'voice.command'; turnId: string; status: 'running' | 'done' | 'failed'; text: string }
  | { type: 'voice.audio.started'; turnId: string; sampleRate: number }
  | { type: 'voice.audio.ended'; turnId: string }
  | { type: 'voice.turn.interrupted'; turnId: string }
  | { type: 'voice.error'; turnId: string | null; code: string; message: string }

export interface VoiceFrame {
  protocolVersion: number
  kind: VoiceFrameKind
  turnId: string
  sampleRate: number
  flags: number
  pcm: Uint8Array
}

const FRAME_KIND_TO_BYTE: Record<VoiceFrameKind, number> = {
  'input-pcm': 0x01,
  'output-pcm': 0x02,
}

const BYTE_TO_FRAME_KIND: Record<number, VoiceFrameKind | undefined> = {
  0x01: 'input-pcm',
  0x02: 'output-pcm',
}

export function isVoiceClientMessage(value: unknown): value is VoiceClientMessage {
  if (!value || typeof value !== 'object') return false
  return typeof (value as { type?: unknown }).type === 'string'
    && (value as { type: string }).type.startsWith('voice.')
}

export function encodeVoiceFrame(frame: Omit<VoiceFrame, 'protocolVersion'> & { protocolVersion?: number }): Uint8Array {
  const pcm = frame.pcm instanceof Uint8Array ? frame.pcm : new Uint8Array(frame.pcm)
  if (pcm.byteLength % 2 !== 0) throw new Error('PCM16 payload must contain an even number of bytes')
  if (!Number.isInteger(frame.sampleRate) || frame.sampleRate <= 0) {
    throw new Error(`Invalid sample rate: ${frame.sampleRate}`)
  }
  if (!Number.isInteger(frame.flags) || frame.flags < 0 || frame.flags > 0xffff) {
    throw new Error(`Invalid voice frame flags: ${frame.flags}`)
  }

  const output = new Uint8Array(VOICE_FRAME_HEADER_BYTES + pcm.byteLength)
  const view = new DataView(output.buffer)
  view.setUint8(0, frame.protocolVersion ?? VOICE_PROTOCOL_VERSION)
  view.setUint8(1, FRAME_KIND_TO_BYTE[frame.kind])
  output.set(uuidToBytes(frame.turnId), 2)
  view.setUint32(18, frame.sampleRate, true)
  view.setUint16(22, frame.flags, true)
  output.set(pcm, VOICE_FRAME_HEADER_BYTES)
  return output
}

export function decodeVoiceFrame(input: ArrayBuffer | Uint8Array): VoiceFrame {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < VOICE_FRAME_HEADER_BYTES) {
    throw new Error(`Voice frame is ${bytes.byteLength} bytes; expected at least ${VOICE_FRAME_HEADER_BYTES}`)
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const protocolVersion = view.getUint8(0)
  if (protocolVersion !== VOICE_PROTOCOL_VERSION) {
    throw new Error(`Unsupported voice protocol version: ${protocolVersion}`)
  }
  const kind = BYTE_TO_FRAME_KIND[view.getUint8(1)]
  if (!kind) throw new Error(`Unknown voice frame kind: ${view.getUint8(1)}`)

  const sampleRate = view.getUint32(18, true)
  if (sampleRate <= 0) throw new Error(`Invalid voice frame sample rate: ${sampleRate}`)
  const pcm = bytes.subarray(VOICE_FRAME_HEADER_BYTES)
  if (pcm.byteLength % 2 !== 0) throw new Error('PCM16 payload must contain an even number of bytes')

  return {
    protocolVersion,
    kind,
    turnId: bytesToUuid(bytes.subarray(2, 18)),
    sampleRate,
    flags: view.getUint16(22, true),
    pcm,
  }
}

export function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.toLowerCase().replace(/-/g, '')
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error(`Invalid UUID: ${uuid}`)
  const bytes = new Uint8Array(16)
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new Error(`UUID requires 16 bytes; received ${bytes.byteLength}`)
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}
