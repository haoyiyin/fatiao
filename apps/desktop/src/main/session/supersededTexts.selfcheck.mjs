#!/usr/bin/env node
/**
 * supersededTexts — the loader must report the texts pi logged on an ABANDONED
 * branch (edit-and-rerun), so `projectSessionView` can refuse to re-synthesize
 * them from a stale ui-event (#88: the edited-away turn came back after reload).
 *
 * Fixture is a real pi session file: u1/a1, then resetLeaf + u2/a2 (exactly what
 * the app's edit-and-rerun does — the lane-2 note measured that pi keeps the
 * abandoned branch on disk and only moves the leaf pointer).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionManager } from '@earendil-works/pi-coding-agent'
import { collectSupersededTexts, entryRoleText, leafEntryIds } from './supersededTexts.ts'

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

const msg = (role, text) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now() })

const cwd = mkdtempSync(join(tmpdir(), 'ft-superseded-'))
try {
  const transcriptDir = join(cwd, 'transcripts')
  const sm = SessionManager.create(cwd, transcriptDir)
  sm.appendMessage(msg('user', 'u1'))
  sm.appendMessage(msg('assistant', 'a1'))
  sm.resetLeaf() // edit-and-rerun: leaf moves back before u1
  sm.appendMessage(msg('user', 'u2'))
  sm.appendMessage(msg('assistant', 'a2'))

  const reopened = SessionManager.open(sm.getSessionFile(), transcriptDir, cwd)

  console.log('[1] abandoned branch is reported')
  const sup = collectSupersededTexts(reopened)
  const roles = sup.map((s) => `${s.role}:${s.prefix}`).sort()
  ok(roles.includes('user:u1'), 'abandoned user turn u1 is reported')
  ok(roles.includes('assistant:a1'), 'abandoned assistant turn a1 is reported')
  ok(!roles.some((r) => r.endsWith(':u2')), 'leaf turn u2 is NOT reported')
  ok(!roles.some((r) => r.endsWith(':a2')), 'leaf turn a2 is NOT reported')

  console.log('[2] leaf walk + entry text extraction')
  const entries = reopened.getEntries()
  const leaf = leafEntryIds(entries, reopened.getLeafId())
  ok(!leaf.has(String(entries[0].id)) || entries.length === 2, 'leaf set excludes the abandoned root when a branch exists')
  ok(entryRoleText(entries[0])?.text === 'u1', 'entryRoleText reads a block-array message')
  ok(entryRoleText({ role: 'user', content: [] }) === null, 'text-less entry yields null (no empty prefix)')
  ok(entryRoleText({ message: { role: 'tool', content: 'x' } }) === null, 'non user/assistant roles are ignored')

  console.log('[3] a clean session reports nothing')
  const clean = SessionManager.create(mkdtempSync(join(tmpdir(), 'ft-superseded-clean-')), join(cwd, 'clean-transcripts'))
  clean.appendMessage(msg('user', 'only'))
  ok(collectSupersededTexts(clean).length === 0, 'no abandoned branch -> empty supersede list')

  console.log('[4] defensive: missing pi surface degrades to empty, never throws')
  ok(collectSupersededTexts({}).length === 0, 'manager without getEntries -> empty')
  ok(collectSupersededTexts({ getEntries: () => { throw new Error('boom') } }).length === 0, 'throwing manager -> empty')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}

console.log(`\nsupersededTexts.selfcheck: ${passed} passed, ${failures.length} failed`)
if (failures.length) {
  console.error('failed assertions:\n - ' + failures.join('\n - '))
  process.exit(1)
}
