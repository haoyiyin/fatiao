#!/usr/bin/env node
/**
 * session:loadTranscript — transcript resolution must follow the pi session leaf
 * pointer (leaf path), not replay every branch stored in the jsonl file.
 *
 * The bug this pins (#88): after an edit-and-rerun the file keeps the abandoned
 * branch; a loader that builds context from "all branches" would re-render the
 * edited-away turn on reload/restart.
 *
 * NOTE on pi semantics (measured with the pinned pi build): the free function
 * `buildSessionContext(entries)` — called with no leaf id — falls back to the
 * LAST entry in the file, and `SessionManager.open()` sets its leaf to that same
 * last entry. On a *reloaded* manager both forms therefore coincide (they both
 * follow the live branch). The instance method is still the correct primitive
 * because it honours an explicitly moved leaf pointer, including a null leaf
 * (resetLeaf), where the free form's last-entry fallback replays the abandoned
 * path. Tests 1-3 pin both facts.
 */
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SESSION_IPC = join(HERE, 'sessionIpc.ts')

let passed = 0
const failures = []
function ok(cond, label) {
  if (cond) {
    passed++
    console.log(`  ok - ${label}`)
  } else {
    failures.push(label)
    console.log(`  FAIL - ${label}`)
  }
}

const msg = (role, text, extra = {}) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now(), ...extra })
const asText = (messages) => JSON.stringify(messages)

const { SessionManager, buildSessionContext } = await import('@earendil-works/pi-coding-agent')

// ── 1. reloaded manager: leaf path excludes the abandoned branch ──────────────
const cwd = mkdtempSync(join(tmpdir(), 'ft-lane2-leaf-'))
try {
  const transcriptDir = join(cwd, 'transcripts')
  const sm = SessionManager.create(cwd, transcriptDir)
  sm.appendMessage(msg('user', 'u1'))
  sm.appendMessage(msg('assistant', 'a1'))
  // edit-and-rerun: move the leaf back before the first user turn (u1 is root →
  // resetLeaf), then append the edited turn as a sibling branch.
  sm.resetLeaf()
  sm.appendMessage(msg('user', 'u2'))
  sm.appendMessage(msg('assistant', 'a2'))
  const file = sm.getSessionFile()

  const reopened = SessionManager.open(file, transcriptDir, cwd)
  const leafCtx = asText(reopened.buildSessionContext().messages)

  console.log('[1] reopened manager, leaf-path context')
  ok(leafCtx.includes('u2'), 'leaf path contains the edited turn (u2)')
  ok(!leafCtx.includes('u1'), 'leaf path does NOT contain the abandoned turn (u1)')
  ok(!leafCtx.includes('a1'), 'leaf path does NOT contain the abandoned response (a1)')

  // ── 2. the whole-file/free form on a reloaded manager is NOT the bug ───────
  // Documents the measured pi behaviour: after open(), leafId == last file entry,
  // and buildSessionContext() falls back to that same entry when leafId is
  // undefined — so the free form cannot be distinguished here. If this flips,
  // the root-cause note in the lane report must be revisited.
  const wholeFileCtx = asText(buildSessionContext(reopened.getEntries()).messages)
  console.log('[2] reloaded manager, free whole-file form (premise check)')
  ok(!wholeFileCtx.includes('u1'), 'whole-file form on a reloaded manager does NOT replay the abandoned turn')

  // ── 3. the genuine difference: instance honours an explicitly null leaf ────
  const live = SessionManager.create(mkdtempSync(join(tmpdir(), 'ft-lane2-live-')), join(cwd, 'live-transcripts'))
  live.appendMessage(msg('user', 'u1'))
  live.appendMessage(msg('assistant', 'a1'))
  live.resetLeaf()
  const liveLeaf = live.buildSessionContext().messages
  const liveWhole = buildSessionContext(live.getEntries()).messages
  console.log('[3] live manager after resetLeaf (leaf-id vs last-entry fallback)')
  ok(liveLeaf.length === 0, 'instance method returns the empty leaf path after resetLeaf')
  ok(asText(liveWhole).includes('u1'), 'free whole-file form falls back to the last entry and replays the abandoned turn')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}

// ── 4. shape: session:loadTranscript uses the leaf-path form ──────────────────
const src = readFileSync(SESSION_IPC, 'utf8')
const at = src.indexOf("'session:loadTranscript'")
const next = src.indexOf('ipcMain.handle(', at + 1)
const region = at === -1 ? '' : src.slice(at, next === -1 ? at + 2400 : next)
console.log('[4] sessionIpc.ts session:loadTranscript handler shape')
ok(at !== -1, 'handler session:loadTranscript is present')
ok(region.includes('sm.buildSessionContext()'), 'handler builds context via the leaf-path instance method')
ok(!region.includes('buildSessionContext(sm.getEntries())'), 'handler does not keep the whole-file call shape')

console.log(`\nsessionIpc.transcriptLeaf.selfcheck: ${passed} passed, ${failures.length} failed`)
if (failures.length) {
  console.error('failed assertions:\n - ' + failures.join('\n - '))
  process.exit(1)
}
