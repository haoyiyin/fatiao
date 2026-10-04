#!/usr/bin/env node
// kbOnnxArena.probe.mjs — parent-owned acceptance probe for the macOS/Electron
// ONNX-Runtime crash class (BFCArena SIGTRAP). NOT maintained by the implementing
// lanes — the parent agent runs this on the real Mac as the release gate.
//
// It drives the REAL worker (`kb-node/worker/main.mjs`) end to end and asserts the
// whole pipeline survives an actual inference:
//     create -> addFile -> ingest -> poll file status -> ask (Chinese phrase hit)
//
//   node apps/desktop/scripts/kbOnnxArena.probe.mjs \
//        --pack <packDir> --electron <path-to-Electron-binary> [--data <dir>] [--keep]
//
// `--electron` is what makes this the Electron reproducer: pass the shipped
// Fatiao.app binary so the child runs under Electron's Node (the only runtime that
// crashes). Without `--electron` the child falls back to `process.execPath`
// (plain node) — which is exactly the case that does NOT reproduce.
//
// Exit 0 = full pipeline pass. Exit 1 = a check failed (crash / no hit).
// Exit 2 = usage / environment error.

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { tmpdir } from 'node:os'

function arg(flag, dflt) {
  const i = process.argv.indexOf(flag)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt
}
const PACK = arg('--pack')
const ELECTRON = arg('--electron', process.execPath)
const KEEP = process.argv.includes('--keep')
if (!PACK) {
  console.error('usage: kbOnnxArena.probe.mjs --pack <packDir> [--electron <bin>] [--data <dir>] [--keep]')
  process.exit(2)
}

const PHRASE = '梧桐雨巷'
const KEEP_DIR = process.argv.includes('--data') ? arg('--data') : null
const DATA = KEEP_DIR || mkdtempSync(join(tmpdir(), 'kb-arena-'))
mkdirSync(DATA, { recursive: true })
const TXT = join(DATA, 'probe-doc.txt')
writeFileSync(TXT, `发条知识库纯Node探针独有句-${PHRASE}。这是用于验收中文检索命中的文档，包含独特短语${PHRASE}。\n`.repeat(4))

const fails = []
const ok = (m) => console.log('  pass:', m)
const bad = (m) => { fails.push(m); console.error('  FAIL:', m) }

console.log(`[kbOnnxArena] pack=${PACK}`)
console.log(`[kbOnnxArena] electron=${ELECTRON}`)
console.log(`[kbOnnxArena] data=${DATA}`)

const child = spawn(ELECTRON, [join(PACK, 'kb-node', 'worker', 'main.mjs'), '--pack-dir', PACK, '--data-root', DATA], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let exitInfo = null
let buf = ''
const reqs = new Map()
let nextId = 1
let sawEmbedLog = false
let sawDoneProgress = false

child.stdout.setEncoding('utf8')
child.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let m
    try { m = JSON.parse(line) } catch { continue }
    if (m.id !== undefined) { const r = reqs.get(m.id); if (r) { reqs.delete(m.id); r(m) } continue }
    if (m.event === 'log' && /embed: loaded/.test(m.message || '')) sawEmbedLog = true
    if (m.event === 'progress' && m.phase === 'done') sawDoneProgress = true
  }
})
child.stderr.setEncoding('utf8')
child.stderr.on('data', (d) => { const s = String(d); if (s.trim()) console.error('  [child stderr]', s.trim().slice(0, 300)) })
child.on('exit', (code, signal) => { exitInfo = { code, signal } })
const call = (method, params) => new Promise((res, rej) => {
  if (exitInfo) return rej(new Error(`worker already exited ${JSON.stringify(exitInfo)}`))
  const id = nextId++
  reqs.set(id, res)
  const t = setTimeout(() => { reqs.delete(id); rej(new Error(`timeout: ${method}`)) }, 60000)
  const wrap = (v) => { clearTimeout(t); res(v) }
  reqs.set(id, wrap)
  child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let killed = false
const hardStop = setTimeout(() => { killed = true; try { child.kill('SIGKILL') } catch {} }, 180000)

;(async () => {
  const c = await call('create', { name: 'arena-probe' })
  if (!c?.value?.id) bad('create returned a kb id')
  else ok('create kb')
  const kbId = c.value.id
  const name = basename(TXT)
  const add = await call('addFile', { kbId, meta: { id: 'probe-file', name, ext: extname(name).slice(1), size: statSync(TXT).size } })
  if (!add?.value?.id) bad('addFile returned a file id'); else ok('addFile')
  await call('ingest', { kbId, fileId: add.value.id, name, absPath: TXT })
  ok('ingest accepted (job queued)')

  let status = null
  for (let i = 0; i < 45; i++) {
    await sleep(1000)
    if (exitInfo) break
    const f = await call('files', { kbId }).catch(() => null)
    status = f?.value?.[0]?.status
    if (status === 'done') break
    if (status === 'error') break
  }
  if (exitInfo) bad(`worker survived the first inference (exited code=${exitInfo.code} signal=${exitInfo.signal})`)
  else ok('worker survived the first inference')
  if (sawEmbedLog) ok('embedder loaded (model created)'); else bad('embedder loaded log seen')
  if (sawDoneProgress) ok('ingest reached phase=done'); else bad('ingest phase=done observed')
  if (status === 'done') ok('file status = done'); else bad(`file status = done (saw ${status})`)

  if (!exitInfo) {
    const ask = await call('ask', { query: PHRASE, limit: 3 }).catch((e) => ({ error: String(e) }))
    const hit = ask?.value?.ok && Array.isArray(ask.value.items) && ask.value.items.length > 0
    if (hit) ok(`ask hit the Chinese phrase (score=${ask.value.items[0].score?.toFixed?.(3)})`)
    else bad(`ask hit (got ${JSON.stringify(ask?.value ?? ask?.error).slice(0, 200)})`)
  }

  clearTimeout(hardStop)
  try { child.kill('SIGKILL') } catch {}
  if (!KEEP_DIR && !KEEP) { try { rmSync(DATA, { recursive: true, force: true }) } catch {} }
  const n = fails.length
  console.log(`[kbOnnxArena] ${n === 0 ? 'PASS' : `FAIL (${n})`}${killed ? ' (hard-stop hit)' : ''}`)
  process.exit(n === 0 ? 0 : 1)
})().catch((e) => {
  clearTimeout(hardStop)
  bad(`probe threw: ${e?.message || e}`)
  if (exitInfo) bad(`worker exit code=${exitInfo.code} signal=${exitInfo.signal}`)
  try { child.kill('SIGKILL') } catch {}
  console.log(`[kbOnnxArena] FAIL (${fails.length + 1})`)
  process.exit(1)
})
