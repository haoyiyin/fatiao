/**
 * LEGACY: fetch the GGUF embedding model (embeddinggemma-300M-Q8_0.gguf) for the
 * llama.cpp fallback path. The shipped runtime is the bundled ONNX export
 * (models/embeddinggemma-300m-onnx/, int8, default on every platform) and the
 * gguf only runs under FATIAO_KB_EMBED_RUNTIME=gguf — this script is NOT part of
 * the package pipeline; keep it for manual local zips only.
 *
 * Copies the single GGUF file into apps/desktop/kb-models-bundle/, which a former
 * electron-builder config shipped as extraResources → resources/kb-models (the app
 * now carries no KB model bundle at all — see the package chain in AGENTS.md). The model file
 * itself is platform-independent (a single GGUF shared by all platforms).
 *
 * Source resolution order:
 *   1. FATIAO_KB_MODEL_SRC env — a URL prefix or a complete URL to the GGUF.
 *   2. The local model file on the dev machine (win default; preserved).
 *   3. mac/linux CI default — HuggingFace (ggml-org/embeddinggemma-300M-GGUF),
 *      honoring the HF_ENDPOINT mirror (e.g. https://hf-mirror.com) when the
 *      default endpoint is unreachable.
 *   4. win fallback — if no local file is present, warn and exit 0 so the
 *      installer falls back to the online download path at first KB use.
 */
import { cpSync, existsSync, mkdirSync, rmSync, statSync, createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import os from 'node:os'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const MODEL_FILENAME = 'embeddinggemma-300M-Q8_0.gguf'
const dest = join(root, 'apps', 'desktop', 'kb-models-bundle')
const localSrc = join(
  os.homedir(),
  'AppData',
  'Roaming',
  'Fatiao',
  'knowledge',
  'models',
  'embeddinggemma-300m',
  MODEL_FILENAME,
)

// mac/linux CI default source (model is platform-independent). HF_ENDPOINT lets a
// mirror (e.g. hf-mirror.com) substitute when the default endpoint is unreachable.
function hfModelUrl() {
  const hf = process.env.HF_ENDPOINT || 'https://huggingface.co'
  return `${hf}/ggml-org/embeddinggemma-300M-GGUF/resolve/main/${MODEL_FILENAME}`
}

// FATIAO_KB_MODEL_SRC may be a complete URL (ends with .gguf) or a URL prefix to
// which the model filename is appended.
function resolveSrcUrl() {
  const src = process.env.FATIAO_KB_MODEL_SRC
  if (!src) return null
  if (src.endsWith('.gguf')) return src
  return src.replace(/\/$/, '') + '/' + MODEL_FILENAME
}

async function download(url, outPath) {
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`download failed (${res.status}): ${url}`)
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(outPath))
}

function prepareDest() {
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
}

async function main() {
  // 1. Explicit source override (any platform).
  const srcUrl = resolveSrcUrl()
  if (srcUrl) {
    prepareDest()
    const outPath = join(dest, MODEL_FILENAME)
    console.log(`[sync-kb-models] downloading ${srcUrl}`)
    try {
      await download(srcUrl, outPath)
    } catch (err) {
      console.error(`[sync-kb-models] download failed (${err?.message || err})`)
      process.exit(1)
    }
    const mb = (statSync(outPath).size / (1024 * 1024)).toFixed(0)
    console.log(`[sync-kb-models] bundled GGUF (~${mb} MB) -> ${dest}`)
    return
  }

  // 2. Local dev-box model file (win default; preserved).
  if (existsSync(localSrc)) {
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dest, { recursive: true })
    cpSync(localSrc, join(dest, MODEL_FILENAME))
    const mb = (statSync(localSrc).size / (1024 * 1024)).toFixed(0)
    console.log(`[sync-kb-models] bundled GGUF (~${mb} MB) -> ${dest}`)
    return
  }

  // 3. mac/linux CI default — pull from HuggingFace (HF_ENDPOINT-aware).
  if (process.platform !== 'win32') {
    prepareDest()
    const outPath = join(dest, MODEL_FILENAME)
    const url = hfModelUrl()
    console.log(`[sync-kb-models] downloading ${url}`)
    try {
      await download(url, outPath)
    } catch (err) {
      console.error(`[sync-kb-models] download failed (${err?.message || err})`)
      process.exit(1)
    }
    const mb = (statSync(outPath).size / (1024 * 1024)).toFixed(0)
    console.log(`[sync-kb-models] bundled GGUF (~${mb} MB) -> ${dest}`)
    return
  }

  // 4. win fallback (no local file, no override) — installer falls back to online download.
  mkdirSync(dest, { recursive: true })
  console.warn(`[sync-kb-models] model file missing (${localSrc}) — installer will fall back to online download`)
  process.exit(0)
}

await main()
