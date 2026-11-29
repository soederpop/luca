import { describe, expect, it } from 'bun:test'
import { downmixPcm16, isWav, pcm16ToWav, wavToPcm16 } from '../src/voice/audio'
import { decodeVoiceFrame, encodeVoiceFrame, VOICE_FRAME_HEADER_BYTES } from '../src/voice/protocol'

const pcm = (...samples: number[]) => {
  const out = new Uint8Array(samples.length * 2)
  const view = new DataView(out.buffer)
  samples.forEach((s, i) => view.setInt16(i * 2, s, true))
  return out
}

describe('voice audio helpers', () => {
  it('wraps PCM in a WAV and reads it back', () => {
    const wav = pcm16ToWav(pcm(1, -2, 300), 22_050)
    expect(isWav(wav)).toBe(true)
    expect(wav.byteLength).toBe(44 + 6)
    const back = wavToPcm16(wav)
    expect(back.sampleRate).toBe(22_050)
    expect(Array.from(back.pcm)).toEqual(Array.from(pcm(1, -2, 300)))
  })

  it('reads a streamed WAV whose data size is unknown to the end of the bytes', () => {
    const wav = pcm16ToWav(pcm(5, 6, 7, 8), 24_000)
    new DataView(wav.buffer).setUint32(40, 0xffffffff, true)
    expect(wavToPcm16(wav).pcm.byteLength).toBe(8)
  })

  it('downmixes stereo WAV to mono', () => {
    const wav = pcm16ToWav(pcm(100, 300, -100, -300), 16_000, 2)
    const back = wavToPcm16(wav)
    expect(back.channels).toBe(1)
    expect(Array.from(back.pcm)).toEqual(Array.from(pcm(200, -200)))
    expect(downmixPcm16(pcm(1, 3), 2).byteLength).toBe(2)
  })

  it('takes non-WAV bytes as raw PCM at the fallback rate', () => {
    const raw = pcm(9, 9)
    expect(wavToPcm16(raw, 8_000)).toEqual({ pcm: raw, sampleRate: 8_000, channels: 1 })
  })
})

describe('voice protocol frames', () => {
  it('round-trips a frame with its header fields', () => {
    const turnId = '00112233-4455-6677-8899-aabbccddeeff'
    const bytes = encodeVoiceFrame({ kind: 'output-pcm', turnId, sampleRate: 24_000, flags: 3, pcm: pcm(1, 2) })
    expect(bytes.byteLength).toBe(VOICE_FRAME_HEADER_BYTES + 4)
    const frame = decodeVoiceFrame(bytes)
    expect(frame).toMatchObject({ kind: 'output-pcm', turnId, sampleRate: 24_000, flags: 3, protocolVersion: 1 })
    expect(Array.from(frame.pcm)).toEqual(Array.from(pcm(1, 2)))
  })

  it('refuses odd-length PCM and unknown kinds', () => {
    const turnId = '00112233-4455-6677-8899-aabbccddeeff'
    expect(() => encodeVoiceFrame({ kind: 'input-pcm', turnId, sampleRate: 16_000, flags: 0, pcm: new Uint8Array(3) })).toThrow()
    const bytes = encodeVoiceFrame({ kind: 'input-pcm', turnId, sampleRate: 16_000, flags: 0, pcm: new Uint8Array(2) })
    bytes[1] = 9
    expect(() => decodeVoiceFrame(bytes)).toThrow(/kind/)
  })
})
