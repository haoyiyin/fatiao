#!/usr/bin/env node
// Plain-node selfcheck: a non-existent file.search `path` is an error naming
// the path, not a misleading total:0. A valid directory stays empty (no error).
// Run: node apps/desktop/resources/plugins/file/fileSearchMissingPath.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mod = await import(fileURLToPath(new URL('./backend.js', import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'file-search-path-'))
try {
  process.env.FATIAO_DATA_ROOT = root
  mkdirSync(join(root, 'existing'), { recursive: true })
  const missing = mod.searchPathError('does-not-exist')
  assert.equal(missing, '路径不存在: does-not-exist')
  assert.equal(mod.searchPathError(join(root, 'existing')), '')
  assert.equal(mod.searchPathError('existing'), '')
  assert.equal(mod.searchPathError(''), '')
  console.log('PASS: file.search distinguishes a missing path from a valid empty path')
} finally {
  delete process.env.FATIAO_DATA_ROOT
  rmSync(root, { recursive: true, force: true })
}
