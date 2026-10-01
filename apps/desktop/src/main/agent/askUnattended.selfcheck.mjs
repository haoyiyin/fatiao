#!/usr/bin/env node
/**
 * askUnattended selfcheck — issue #7 N4.
 *
 *   node --import tsx apps/desktop/src/main/agent/askUnattended.selfcheck.mjs
 *
 * The report: "`plugin_ask_question` 抛出选项卡后，无人值守回合就停在那里" — the
 * transcript stopped growing and the run sat there until a human clicked, which
 * parks every scheduled automation job (they all run approvals=skip) and every
 * 跳过/yolo run. The contract now: unattended runs fail closed *immediately* with
 * an instruction the model can act on, while a normal (auto) run is untouched.
 *
 * FATIAO_DATA_ROOT is pointed at a temp dir first: rememberRunContext writes one
 * `approval.mode` diag line for skip runs, and a selfcheck must not touch the real
 * data root (same isolation as toolApproval.selfcheck.mjs).
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env['FATIAO_DATA_ROOT'] = mkdtempSync(join(tmpdir(), 'fatiao-askunattended-'))

const ask = await import('./askUserUi.ts')
const approval = await import('./toolApproval.ts')

let failed = 0
function ok(label, cond, detail = '') {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failed++
    console.log(`FAIL  ${label}${detail ? ' — ' + detail : ''}`)
  }
}

const events = []
const SID = 'sess-n4'
ask.beginAskUserRunContext(SID, 'run-auto', (e) => events.push(e))

// ── 1. attended run (the default): the prompt still goes up and resolves ──────
const attended = ask.raisePromptIntent(SID, { kind: 'select', title: '视觉风格', options: ['A', 'B'] })
ok('auto run still raises the prompt', attended.ok === true, JSON.stringify(attended))
ok('auto run emits the ask_user event', events.some((e) => e.kind === 'ask_user'))
if (attended.ok) {
  ok('the prompt carries a requestId', typeof attended.event.requestId === 'string')
  ask.answerAskUser(attended.event.requestId, 'B')
  ok('auto run resolves with the answer', (await attended.promise) === 'B')
}

// ── 2. unattended run (跳过 / scheduled automation): no hang, no prompt ───────
approval.rememberRunContext(SID, 'run-skip', { approvals: 'skip', goal: 'n4' })
ask.beginAskUserRunContext(SID, 'run-skip', (e) => events.push(e))
const before = events.length
const t0 = Date.now()
const unattended = ask.raisePromptIntent(SID, { kind: 'select', title: '视觉风格', options: ['A', 'B'] })
const elapsed = Date.now() - t0

ok('unattended ask is refused', unattended.ok === false, JSON.stringify(unattended))
ok(
  'the refusal names the run mode',
  unattended.ok === false && /unattended run \(approvals=skip\)/.test(unattended.error),
  unattended.ok === false ? unattended.error : '',
)
ok(
  'the refusal tells the model how to continue',
  unattended.ok === false && /Decide yourself/.test(unattended.error) && /assumption/.test(unattended.error),
)
ok('the refusal is the exported constant (callers can rely on the text)', unattended.ok === false && unattended.error === ask.UNATTENDED_ASK)
ok('it returns instead of waiting', elapsed < 100, `${elapsed}ms`)
ok('no ask_user card is emitted for an unattended run', events.length === before, `+${events.length - before}`)
ok(
  'no card is left pending either',
  ask.pendingAskCount() === 0,
  `pending=${ask.pendingAskCount()}`,
)

// ── 3. the pack entry point rejects rather than parking the run ───────────────
let rejected = false
try {
  await ask.raiseAskUser({ kind: 'select', title: '视觉风格', options: ['A', 'B'] }, SID)
} catch (err) {
  rejected = /unattended run/.test(String(err))
}
ok('raiseAskUser (pack port) rejects with the same reason', rejected)

// ── 4. a run that never registered a mode is treated as attended ─────────────
ask.beginAskUserRunContext(SID, 'run-unknown', () => {})
const unknown = ask.raisePromptIntent(SID, { kind: 'confirm', title: '继续？' })
ok('an unknown run mode defaults to attended', unknown.ok === true, JSON.stringify(unknown))
if (unknown.ok) ask.answerAskUser(unknown.event.requestId, true)

// ── 5. tearing the run down still cancels anything pending ───────────────────
ask.beginAskUserRunContext(SID, 'run-teardown', (e) => events.push(e))
const parked = ask.raisePromptIntent(SID, { kind: 'input', title: '名字？' })
ok('a card can be parked in an attended run', parked.ok === true)
ask.endAskUserRunContext(SID)
ok('tearing the run down cancels it (never hangs)', (await parked.promise) === undefined)
ok('nothing is left pending after teardown', ask.pendingAskCount() === 0)

console.log(`askUnattended selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}`)
process.exit(failed ? 1 : 0)
