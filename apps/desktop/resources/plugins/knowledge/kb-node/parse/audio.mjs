// kb-node/parse/audio.mjs — whisper-tiny q4 transcription on the pack-vendored
// ORT (self-written mel + greedy decode), per docs/plans/kb-audio-spike.md.
//
// WAV is decoded by the hand-rolled RIFF reader; mp3 / flac / ogg by the
// pack-vendored permissively-licensed codecs (see containers.mjs); m4a/AAC has no
// permissive decoder and raises E_KB_AUDIO_UNSUPPORTED (permanent + actionable).
// Both feed the same whisper pipeline below. A missing/incomplete payload, or a
// container we cannot decode, throws E_KB_AUDIO_UNAVAILABLE (never a silent empty
// string).

import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseWav, resampleLinear } from './wav.mjs'
import { decodeContainerToMono } from './containers.mjs'
import { logMelSpectrogram } from './dsp.mjs'
import { kbError, KB_ERROR } from '../errors.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK_ROOT = dirname(dirname(HERE))
const DEFAULT_VENDOR_DIR = join(PACK_ROOT, 'vendor')
const require = createRequire(import.meta.url)

const ENCODER = 'encoder_model_q4.onnx'
const DECODER = 'decoder_model_merged_q4.onnx'
const NEEDED = [ENCODER, DECODER, 'config.json', 'generation_config.json', 'tokenizer.json']
const MAX_NEW = 448
const TARGET_RATE = 16000
const MAX_SAMPLES = 480000 // whisper's 30 s window

const sessionCache = new Map()
const locks = new WeakMap()

function serialize(key, fn) {
  const prev = locks.get(key) || Promise.resolve()
  const next = prev.then(fn, fn)
  locks.set(key, next.catch(() => {}))
  return next
}

function whisperDir(vendorDir) {
  const dir = join(vendorDir, 'whisper')
  for (const f of NEEDED) {
    if (!existsSync(join(dir, f))) {
      throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `whisper payload missing: ${join(dir, f)}`)
    }
  }
  return dir
}

async function getModel(vendorDir, onLog) {
  const dir = whisperDir(vendorDir)
  if (sessionCache.has(dir)) return sessionCache.get(dir)
  const promise = (async () => {
    let ort
    try {
      ort = require(join(PACK_ROOT, 'kb-node', 'vendor.cjs')).loadOrt()
    } catch (err) {
      throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `audio runtime unavailable: ${err && err.message ? err.message : err}`)
    }
    const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    const gen = JSON.parse(readFileSync(join(dir, 'generation_config.json'), 'utf8'))
    const opts = { graphOptimizationLevel: 'all', executionProviders: ['cpu'] }
    const [encoder, decoder] = await Promise.all([
      ort.InferenceSession.create(join(dir, ENCODER), opts),
      ort.InferenceSession.create(join(dir, DECODER), opts),
    ])
    const tokenizer = require(join(PACK_ROOT, 'kb-node', 'vendor.cjs')).loadTokenizers().Tokenizer.fromFile(join(dir, 'tokenizer.json'))
    const langIds = Object.entries(gen.lang_to_id || {}).map(([tok, id]) => ({ code: tok.replace(/[<|>]/g, ''), id }))
    if (onLog) onLog(`whisper sessions ready (${langIds.length} languages)`)
    return { ort, encoder, decoder, tokenizer, cfg, gen, langIds }
  })()
  sessionCache.set(dir, promise)
  return promise
}

function argmaxRow(row, restrict) {
  let best = restrict ? restrict[0] : 0
  let bestV = -Infinity
  if (restrict) {
    for (const id of restrict) if (row[id] > bestV) { bestV = row[id]; best = id }
  } else {
    for (let i = 0; i < row.length; i++) if (row[i] > bestV) { bestV = row[i]; best = i }
  }
  return best
}

function lastRow(out, ort) {
  const lg = out.logits
  const S = lg.dims[1]
  const V = lg.dims[2]
  return lg.data.subarray((S - 1) * V, S * V)
}

function zeroPast(model, ort) {
  const heads = model.cfg.decoder_attention_heads
  const hd = model.cfg.d_model / heads
  const feeds = {}
  for (const n of model.decoder.inputNames) {
    if (n.startsWith('past_key_values.')) feeds[n] = new ort.Tensor('float32', new Float32Array(0), [1, heads, 0, hd])
  }
  return feeds
}

function cloneTensor(ort, t) {
  return new ort.Tensor(t.type, t.data.slice(), t.dims)
}

/**
 * Transcribe one PCM stream to `{ text, lang, warnings }`. Resamples to 16 kHz,
 * truncates to whisper's 30 s window, and runs the greedy decoder. Shared by the
 * WAV reader and the container decoders.
 * @param {Float32Array} pcm mono samples
 * @param {number} sampleRate
 * @param {{ vendorDir?: string, onLog?: (m: string) => void }} [opts]
 */
export async function transcribeSamples(pcm, sampleRate, opts = {}) {
  const vendorDir = opts.vendorDir || DEFAULT_VENDOR_DIR
  const warnings = []
  let audio = sampleRate === TARGET_RATE ? pcm : resampleLinear(pcm, sampleRate, TARGET_RATE)
  if (audio.length > MAX_SAMPLES) {
    audio = audio.subarray(0, MAX_SAMPLES)
    warnings.push('audio: only the first 30s were transcribed (no chunking)')
  }
  const model = await getModel(vendorDir, opts.onLog)
  const { ort, encoder, decoder, tokenizer, cfg, gen, langIds } = model
  const mel = logMelSpectrogram(audio, { nSamples: MAX_SAMPLES })
  const encHidden = await serialize(encoder, () =>
    encoder.run({ input_features: new ort.Tensor('float32', mel.data, [1, mel.dims[0], mel.dims[1]]) }),
  ).then((o) => o.last_hidden_state)

  const SOT = cfg.decoder_start_token_id
  const EOS = cfg.eos_token_id
  const NO_TS = gen.no_timestamps_token_id ?? 50363
  const TASK = gen.task_to_id?.transcribe ?? 50359

  // language detection: decode from <|startoftranscript|> alone, argmax over
  // the language token ids (standard whisper practice).
  let lang = 'en'
  let langId = langIds.find((l) => l.code === 'en')?.id
  try {
    const det = await serialize(decoder, () =>
      decoder.run({
        encoder_hidden_states: encHidden,
        input_ids: new ort.Tensor('int64', BigInt64Array.from([BigInt(SOT)]), [1, 1]),
        use_cache_branch: new ort.Tensor('bool', new Uint8Array([0]), [1]),
        ...zeroPast(model, ort),
      }),
    )
    const row = lastRow(det, ort)
    langId = argmaxRow(row, langIds.map((l) => l.id))
    const found = langIds.find((l) => l.id === langId)
    if (found) lang = found.code
  } catch {
    // fall back to English; not fatal
  }
  if (langId === undefined) langId = langIds.find((l) => l.code === 'en')?.id ?? 50259

  const ids = [SOT, langId, TASK, NO_TS]
  const generated = []
  let past = null
  let encPast = null
  for (let step = 0; step < MAX_NEW; step++) {
    const first = past === null
    const feeds = {
      encoder_hidden_states: encHidden,
      input_ids: new ort.Tensor(
        'int64',
        BigInt64Array.from((first ? ids : [ids[ids.length - 1]]).map(BigInt)),
        [1, first ? ids.length : 1],
      ),
      use_cache_branch: new ort.Tensor('bool', new Uint8Array([first ? 0 : 1]), [1]),
      ...(first ? zeroPast(model, ort) : past),
    }
    const out = await serialize(decoder, () => decoder.run(feeds))
    const row = lastRow(out, ort)
    if (step === 0) for (const i of gen.begin_suppress_tokens || []) row[i] = -Infinity
    for (const i of gen.suppress_tokens || []) row[i] = -Infinity
    for (let i = NO_TS; i < row.length; i++) row[i] = -Infinity
    const next = argmaxRow(row)
    if (next === EOS) break
    generated.push(next)
    ids.push(next)
    const np = {}
    const ep = {}
    for (const n of decoder.outputNames) {
      if (!n.startsWith('present.')) continue
      const key = 'past_key_values.' + n.slice('present.'.length)
      const val = cloneTensor(ort, out[n])
      np[key] = val
      if (key.includes('.encoder.')) ep[key] = val
      if (key.includes('.encoder.') && encPast) np[key] = encPast[key]
    }
    if (!encPast) encPast = ep
    past = np
  }
  const text = await tokenizer.decode(generated, true)
  return { text: String(text).trim(), lang, warnings, tokens: generated.length }
}

/**
 * Transcribe a WAV file to `{ text, lang, warnings }`.
 * @param {string} absPath
 * @param {{ vendorDir?: string, onLog?: (m: string) => void }} [opts]
 */
export async function transcribeWav(absPath, opts = {}) {
  let parsed
  try {
    parsed = parseWav(readFileSync(absPath))
  } catch (err) {
    throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `wav decode failed: ${err && err.message ? err.message : err}`)
  }
  return transcribeSamples(parsed.pcm, parsed.sampleRate, opts)
}

/**
 * Transcribe any supported audio container. WAV stays on the hand-rolled decoder;
 * everything else goes through the vendored permissive codecs (containers.mjs) and then
 * the same whisper pipeline. Never returns empty text: an unsupported codec raises
 * E_KB_AUDIO_UNSUPPORTED, an undecodable container E_KB_AUDIO_UNAVAILABLE — both
 * naming the format and codec package.
 * @param {string} absPath
 * @param {string} ext lower-case extension without the dot
 * @param {{ vendorDir?: string, onLog?: (m: string) => void }} [opts]
 */
export async function transcribeAudio(absPath, ext, opts = {}) {
  const vendorDir = opts.vendorDir || DEFAULT_VENDOR_DIR
  if (ext === 'wav') return transcribeWav(absPath, opts)
  let decoded
  try {
    decoded = await decodeContainerToMono(absPath, ext, vendorDir)
  } catch (err) {
    if (err && err.code) throw err
    throw kbError(KB_ERROR.KB_AUDIO_UNAVAILABLE, `audio: ${ext} decode failed: ${err && err.message ? err.message : err}`)
  }
  return transcribeSamples(decoded.pcm, decoded.sampleRate, opts)
}

/** Whether the whisper payload looks present (status only, never throws). */
export function whisperStatus(vendorDir = DEFAULT_VENDOR_DIR) {
  const dir = join(vendorDir, 'whisper')
  const missing = NEEDED.filter((f) => !existsSync(join(dir, f)))
  return { dir, ready: missing.length === 0, missing }
}
