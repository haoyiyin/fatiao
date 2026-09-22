#!/usr/bin/env node
// decisions/modelManifest.selfcheck.mjs — the local model files must match the
// manifest the pack downloads against.
//
// Offline (default): every manifest entry exists locally with the recorded size and
// sha256 — so a download would verify clean and a truncated local copy is caught.
// --network: HEAD each resolve URL (no body) and compare Content-Length, which
// proves the URLs and sizes still line up for a fresh install.
//
// Usage:
//   node apps/desktop/resources/plugins/decisions/modelManifest.selfcheck.mjs [--network] [--dir <model dir>]

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const NETWORK = argv.includes('--network')
const dirIdx = argv.indexOf('--dir')

function defaultDir() {
  if (process.env.FATIAO_DATA_ROOT) return join(process.env.FATIAO_DATA_ROOT, 'agent', 'plugins', 'decisions', 'models', 'laya-multilingual-fp16')
  const base =
    process.platform === 'win32'
      ? join(process.env.APPDATA || homedir(), 'Fatiao')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support', 'Fatiao')
        : join(homedir(), '.config', 'Fatiao')
  return join(base, 'agent', 'plugins', 'decisions', 'models', 'laya-multilingual-fp16')
}

const MODEL_DIR = dirIdx >= 0 ? argv[dirIdx + 1] : defaultDir()
const manifest = JSON.parse((await import('node:fs')).readFileSync(join(HERE, 'model_files.json'), 'utf-8'))
const entries = Object.entries(manifest.files || {})

let passed = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function sha256(file) {
  const h = createHash('sha256')
  await new Promise((res, rej) => createReadStream(file).on('data', (c) => h.update(c)).on('end', res).on('error', rej))
  return h.digest('hex')
}

console.log(`model dir: ${MODEL_DIR}`)
console.log(`repo:      ${manifest.repo}`)
console.log(`entries:   ${entries.length}`)

const missing = entries.filter(([rel]) => !existsSync(join(MODEL_DIR, rel))).map(([rel]) => rel)
if (missing.length === entries.length) {
  console.log('  note: no local model files — this pack would fetch them on first use')
} else {
  check('no partially-present model (all or none)', missing.length === 0, missing.length ? `missing: ${missing.join(', ')}` : 'complete')
}

for (const [rel, meta] of entries) {
  const file = join(MODEL_DIR, rel)
  if (!existsSync(file)) continue
  const size = statSync(file).size
  check(`${rel} size`, size === meta.size, `${size} vs manifest ${meta.size}`)
  if (size === meta.size && size <= 5_000_000) {
    // small files are cheap to hash every run; the 647MB model is verified on download
    check(`${rel} sha256`, (await sha256(file)).toLowerCase() === String(meta.sha256).toLowerCase(), 'matches manifest')
  }
}

if (NETWORK) {
  console.log('\n-- HEAD checks against the hub (no bodies downloaded) --')
  for (const [rel, meta] of entries) {
    const url = `${String(process.env.FATIAO_DECISIONS_ENDPOINT || 'https://huggingface.co').replace(/\/+$/, '')}/${manifest.repo}/resolve/main/${rel}`
    try {
      const res = await fetch(url, { method: 'HEAD', redirect: 'follow' })
      const len = Number(res.headers.get('content-length') || 0)
      check(`${rel} reachable`, res.ok, `HTTP ${res.status}`)
      if (res.ok && len) check(`${rel} remote size`, len === meta.size, `${len} vs manifest ${meta.size}`)
    } catch (e) {
      check(`${rel} reachable`, false, String(e?.message ?? e))
    }
  }
} else {
  console.log('\n(offline: pass --network to also HEAD the resolve URLs)')
}

{
  const backend = (await import('node:fs')).readFileSync(join(HERE, 'backend.js'), 'utf8')
  check('win32 bundled runtime is always x64', backend.includes("'x86_64-pc-windows-msvc'") && !backend.includes("'aarch64-pc-windows-msvc'"))
}

console.log(`\nmodelManifest selfcheck: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  - ${f}`)
process.exit(failures.length ? 1 : 0)
