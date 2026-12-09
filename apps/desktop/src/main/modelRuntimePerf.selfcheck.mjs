import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(here, '../..')
const modelRuntimeOut = join(desktopRoot, 'out/main/modelRuntime.mjs')
const modelAuthSrc = readFileSync(join(here, 'agent/modelAuth.ts'), 'utf8')
const sessionLoaderSrc = readFileSync(join(here, 'agent/piSessionLoader.ts'), 'utf8')
const mainIndexSrc = readFileSync(join(here, 'index.ts'), 'utf8')
const mainViteSrc = readFileSync(join(desktopRoot, 'electron.vite.config.ts'), 'utf8')

// 1. Source wiring
assert(modelAuthSrc.includes("join(__dirname, 'modelRuntime.mjs')"), 'modelAuth.ts must prefer bundled modelRuntime.mjs')
assert(modelAuthSrc.includes("import('@earendil-works/pi-coding-agent')"), 'modelAuth.ts must keep fallback for dev/tsx')
assert(sessionLoaderSrc.includes("join(__dirname, 'modelRuntime.mjs')"), 'piSessionLoader.ts must share bundled modelRuntime.mjs')
assert(mainIndexSrc.includes("once('ready-to-show'"), 'main/index.ts must schedule post-paint boot on ready-to-show')
assert(mainViteSrc.includes("minify: 'esbuild'"), 'electron.vite.config.ts must minify main bundle with esbuild')

// 2. Built artifact functional verification (if built)
if (existsSync(modelRuntimeOut)) {
  const bytes = statSync(modelRuntimeOut).size
  assert(bytes > 500_000 && bytes < 6_000_000, `unexpected modelRuntime.mjs size: ${bytes}`)
  const t0 = performance.now()
  const mod = await import(pathToFileURL(modelRuntimeOut).href)
  const loadMs = Math.round(performance.now() - t0)
  assert.equal(typeof mod.ModelRuntime?.create, 'function', 'modelRuntime.mjs missing ModelRuntime.create')
  assert.equal(typeof mod.SessionManager?.create, 'function', 'modelRuntime.mjs missing SessionManager')
  assert.equal(typeof mod.buildContextEntries, 'function', 'modelRuntime.mjs missing buildContextEntries')
  assert.equal(typeof mod.sessionEntryToContextMessages, 'function', 'modelRuntime.mjs missing sessionEntryToContextMessages')
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-mr-sc-'))
  try {
    const rt = await mod.ModelRuntime.create({
      authPath: join(dr, 'auth.json'),
      modelsPath: join(dr, 'models.json'),
      allowModelNetwork: false,
    })
    const models = rt.getModels()
    assert(models.length > 100, `expected >100 builtin models, got ${models.length}`)
    console.log(`PASS modelRuntimePerf.selfcheck.mjs (modelRuntime.mjs ${(bytes / 1024).toFixed(1)} kB loaded in ${loadMs}ms, ${models.length} models + SessionManager)`)
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
} else {
  console.log('PASS modelRuntimePerf.selfcheck.mjs (source checks passed; build not present)')
}
