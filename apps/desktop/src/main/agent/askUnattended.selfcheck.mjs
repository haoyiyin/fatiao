#!/usr/bin/env node
/**
 * askUnattended selfcheck — issue #7 N4 + the unattended-theme-pick fix.
 *
 *   node --import tsx apps/desktop/src/main/agent/askUnattended.selfcheck.mjs
 *
 * N4: "`plugin_ask_question` 抛出选项卡后，无人值守回合就停在那里" — the transcript
 * stopped growing and the run sat there until a human clicked, which parks every
 * scheduled automation job. The contract: a genuinely unattended run fails closed
 * *immediately* with an instruction the model can act on.
 *
 * The bug this file now pins: the ask gate was keyed on the APPROVAL mode
 * (`approvalModeForRun === 'skip'`), which conflated two unrelated things. The
 * composer's 跳过/yolo toggle is an ATTENDED run (the human is right there and
 * merely opted out of per-call approvals) and must still be allowed to ask; only
 * a scheduled/background run has nobody to answer. So the check is the run's
 * attendance marker, never `approvals`.
 *
 * FATIAO_DATA_ROOT is pointed at a temp dir first: rememberRunContext writes one
 * `approval.mode` diag line for skip runs, and a selfcheck must not touch the real
 * data root (same isolation as toolApproval.selfcheck.mjs).
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

// ── 1. attended run (the default): the prompt still goes up and resolves ──────
approval.rememberRunContext(SID, 'run-auto', { approvals: 'auto', attended: true })
ask.beginAskUserRunContext(SID, 'run-auto', (e) => events.push(e))
const attended = ask.raisePromptIntent(SID, { kind: 'select', title: '视觉风格', options: ['A', 'B'] })
ok('attended run still raises the prompt', attended.ok === true, JSON.stringify(attended))
ok('attended run emits the ask_user event', events.some((e) => e.kind === 'ask_user'))
if (attended.ok) {
  ok('the prompt carries a requestId', typeof attended.event.requestId === 'string')
  ask.answerAskUser(attended.event.requestId, 'B')
  ok('attended run resolves with the answer', (await attended.promise) === 'B')
}
ask.endAskUserRunContext(SID)

// ── 2. THE FIX: 跳过/yolo is STILL ATTENDED — asking must work ────────────────
// A composer run in 跳过 mode has a human present. Before the fix the gate keyed
// on approvals='skip' and refused, so the model invented a theme instead of
// asking. This is the regression pin.
approval.rememberRunContext(SID, 'run-yolo', { approvals: 'skip', attended: true })
ask.beginAskUserRunContext(SID, 'run-yolo', (e) => events.push(e))
const yolo = ask.raisePromptIntent(SID, { kind: 'select', title: '视觉风格', options: ['A', 'B'] })
ok('skip/yolo run still raises the prompt (approvals must not gate asking)', yolo.ok === true, JSON.stringify(yolo))
if (yolo.ok) {
  ask.answerAskUser(yolo.event.requestId, 'A')
  ok('skip/yolo prompt resolves with the answer', (await yolo.promise) === 'A')
}
ask.endAskUserRunContext(SID)

// ── 3. genuinely unattended (no attendance marker): fail closed ───────────────
approval.rememberRunContext(SID, 'run-skip', { approvals: 'skip', goal: 'n4' })
ask.beginAskUserRunContext(SID, 'run-skip', (e) => events.push(e))
const before = events.length
const t0 = Date.now()
const unattended = ask.raisePromptIntent(SID, { kind: 'select', title: '视觉风格', options: ['A', 'B'] })
const elapsed = Date.now() - t0

ok('unattended ask is refused', unattended.ok === false, JSON.stringify(unattended))
ok(
  'the refusal tells the model how to continue',
  unattended.ok === false && /Decide yourself/.test(unattended.error) && /assumption/.test(unattended.error),
)
ok('the refusal is the exported constant (callers can rely on the text)', unattended.ok === false && unattended.error === ask.UNATTENDED_ASK)
ok('it returns instead of waiting', elapsed < 100, `${elapsed}ms`)
ok('no ask_user card is emitted for an unattended run', events.length === before, `+${events.length - before}`)
ok('no card is left pending either', ask.pendingAskCount() === 0, `pending=${ask.pendingAskCount()}`)
ask.endAskUserRunContext(SID)

// ── 3b. unattended with approvals=auto also fails closed (attendance, not mode) ─
approval.rememberRunContext(SID, 'run-bg-auto', { approvals: 'auto', goal: 'background plugin run' })
ask.beginAskUserRunContext(SID, 'run-bg-auto', () => {})
const bgAuto = ask.raisePromptIntent(SID, { kind: 'confirm', title: '继续？' })
ok('unattended run with approvals=auto is still refused (keys on attendance, not mode)', bgAuto.ok === false)
ask.endAskUserRunContext(SID)

// ── 3c. a run that never registered any context fails closed ──────────────────
ask.beginAskUserRunContext(SID, 'run-unknown', () => {})
const unknown = ask.raisePromptIntent(SID, { kind: 'confirm', title: '继续？' })
ok('an unmarked run fails closed as unattended (fail-closed default)', unknown.ok === false, JSON.stringify(unknown))
ask.endAskUserRunContext(SID)

// ── 4. the pack entry point rejects for an unattended run ─────────────────────
ask.beginAskUserRunContext(SID, 'run-pack-skip', () => {})
approval.rememberRunContext(SID, 'run-pack-skip', { approvals: 'skip' })
let rejected = false
try {
  await ask.raiseAskUser({ kind: 'select', title: '视觉风格', options: ['A', 'B'] }, SID)
} catch (err) {
  rejected = /unattended run/.test(String(err))
}
ok('raiseAskUser (pack port) rejects for an unattended run', rejected)
ask.endAskUserRunContext(SID)

// ── 5. tearing the run down still cancels anything pending ───────────────────
approval.rememberRunContext(SID, 'run-teardown', { approvals: 'auto', attended: true })
ask.beginAskUserRunContext(SID, 'run-teardown', (e) => events.push(e))
const parked = ask.raisePromptIntent(SID, { kind: 'input', title: '名字？' })
ok('a card can be parked in an attended run', parked.ok === true)
ask.endAskUserRunContext(SID)
ok('tearing the run down cancels it (never hangs)', (await parked.promise) === undefined)
ok('nothing is left pending after teardown', ask.pendingAskCount() === 0)

// ── 6. source pin: the gate must not read the approval mode ──────────────────
{
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'askUserUi.ts'), 'utf8')
  const gate = src.slice(src.indexOf('export function raisePromptIntent'), src.indexOf('function waitPrompt'))
  // Strip line comments so the pin judges the CODE, not the explanatory prose.
  const code = gate.replace(/\/\/.*$/gm, '')
  ok('the ask gate does not consult the approval mode', !/approvalModeForRun/.test(code) && !/\bapprovals\b/.test(code))
  ok('the ask gate keys on attendance', /isRunAttended\(ctx\.runId\)/.test(code))
}

console.log(`askUnattended selfcheck: ${failed ? 'FAILED (' + failed + ')' : 'ok'}`)
process.exit(failed ? 1 : 0)
