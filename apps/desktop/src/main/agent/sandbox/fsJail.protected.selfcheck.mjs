#!/usr/bin/env node
/**
 * fsJail protected-host-path selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/fsJail.protected.selfcheck.mjs
 *
 * Why: the worker's fs jail whitelist includes <dataRoot> subtrees, but host
 * config/credentials/plugin code must stay unwritable even when a root covers
 * them. A2 adds an explicit deny policy checked BEFORE root containment.
 */
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installFsJail, uninstallFsJail, isProtectedWritePath } from './fsJail.ts'

let passed = 0
function ok(label, fn) {
  try {
    fn()
    passed++
    console.log('PASS:', label)
  } catch (err) {
    console.error('FAIL:', label, '-', err?.message ?? err)
    process.exitCode = 1
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-fsjail-protected-'))
const sessionCwd = join(dataRoot, 'sessions', 's1')
mkdirSync(sessionCwd, { recursive: true })
mkdirSync(join(dataRoot, 'agent', 'plugins', 'foo', 'data'), { recursive: true })
mkdirSync(join(dataRoot, 'agent', 'skills', 'custom'), { recursive: true })
mkdirSync(join(dataRoot, 'bots'), { recursive: true })

const deniedTargets = [
  ['settings.json', join(dataRoot, 'settings.json')],
  ['settings.json sibling .bak', join(dataRoot, 'settings.json.bak')],
  ['settings.json sibling .tmp', join(dataRoot, 'settings.json.tmp-1-2')],
  ['bots.json', join(dataRoot, 'bots.json')],
  ['bots/bots.json', join(dataRoot, 'bots', 'bots.json')],
  ['bots/bots.json.bak', join(dataRoot, 'bots', 'bots.json.bak')],
  ['agent/credentials.enc', join(dataRoot, 'agent', 'credentials.enc')],
  ['agent/credentials.enc.tmp', join(dataRoot, 'agent', 'credentials.enc.tmp-9')],
  ['agent/auth.json', join(dataRoot, 'agent', 'auth.json')],
  ['agent/models.json', join(dataRoot, 'agent', 'models.json')],
  ['agent/mcp.json', join(dataRoot, 'agent', 'mcp.json')],
  ['agent/custom-models.json', join(dataRoot, 'agent', 'custom-models.json')],
  ['plugin backend.js', join(dataRoot, 'agent', 'plugins', 'foo', 'backend.js')],
  ['plugin config.json', join(dataRoot, 'agent', 'plugins', 'foo', 'config.json')],
  ['plugins disabled.json', join(dataRoot, 'agent', 'plugins', 'disabled.json')],
]
const allowedTargets = [
  ['session cwd', join(sessionCwd, 'out.txt')],
  ['agent custom skill', join(dataRoot, 'agent', 'skills', 'custom', 'x.md')],
  ['plugin data state.json', join(dataRoot, 'agent', 'plugins', 'foo', 'data', 'state.json')],
]

for (const [label, target] of deniedTargets) {
  ok(`isProtectedWritePath denies ${label}`, () => {
    assert.equal(isProtectedWritePath(target, dataRoot), true)
  })
}
for (const [label, target] of allowedTargets) {
  ok(`isProtectedWritePath allows ${label}`, () => {
    assert.equal(isProtectedWritePath(target, dataRoot), false)
  })
}

ok('installFsJail with dataRoot option installs', () => {
  assert.equal(installFsJail([dataRoot, sessionCwd], { dataRoot }), true)
})

try {
  // pre-create protected files so write attempts reach the jail monkeypatch
  const originalContent = new Map([
    [join(dataRoot, 'settings.json'), '{}'],
    [join(dataRoot, 'agent', 'mcp.json'), '{}'],
    [join(dataRoot, 'agent', 'credentials.enc'), 'sealed'],
    [join(dataRoot, 'agent', 'plugins', 'foo', 'backend.js'), 'export function register() {}'],
  ])
  for (const [path, content] of originalContent) mkdirSync(join(path, '..'), { recursive: true })
  // write via the default namespace, not a named ESM binding captured before install
  for (const [path, content] of originalContent) {
    // temporarily bypass? files aren't created yet; use unpatched only after? use current patched allowed dirs no
  }
  uninstallFsJail()
  for (const [path, content] of originalContent) fs.writeFileSync(path, content)
  assert.equal(installFsJail([dataRoot, sessionCwd], { dataRoot }), true)

  for (const [label, target] of deniedTargets) {
    ok(`writeFileSync denied: ${label}`, () => {
      let threw = false
      try {
        fs.writeFileSync(target, 'pwned')
      } catch (err) {
        threw = /E_SANDBOX_DENIED/.test(String(err?.message ?? err))
      }
      assert.equal(threw, true)
      if (originalContent.has(target)) {
        assert.equal(fs.readFileSync(target, 'utf8'), originalContent.get(target))
      } else {
        assert.equal(fs.existsSync(target), false)
      }
    })
  }

  for (const [label, target] of allowedTargets) {
    ok(`writeFileSync allowed: ${label}`, () => {
      fs.writeFileSync(target, 'ok-' + label)
      assert.equal(fs.readFileSync(target, 'utf8'), 'ok-' + label)
    })
  }
} finally {
  uninstallFsJail()
  rmSync(dataRoot, { recursive: true, force: true })
}

if (process.exitCode) {
  console.error('fsJail.protected.selfcheck FAILED')
  process.exit(1)
}
console.log(`fsJail.protected.selfcheck PASSED (${passed} assertions)`)
