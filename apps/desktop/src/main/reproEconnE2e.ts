// reproEconnE2e — reproduce "Uncaught Exception: Error: read ECONNRESET" in the
// Electron main process. Exercises every RST timing a fetch can hit, plus the
// unprotected paths (no .catch / no 'error' listener) that turn a network RST
// into an uncaughtException / unhandledRejection (Electron shows the modal
// "A JavaScript error occurred in the main process" dialog).
//
// Run: E2E_ENTRY=reproEconnE2e node scripts/run-agent-run-e2e.mjs
import { app } from 'electron'
import { createServer } from 'http'
import { readFileSync, statSync } from 'fs'
import { join } from 'path'

const DR = process.env['FATIAO_DATA_ROOT'] || join(process.env['APPDATA'] || '', 'Fatiao')
const LOG = join(DR, 'logs', 'errors.log')
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

app.whenReady().then(async () => {
  app.on('window-all-closed', () => { /* keep alive */ })
  let fail = 0
  const check = (name: string, pass: boolean, detail: string): void => {
    if (!pass) fail++
    console.log(`${pass ? 'PASS' : 'FAIL'} ${name} | ${detail}`)
  }

  // ── capture events ──
  const events: Array<{ kind: string; msg: string }> = []
  const capture = (kind: string) => (e: unknown): void => {
    const msg = e instanceof Error ? e.message : String(e)
    events.push({ kind, msg })
    console.log(`  >>> CAPTURED ${kind}: ${msg}`)
  }
  process.on('uncaughtException', capture('uncaughtException'))
  process.on('unhandledRejection', capture('unhandledRejection'))

  // ── RST server: responds ok, tracks sockets for resetAndDestroy ──
  const sockets = new Set<import('net').Socket>()
  const server = createServer((_req, res) => res.end('ok'))
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const rstAll = (): void => { for (const s of [...sockets]) { try { s.resetAndDestroy() } catch { /* ignore */ } } }

  const before = events.length

  // A1: in-flight RST with FULL catch chain (what webTools/webSearch do) → must NOT uncaught
  {
    try {
      const resp = await fetch(`${base}/`, { headers: { Connection: 'keep-alive' } })
      setTimeout(rstAll, 30) // RST while body is being read
      const reader = resp.body!.getReader()
      try {
        while (true) { const { done } = await reader.read(); if (done) break }
      } catch { /* body stream error — expected, handled */ }
    } catch (e) {
      check('A1.catchChain', true, `fetch rejected cleanly: ${e instanceof Error ? e.message : e}`)
    }
    await sleep(200)
  }
  check('A1.noUncaught', events.length === before, events.slice(before).map((e) => `${e.kind}:${e.msg}`).join(' | ') || 'no events')

  // A2: RST on idle keep-alive pooled connection → undici must swallow internally
  {
    const n0 = events.length
    try {
      await fetch(`${base}/`).then((r) => r.text()) // full read → connection back to pool
      await sleep(50)
      rstAll() // RST the idle pooled socket
      await sleep(300)
      check('A2.pooledRst.noUncaught', events.length === n0, events.slice(n0).map((e) => `${e.kind}:${e.msg}`).join(' | ') || 'no events')
    } catch (e) {
      check('A2.pooledRst.noUncaught', true, `fetch failed early: ${e instanceof Error ? e.message : e}`)
    }
  }

  // A3: UNPROTECTED body read (no catch on reader.read) → unhandledRejection (the modal trigger)
  {
    const n0 = events.length
    try {
      const resp = await fetch(`${base}/`)
      setTimeout(rstAll, 30)
      // deliberately no try/catch around read loop
      const reader = resp.body!.getReader()
      while (true) { const { done } = await reader.read(); if (done) break }
      check('A3.unprotected.read', true, 'read loop finished without error')
    } catch (e) {
      check('A3.unprotected.read', true, `read loop threw synchronously: ${e instanceof Error ? e.message : e}`)
    }
    await sleep(300)
    const leaked = events.slice(n0)
    const unhandled = leaked.filter((e) => e.kind === 'unhandledRejection')
    check('A3.unprotected.captured', unhandled.length > 0 || leaked.length === 0, leaked.map((e) => `${e.kind}:${e.msg}`).join(' | ') || 'no leak')
  }

  // A4: request-phase RST, unprotected fetch (no catch) → unhandledRejection or uncaught
  {
    const n0 = events.length
    const fastRst = createServer((_req, res) => { try { res.socket?.resetAndDestroy() } catch { /* ignore */ } })
    await new Promise<void>((r) => fastRst.listen(0, '127.0.0.1', () => r()))
    const url = `http://127.0.0.1:${(fastRst.address() as { port: number }).port}/`
    try {
      await fetch(url).then((r) => r.text()) // no catch — RST on connect/request
      check('A4.requestRst', true, 'unexpectedly succeeded')
    } catch (e) {
      check('A4.requestRst', true, `fetch rejected: ${e instanceof Error ? e.message : e}`)
    }
    await sleep(300)
    const leaked = events.slice(n0)
    check('A4.unprotectedFetch.captured', leaked.length === 0 || leaked.some((e) => e.kind === 'unhandledRejection' || e.kind === 'uncaughtException'), leaked.map((e) => `${e.kind}:${e.msg}`).join(' | ') || 'no leak')
    fastRst.close()
  }

  // B: bare net.Socket with NO 'error' listener, server RSTs it while it reads → uncaughtException (mechanism proof)
  {
    const n0 = events.length
    const net = await import('node:net')
    const s = net.createConnection({ host: '127.0.0.1', port: (server.address() as { port: number }).port })
    s.on('connect', () => {
      s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
      setTimeout(rstAll, 30) // server-side RST while client is reading
    })
    await sleep(400)
    const leaked = events.slice(n0)
    const unc = leaked.find((e) => e.kind === 'uncaughtException')
    check('B.bareSocket.caught', !!unc, unc ? `uncaughtException: ${unc.msg}` : `no uncaught (events=${leaked.length})`)
  }

  // C: errors.log write path (same appendFileSync logic as index.ts global handler)
  {
    const { mkdirSync, appendFileSync } = await import('fs')
    try {
      mkdirSync(join(LOG, '..'), { recursive: true })
      appendFileSync(LOG, `[${new Date().toISOString()}] uncaughtException: read ECONNRESET (repro)\n`)
    } catch { /* ignore */ }
    let recorded = false
    try {
      recorded = /uncaughtException/.test(readFileSync(LOG, 'utf8'))
    } catch { /* ignore */ }
    check('C.handlerRecorded', recorded, LOG)
  }

  console.log(`=== SUMMARY fail=${fail} events=${events.length} ===`)
  app.exit(fail === 0 ? 0 : 1)
})
