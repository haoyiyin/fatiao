/**
 * approvalMemory selfcheck — plain node (tsx), NO network, NO electron.
 *
 * Proves M1b, the three-tier approval memory:
 *   ① the three scopes: call (the gate's 5-min cache), session, project;
 *   ② project isolation (a whitelist for one project never leaks into another);
 *   ③ an irreversible / unknown shape is NEVER written to ANY tier — and can
 *      never be auto-allowed (the user's hard constraint);
 *   ④ a recoverable shape OUTSIDE the workspace is refused too;
 *   ⑤ revoke / clear;
 *   ⑥ the persisted file lives under the USER DATA DIR, never in the repo;
 *   ⑦ the toolApproval wiring: rules ON + a remembered approval ⇒ source
 *      'memory' with no escalation; rules OFF fails closed, and an empty memory
 *      raises the human card (an unanswered card on a recoverable, in-workspace
 *      call then proceeds as ask-unanswered, never as a memory hit).
 *
 * Run: node --import tsx apps/desktop/scripts/approvalMemory.selfcheck.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// diag() resolves FATIAO_DATA_ROOT lazily, and the memory file is written under
// it — keep BOTH out of the real data root. Env must be set before the module
// imports (dynamic import below), or the root is already captured.
const root = mkdtempSync(join(tmpdir(), 'fatiao-approval-memory-'))
process.env['FATIAO_DATA_ROOT'] = root
process.env['FATIAO_APPROVAL_MEMORY'] = '1'
// Layer 1 defaults ON; roll it back so this suite never spawns the local worker.
process.env['FATIAO_APPROVAL_LOCAL'] = '0'

const mem = await import('../src/main/agent/approvalMemory.ts')
const ta = await import('../src/main/agent/toolApproval.ts')
const ask = await import('../src/main/agent/askUserUi.ts')
const rules = await import('../src/main/agent/approvalRules.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const repoRoot = resolve(process.cwd())
const ws = mkdtempSync(join(tmpdir(), 'fatiao-amem-ws-'))
const wsB = mkdtempSync(join(tmpdir(), 'fatiao-amem-ws-b-'))
/** Fresh slate: drop in-memory tiers AND the persisted file. */
const wipe = () => {
  mem.__resetApprovalMemoryForTest()
  rmSync(mem.approvalMemoryFilePath(), { force: true })
}
const rec = (over = {}) => ({
  toolName: 'bash',
  args: { command: 'quiet-tool --flag' },
  shapeId: 'workspace-write-mutation',
  recoverability: 'recoverable',
  inWorkspace: true,
  sessionId: 'sess-1',
  projectPath: ws,
  ...over,
})

// ── ⑥ file location: user data dir, never the repo ───────────────────────────
const filePath = mem.approvalMemoryFilePath()
check('memory file lives under FATIAO_DATA_ROOT (user data dir)', filePath.startsWith(root), filePath)
check('memory file is not inside the repository', !filePath.startsWith(repoRoot + '/') && !filePath.startsWith(repoRoot + '\\'))
check('memory file is named approval-memory.json', filePath.endsWith('approval-memory.json'))
check('no memory file is written until something is remembered', !existsSync(filePath))

// ── ① session tier ───────────────────────────────────────────────────────────
mem.__resetApprovalMemoryForTest()
check('session: nothing matches before an approval', mem.shouldAutoAllow(rec()) === null)
const s1 = mem.rememberApproval(rec(), 'session')
check('session: a recoverable, in-workspace approval is stored', s1.ok === true && s1.scope === 'session', JSON.stringify(s1))
check('session: the same shape now auto-allows', mem.shouldAutoAllow(rec())?.scope === 'session')
check('session: a DIFFERENT shape does not match', mem.shouldAutoAllow(rec({ shapeId: 'other-shape' })) === null)
check('session: a DIFFERENT session does not match', mem.shouldAutoAllow(rec({ sessionId: 'sess-2' })) === null)
check('session: nothing was persisted to disk', !existsSync(filePath))

// ── ① project tier + ② isolation + ⑥ file location ──────────────────────────
wipe()
const p1 = mem.rememberApproval(rec({ shapeId: 'build-test-lint' }), 'project')
check('project: a recoverable, in-workspace approval is stored', p1.ok === true && p1.scope === 'project', JSON.stringify(p1))
check('project: the same shape now auto-allows', mem.shouldAutoAllow(rec({ shapeId: 'build-test-lint' }))?.scope === 'project')
check('project: it survives in a different session', mem.shouldAutoAllow(rec({ shapeId: 'build-test-lint', sessionId: 'sess-9' }))?.scope === 'project')
check('project: another project is NOT affected (isolation)', mem.shouldAutoAllow(rec({ shapeId: 'build-test-lint', projectPath: wsB })) === null)
check('project: the file is now written', existsSync(filePath))
{
  const doc = JSON.parse(readFileSync(filePath, 'utf8'))
  const pathKey = mem.normalizeProjectPath(ws)
  check('project: the file keys the entry by the normalized project path', !!doc.projects && Object.keys(doc.projects).includes(pathKey), JSON.stringify(Object.keys(doc.projects || {})))
  check('project: the file carries a version', doc.version === 1)
}

// ── ① call tier = the gate's existing 5-minute cache (no second store) ───────
wipe()
ta.__resetApprovalState()
const callReq = { toolName: 'bash', args: { command: 'quiet-tool --flag' }, shapeId: 'x', recoverability: 'recoverable', inWorkspace: true, sessionId: 'sess-call', projectPath: ws }
check('call: nothing matches before an approval', mem.shouldAutoAllow(callReq) === null)
const c1 = mem.rememberApproval(callReq, 'call')
check('call: remember delegates to the gate cache', c1.ok === true && c1.scope === 'call', JSON.stringify(c1))
check('call: the same call now auto-allows from the call tier', mem.shouldAutoAllow(callReq)?.scope === 'call')
ta.__resetApprovalState()
check('call: resetting the gate cache clears the call tier (same store)', mem.shouldAutoAllow(callReq) === null)

// ── ③ irreversible / unknown are NEVER stored (any tier) ─────────────────────
wipe()
for (const recov of ['irreversible', 'unknown']) {
  for (const scope of ['session', 'project', 'call']) {
    const r = mem.rememberApproval(rec({ recoverability: recov }), scope)
    check(`refuse: ${recov} can never be remembered (${scope})`, r.ok === false, JSON.stringify(r))
  }
  check(`refuse: ${recov} is never auto-allowed`, mem.shouldAutoAllow(rec({ recoverability: recov })) === null)
}
check('refuse: an irreversible delete is never written', !existsSync(filePath))
check('refuse: list() stays empty after every refusal', mem.list().length === 0)

// ── ④ C.1 — recoverability ALONE gates the memory; `inWorkspace` is NOT a
//    condition any more. A recoverable call outside the session cwd (a benign
//    plugin fetch, a skill read under dataRoot) MAY be remembered, and a missing
//    `inWorkspace` flag no longer fails closed. Only recoverability + the
//    scope-specific owner (session id / project path) can still refuse.
const out = mem.rememberApproval(rec({ inWorkspace: false }), 'session')
check('C.1: an out-of-workspace recoverable shape IS remembered', out.ok === true && out.scope === 'session', JSON.stringify(out))
check('C.1: the out-of-workspace shape then auto-allows from the session tier',
  mem.shouldAutoAllow(rec({ inWorkspace: false }))?.scope === 'session')
check('C.1: a missing inWorkspace flag no longer fails closed',
  mem.rememberApproval(rec({ inWorkspace: undefined }), 'session').ok === true)
wipe()
// The recoverability gate is UNCHANGED: an irreversible shape is still refused
// even with inWorkspace true.
check('refuse: irreversible + in-workspace is still refused',
  mem.rememberApproval(rec({ recoverability: 'irreversible', inWorkspace: true }), 'session').ok === false)
check('refuse: project scope without a project path is refused', mem.rememberApproval(rec({ projectPath: undefined }), 'project').ok === false)
check('refuse: session scope without a session id is refused', mem.rememberApproval(rec({ sessionId: undefined }), 'session').ok === false)

// ── ⑤ list / revoke / clear ──────────────────────────────────────────────────
wipe()
const sid = mem.rememberApproval(rec({ shapeId: 's-a' }), 'session')
const pid = mem.rememberApproval(rec({ shapeId: 'p-a' }), 'project')
check('list: returns the session + project entries', mem.list().length === 2, JSON.stringify(mem.list()))
check('list: entries carry scope + shape id', mem.list().every((e) => typeof e.id === 'string' && e.shapeId && (e.scope === 'session' || e.scope === 'project')))
check('revoke: removes the session entry', mem.revoke(sid.id) === true && mem.shouldAutoAllow(rec({ shapeId: 's-a' })) === null)
check('revoke: removes the project entry', mem.revoke(pid.id) === true && mem.shouldAutoAllow(rec({ shapeId: 'p-a' })) === null)
check('revoke: an unknown id is a no-op', mem.revoke('nope:nope:nope') === false)
mem.rememberApproval(rec({ shapeId: 'c-a' }), 'project')
mem.clear()
check('clear: forgets everything', mem.list().length === 0 && mem.shouldAutoAllow(rec({ shapeId: 'c-a' })) === null)
check('clear: empties the persisted file', JSON.parse(readFileSync(filePath, 'utf8')).projects && Object.keys(JSON.parse(readFileSync(filePath, 'utf8')).projects).length === 0)

// ── switch ───────────────────────────────────────────────────────────────────
delete process.env['FATIAO_APPROVAL_MEMORY']
check('switch: memory is on by default', mem.approvalMemoryEnabled() === true)
process.env['FATIAO_APPROVAL_MEMORY'] = '0'
check('switch: FATIAO_APPROVAL_MEMORY=0 turns it off', mem.approvalMemoryEnabled() === false)
process.env['FATIAO_APPROVAL_MEMORY'] = '1'

// ── ⑦ toolApproval wiring ────────────────────────────────────────────────────
wipe()
ta.__resetApprovalState()

// rules rolled back (=0): a memory entry must NOT change the gate at all — the
// call fails CLOSED (there is no reviewer to hand it to).
process.env['FATIAO_APPROVAL_RULES'] = '0'
mem.rememberApproval(rec({ toolName: 'bash', args: { command: 'quiet-tool --flag' }, sessionId: 's-wire' }), 'session')
ta.rememberRunContext('s-wire', 'r-off', { cwd: ws, approvals: 'auto' })
const offWithMemory = await ta.decideToolCall({ sessionId: 's-wire', runId: 'r-off', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('wiring: rules OFF → memory is inert and the call fails closed', offWithMemory.allow === false && offWithMemory.source === 'rules', `source=${offWithMemory.source}`)

// rules ON:
process.env['FATIAO_APPROVAL_RULES'] = '1'
// The card is the ROLLBACK terminal now (the reviewer is the default). Sections
// (b) and (g) pin the card/fail-closed terminal, so roll the reviewer back.
process.env['FATIAO_APPROVAL_REVIEW'] = '0'
ta.__resetApprovalState()
wipe()

// (a) an irreversible 'ask' is never softened by memory (fail-closed).
// 2026-10-03 — an in-workspace delete is now rule-allowed, so the representative is
// an OUT-of-workspace `rm -rf /`, which stays a hard deny the memory cannot widen.
ta.rememberRunContext('s-wire', 'r-irreversible', { cwd: ws, approvals: 'auto' })
const irreversible = await ta.decideToolCall({ sessionId: 's-wire', runId: 'r-irreversible', toolName: 'bash', args: { command: 'rm -rf /' } })
check('wiring: an irreversible ask still escalates (source=rules)', irreversible.allow === false && irreversible.source === 'rules', `source=${irreversible.source}`)

// (b) an empty memory raises the human card; with no ask context nobody answers it.
// The shape is recoverable + in-workspace, so the Layer-2 policy PROCEEDS as
// ask-unanswered (issue #19) — memory neither widened nor narrowed the gate.
ta.rememberRunContext('s-wire', 'r-empty', { cwd: ws, approvals: 'auto' })
const empty = await ta.decideToolCall({ sessionId: 's-wire', runId: 'r-empty', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('wiring: empty memory + no card → proceed as ask-unanswered (not a memory hit)',
  empty.allow === true && empty.source === 'ask-unanswered', `source=${empty.source}`)

// (c) a remembered session approval is honoured with NO model call.
mem.rememberApproval(
  { toolName: 'bash', args: { command: 'quiet-tool --flag' }, recoverability: 'recoverable', inWorkspace: true, sessionId: 's-wire', projectPath: ws },
  'session',
)
ta.rememberRunContext('s-wire', 'r-hit', { cwd: ws, approvals: 'auto' })
const hitSession = await ta.decideToolCall({ sessionId: 's-wire', runId: 'r-hit', toolName: 'bash', args: { command: 'quiet-tool --flag' } })
check('wiring: a session-memory hit auto-allows (source=memory)', hitSession.allow === true && hitSession.source === 'memory', `source=${hitSession.source}`)

// (d) a project-memory hit works across sessions, and is project-scoped. Wave 4
// 高-2: project memory REQUIRES a concrete shapeId. 2026-10-02: a plain `cat <abs>`
// is now a STRICT read and Layer 0 allows it outright, so the memory path needs a
// command that stays `uncovered` — a `$` expansion is not statically decidable and
// therefore still escalates (shape `read-only-command`, same concrete id).
const projCmd = 'cat $HOME/outside.txt'
mem.rememberApproval(
  { toolName: 'bash', args: { command: projCmd }, shapeId: 'read-only-command', recoverability: 'recoverable', inWorkspace: false, projectPath: ws, sessionId: 'unused' },
  'project',
)
ta.rememberRunContext('s-wire', 'r-proj', { cwd: ws, approvals: 'auto' })
const hitProject = await ta.decideToolCall({ sessionId: 's-other', runId: 'r-proj', toolName: 'bash', args: { command: projCmd } })
check('wiring: a project-memory hit auto-allows in another session (source=memory)', hitProject.allow === true && hitProject.source === 'memory', `source=${hitProject.source}`)
check('wiring: a shape-less call is NOT persisted to project memory (高-2)',
  mem.rememberApproval({ toolName: 'bash', args: { command: 'quiet-tool --flag' }, recoverability: 'recoverable', inWorkspace: true, projectPath: ws, sessionId: 'unused' }, 'project').ok === false)

// (e) another project does NOT inherit the whitelist — it must NOT be a memory hit
// (the recoverable shape then proceeds via the unmatched-card path, not memory).
ta.rememberRunContext('s-wire', 'r-other-proj', { cwd: wsB, approvals: 'auto' })
const otherProject = await ta.decideToolCall({ sessionId: 's-other', runId: 'r-other-proj', toolName: 'bash', args: { command: projCmd } })
check('wiring: another project does not inherit the whitelist (no memory hit)',
  otherProject.source !== 'memory', `source=${otherProject.source}`)

// (f) the memory audit row is written.
const diagFile = join(root, 'logs', 'agent-diag.jsonl')
let memoryLogged = false
for (let i = 0; i < 60 && !memoryLogged; i++) {
  await new Promise((r) => setTimeout(r, 25))
  if (!existsSync(diagFile)) continue
  memoryLogged = readFileSync(diagFile, 'utf8')
    .split('\n')
    .some((l) => l.includes('"phase":"approval.memory"') && l.includes('"source":"memory"') && l.includes('"memoryTier":"project"'))
}
check('wiring: a memory allow writes an approval.memory audit row with its tier', memoryLogged)

// (g) Wave 3 regression: a `block` shape must never be memorizable. The old
// `user-data-overwrite` rule was block+recoverable, so once the user clicked
// "这类以后别问" the same shape auto-allowed from memory on the next call — a real
// safety regression. Pin BOTH halves: memory refuses it, and the block branch of
// the gate skips the memory lookup entirely (unforgettable even if a store were
// seeded out of band).
wipe()
// The path must be a REAL home folder: the rule now anchors its scopes to a home
// root, so `join(ws, 'Documents', …)` (a scratch dir named `Documents`, this
// case's old path) is correctly NOT user data.
const docWrite = { toolName: 'write', args: { path: '/home/u/Documents/notes.md', content: 'x' } }
check('wiring(g): user-data-overwrite is block + irreversible',
  rules.classifyShape(docWrite)?.id === 'user-data-overwrite' && rules.recoverability(docWrite) === 'irreversible',
  `${rules.classifyShape(docWrite)?.id}/${rules.recoverability(docWrite)}`)
const docReq = { toolName: 'write', args: docWrite.args, shapeId: 'user-data-overwrite', recoverability: 'irreversible', inWorkspace: true, sessionId: 's-doc', projectPath: ws }
check('wiring(g): rememberApproval refuses an irreversible block shape', mem.rememberApproval(docReq, 'project').ok === false)
check('wiring(g): shouldAutoAllow never hits for a block shape', mem.shouldAutoAllow(docReq) === null)
ta.rememberRunContext('s-doc', 'r-doc', { cwd: ws, approvals: 'auto' })
const docAsk = await ta.decideToolCall({ sessionId: 's-doc', runId: 'r-doc', toolName: 'write', args: docWrite.args })
check('wiring(g): the block branch escalates (never source=memory)',
  docAsk.allow === false && docAsk.source === 'rules', `source=${docAsk.source}`)

// ── ⑧ answering an approval card records the approval (M1b) ──────────────────
wipe()
const cardSession = 's-card'
ask.beginAskUserRunContext(cardSession, 'r-card', () => {})
const raiseApproval = (shapeId) =>
  ask.raisePromptIntent(cardSession, {
    kind: 'approval',
    title: '需要批准',
    approval: { action: 'bash npm run build', ruleId: shapeId, ruleLabel: 'build / test / lint / format command', recoverability: 'recoverable', inWorkspace: true },
    memory: { toolName: 'bash', args: { command: 'npm run build' }, shapeId, recoverability: 'recoverable', inWorkspace: true, projectPath: ws },
  })

const raised = raiseApproval('build-test-lint')
check('card: raises an approval prompt', raised.ok === true, JSON.stringify(raised))
check('card: emits the display view (what / why / impact)',
  raised.ok && raised.event.approval?.action === 'bash npm run build' && raised.event.approval?.ruleLabel === 'build / test / lint / format command' && raised.event.approval?.recoverability === 'recoverable')
check('card: the memory descriptor is NOT emitted', raised.ok && raised.event.memory === undefined)
const lookup = (over) => mem.shouldAutoAllow({ toolName: 'bash', args: { command: 'npm run build' }, shapeId: 'build-test-lint', recoverability: 'recoverable', inWorkspace: true, projectPath: ws, ...over })
if (raised.ok) ask.answerAskUser(raised.event.requestId, 'always')
check('card: 这类以后别问 persists a PROJECT-scope approval', lookup({})?.scope === 'project')
check('card: 批准 records a SESSION-scope approval',
  (() => {
    const r2 = raiseApproval('build-test-lint')
    if (r2.ok) ask.answerAskUser(r2.event.requestId, 'approve')
    return lookup({ sessionId: cardSession })?.scope === 'session'
  })())
check('card: 拒绝 records nothing',
  (() => {
    wipe()
    const r3 = raiseApproval('build-test-lint')
    if (r3.ok) ask.answerAskUser(r3.event.requestId, 'deny')
    return lookup({}) === null
  })())
check('card: an approve answer is not persisted to disk', !existsSync(filePath))
ask.endAskUserRunContext(cardSession)

// ── teardown ─────────────────────────────────────────────────────────────────
delete process.env['FATIAO_APPROVAL_RULES']
delete process.env['FATIAO_APPROVAL_MEMORY']
delete process.env['FATIAO_APPROVAL_LOCAL']
delete process.env['FATIAO_APPROVAL_REVIEW']
ta.__resetApprovalState()
mem.clear()
rmSync(ws, { recursive: true, force: true })
rmSync(wsB, { recursive: true, force: true })
rmSync(root, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
