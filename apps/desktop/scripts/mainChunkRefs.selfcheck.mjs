#!/usr/bin/env node
/**
 * mainChunkRefs.selfcheck — locks the packaged main-process chunk-reference invariant.
 *
 * WHY (Windows packaged boot failure, 2026-11-21):
 *   A packaged Windows build died before the UI with
 *     Error: Cannot find module '/chunks/pluginsStore-B5I0CF…'
 *     Require stack: …\resources\app.asar\out\main\index.js
 *   Rollup can never emit that shape: `getImportPath()` (rollup/dist/shared/parseAst.js)
 *   returns either `../…` or `./…` and nothing else, so a specifier that starts with a
 *   single `/` was re-rooted *after* the bundler by something joining/translating the
 *   chunk path. The repo-side precondition was the nested main chunk layout
 *   (`chunkFileNames: 'chunks/[name]-[hash].js'`), which put an extra directory segment
 *   in every main runtime reference and made `__dirname` differ between the entry
 *   (out/main) and the chunks (out/main/chunks).
 *
 * WHAT THIS LOCKS (all checks run on real files, no fake package):
 *   1. CONFIG   — electron.vite.config.ts keeps main `chunkFileNames` FLAT (no `/`), so
 *                 chunks are emitted beside the entries and every reference is `./<file>`.
 *   2. ARTIFACT — every string-literal `require(…)`/`import(…)` in the emitted main
 *                 runtime (`out/main/**\/*.js`, entry, E2E entries, chunks, agentWorker)
 *                 must be one of: a builtin/external package name, a `node:`/`data:`/`file:`
 *                 URL, or a RELATIVE path that resolves to an existing emitted file.
 *                 Root-absolute (`/chunks/…`), drive-absolute (`C:\…`), UNC, `file://…` and
 *                 un-anchored (`chunks/…`) path specifiers FAIL — that is exactly the
 *                 reported crash. A dangling relative specifier also FAILS — that is the
 *                 sibling failure (packaged app missing a chunk generation).
 *   3. PACKED   — the electron-builder config still ships `out/**\/*` and still asarUnpacks
 *                 `**\/out/main/**`, so the audited files are the ones the packaged app runs.
 *   4. CONTROL  — the auditor is proven non-vacuous on every run: fixture cases cover the
 *                 good form and 4 bad forms, and (when a real artifact exists) the real
 *                 entry is mutated `./x.js` → `/chunks/x.js` and must be REJECTED.
 *
 * Run:
 *   node apps/desktop/scripts/mainChunkRefs.selfcheck.mjs                 # config + fixtures (+ artifact if built)
 *   node apps/desktop/scripts/mainChunkRefs.selfcheck.mjs --dir <mainDir> # audit an extracted packaged main dir, e.g.
 *                                                                          #   <pkg>/resources/app.asar.unpacked/out/main
 * (auto-discovered by scripts/run-selfchecks.mjs — any *.selfcheck.mjs in this dir runs)
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url)) // apps/desktop/scripts
const DESKTOP = resolve(HERE, '..') // apps/desktop
const MAIN_OUT = join(DESKTOP, 'out', 'main')
const VITE_CFG = join(DESKTOP, 'electron.vite.config.ts')
const BUILDER_YML = join(DESKTOP, 'electron-builder.yml')

let failed = 0
function check(cond, label, detail) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
    if (detail) console.error(`      ${detail}`)
  }
}

// ── specifier extraction ───────────────────────────────────────────────────────
// Only string-literal `require('x')` / `import('x')` IN CODE CONTEXT. A tiny lexer
// (not a regex) because bundled vendor code carries JSDoc type references such as
// `@param {import('../../types/dispatcher').X}` that are not runtime loads at all.
// Variable specifiers (`import(id)`, `import(pathToFileURL(p).href)`) are runtime-loaded
// externals and can never reference a bundled chunk, so they are out of scope.
function literalRefs(code) {
  const out = []
  const n = code.length
  const isIdChar = (c) => /[A-Za-z0-9_$]/.test(c)
  let i = 0
  while (i < n) {
    const c = code[i]
    // comments
    if (c === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i++
      continue
    }
    if (c === '/' && code[i + 1] === '*') {
      i += 2
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++
      i += 2
      continue
    }
    // strings / templates
    if (c === '"' || c === "'" || c === '`') {
      const quote = c
      i++
      while (i < n) {
        if (code[i] === '\\') i += 2
        else if (code[i] === quote) {
          i++
          break
        } else i++
      }
      continue
    }
    // identifiers of interest
    if ((c === 'r' || c === 'i') && !isIdChar(code[i - 1] ?? '')) {
      const word = c === 'r' ? 'require' : 'import'
      if (code.startsWith(word, i) && !isIdChar(code[i + word.length] ?? '')) {
        let j = i + word.length
        while (j < n && /\s/.test(code[j])) j++
        if (word === 'import' && code[j] === '.') {
          i = j // import.meta…
          continue
        }
        if (code[j] === '(') {
          j++
          while (j < n && /\s/.test(code[j])) j++
          const q = code[j]
          if (q === '"' || q === "'") {
            let k = j + 1
            let spec = ''
            while (k < n && code[k] !== q) {
              if (code[k] === '\\') {
                const esc = code[k + 1] ?? ''
                // keep path-bearing escapes (\\ ' " `) decoded; leave the rest verbatim
                spec += "\\'\"`".includes(esc) ? esc : `\\${esc}`
                k += 2
              } else spec += code[k++]
            }
            const line = code.slice(0, i).split('\n').length
            out.push({ spec, line })
            i = k + 1
            continue
          }
        }
      }
    }
    i++
  }
  return out
}

const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto',
  'dgram', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector',
  'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'trace_events',
  'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib', 'electron'
])

/** Classify one specifier. Returns { kind, reason } — kind 'bad' means FAIL. */
function classify(spec) {
  if (spec.startsWith('./') || spec.startsWith('../')) return { kind: 'relative' }
  if (spec.startsWith('node:')) return { kind: 'builtin' }
  if (spec.startsWith('data:')) return { kind: 'builtin' }
  // Anything else that still looks like a path is a bug: a bundled chunk/entry reference
  // must be anchored to the importing file. These are the exact shapes seen in the wild.
  if (spec.startsWith('/') || spec.startsWith('\\')) {
    return { kind: 'bad', reason: `root-absolute specifier '${spec}' (filesystem-root resolution)` }
  }
  if (/^[A-Za-z]:[\\/]/.test(spec)) {
    return { kind: 'bad', reason: `drive-absolute specifier '${spec}'` }
  }
  if (spec.startsWith('\\\\')) return { kind: 'bad', reason: `UNC specifier '${spec}'` }
  if (spec.startsWith('file:')) return { kind: 'bad', reason: `file URL specifier '${spec}'` }
  if (spec.startsWith('chunks/') || spec.startsWith('chunks\\')) {
    return { kind: 'bad', reason: `un-anchored path specifier '${spec}' (missing ./)` }
  }
  const bare = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
  if (NODE_BUILTINS.has(bare)) return { kind: 'builtin' }
  return { kind: 'external' }
}

function listJs(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) listJs(p, out)
    else if (e.isFile() && e.name.endsWith('.js')) out.push(p)
  }
  return out
}

/**
 * Audit one emitted main-process output directory.
 * @returns {{ files:number, refs:number, relativeRefs:number, nestedRefs:number, problems:string[] }}
 */
function auditMainDir(dir) {
  const problems = []
  let files = 0
  let refs = 0
  let relativeRefs = 0
  let nestedRefs = 0
  for (const file of listJs(dir)) {
    files++
    let code
    try {
      code = readFileSync(file, 'utf8')
    } catch (err) {
      problems.push(`${relative(dir, file)}: unreadable (${err && err.message})`)
      continue
    }
    for (const { spec, line } of literalRefs(code)) {
      refs++
      const verdict = classify(spec)
      if (verdict.kind === 'bad') {
        problems.push(`${relative(dir, file)}:${line}: ${verdict.reason}`)
        continue
      }
      if (verdict.kind !== 'relative') continue
      relativeRefs++
      if (/(^|\/)chunks\//.test(spec)) nestedRefs++
      const target = resolve(dirname(file), spec)
      if (!existsSync(target)) {
        problems.push(
          `${relative(dir, file)}:${line}: dangling relative reference '${spec}' (no ${relative(dir, target)})`
        )
      }
    }
  }
  return { files, refs, relativeRefs, nestedRefs, problems }
}

// ── 1. CONFIG invariant (deterministic, no build needed) ──────────────────────
{
  const cfg = readFileSync(VITE_CFG, 'utf8')
  const m = /chunkFileNames\s*:\s*(['"])([^'"]*)\1/.exec(cfg)
  check(!!m, 'electron.vite.config.ts declares main chunkFileNames')
  if (m) {
    const template = m[2]
    check(
      !template.includes('/') && !template.includes('\\'),
      `main chunkFileNames is FLAT (got '${template}')`,
      'a nested chunk directory re-introduces the packaged /chunks/ re-rooting failure'
    )
    check(template.includes('[hash]'), `main chunkFileNames keeps a [hash] (got '${template}')`)
  }
  const entry = /entryFileNames\s*:\s*(['"])([^'"]*)\1/.exec(cfg)
  check(!!entry && entry[2] === '[name].js', "main entryFileNames stays '[name].js' (package.json main: ./out/main/index.js)")
}

// ── 2. PACKED layout invariant: the audited files are the packaged ones ───────
{
  const yml = readFileSync(BUILDER_YML, 'utf8').replace(/\r\n/g, '\n')
  check(/^\s*-\s*out\/\*\*\/\*\s*$/m.test(yml), "electron-builder files ships out/**/* (chunks included)")
  check(/"\*\*\/out\/main\/\*\*"/.test(yml), 'electron-builder asarUnpack keeps **/out/main/** unpacked')
}

// ── 3. Auditor control on fixtures (always runs — proves the gate is real) ────
{
  const fx = mkdtempSync(join(tmpdir(), 'fatiao-mainchunkrefs-'))
  const write = (rel, body) => {
    const p = join(fx, rel)
    writeFileSync(p, body)
    return p
  }
  write('chunk-abcdefgh.js', 'module.exports = 1\n')
  write('index.js', 'require("./chunk-abcdefgh.js")\nrequire("electron")\nrequire("node:path")\n')
  const ok = auditMainDir(fx)
  check(ok.problems.length === 0, 'auditor accepts a flat, relative main output', ok.problems.join('; '))
  check(ok.relativeRefs === 1, `auditor counted the sibling chunk reference (${ok.relativeRefs})`)

  const cases = [
    ['/chunks/chunk-abcdefgh.js', 'root-absolute'],
    ['chunks/chunk-abcdefgh.js', 'un-anchored'],
    ['C:\\app\\out\\main\\chunk-abcdefgh.js', 'drive-absolute'],
    ['file:///C:/app/out/main/chunk-abcdefgh.js', 'file URL'],
    ['./chunk-missing.js', 'dangling']
  ]
  for (const [spec, label] of cases) {
    const bad = mkdtempSync(join(tmpdir(), 'fatiao-mainchunkrefs-bad-'))
    writeFileSync(join(bad, 'chunk-abcdefgh.js'), 'module.exports = 1\n')
    writeFileSync(join(bad, 'index.js'), `require(${JSON.stringify(spec)})\n`)
    const res = auditMainDir(bad)
    check(res.problems.length === 1, `auditor REJECTS the ${label} form`, res.problems.join('; '))
    rmSync(bad, { recursive: true, force: true })
  }
  rmSync(fx, { recursive: true, force: true })
}

// ── 4. Real artifact audit (out/main, or --dir) ───────────────────────────────
const argv = process.argv.slice(2)
const dirFlag = argv.indexOf('--dir')
const explicitDir = dirFlag >= 0 ? argv[dirFlag + 1] : null
const targetDir = explicitDir ? resolve(explicitDir) : MAIN_OUT

if (explicitDir && !existsSync(targetDir)) {
  check(false, `--dir exists: ${targetDir}`)
} else if (!existsSync(targetDir)) {
  console.log(
    `SKIP (no artifact): ${targetDir} not built — run "node ../../node_modules/electron-vite/bin/electron-vite.js build" ` +
      'in apps/desktop. The config + packed-layout invariants above already ran.'
  )
} else if (!statSync(targetDir).isDirectory()) {
  check(false, `artifact dir is a directory: ${targetDir}`)
} else {
  const res = auditMainDir(targetDir)
  check(res.files > 0, `artifact has emitted JS (${res.files} files in ${targetDir})`)
  if (res.nestedRefs > 0) {
    console.log(
      `WARN: ${res.nestedRefs} reference(s) still point into a 'chunks/' subdirectory — this artifact ` +
        'predates the flat-chunk layout; rebuild (rm -rf out/main) before packaging.'
    )
  }
  check(
    res.problems.length === 0,
    `artifact ${relative(process.cwd(), targetDir) || targetDir}: ${res.refs} literal refs, ${res.relativeRefs} relative, 0 bad`,
    res.problems.slice(0, 12).join('\n      ')
  )

  // Regression witness for the reported crash shape, on the REAL entry.
  if (!explicitDir) {
    const indexJs = join(targetDir, 'index.js')
    if (existsSync(indexJs) && res.relativeRefs > 0) {
      const src = readFileSync(indexJs, 'utf8')
      const m = /\b(require\s*\(\s*)(['"])(\.\/[^'"]+)\2/.exec(src)
      if (m) {
        const mutant = mkdtempSync(join(tmpdir(), 'fatiao-mainchunkrefs-mut-'))
        writeFileSync(join(mutant, 'index.js'), src.replace(m[0], `${m[1]}'/chunks/${m[3].slice(2)}'`))
        const mut = auditMainDir(mutant)
        check(
          mut.problems.some((p) => p.includes('root-absolute')),
          'MUTATION CONTROL: rewriting a real sibling chunk ref to /chunks/… is rejected'
        )
        rmSync(mutant, { recursive: true, force: true })
      }
    }
  }
}

console.log(failed === 0 ? '\nmainChunkRefs.selfcheck: OK' : `\nmainChunkRefs.selfcheck: ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)