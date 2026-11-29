/**
 * PCM16 and WAV helpers that run in node and in the browser. They use
 * Uint8Array and DataView only, never Buffer.
 */

/** Raw little-endian signed 16-bit mono samples and their rate. */
export interface Pcm16Audio {
  pcm: Uint8Array
  sampleRate: number
  channels: number
}

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end))

/** True when the bytes start a RIFF/WAVE file. */
export function isWav(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE'
}

/** Wrap raw PCM16 samples in a canonical 44-byte WAV header. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength)
  const view = new DataView(out.buffer)
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i)
  }
  write(0, 'RIFF')
  view.setUint32(4, 36 + pcm.byteLength, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * 2, true)
  view.setUint16(32, channels * 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, pcm.byteLength, true)
  out.set(pcm, 44)
  return out
}

/**
 * Read the PCM16 samples out of a WAV file. Bytes that are not a WAV are
 * taken as raw PCM16 at `fallbackRate`. Throws on WAVs that are not 16-bit.
 *
 * Gotcha: many TTS servers stream WAV with a data size of 0 or 0xFFFFFFFF
 * because they do not know the length up front, so the data chunk runs to
 * the end of the file in that case.
 */
export function wavToPcm16(bytes: Uint8Array, fallbackRate = 16_000): Pcm16Audio {
  if (!isWav(bytes)) return { pcm: bytes, sampleRate: fallbackRate, channels: 1 }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  let sampleRate = fallbackRate
  let channels = 1
  let bits = 16
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(bytes, offset, offset + 4)
    const size = view.getUint32(offset + 4, true)
    if (id === 'fmt ') {
      channels = view.getUint16(offset + 10, true)
      sampleRate = view.getUint32(offset + 12, true)
      bits = view.getUint16(offset + 22, true)
    } else if (id === 'data') {
      if (bits !== 16) throw new Error(`Expected 16-bit PCM WAV; got ${bits}-bit audio`)
      const start = offset + 8
      const end = size === 0 || size === 0xffffffff ? bytes.byteLength : Math.min(bytes.byteLength, start + size)
      let pcm = bytes.subarray(start, end - ((end - start) % 2))
      if (channels > 1) pcm = downmixPcm16(pcm, channels)
      return { pcm, sampleRate, channels: 1 }
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error('WAV file has no data chunk')
}

/** Average interleaved PCM16 channels into one. */
export function downmixPcm16(pcm: Uint8Array, channels: number): Uint8Array {
  const input = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const frames = Math.floor(pcm.byteLength / (2 * channels))
  const out = new Uint8Array(frames * 2)
  const output = new DataView(out.buffer)
  for (let f = 0; f < frames; f++) {
    let sum = 0
    for (let c = 0; c < channels; c++) sum += input.getInt16((f * channels + c) * 2, true)
    output.setInt16(f * 2, Math.round(sum / channels), true)
  }
  return out
}

/** Seconds of audio in a PCM16 mono buffer. */
export function pcm16Seconds(pcm: Uint8Array, sampleRate: number): number {
  return pcm.byteLength / (sampleRate * 2)
}
