#!/usr/bin/env node
/**
 * Fatiao KB upload E2E test.
 *
 * Drives the Python sidecar (FastAPI + uvicorn on 127.0.0.1:18899) directly
 * via curl.exe. Uses curl.exe instead of Node fetch because the Electron
 * main-process undici fetch resets connections on large multipart bodies.
 *
 * Cases run SERIALLY (embedding is CPU-bound, ~2s/chunk). Results are appended
 * to a JSONL report so a long run can be polled without holding one shell.
 *
 * Usage:
 *   node kb-upload-e2e.mjs <report.jsonl> <runlog.log>
 *   # run detached:
 *   node kb-upload-e2e.mjs report.jsonl run.log > run.stdout 2>&1 &
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, statSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'

const BASE = 'http://127.0.0.1:18899'
const TOKEN = 't1'
const FIXTURES = 'C:/Users/example/AppData/Local/Temp/kb-fixtures'

const REPORT = process.argv[2] || 'C:/Users/example/fatiao/scripts/kb-upload-e2e.report.jsonl'
const RUNLOG = process.argv[3] || 'C:/Users/example/fatiao/scripts/kb-upload-e2e.run.log'

const LONG_TIMEOUT_MS = 40 * 60 * 1000 // 40 min per ingest (4.9MB ~ 15 min)
const SHORT_TIMEOUT_MS = 2 * 60 * 1000

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  console.log(line)
  appendFileSync(RUNLOG, line + '\n')
}

function record(entry) {
  appendFileSync(REPORT, JSON.stringify(entry) + '\n')
}

function sanitize(name) {
  return name.replace(/[^A-Za-z0-9_-]/g, '_')
}

function curl(args, timeoutMs = LONG_TIMEOUT_MS) {
  const r = spawnSync('curl.exe', ['-sS', '--max-time', '0', ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  return r
}

/** Ingest one file, return a result entry. */
function ingestCase(fileName, mime) {
  const abs = join(FIXTURES, fileName)
  const kbId = 'test-' + sanitize(basename(fileName).replace(/\.[^.]+$/, ''))
  const size = existsSync(abs) ? statSync(abs).size : -1
  const t0 = Date.now()
  const r = curl([
    '-H', `X-Fatiao-Token: ${TOKEN}`,
    '-F', `kb_id=${kbId}`,
    '-F', `file=@${abs};filename=${fileName};type=${mime}`,
    `${BASE}/ingest`,
  ])
  const body = (r.stdout || '').trim()
  const entry = {
    case: 'ingest',
    file: fileName,
    size,
    kb_id: kbId,
    exit_code: r.status,
    http_status: null,
    body,
    error: r.error ? String(r.error.message || r.error) : null,
  }

  let parsed = null
  try { parsed = JSON.parse(body) } catch { /* not json */ }

  if (r.error) {
    entry.result = 'FAIL'
    entry.chunks = null
    entry.code = null
    entry.why = `curl/spawn error: ${entry.error}`
  } else if (parsed && parsed.ok === true && parsed.status === 'queued' && parsed.job_id) {
    let job = null
    let jobError = null
    while (Date.now() - t0 < LONG_TIMEOUT_MS) {
      const remaining = LONG_TIMEOUT_MS - (Date.now() - t0)
      const jr = curl(['-H', `X-Fatiao-Token: ${TOKEN}`, `${BASE}/job/${parsed.job_id}`], remaining)
      const jbody = (jr.stdout || '').trim()
      let jparsed = null
      try { jparsed = JSON.parse(jbody) } catch { jparsed = null }
      if (jr.error) {
        jobError = `job poll curl/spawn error: ${String(jr.error.message || jr.error)}`
        break
      }
      if (!jparsed) {
        jobError = `job poll non-JSON: ${jbody}`
        break
      }
      if (jparsed.job_id !== parsed.job_id || !jparsed.status) {
        jobError = `job poll missing job/status: ${jbody}`
        break
      }
      if (jparsed.status === 'done') {
        job = jparsed
        break
      }
      if (jparsed.status === 'failed') {
        jobError = `job failed: ${jparsed.error ?? jparsed.code ?? jbody}`
        break
      }
      const waitMs = 2000
      const left = LONG_TIMEOUT_MS - (Date.now() - t0)
      if (left <= waitMs) break
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs)
    }
    if (job && job.status === 'done' && typeof job.chunks === 'number') {
      entry.result = 'PASS'
      entry.chunks = job.chunks
      entry.code = null
      entry.why = null
    } else {
      entry.result = 'FAIL'
      entry.chunks = typeof job?.chunks === 'number' ? job.chunks : null
      entry.code = job?.code ?? parsed?.code ?? null
      entry.why = jobError ?? (job && job.status === 'done' ? 'job chunks missing/not a number' : `job not done in ${LONG_TIMEOUT_MS}ms`)
    }
  } else if (parsed && parsed.ok === true && (parsed.status === 'done' || !parsed.status)) {
    entry.result = 'PASS'
    entry.chunks = parsed.chunks ?? null
    entry.code = null
    entry.why = null
  } else {
    entry.result = 'FAIL'
    entry.chunks = null
    entry.code = parsed?.code ?? null
    entry.why = parsed?.error ?? body
  }
  entry.elapsed_s = Number(((Date.now() - t0) / 1000).toFixed(1))
  record(entry)
  log(`${entry.result} ${fileName} (${entry.chunks ?? '-'} chunks, ${entry.elapsed_s}s)${entry.why ? ' :: ' + entry.why : ''}`)
  return entry
}

/** Boundary cases where we expect a specific HTTP status + error code. */
function boundaryCase(fileName, expectHttp, expectCode, mime) {
  const abs = join(FIXTURES, fileName)
  const size = existsSync(abs) ? statSync(abs).size : -1
  const kbId = 'test-' + sanitize(basename(fileName).replace(/\.[^.]+$/, ''))
  const t0 = Date.now()
  const r = curl([
    '-H', `X-Fatiao-Token: ${TOKEN}`,
    '-F', `kb_id=${kbId}`,
    '-F', `file=@${abs};filename=${fileName};type=${mime}`,
    '-w', '\n%{http_code}',
    `${BASE}/ingest`,
  ], SHORT_TIMEOUT_MS)
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

  // last line is the http status code from -w
  const lines = (r.stdout || '').split('\n')
  const httpStatus = Number(lines[lines.length - 1]?.trim()) || null
  const body = lines.slice(0, -1).join('\n').trim()

  let parsed = null
  try { parsed = JSON.parse(body) } catch { /* not json */ }

  const errMsg = r.error ? String(r.error.message || r.error) : null
  const okHttp = httpStatus === expectHttp
  const okCode = parsed?.code === expectCode
  const pass = okHttp && okCode && !r.error
  const why = pass ? null : (
    errMsg ? `curl/spawn error: ${errMsg}`
    : !okHttp ? `http ${httpStatus} != ${expectHttp}`
    : !okCode ? `code ${parsed?.code} != ${expectCode}`
    : body
  )

  const entry = {
    case: 'boundary',
    file: fileName,
    size,
    kb_id: kbId,
    elapsed_s: Number(elapsed),
    exit_code: r.status,
    http_status: httpStatus,
    expect_http: expectHttp,
    code: parsed?.code ?? null,
    expect_code: expectCode,
    body,
    error: errMsg,
    result: pass ? 'PASS' : 'FAIL',
    why,
  }
  record(entry)
  log(`${entry.result} ${fileName} (http ${httpStatus}, code ${entry.code}, ${elapsed}s)${entry.why ? ' :: ' + entry.why : ''}`)
  return entry
}

function searchCase(kbId, query) {
  // Write the JSON body to a UTF-8 temp file and use --data-binary @file.
  // curl.exe on Windows mangles non-ASCII inline --data (ANSI codepage), which
  // makes FastAPI reject the body as unparseable. A UTF-8 file body is reliable.
  const tmpDir = mkdtempSync('C:/Users/example/AppData/Local/Temp/kb-search-')
  const bodyPath = join(tmpDir, 'body.json')
  writeFileSync(bodyPath, JSON.stringify({ kb_ids: [kbId], query, limit: 3 }), 'utf-8')
  const t0 = Date.now()
  const r = curl([
    '-X', 'POST',
    '-H', `X-Fatiao-Token: ${TOKEN}`,
    '-H', 'Content-Type: application/json',
    '--data-binary', `@${bodyPath}`,
    `${BASE}/search`,
  ], SHORT_TIMEOUT_MS)
  try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
  const body = (r.stdout || '').trim()
  let parsed = null
  try { parsed = JSON.parse(body) } catch { /* not json */ }

  const top1 = parsed?.ok ? (parsed.chunks?.[0]?.text ?? null) : null
  const errMsg = r.error ? String(r.error.message || r.error) : null
  const why = parsed?.ok === true ? null : (errMsg ? `curl/spawn error: ${errMsg}` : (parsed?.error ?? body))
  const entry = {
    case: 'search',
    kb_id: kbId,
    query,
    elapsed_s: Number(elapsed),
    exit_code: r.status,
    body,
    error: errMsg,
    result: parsed?.ok === true ? 'PASS' : 'FAIL',
    top1,
    why,
  }
  record(entry)
  log(`${entry.result} search "${query}" in ${kbId} (${elapsed}s) top1=${top1 ? JSON.stringify(top1.slice(0, 60)) : 'NONE'}`)
  return entry
}

// ---------------------------------------------------------------------------
// Case list (ordered, serial)
// ---------------------------------------------------------------------------
const FORMAT_CASES = [
  ['plain.txt', 'text/plain'],
  ['note.md', 'text/markdown'],
  ['data.csv', 'text/csv'],
  ['doc.json', 'application/json'],
  ['doc.yaml', 'application/yaml'],
  ['page.html', 'text/html'],
  ['nb.ipynb', 'application/json'],
]

const SIZE_CASES = [
  ['size_0.05mb.txt', 'text/plain'],
  ['size_0.5mb.txt', 'text/plain'],
  ['size_1mb.txt', 'text/plain'],
  ['size_3mb.txt', 'text/plain'],
  ['size_4.9mb.txt', 'text/plain'],
]

const BOUNDARY_CASES = [
  ['empty.txt', 422, 'E_KB_PARSE_FAILED', 'text/plain'],
  ['bad.xyz', 400, 'E_KB_UNSUPPORTED_FORMAT', 'application/octet-stream'],
]

function main() {
  writeFileSync(RUNLOG, '') // fresh run log
  if (existsSync(REPORT)) writeFileSync(REPORT, '') // fresh report
  log(`E2E start. report=${REPORT}`)

  // quick preflight
  const h = curl(['--max-time', '10', `${BASE}/health`], SHORT_TIMEOUT_MS)
  log(`health: ${h.stdout?.trim() || h.error}`)
  if (!/models_ready":true/.test(h.stdout || '')) {
    log('ABORT: sidecar not healthy')
    return
  }

  let pass = 0
  let fail = 0

  for (const [f, mime] of FORMAT_CASES) {
    const e = ingestCase(f, mime)
    e.result === 'PASS' ? pass++ : fail++
  }
  for (const [f, mime] of SIZE_CASES) {
    const e = ingestCase(f, mime)
    e.result === 'PASS' ? pass++ : fail++
  }

  // Search correctness: query a large-file KB.
  const searchKb = 'test-size_1mb'
  const s = searchCase(searchKb, '知识库')
  s.result === 'PASS' ? pass++ : fail++

  for (const [f, http, code, mime] of BOUNDARY_CASES) {
    const e = boundaryCase(f, http, code, mime)
    e.result === 'PASS' ? pass++ : fail++
  }

  log(`E2E done. PASS=${pass} FAIL=${fail}`)
}

main()
