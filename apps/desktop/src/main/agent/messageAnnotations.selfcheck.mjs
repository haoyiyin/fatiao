#!/usr/bin/env node
/**
 * messageAnnotations (main) selfcheck — run from the worktree root:
 *   node apps/desktop/src/main/agent/messageAnnotations.selfcheck.mjs
 *
 * Drives the annotateMessage host service with an injected delivery: payload
 * validation, caller-slug stamping, delivery counting and fail-soft behavior.
 * No Electron, no renderer, no network.
 */
import { join as joinPath } from 'node:path'
import Module from 'node:module'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const mod = await import('./messageAnnotations.ts')

let failed = 0
let passed = 0
function check(cond, label) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(a === e, `${label} (expected ${e}, got ${a})`)
}

const ANNOTATION = { kind: 'kb', items: [{ id: 'kb1', label: 'Notes', prefix: '@' }] }

// ── payload validation ─────────────────────────────────────────────────────
{
  const r = mod.buildMessageAnnotationPayload({ sessionId: 'sess-1', annotation: ANNOTATION }, 'knowledge')
  check(r.ok === true, 'valid request accepted')
  if (r.ok) {
    eq(r.payload.target, 'auto', 'target defaults to auto')
    eq(r.payload.annotation.plugin, 'knowledge', 'caller slug stamped as plugin')
    eq(r.payload.annotation.kind, 'kb', 'kind preserved')
  }
}
{
  const r = mod.buildMessageAnnotationPayload(
    { sessionId: 'sess-1', target: 'user', messageId: 'm-9', runId: 'r-1', annotation: ANNOTATION },
    'knowledge',
  )
  check(r.ok === true, 'explicit target/messageId/runId accepted')
  if (r.ok) {
    eq(r.payload.target, 'user', 'explicit target kept')
    eq(r.payload.messageId, 'm-9', 'messageId kept')
    eq(r.payload.runId, 'r-1', 'runId kept')
  }
}
{
  const r = mod.buildMessageAnnotationPayload({ sessionId: 'x', target: 'nope', annotation: ANNOTATION }, 'knowledge')
  check(r.ok === true && r.payload.target === 'auto', 'unknown target folds to auto')
}
{
  const cases = [
    [{ sessionId: '', annotation: ANNOTATION }, 'knowledge', 'empty sessionId rejected'],
    [{ sessionId: '../etc', annotation: ANNOTATION }, 'knowledge', 'path-traversal sessionId rejected'],
    [{ sessionId: 'a/b', annotation: ANNOTATION }, 'knowledge', 'slash sessionId rejected'],
    [{ sessionId: 's', annotation: { kind: '', items: [] } }, 'knowledge', 'empty annotation rejected'],
    [{ sessionId: 's', annotation: ANNOTATION }, undefined, 'missing caller slug rejected'],
    [{ sessionId: 's', annotation: ANNOTATION }, 'Bad Slug', 'bad caller slug rejected'],
    [{ sessionId: 's', annotation: ANNOTATION }, '../evil', 'traversal caller slug rejected'],
  ]
  for (const [raw, slug, label] of cases) {
    const r = mod.buildMessageAnnotationPayload(raw, slug)
    check(r.ok === false && typeof r.message === 'string', label)
  }
}
{
  // Optional ids that are malformed are dropped, not fatal.
  const r = mod.buildMessageAnnotationPayload(
    { sessionId: 's', messageId: 42, runId: '', annotation: ANNOTATION },
    'knowledge',
  )
  check(r.ok === true, 'non-string optional ids do not reject the request')
  if (r.ok) {
    check(r.payload.messageId === undefined && r.payload.runId === undefined, 'malformed optional ids dropped')
  }
}

// ── delivery + ack ────────────────────────────────────────────────────────
{
  mod.setMessageAnnotationAckTimeout(150)
  let seen = null
  let deliveries = 0

  // Applied: the renderer acks true.
  mod.setMessageAnnotationDelivery((payload) => {
    deliveries++
    seen = payload
    mod.resolveMessageAnnotationAck(payload.ackId, { applied: true })
    return 1
  })
  const r = await mod.annotateMessage({ sessionId: 's1', runId: 'r1', annotation: ANNOTATION }, 'knowledge')
  eq(r, { ok: true, applied: true }, 'applied ack resolves the host call')
  check(!!seen && typeof seen.ackId === 'string' && seen.annotation.plugin === 'knowledge', 'payload carries an ack id + stamped plugin')

  // Dropped by the renderer (unknown session / no target): nack with a reason.
  mod.setMessageAnnotationDelivery((payload) => {
    deliveries++
    mod.resolveMessageAnnotationAck(payload.ackId, { applied: false, reason: 'no-target' })
    return 1
  })
  const dropped = await mod.annotateMessage({ sessionId: 's1', annotation: ANNOTATION }, 'knowledge')
  eq(dropped, { ok: true, applied: false, reason: 'no-target' }, 'renderer drop is reported to the pack')

  // No window.
  mod.setMessageAnnotationDelivery(() => 0)
  const noWin = await mod.annotateMessage({ sessionId: 's1', annotation: ANNOTATION }, 'knowledge')
  eq(noWin, { ok: true, applied: false, reason: 'no-window' }, 'no window → applied false')

  // No ack at all (renderer hung / older build).
  mod.setMessageAnnotationDelivery(() => 1)
  const t0 = Date.now()
  const timedOut = await mod.annotateMessage({ sessionId: 's1', annotation: ANNOTATION }, 'knowledge')
  eq(timedOut, { ok: true, applied: false, reason: 'timeout' }, 'missing ack → timeout')
  check(Date.now() - t0 < 2000, 'ack timeout honors the configured budget')

  // Invalid request never reaches the renderer.
  const deliveredBefore = deliveries
  const bad = await mod.annotateMessage({ sessionId: '', annotation: ANNOTATION }, 'knowledge')
  check(bad.ok === false, 'invalid request rejected')
  eq(deliveries, deliveredBefore, 'invalid request never delivered')

  // A throwing delivery stays fail-soft.
  mod.setMessageAnnotationDelivery(() => {
    throw new Error('window gone')
  })
  const thrown = await mod.annotateMessage({ sessionId: 's1', annotation: ANNOTATION }, 'knowledge')
  eq(thrown, { ok: true, applied: false, reason: 'no-window' }, 'throwing delivery → ok + no-window')

  // An ack for an unknown/duplicate id is ignored.
  eq(mod.resolveMessageAnnotationAck('nope', { applied: true }), false, 'unknown ack id ignored')
  eq(mod.resolveMessageAnnotationAck(undefined, { applied: true }), false, 'malformed ack id ignored')

  mod.setMessageAnnotationDelivery(null)
}

// ── defaultDelivery filters destroyed / non-app windows ────────────────────
{
  check('isAppRendererUrl accepts file: renderers', mod.isAppRendererUrl('file:///app/renderer/index.html'))
  check('isAppRendererUrl accepts app: renderers', mod.isAppRendererUrl('app://fatiao/index.html'))
  check('isAppRendererUrl accepts localhost dev server', mod.isAppRendererUrl('http://localhost:5173/'))
  check('isAppRendererUrl accepts 127.0.0.1 dev server', mod.isAppRendererUrl('http://127.0.0.1:5173/'))
  check('isAppRendererUrl rejects external https probe', !mod.isAppRendererUrl('https://example.com/probe'))
  check('isAppRendererUrl rejects lookalike host', !mod.isAppRendererUrl('http://localhost.evil.example/'))
  check('isAppRendererUrl rejects blank/non-string', !mod.isAppRendererUrl('') && !mod.isAppRendererUrl(undefined))

  const makeWindow = (url, destroyed = false) => {
    const win = {
      destroyed,
      sent: [],
      isDestroyed: () => win.destroyed,
      webContents: {
        getURL: () => url,
        send: (channel, payload) => {
          win.sent.push({ channel, payload })
        },
      },
    }
    return win
  }

  const windows = [
    makeWindow('file:///app/index.html', true),
    makeWindow('https://example.com/probe'),
    makeWindow('http://localhost.evil.example/'),
    makeWindow('file:///app/index.html'),
  ]
  const appWin = windows[3]
  const origSend = appWin.webContents.send
  appWin.webContents.send = (channel, payload) => {
    origSend(channel, payload)
    mod.resolveMessageAnnotationAck(payload.ackId, { applied: true })
  }

  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { BrowserWindow: { getAllWindows: () => windows } }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    mod.setMessageAnnotationAckTimeout(150)
    mod.setMessageAnnotationDelivery(null)
    const r = await mod.annotateMessage({ sessionId: 's-default', annotation: ANNOTATION }, 'knowledge')
    eq(r, { ok: true, applied: true }, 'defaultDelivery delivers only to the live app renderer')
    check(windows[0].sent.length === 0, 'destroyed window skipped')
    check(windows[1].sent.length === 0, 'external https window skipped')
    check(windows[2].sent.length === 0, 'lookalike http window skipped')
    check(appWin.sent.length === 1 && appWin.sent[0].channel === 'message:annotation', 'app window received exactly one delivery')
  } finally {
    Module._load = originalLoad
  }

  // Only destroyed/non-app windows ⇒ delivered count is 0 ⇒ honest no-window.
  const filtered = [
    makeWindow('file:///app/index.html', true),
    makeWindow('https://example.com/probe'),
  ]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return { BrowserWindow: { getAllWindows: () => filtered } }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    mod.setMessageAnnotationDelivery(null)
    const r = await mod.annotateMessage({ sessionId: 's-filtered', annotation: ANNOTATION }, 'knowledge')
    eq(r, { ok: true, applied: false, reason: 'no-window' }, 'filtered-only windows report no-window')
    check(filtered.every((w) => w.sent.length === 0), 'no filtered window was sent to')
  } finally {
    Module._load = originalLoad
    mod.setMessageAnnotationDelivery(null)
  }
}

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
