#!/usr/bin/env node
// kb-node/parse/audioContainers.selfcheck.mjs — brief #4 gate for compressed-audio
// container decoding (mp3 / m4a / flac / ogg) on the pack-vendored wasm codecs.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/parse/audioContainers.selfcheck.mjs
//
// What it proves:
//   1. pack-locality: the codec resolver lands inside <pack>/vendor and the host's
//      node_modules holds none of the codec packages (no silent host fallback);
//   2. a hidden codec / undecodable container raises E_KB_AUDIO_UNAVAILABLE naming
//      the format + package — never empty text; a deliberately unsupported codec
//      (.m4a) raises the permanent E_KB_AUDIO_UNSUPPORTED instead;
//   3. every AUDIO_EXTENSIONS extension is either mapped to a permissive decoder or
//      deliberately unsupported (.m4a: no permissive AAC/ALAC decoder exists);
//   4. (when ffmpeg and the whisper payload are present) mp3 / flac / ogg decode
//      and transcribe to the same normalised text as the source WAV, while .m4a
//      raises E_KB_AUDIO_UNSUPPORTED (PI-BRIEF-6 dropped the GPL-2.0 decoder).
//
// Plain node, no framework. Assertions 1–3 always run; 4 SKIPs without ffmpeg.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = dirname(dirname(HERE))
const REPO = resolve(HERE, '..', '..', '..', '..', '..', '..', '..')
const VENDOR = join(PACK, 'vendor')

const { parseFile } = await import(pathToFileURL(join(HERE, 'index.mjs')).href)
const { decodeContainerToMono, codecSpecsForExt, UNSUPPORTED_EXT } = await import(
  pathToFileURL(join(HERE, 'containers.mjs')).href
)
const { KB_ERROR } = await import(pathToFileURL(join(HERE, '..', 'errors.mjs')).href)
const { AUDIO_EXTENSIONS } = await import(pathToFileURL(join(HERE, '..', 'types.mjs')).href)
const { whisperStatus } = await import(pathToFileURL(join(HERE, 'audio.mjs')).href)

let passed = 0
let failed = 0
let skipped = 0
function check(label, cond, detail) {
  if (cond) { passed++; console.log('PASS:', label) }
  else { failed++; console.error('FAIL:', label, detail === undefined ? '' : `| ${String(detail)}`) }
}
function skip(label, why) { skipped++; console.log('SKIP:', label, why ? `(${why})` : '') }

const TMP = mkdtempSync(join(tmpdir(), 'l2-audio-containers-'))
const reqVendor = createRequire(join(VENDOR, 'noop.cjs'))
const reqHost = createRequire(join(REPO, 'package.json'))
const under = (p, root) => {
  try { return realpathSync(p).startsWith(realpathSync(root) + sep) } catch { return false }
}

// ── 1. pack-locality ─────────────────────────────────────────────────────────
{
  const specs = new Set()
  for (const ext of AUDIO_EXTENSIONS) for (const s of codecSpecsForExt(ext)) specs.add(s)
  const unmapped = AUDIO_EXTENSIONS.filter((e) => codecSpecsForExt(e).length === 0)
  check(
    'only .m4a has no permissive decoder (declared in UNSUPPORTED_EXT)',
    unmapped.length === 1 && unmapped[0] === 'm4a' && !!UNSUPPORTED_EXT.m4a,
    `unmapped=${unmapped.join(',')} specs=${[...specs].join(',')}`,
  )

  let localOk = true
  let localDetail = ''
  for (const spec of specs) {
    let resolved
    try {
      resolved = reqVendor.resolve(spec)
    } catch (err) {
      localOk = false
      localDetail = `${spec}: resolve failed (${err.message})`
      break
    }
    if (!under(resolved, join(VENDOR, 'node_modules'))) {
      localOk = false
      localDetail = `${spec} resolved outside <pack>/vendor: ${resolved}`
      break
    }
  }
  check('codec resolution lands inside <pack>/vendor', localOk, localDetail)

  // No host copy: if any of these resolved from the repo, the pack could silently
  // use host bytes instead of its own payload.
  let hostAbsent = true
  let hostDetail = ''
  for (const spec of specs) {
    try {
      const r = reqHost.resolve(spec)
      hostAbsent = false
      hostDetail = `${spec} resolves in the host: ${r}`
      break
    } catch { /* expected */ }
  }
  check('no codec package is resolvable from the host node_modules', hostAbsent, hostDetail)
}

// ── 2. hidden codec / undecodable container → explicit error ────────────────
{
  const emptyVendor = join(TMP, 'vendor-empty')
  mkdirSync(join(emptyVendor, 'node_modules'), { recursive: true })
  for (const ext of AUDIO_EXTENSIONS) {
    const f = join(TMP, `hidden.${ext}`)
    writeFileSync(f, Buffer.from(ext === 'wav' ? 'RIFF' : 'x'))
    const want = codecSpecsForExt(ext)[0]
    const expectCode = want ? KB_ERROR.KB_AUDIO_UNAVAILABLE : KB_ERROR.KB_AUDIO_UNSUPPORTED
    const label = want
      ? `hidden codec .${ext} throws E_KB_AUDIO_UNAVAILABLE naming ${want}`
      : `unsupported .${ext} throws E_KB_AUDIO_UNSUPPORTED naming .${ext}`
    try {
      const r = await decodeContainerToMono(f, ext, emptyVendor)
      check(label, false, `returned ${JSON.stringify(r).slice(0, 80)}`)
    } catch (err) {
      const names = want ? String(err.message).includes(want) : String(err.message).includes(`.${ext}`)
      const ok = err && err.code === expectCode && names
      check(label, ok, `${err && err.code}: ${err && err.message}`)
    }
  }

  // A real vendor but garbage bytes: the decoder may throw or yield nothing — both
  // must surface as E_KB_AUDIO_UNAVAILABLE, never an empty success. `.m4a` is
  // rejected by format before any bytes are read (permanent, not transient).
  for (const ext of ['mp3', 'flac', 'ogg']) {
    const f = join(TMP, `garbage.${ext}`)
    writeFileSync(f, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x11, 0x22, 0x33]))
    try {
      const r = await decodeContainerToMono(f, ext, VENDOR)
      check(`undecodable .${ext} throws E_KB_AUDIO_UNAVAILABLE`, false, `returned ${JSON.stringify(r).slice(0, 80)}`)
    } catch (err) {
      check(`undecodable .${ext} throws E_KB_AUDIO_UNAVAILABLE`, err && err.code === KB_ERROR.KB_AUDIO_UNAVAILABLE, `${err && err.code}: ${err && err.message}`)
    }
  }

  // parseFile (the shipped path) must agree: it never returns {text:""}.
  let silent = null
  for (const ext of ['mp3', 'm4a', 'flac', 'ogg']) {
    const f = join(TMP, `garbage.${ext}`)
    try { const r = await parseFile(f); if (!r.text) silent = ext } catch { /* expected */ }
  }
  check('undecodable containers never return {text:""} through parseFile', silent === null, silent)
}

// ── 3. real containers (ffmpeg + whisper) ────────────────────────────────────
function buildWav(seconds = 2.0, sampleRate = 16000) {
  const n = Math.round(sampleRate * seconds)
  const pcm = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    const f0 = 120 + 15 * Math.sin(2 * Math.PI * 3 * t)
    let s = 0
    for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * f0 * h * t) / h
    s *= 0.4 * Math.min(1, t * 4) * Math.min(1, (seconds - t) * 4)
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2)
  }
  const hdr = Buffer.alloc(44)
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8)
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22)
  hdr.writeUInt32LE(sampleRate, 24); hdr.writeUInt32LE(sampleRate * 2, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34)
  hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([hdr, pcm])
}

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
const whisper = whisperStatus()
if (!hasFfmpeg) {
  skip('mp3/m4a/flac/ogg transcribe like the source WAV', 'ffmpeg not on PATH (dev-only fixture generator)')
} else if (!whisper.ready) {
  skip('mp3/m4a/flac/ogg transcribe like the source WAV', `whisper payload missing: ${whisper.missing.join(', ')}`)
} else {
  const wav = join(TMP, 'source.wav')
  writeFileSync(wav, buildWav())
  const ENC = {
    mp3: ['-codec:a', 'libmp3lame', '-b:a', '64k'],
    m4a: ['-c:a', 'aac', '-b:a', '64k'],
    flac: ['-c:a', 'flac'],
    ogg: ['-c:a', 'libvorbis', '-q:a', '3'],
  }
  const DECODABLE = ['mp3', 'flac', 'ogg']
  const norm = (t) => String(t).replace(/^\[[a-z]{2,3}\]\s*/, '').toLowerCase().replace(/[^a-z0-9]+/g, '')
  const texts = {}
  for (const [ext, args] of Object.entries(ENC)) {
    const out = join(TMP, `source.${ext}`)
    const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', wav, ...args, out])
    if (r.status !== 0) {
      check(`ffmpeg encoded ${ext}`, false, (r.stderr || '').toString())
      continue
    }
    if (ext === 'm4a') {
      try {
        await parseFile(out)
        check('.m4a raises E_KB_AUDIO_UNSUPPORTED (GPL-2.0 decoder removed)', false, 'returned text')
      } catch (err) {
        check(
          '.m4a raises E_KB_AUDIO_UNSUPPORTED (GPL-2.0 decoder removed)',
          err && err.code === KB_ERROR.KB_AUDIO_UNSUPPORTED && /\.m4a/.test(String(err.message)),
          `${err && err.code}: ${err && err.message}`,
        )
      }
      continue
    }
    try {
      const parsed = await parseFile(out)
      texts[ext] = parsed.text
      check(`.${ext} transcribes with [lang] prefix`, /^\[[a-z]{2,3}\]\s*\S/.test(parsed.text), JSON.stringify(parsed.text))
    } catch (err) {
      check(`.${ext} transcribes with [lang] prefix`, false, `${err && err.code}: ${err && err.message}`)
    }
  }
  let wavText
  try { wavText = (await parseFile(wav)).text } catch (err) { wavText = null; check('source WAV transcribes', false, `${err && err.code}: ${err && err.message}`) }
  const base = wavText != null ? norm(wavText) : null
  for (const ext of DECODABLE) {
    if (texts[ext] === undefined) continue
    check(`.${ext} normalised transcript matches the WAV`, base != null && norm(texts[ext]) === base, `${JSON.stringify(texts[ext])} vs ${JSON.stringify(wavText)}`)
  }
}

rmSync(TMP, { recursive: true, force: true })
console.log(`\naudioContainers.selfcheck: ${passed} pass / ${failed} fail / ${skipped} skip`)
process.exit(failed ? 1 : 0)
