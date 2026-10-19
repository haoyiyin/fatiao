// kb-node/parse/containers.mjs — decode compressed audio containers to mono PCM
// using permissively-licensed pack-vendored decoders.
//
// Licence posture (PI-BRIEF-6): the installer must not carry copyleft bytes.
// The previous revision vendored `@audio/decode-*`; `@audio/decode-aac` was
// GPL-2.0 and every flac/vorbis/opus path pulled in `codec-parser`
// (LGPL-3.0-or-later). Both were removed. The remaining decoders are:
//
//   mp3  -> minimp3-wasm      (wrapper Apache-2.0; upstream minimp3 CC0-1.0)
//   flac -> libflacjs         (wrapper MIT; reference libFLAC + bundled libogg
//                              BSD-3-Clause, asm.js build of the same C source)
//   ogg  -> stb-vorbis        (wrapper Apache-2.0; upstream stb_vorbis MIT / public domain)
//   wav  -> @audio/decode-wav (MIT) — not on the product path: parseWav handles WAV
//   m4a  -> intentionally unsupported: AAC has no permissive decoder, so the
//           whole format raises E_KB_AUDIO_UNSUPPORTED naming `.m4a` (a
//           permanent, actionable format rejection, not a transient failure).
//   (The `.ogg` Opus fallback was dropped: the only demux+decode route needed
//    the LGPL codec-parser. Opus-in-Ogg now fails with E_KB_AUDIO_UNAVAILABLE.)
//
// Pack-local only: resolution is anchored at `<pack>/vendor/` (a real nested
// node_modules/ layout), never the host's node_modules. `require.resolve` is only
// used to locate the entry; the module is then imported by absolute file URL, and
// its own bare imports resolve inside `<pack>/vendor/node_modules`.
//
// The frozen parse contract is unchanged: `parseFile` still gets `{ text, warnings }`;
// this module only turns container bytes into `{ pcm, sampleRate }`.

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { kbError, KB_ERROR } from '../errors.mjs'

/** Container extension → the permissive codec package that decodes it. */
export const CODEC_BY_EXT = Object.freeze({
  mp3: 'minimp3-wasm',
  wav: '@audio/decode-wav',
  flac: 'libflacjs/dist/libflac.min.js',
  ogg: 'stb-vorbis', // `.ogg` is usually Vorbis; Opus is no longer supported
})

/**
 * Extensions the agent must still recognise as audio, but which have no
 * permissively-licensed decoder. They raise E_KB_AUDIO_UNSUPPORTED naming the
 * format (permanent + actionable) rather than a transient decode failure or a
 * silent empty result, and never ship copyleft bytes.
 */
export const UNSUPPORTED_EXT = Object.freeze({
  m4a: 'AAC',
})

/**
 * Anchor Node's resolver at `<pack>/vendor` so a nested `node_modules/` there is
 * found. `createRequire` only needs a path for the resolution base — the file does
 * not have to exist.
 */
function requireAt(vendorDir) {
  return createRequire(join(vendorDir, 'noop.cjs'))
}

/** True when a decode result actually carries samples. */
export function hasAudio(res) {
  return !!(
    res &&
    Array.isArray(res.channelData) &&
    res.channelData.length > 0 &&
    res.channelData[0] &&
    res.channelData[0].length > 0 &&
    Number(res.sampleRate) > 0
  )
}

/** Average every channel into one Float32Array (the whisper frontend is mono). */
export function mixToMono(channelData) {
  if (channelData.length === 1) return channelData[0]
  const n = channelData.reduce((m, c) => Math.max(m, c.length), 0)
  const out = new Float32Array(n)
  for (const ch of channelData) for (let i = 0; i < ch.length; i++) out[i] += ch[i]
  for (let i = 0; i < n; i++) out[i] /= channelData.length
  return out
}

/** Signed little-endian integer PCM bytes → one Float32Array in [-1, 1). */
function pcmBytesToFloat32(bytes, bitsPerSample) {
  const width = bitsPerSample >> 3
  const n = width > 0 ? Math.floor(bytes.length / width) : 0
  const out = new Float32Array(n)
  const scale = 1 / Math.pow(2, bitsPerSample - 1)
  for (let i = 0, off = 0; i < n; i++, off += width) {
    let v
    if (bitsPerSample === 8) v = bytes[off] << 24 >> 24
    else if (bitsPerSample === 16) v = (bytes[off] | (bytes[off + 1] << 8)) << 16 >> 16
    else if (bitsPerSample === 24) {
      v = (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16)) << 8 >> 8
    } else if (bitsPerSample === 32) {
      v = bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)
    } else {
      throw new Error(`unsupported PCM bit depth: ${bitsPerSample}`)
    }
    out[i] = v * scale
  }
  return out
}

/** Deinterleave 16-bit signed PCM (minimp3-wasm output) into per-channel Float32. */
function int16ToChannels(pcm, numChannels, numSamples) {
  const ch = Math.max(1, numChannels | 0)
  const total = Math.min(pcm.length, numSamples | 0) || pcm.length
  const frames = Math.floor(total / ch)
  const out = Array.from({ length: ch }, () => new Float32Array(frames))
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) out[c][i] = pcm[i * ch + c] / 32768
  }
  return out
}

/**
 * Read LAME/Xing gapless info (encoder delay + padding, in samples) from an MP3
 * stream. minimp3 (unlike ffmpeg) does not trim these, so a raw decode carries
 * ~1k leading silence and trailing padding — enough to make the whisper greedy
 * decoder hallucinate. Returns null when the stream carries no Xing/Info tag.
 */
function parseMp3Gapless(bytes) {
  try {
    let o = 0
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      const sz = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f)
      o = 10 + sz + (bytes[5] & 0x10 ? 10 : 0)
    }
    while (o < bytes.length - 4 && !(bytes[o] === 0xff && (bytes[o + 1] & 0xe0) === 0xe0)) o++
    if (o >= bytes.length - 4) return null
    const ver = (bytes[o + 1] >> 3) & 3
    const chan = (bytes[o + 3] >> 6) & 3
    const side = ver === 3 ? (chan === 3 ? 17 : 32) : chan === 3 ? 9 : 17
    const x = o + 4 + side
    const tag = String.fromCharCode(bytes[x], bytes[x + 1], bytes[x + 2], bytes[x + 3])
    if (tag !== 'Xing' && tag !== 'Info') return null
    const flags = (bytes[x + 4] << 24) | (bytes[x + 5] << 16) | (bytes[x + 6] << 8) | bytes[x + 7]
    let p = x + 8
    if (flags & 1) p += 4
    if (flags & 2) p += 4
    if (flags & 4) p += 100
    if (flags & 8) p += 4
    const lame = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3])
    if (!/^(LAME|Lavc|Lavf|GOGO)/i.test(lame)) return null
    const delay = (bytes[p + 21] << 4) | (bytes[p + 22] >> 4)
    const padding = ((bytes[p + 22] & 0x0f) << 8) | bytes[p + 23]
    if (delay + padding <= 0) return null
    return { delay, padding }
  } catch {
    return null
  }
}

/** Resolve + import a vendored codec, naming the package in every failure. */
async function importCodec(req, spec, ext) {
  let entry
  try {
    entry = req.resolve(spec)
  } catch (err) {
    throw kbError(
      KB_ERROR.KB_AUDIO_UNAVAILABLE,
      `audio: .${ext} needs the vendored codec ${spec}, which is not installed (${err && err.message ? err.message : err})`,
    )
  }
  try {
    return { entry, mod: await import(pathToFileURL(entry).href) }
  } catch (err) {
    throw kbError(
      KB_ERROR.KB_AUDIO_UNAVAILABLE,
      `audio: could not load vendored codec ${spec} for .${ext} (${err && err.message ? err.message : err})`,
    )
  }
}

/** Wait until the libflacjs Emscripten build reports ready (sync once done). */
function flacReady(Flac) {
  if (typeof Flac.isReady === 'function' && Flac.isReady()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('libflacjs did not become ready')), 20000)
    try {
      Flac.on('ready', () => {
        clearTimeout(timer)
        resolve()
      })
    } catch (err) {
      clearTimeout(timer)
      reject(err)
    }
  })
}

/**
 * Resolve a vendored spec to a `decode(bytes) -> Promise<{channelData, sampleRate}>`
 * function. Every adapter returns planar per-channel Float32 PCM.
 */
async function loadDecoder(req, spec, ext) {
  const { entry, mod } = await importCodec(req, spec, ext)

  if (spec === CODEC_BY_EXT.mp3) {
    const { Decoder } = mod
    if (typeof Decoder !== 'function') throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `audio: ${spec} exports no Decoder`)
    const { instance } = await WebAssembly.instantiate(readFileSync(join(dirname(entry), 'decoder.opt.wasm')), {})
    return (bytes) => {
      const dec = new Decoder(instance.exports, bytes)
      const r = dec.decode(dec.duration)
      let channelData = int16ToChannels(r.pcm, r.numChannels, r.numSamples)
      const gap = parseMp3Gapless(bytes)
      if (gap) {
        const n = channelData[0].length
        if (gap.delay + gap.padding < n) {
          channelData = channelData.map((c) => c.subarray(gap.delay, n - gap.padding))
        }
      }
      return { channelData, sampleRate: r.samplingRate }
    }
  }

  if (spec === CODEC_BY_EXT.ogg) {
    const { StbVorbis } = mod
    if (!StbVorbis || typeof StbVorbis.decode !== 'function') throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `audio: ${spec} exports no StbVorbis.decode`)
    await StbVorbis.ready
    return (bytes) => {
      const r = StbVorbis.decode(bytes)
      return { channelData: r.channels, sampleRate: r.sampleRate }
    }
  }

  if (spec === CODEC_BY_EXT.flac) {
    const Flac = mod.default || mod
    if (!Flac || typeof Flac.create_libflac_decoder !== 'function') throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `audio: ${spec} exports no libFLAC binding`)
    await flacReady(Flac)
    const { Decoder } = req('libflacjs/lib/decoder')
    return (bytes) => {
      const dec = new Decoder(Flac, {})
      try {
        dec.decode(bytes)
        const meta = dec.metadata || {}
        const planar = dec.getSamples(false)
        const bits = meta.bitsPerSample || 16
        return {
          channelData: planar.map((bytes) => pcmBytesToFloat32(bytes, bits)),
          sampleRate: meta.sampleRate,
        }
      } finally {
        try { dec.destroy() } catch { /* best effort */ }
      }
    }
  }

  // Generic shapes (e.g. @audio/decode-wav) — kept for interface completeness.
  const decode = mod.default || mod.decode
  if (typeof decode !== 'function') throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `audio: ${spec} exports no decode()`)
  return async (bytes) => {
    const r = await decode(bytes)
    return { channelData: r.channelData, sampleRate: r.sampleRate }
  }
}

/**
 * Decode a compressed audio container to `{ pcm, sampleRate }` (mono float32).
 * An intentionally unsupported codec/container raises E_KB_AUDIO_UNSUPPORTED;
 * a missing codec, an undecodable container, or a decoder that yields no samples
 * raises E_KB_AUDIO_UNAVAILABLE (naming the format + codec package) — never a
 * silent empty result.
 *
 * @param {string} absPath
 * @param {string} ext lower-case extension without the dot
 * @param {string} vendorDir `<pack>/vendor`
 * @returns {Promise<{ pcm: Float32Array, sampleRate: number }>}
 */
export async function decodeContainerToMono(absPath, ext, vendorDir) {
  if (UNSUPPORTED_EXT[ext]) {
    throw kbError(
      KB_ERROR.KB_AUDIO_UNSUPPORTED,
      `audio: .${ext} (${UNSUPPORTED_EXT[ext]}) is not supported — convert it to WAV/MP3 and import again`,
    )
  }
  const primary = CODEC_BY_EXT[ext]
  const specs = primary ? [primary] : []
  if (!specs.length) {
    throw kbError(
      KB_ERROR.KB_AUDIO_UNSUPPORTED,
      `audio: no decoder is available for .${ext} — convert it to WAV/MP3 and import again`,
    )
  }

  const req = requireAt(vendorDir)
  const bytes = new Uint8Array(readFileSync(absPath))
  let lastErr = null
  for (const spec of specs) {
    const decode = await loadDecoder(req, spec, ext)
    let res
    try {
      res = await decode(bytes)
    } catch (err) {
      lastErr = err
      continue
    }
    if (!hasAudio(res)) {
      lastErr = new Error('decoder produced no audio samples')
      continue
    }
    return { pcm: mixToMono(res.channelData), sampleRate: res.sampleRate }
  }
  throw kbError(
    KB_ERROR.KB_AUDIO_UNAVAILABLE,
    `audio: could not decode .${ext} (${specs.join(' then ')}): ${lastErr && lastErr.message ? lastErr.message : 'no audio'}`,
  )
}

/** Which vendored codec(s) an extension needs — used by the selfcheck and diagnostics. */
export function codecSpecsForExt(ext) {
  return CODEC_BY_EXT[ext] ? [CODEC_BY_EXT[ext]] : []
}
