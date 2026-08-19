#!/usr/bin/env node
// Phase 0 de-risk probe for the pi rpc-entry migration.
// Spawns @earendil-works/pi-coding-agent in --mode rpc as a child process,
// speaks the JSONL protocol over stdin/stdout, and reports what actually
// happens — no assumptions about a ready/negotiate handshake.
//
// Usage: node rpcProbe.mjs [piEntryPath]
// Exit code 0 = probe ran to completion (even if pi misbehaved; see summary).

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const READY_TIMEOUT_MS = 5000
const STATE_TIMEOUT_MS = 20000 // startup (migrations, extension scan) can take ~18s
const NEGOTIATE_TIMEOUT_MS = 3000
const OVERALL_TIMEOUT_MS = 45000

// ── entry resolution ────────────────────────────────────────────────────────
// ponytail: default path guesses cover the local layout (worktree + sibling
// main checkout). Pass an explicit path when the layout changes.
const here = dirname(fileURLToPath(import.meta.url))
const worktreeRoot = resolve(here, '../../../../../../..') // .../rpc/__probe__ -> worktree root (7 up)
const candidates = [
  process.env.PI_RPC_ENTRY,
  join(worktreeRoot, 'node_modules/@earendil-works/pi-coding-agent/dist/rpc-entry.js'),
  join(worktreeRoot, 'apps/desktop/node_modules/@earendil-works/pi-coding-agent/dist/rpc-entry.js'),
  join(dirname(worktreeRoot), 'fatiao/node_modules/@earendil-works/pi-coding-agent/dist/rpc-entry.js'),
].filter(Boolean)

const entry = existsSync(process.argv[2] ?? '') ? process.argv[2] : candidates.find((p) => existsSync(p))
const piArgs = ['--mode', 'rpc', ...(existsSync(process.argv[2] ?? '') ? process.argv.slice(3) : process.argv.slice(2))]
if (!entry || !existsSync(entry)) {
  console.error(`[RPC-PROBE] rpc-entry not found. Tried:\n  ${candidates.join('\n  ')}`)
  process.exit(2)
}

// ── JSONL framing: LF-only, mirror pi's own attachJsonlLineReader ──────────
function makeLineReader(onLine) {
  let buffer = ''
  return (chunk) => {
    buffer += chunk.toString('utf8')
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      buffer = buffer.slice(nl + 1)
      onLine(line)
    }
  }
}

const frames = []
let firstFrameAt = null
let exitInfo = null
let stderrTail = ''
let finished = false
let summaryPrinted = false

const child = spawn(process.execPath, [entry, ...piArgs], {
  cwd: worktreeRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env },
})

const onLine = makeLineReader((line) => {
  if (!line.trim()) return
  const now = Date.now()
  if (firstFrameAt === null) firstFrameAt = now - startMs
  let parsed
  try { parsed = JSON.parse(line) } catch { parsed = { _unparsed: line.slice(0, 200) } }
  frames.push(parsed)
  console.log(`[frame@+${firstFrameAt ?? now - startMs}ms] ${JSON.stringify(parsed).slice(0, 400)}`)
})

const startMs = Date.now()
child.stdout.on('data', onLine)
child.stderr.on('data', (d) => {
  stderrTail = (stderrTail + d.toString()).slice(-2000)
  process.stderr.write(`[stderr] ${d}`)
})
child.on('error', (e) => {
  console.error(`[RPC-PROBE] spawn error: ${e.message}`)
  finish('spawn_error')
})
child.on('exit', (code, signal) => {
  exitInfo = { code, signal }
  console.log(`[RPC-PROBE] child exited code=${code} signal=${signal ?? 'none'}`)
  finish('exited')
})

function finish(reason) {
  if (finished) return
  finished = true
  printSummary(reason)
  clearTimeout(overallTimer)
}

const overallTimer = setTimeout(() => {
  console.error(`[RPC-PROBE] overall timeout ${OVERALL_TIMEOUT_MS}ms, killing child`)
  child.kill('SIGKILL')
  finish('overall_timeout')
}, OVERALL_TIMEOUT_MS)

function send(obj) {
  if (child.exitCode !== null || child.killed) return false
  child.stdin.write(`${JSON.stringify(obj)}\n`)
  return true
}

function waitForFrame(predicate, timeoutMs, _label) {
  return new Promise((resolvePromise) => {
    const start = Date.now()
    const timer = setInterval(() => {
      const hit = predicate()
      if (hit) { clearInterval(timer); resolvePromise(hit); return }
      if (Date.now() - start > timeoutMs || finished) {
        clearInterval(timer)
        resolvePromise(undefined)
      }
    }, 25)
  })
}

// ── probe sequence ──────────────────────────────────────────────────────────
let phase1, stateRes, negRes, stateLatencyMs
const phase1Wait = await waitForFrame(
  () => frames.find((f) => f.type === 'ready'),
  READY_TIMEOUT_MS, 'ready',
)
phase1 = phase1Wait
console.log(`[RPC-PROBE] ready frame: ${phase1 ? JSON.stringify(phase1) : 'ABSENT'} (${frames.length} frame(s) total in 5s)`)

// Whatever the handshake, ask for state — the real liveness check in pi 0.80.x.
// Sent immediately after the ready window; the line sits in the stdin buffer
// until pi attaches its JSONL reader, so response time = startup latency.
const stateSent = send({ type: 'get_state', id: 'probe-state' })
console.log(`[RPC-PROBE] get_state sent: ${stateSent}`)
stateRes = await waitForFrame(
  () => frames.find((f) => f.id === 'probe-state' && f.type === 'response'),
  STATE_TIMEOUT_MS, 'get_state response',
)
stateLatencyMs = stateRes && firstFrameAt !== null ? firstFrameAt : null

// Negotiate probe: version 999 must not be accepted. If the process supports
// negotiation it answers negotiated/error; if not, it answers "Unknown command".
const negSent = send({ type: 'negotiate_protocol', id: 'probe-neg', version: 999 })
console.log(`[RPC-PROBE] negotiate_protocol(999) sent: ${negSent}`)
negRes = await waitForFrame(
  () => frames.find((f) => f.id === 'probe-neg' && f.type !== undefined && !f._unparsed),
  NEGOTIATE_TIMEOUT_MS, 'negotiate response',
)

function printSummary(reason) {
  if (summaryPrinted) return
  summaryPrinted = true
  const exit = exitInfo ? `code=${exitInfo.code} signal=${exitInfo.signal}` : 'still-running'
  const summary = {
    reason,
    entry,
    readyFrame: phase1 ? phase1 : 'absent',
    readyWaitResult: phase1 ? 'frame-received' : 'no-ready-frame-within-5s',
    getState: stateRes
      ? { success: stateRes.success, error: stateRes.error, latencyMs: stateLatencyMs, data: stateRes.data }
      : 'no-response',
    negotiate999: negRes
      ? { type: negRes.type, success: negRes.success, error: negRes.error, negotiated: negRes.negotiated ?? negRes.version ?? null }
      : 'no-response',
    frameCount: frames.length,
    firstFrameDelayMs: firstFrameAt,
    child: exit,
    stderrTail: stderrTail.trim().slice(-800) || null,
  }
  console.log(`[RPC-PROBE-SUMMARY] ${JSON.stringify(summary, null, 2)}`)
}

await new Promise((r) => {
  if (finished) return r()
  const t = setTimeout(() => { child.kill(); finish('probe-done-child-killed'); r() }, 500)
  child.once('exit', () => { clearTimeout(t); r() })
})

printSummary('probe-complete')
process.exit(0)
