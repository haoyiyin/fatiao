/**
 * Bundle the KB embedding model (embeddinggemma-300M-Q8_0.gguf) into the installer.
 *
 * Copies the single GGUF file from the dev machine's dataRoot into
 * apps/desktop/kb-models-bundle/, which electron-builder ships as extraResources
 * → resources/kb-models.
 *
 * If the source model file is missing (fresh dev box / not downloaded yet),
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
  'embeddinggemma-300M-Q8_0.gguf',
)
const dest = join(root, 'apps', 'desktop', 'kb-models-bundle')

if (!existsSync(src)) {
  console.warn(`[sync-kb-models] model file missing (${src}) — installer will fall back to online download`)
  process.exit(0)
}

rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
cpSync(src, join(dest, 'embeddinggemma-300M-Q8_0.gguf'))

const mb = (statSync(src).size / (1024 * 1024)).toFixed(0)
console.log(`[sync-kb-models] bundled GGUF (~${mb} MB) -> ${dest}`)
