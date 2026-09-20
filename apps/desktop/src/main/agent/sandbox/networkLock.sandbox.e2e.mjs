#!/usr/bin/env node
/**
 * Sandbox egress regression — macOS only, opt-in (needs network).
 *
 * Reproduces the 2026-09-19 "sandbox mode: model calls fail intermittently" bug.
 * With the network lock installed inside a real Seatbelt sandbox (outbound is
 * pinned to the egress-proxy port) `fetchViaProxy` handed its tunnel socket to a
 * request-level `createConnection`, which Node IGNORES whenever an agent is in
 * play (`agent:false` builds one) — so it dialled/resolved the target itself:
 * EPERM for the dial, ENOTFOUND for any hostname. The child below must get an
 * HTTP status back (any status proves the tunnel carried TLS end to end).
 *
 * Run: FATIAO_SANDBOX_NET_E2E=1 node --import tsx <this file>
 * Env: FATIAO_NET_E2E_HOST (default example.com)
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startEgressProxy } from './egressProxy.ts'
import { buildDarwinProfile } from './darwinProfile.ts'

if (process.platform !== 'darwin') {
  console.log('SKIP — Seatbelt sandbox regression is macOS only')
  process.exit(0)
}
if (process.env.FATIAO_SANDBOX_NET_E2E !== '1') {
  console.log('SKIP — set FATIAO_SANDBOX_NET_E2E=1 to run (needs network)')
  process.exit(0)
}

const HOST = process.env.FATIAO_NET_E2E_HOST || 'example.com'
const HERE = fileURLToPath(new URL('.', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'fatiao-netlock-e2e-'))
// Loopback plain-http target: plugin providers (freeai / deepseek-web / doubao-web)
// are resolved by `fetch` into the egress proxy as CONNECT + raw TCP (no TLS), and
// that branch used to hang — the tunnel socket arrives pause()d for the handshake
// and Node's http client never resumes a paused socket, so the request went out and
// the response sat unread until the caller aborted (2026-09-20). Remote https
// targets never caught it because tls.connect() resumes the socket itself.
const local = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }))
})
await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve))
const localPort = local.address().port
const LOCAL = `127.0.0.1:${localPort}`
const childPath = join(dir, 'child.mjs')
writeFileSync(
  childPath,
  `const { installNetworkLock } = await import(${JSON.stringify(join(HERE, 'networkLock.ts'))})
const port = Number(process.argv[2])
installNetworkLock({ allowlist: [${JSON.stringify(HOST)}, ${JSON.stringify(LOCAL)}], proxyPort: port, allowLoopback: true })
const results = []
for (let i = 0; i < 6; i++) {
  try { const r = await fetch('https://${HOST}/', { method: 'GET' }); results.push('ok:' + r.status) }
  catch (e) { results.push('err:' + String((e && e.message) || e).slice(0, 90)) }
}
const conc = await Promise.all([0, 1, 2].map(async () => {
  try { const r = await fetch('https://${HOST}/'); return 'ok:' + r.status }
  catch (e) { return 'err:' + String((e && e.message) || e).slice(0, 90) }
}))
// Loopback plain http, same shape as a plugin provider model call.
let loop = 'err:never ran'
try {
  const r = await fetch('http://${LOCAL}/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}', signal: AbortSignal.timeout(5000) })
  loop = 'ok:' + r.status + ':' + (await r.text()).slice(0, 20)
} catch (e) { loop = 'err:' + String((e && e.message) || e).slice(0, 90) }
console.log('RESULT ' + JSON.stringify({ seq: results, conc, loop }))
`,
  'utf8',
)

const dataRoot = join(dir, 'data')
const handle = await startEgressProxy([HOST, LOCAL], dataRoot)
const profile = buildDarwinProfile({ writableRoots: [dir, tmpdir()], readAll: true, proxyPort: handle.port })
const child = spawn(
  'sandbox-exec',
  ['-p', profile, process.execPath, '--import', 'tsx', childPath, String(handle.port)],
  { stdio: ['ignore', 'pipe', 'pipe'] },
)
let out = ''
let err = ''
child.stdout.on('data', (d) => { out += d })
child.stderr.on('data', (d) => { err += d })
const code = await new Promise((res) => child.on('exit', res))
await handle.close()
local.close()
try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }

const line = out.split('\n').find((l) => l.startsWith('RESULT '))
let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' — ' + detail}`)
  if (!ok) failed++
}
check('sandboxed child exited cleanly', code === 0, `exit=${code} stderr=${err.slice(0, 300)}`)
const parsed = line ? JSON.parse(line.slice('RESULT '.length)) : null
check('child produced results', !!parsed, `stdout=${out.slice(0, 200)}`)
if (parsed) {
  const all = [...parsed.seq, ...parsed.conc]
  const bad = all.filter((r) => !r.startsWith('ok:'))
  check('tunnelled fetch reached the host through Seatbelt', bad.length === 0, JSON.stringify(bad))
  check('every sample returned an HTTP status', all.length === 9 && all.every((r) => /^ok:\d+$/.test(r)), JSON.stringify(all))
  check(
    'plain-http loopback through the tunnel returns the body',
    /^ok:200:/.test(parsed.loop) && parsed.loop.includes('choices'),
    parsed.loop,
  )
}
console.log(failed === 0 ? '\nOK — sandbox egress tunnel' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
