#!/usr/bin/env node
/**
 * piSessionStore selfcheck — run:
 *   node apps/desktop/src/main/agent/piSessionStore.selfcheck.mjs
 *
 * Covers the edit-and-rerun context invariant: moving the session leaf does NOT
 * update a live session's model context. `SessionManager.branch()/resetLeaf()`
 * only move the FILE leaf pointer, while the LLM context is
 * `agent.state.messages` — so a resident session that is only re-pointed keeps
 * replaying the edited-away turn (bug: "editing a message does not remove the
 * old content from the conversation context").
 *
 * Uses the real pi SessionManager (plain node) + the real helper; no electron.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only rewrite OUR extensionless relative imports. A global rewrite also
    // hits pi's own dist files (which are .js) and breaks them.
    if (
      /[\\/]src[\\/]main[\\/]agent[\\/]/.test(context.parentURL ?? '') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { SessionManager } = await import('@earendil-works/pi-coding-agent')
const { rederiveAgentContext, findLastUserEntryParentId, ensureTranscriptDir, resolveTranscriptDir } = await import(
  './piSessionStore.ts'
)

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${detail}` : '')
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-pisessionstore-'))
const cwd = join(root, 'session-cwd')
const dir = ensureTranscriptDir(cwd)

const user = { role: 'user', content: [{ type: 'text', text: '原始问题' }], timestamp: Date.now() }
const assistant = {
  role: 'assistant',
  content: [{ type: 'text', text: '原始回答' }],
  timestamp: Date.now(),
}

try {
  const manager = SessionManager.create(cwd, dir)
  manager.appendMessage(user)
  manager.appendMessage(assistant)

  check('baseline context carries both turns', manager.buildSessionContext().messages.length === 2, String(manager.buildSessionContext().messages.length))
  check('last user entry is the root', findLastUserEntryParentId(manager).kind === 'root')

  // The bug shape: a resident session holds the old messages in memory, the
  // manager only moves its leaf pointer — the two now disagree.
  const resident = { agent: { state: { messages: [user, assistant] } } }
  manager.resetLeaf()
  check('leaf move alone leaves the live context stale', resident.agent.state.messages.length === 2)
  check('manager context after resetLeaf drops the abandoned turn', manager.buildSessionContext().messages.length === 0)

  // The fix: re-derive the live context from the (re-pointed) manager.
  rederiveAgentContext(resident, manager)
  check('rederiveAgentContext drops the abandoned turn', resident.agent.state.messages.length === 0, String(resident.agent.state.messages.length))

  // Edit of a non-first turn: leaf moves to the user entry's parent, so the
  // context keeps the earlier turns and loses the edited one + its reply.
  const m2 = SessionManager.create(cwd, join(root, 'cwd2'))
  m2.appendMessage(user)
  m2.appendMessage(assistant)
  m2.appendMessage({ role: 'user', content: [{ type: 'text', text: '第二个问题' }], timestamp: Date.now() })
  m2.appendMessage({ role: 'assistant', content: [{ type: 'text', text: '第二个回答' }], timestamp: Date.now() })
  const target = findLastUserEntryParentId(m2)
  check('second turn resolves to a branch parent', target.kind === 'branch')
  if (target.kind === 'branch') m2.branch(target.parentId)
  const live2 = { agent: { state: { messages: [user, assistant, { role: 'user' }, { role: 'assistant' }] } } }
  rederiveAgentContext(live2, m2)
  check('branch re-derive keeps only the pre-edit turns', live2.agent.state.messages.length === 2, String(live2.agent.state.messages.length))

  // Defensive: a missing/odd session has no live context to re-point → no-op.
  rederiveAgentContext(undefined, manager)
  rederiveAgentContext({}, manager)
  check('helper tolerates a missing session (nothing to re-point)', true)

  // FAIL CLOSED: when a LIVE session exists and the context cannot be rebuilt,
  // continuing would silently restore the very bug this helper fixes (the
  // edited-away turn keeps influencing later prompts). The throw is what makes
  // both call sites abort the run instead of answering from a stale context.
  const warn = console.error
  console.error = () => {}
  let threw = false
  try {
    rederiveAgentContext({ agent: { state: { messages: [user] } } }, {
      buildSessionContext: () => { throw new Error('boom') },
    })
  } catch {
    threw = true
  } finally {
    console.error = warn
  }
  check('rebuild failure on a live session throws (fail closed)', threw)

  // Wiring guard: BOTH run paths must call the helper right after the leaf move.
  const main = readFileSync(new URL('./piSession.ts', import.meta.url), 'utf8')
  const worker = readFileSync(new URL('./sandbox/agentWorker.ts', import.meta.url), 'utf8')
  check('inproc path re-derives the context', /if \(opts\.editLastUser\)[\s\S]{0,900}rederiveAgentContext\(session, sessionManager\)/.test(main))
  // The worker picks the serving session later (reuse vs fresh). The call must
  // sit AFTER both branch assignments — otherwise it would re-point the wrong
  // session (e.g. the stale pooled one).
  const branchAnchors = ['session = activeSession', 'session = created.session'].map((needle) =>
    worker.indexOf(needle),
  )
  const workerCall = worker.indexOf('rederiveAgentContext(session, sessionManager)')
  check(
    'sandbox worker re-derives AFTER the session-selection branch',
    branchAnchors.every((a) => a !== -1 && workerCall > a),
    `anchors=${branchAnchors.join(',')} call=${workerCall}`,
  )
  check('sandbox worker still moves the leaf for editLastUser', /if \(start\.editLastUser\)/.test(worker))

  // ── A-class layout: rename + legacy fallback on the transcript dir ──
  check('write path creates transcripts/ (never pi-sessions/)', dir === join(cwd, 'transcripts'))

  const layoutRoot = join(root, 'layout')
  mkdirSync(join(layoutRoot, 'pi-sessions'), { recursive: true })
  writeFileSync(join(layoutRoot, 'pi-sessions', 'old.jsonl'), '{}\n', 'utf8')
  check(
    'read falls back to the legacy pi-sessions dir while the new one is absent',
    resolveTranscriptDir(layoutRoot) === join(layoutRoot, 'pi-sessions'),
  )
  const ensured = ensureTranscriptDir(layoutRoot)
  check(
    'first write migrates legacy → transcripts without losing the transcript',
    ensured === join(layoutRoot, 'transcripts') &&
      existsSync(join(layoutRoot, 'transcripts', 'old.jsonl')) &&
      !existsSync(join(layoutRoot, 'pi-sessions')),
  )
  check(
    'read resolves to the new dir after the migration (idempotent)',
    resolveTranscriptDir(layoutRoot) === join(layoutRoot, 'transcripts') &&
      ensureTranscriptDir(layoutRoot) === join(layoutRoot, 'transcripts'),
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? 'piSessionStore: all passed' : `piSessionStore: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
