#!/usr/bin/env node
// Plain-node selfcheck: memory remove accepts exact stored text, trimmed text,
// and the metadata-stripped bare body (the agent/UI normally has the bare one).
// Run: node apps/desktop/resources/plugins/memory/removeMatch.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const store = await import(fileURLToPath(new URL('./memoryStore.js', import.meta.url)))
const dir = mkdtempSync(join(tmpdir(), 'memory-remove-match-'))
try {
  assert.equal(store.addMemoryEntry(dir, 'memory', 'bare body', { metadata: { created: '2026-10-01' } }).ok, true)
  const removedBare = store.removeMemoryEntry(dir, 'memory', 'bare body')
  assert.equal(removedBare.removed, true)
  assert.equal(store.listMemoryEntries(dir).counts.memory, 0)

  assert.equal(store.addMemoryEntry(dir, 'memory', 'stored exact').ok, true)
  const removedExact = store.removeMemoryEntry(dir, 'memory', 'stored exact')
  assert.equal(removedExact.removed, true)

  assert.equal(store.addMemoryEntry(dir, 'memory', 'trim me').ok, true)
  const removedTrimmed = store.removeMemoryEntry(dir, 'memory', '  trim me \n')
  assert.equal(removedTrimmed.removed, true)

  assert.throws(
    () => store.removeMemoryEntry(dir, 'memory', 'not stored'),
    /Memory entry not found/,
  )
  console.log('PASS: memory remove matches exact, trimmed, and metadata-stripped content')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
