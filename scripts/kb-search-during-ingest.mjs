#!/usr/bin/env node
/**
 * Real-machine smoke: seed a small file, start a larger ingest, search while
 * the job is still queued/running. Expect search 200 with hits, not timeout.
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync, mkdtempSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const BASE = 'http://127.0.0.1:18899'
const TOKEN = 't1'
const FIXTURES = 'C:/Users/example/AppData/Local/Temp/kb-fixtures'
const KB = 'smoke-search-' + Date.now().toString(36)

function curl(args, timeoutMs = 60_000) {
  return spawnSync('curl.exe', ['-sS', '--max-time', '0', ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
}

function parse(r) {
  const body = (r.stdout || '').trim()
  try { return JSON.parse(body) } catch { return { raw: body, error: r.error && String(r.error) } }
}

function fail(msg, extra) {
  console.error('FAIL', msg, extra ?? '')
  process.exit(1)
}

const health = parse(curl([`${BASE}/health`], 10_000))
if (!health.models_ready) fail('sidecar not ready', health)

const seed = join(FIXTURES, 'plain.txt')
if (!existsSync(seed)) fail('missing fixture', seed)

const ingest1 = parse(curl([
  '-H', `X-Fatiao-Token: ${TOKEN}`,
  '-F', `kb_id=${KB}`,
  '-F', `file=@${seed};filename=plain.txt;type=text/plain`,
  `${BASE}/ingest`,
], 30_000))
if (!ingest1.ok || !ingest1.job_id) fail('seed ingest enqueue', ingest1)

const t0 = Date.now()
let seedDone = false
while (Date.now() - t0 < 8 * 60_000) {
  const job = parse(curl(['-H', `X-Fatiao-Token: ${TOKEN}`, `${BASE}/job/${ingest1.job_id}`], 15_000))
  if (job.status === 'done') { seedDone = true; break }
  if (job.status === 'failed') fail('seed job failed', job)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
}
if (!seedDone) fail('seed job timeout')

const searchBefore = parse(curl([
  '-H', `X-Fatiao-Token: ${TOKEN}`,
  '-H', 'Content-Type: application/json',
  '-d', JSON.stringify({ kb_ids: [KB], query: 'hello', limit: 3 }),
  `${BASE}/search`,
], 30_000))
if (!searchBefore.ok || !Array.isArray(searchBefore.chunks) || searchBefore.chunks.length === 0) {
  fail('search before second ingest', searchBefore)
}

const big = join(FIXTURES, 'size_1mb.md')
const bigName = existsSync(big) ? big : join(FIXTURES, 'note.md')
const ingest2 = parse(curl([
  '-H', `X-Fatiao-Token: ${TOKEN}`,
  '-F', `kb_id=${KB}`,
  '-F', `file=@${bigName};filename=second.md;type=text/markdown`,
  `${BASE}/ingest`,
], 30_000))
if (!ingest2.ok || ingest2.status !== 'queued' || !ingest2.job_id) fail('second ingest enqueue', ingest2)
console.log('queued second job', ingest2.job_id, 'chunks', ingest2.chunks)

const mid = parse(curl(['-H', `X-Fatiao-Token: ${TOKEN}`, `${BASE}/job/${ingest2.job_id}`], 15_000))
console.log('job mid status', mid.status)

const searchDuringT0 = Date.now()
const searchDuring = parse(curl([
  '-H', `X-Fatiao-Token: ${TOKEN}`,
  '-H', 'Content-Type: application/json',
  '-d', JSON.stringify({ kb_ids: [KB], query: 'hello', limit: 3 }),
  `${BASE}/search`,
], 30_000))
const searchMs = Date.now() - searchDuringT0
console.log('search-during-ingest', searchMs, 'ms', searchDuring.ok, 'hits', (searchDuring.chunks || []).length)

if (!searchDuring.ok) fail('search during ingest failed', searchDuring)
if (!Array.isArray(searchDuring.chunks) || searchDuring.chunks.length === 0) fail('search during ingest empty', searchDuring)
if (searchMs > 20000) fail('search during ingest too slow', searchMs)

const del = parse(curl([
  '-X', 'POST',
  '-H', `X-Fatiao-Token: ${TOKEN}`,
  '-H', 'Content-Type: application/json',
  '-d', JSON.stringify({ kb_id: KB }),
  `${BASE}/delete_kb`,
], 15_000))
if (!del.ok) fail('cleanup delete_kb', del)

console.log('PASS search-during-ingest')
process.exit(0)
