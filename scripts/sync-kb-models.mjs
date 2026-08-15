/**
 * Bundle the KB embedding model (embeddinggemma-300m ONNX q8) into the installer.
 *
 * Copies ONLY the q8 (quantized) graph + tokenizer files from the dev machine's
 * dataRoot into apps/desktop/kb-models-bundle/, which electron-builder ships as
 * extraResources → resources/kb-models.
 *
 * fp32 (onnx/model.onnx + onnx/model.onnx_data) is deliberately excluded.
 * If the source model dir is missing (fresh dev box / model not downloaded yet),
 * the script warns and exits 0 — the installer then falls back to the online
 * download path at first KB use.
 */
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const root = join(fileURLToPath(import.meta.url), '..', '..')
const src = join(
  os.homedir(),
  'AppData',
  'Roaming',
  'Fatiao',
  'knowledge',
  'models',
  'embeddinggemma-300m',
)
const dest = join(root, 'apps', 'desktop', 'kb-models-bundle')

const files = [
  'onnx/model_quantized.onnx',
  'onnx/model_quantized.onnx_data',
  'tokenizer.json',
  'tokenizer.model',
  'tokenizer_config.json',
  'special_tokens_map.json',
  'added_tokens.json',
  'config.json',
]

if (!existsSync(src)) {
  console.warn(`[sync-kb-models] model dir missing (${src}) — installer will fall back to online download`)
  process.exit(0)
}

for (const f of files) {
  const fp = join(src, f)
  if (!existsSync(fp)) {
    console.warn(`[sync-kb-models] missing ${fp} — skipping bundle (fallback: online download)`)
    process.exit(0)
  }
}

rmSync(dest, { recursive: true, force: true })
for (const f of files) {
  const to = join(dest, f)
  mkdirSync(join(to, '..'), { recursive: true })
  cpSync(join(src, f), to)
}

const totalMb = (statSync(join(dest, files[1])).size / (1024 * 1024)).toFixed(0)
console.log(`[sync-kb-models] bundled q8 model (~${totalMb} MB data) -> ${dest}`)
