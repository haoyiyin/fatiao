// kb-node/parse/wav.mjs — RIFF/WAVE reader for the whisper frontend.
//
// Handles PCM (u8/i16/i24/i32) and IEEE float32, mono or stereo (mixed to mono),
// including WAVE_FORMAT_EXTENSIBLE. mp3/m4a/flac/ogg have no stdlib decoder and
// are rejected upstream (E_KB_AUDIO_UNAVAILABLE) — the sanctioned S3 outcome.

export function parseWav(buf) {
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file')
  }
  let off = 12
  let fmt = null
  let data = null
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    const body = buf.subarray(off + 8, Math.min(buf.length, off + 8 + size))
    if (id === 'fmt ') {
      let format = body.readUInt16LE(0)
      const channels = body.readUInt16LE(2)
      const sampleRate = body.readUInt32LE(4)
      const bits = body.readUInt16LE(14)
      if (format === 0xfffe && body.length >= 26) format = body.readUInt16LE(24)
      fmt = { format, channels, sampleRate, bits }
    } else if (id === 'data') {
      data = body
    }
    off += 8 + size + (size & 1)
  }
  if (!fmt || !data) throw new Error('missing fmt/data chunk')
  if (fmt.channels < 1) throw new Error('invalid channel count')
  const { format, channels, bits } = fmt
  const bytesPerSample = bits >> 3
  const frames = Math.floor(data.length / (channels * bytesPerSample))
  const mono = new Float32Array(frames)
  const readSample = (i) => {
    const o = i * bytesPerSample
    if (format === 3) {
      const v = data.readFloatLE(o)
      return Number.isFinite(v) ? v : 0
    }
    if (format === 1) {
      if (bits === 8) return (data[o] - 128) / 128
      if (bits === 16) return data.readInt16LE(o) / 32768
      if (bits === 24) {
        let v = data[o] | (data[o + 1] << 8) | (data[o + 2] << 16)
        if (v & 0x800000) v |= ~0xffffff
        return v / 8388608
      }
      if (bits === 32) return data.readInt32LE(o) / 2147483648
    }
    throw new Error(`unsupported wav format=${format} bits=${bits}`)
  }
  for (let f = 0; f < frames; f++) {
    let sum = 0
    for (let c = 0; c < channels; c++) sum += readSample(f * channels + c)
    mono[f] = sum / channels
  }
  return { pcm: mono, sampleRate: fmt.sampleRate, channels }
}

/** Linear resample to a target rate. */
export function resampleLinear(pcm, from, to) {
  if (from === to) return pcm
  const ratio = to / from
  const outLen = Math.max(1, Math.floor(pcm.length * ratio))
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const pos = i / ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(i0 + 1, pcm.length - 1)
    const frac = pos - i0
    out[i] = pcm[i0] * (1 - frac) + pcm[i1] * frac
  }
  return out
}
