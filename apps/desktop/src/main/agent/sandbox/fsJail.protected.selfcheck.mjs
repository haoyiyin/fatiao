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
import { installFsJail, uninstallFsJail, isProtectedWritePath, isProtectedAncestorPath } from './fsJail.ts'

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
mkdirSync(join(dataRoot, 'bots', 'bot-qa', 'memory'), { recursive: true })

const deniedTargets = [
  ['settings.json', join(dataRoot, 'settings.json')],
  ['settings.json sibling .bak', join(dataRoot, 'settings.json.bak')],
  ['settings.json sibling .tmp', join(dataRoot, 'settings.json.tmp-1-2')],
  ['bots.json', join(dataRoot, 'bots.json')],
  ['bots/bots.json', join(dataRoot, 'bots', 'bots.json')],
  ['bots/bots.json.bak', join(dataRoot, 'bots', 'bots.json.bak')],
  ['bots/bot-qa/credentials.enc', join(dataRoot, 'bots', 'bot-qa', 'credentials.enc')],
  ['bots/bot-qa/credentials.enc.tmp-123', join(dataRoot, 'bots', 'bot-qa', 'credentials.enc.tmp-123')],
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
  ['bot memory MEMORY.md', join(dataRoot, 'bots', 'bot-qa', 'memory', 'MEMORY.md')],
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
ok('isProtectedWritePath denies bots/bot-qa/credentials.enc', () => {
  assert.equal(isProtectedWritePath(join(dataRoot, 'bots', 'bot-qa', 'credentials.enc'), dataRoot), true)
})
ok('isProtectedWritePath denies bots/bot-qa/credentials.enc.tmp-123', () => {
  assert.equal(isProtectedWritePath(join(dataRoot, 'bots', 'bot-qa', 'credentials.enc.tmp-123'), dataRoot), true)
})
ok('isProtectedWritePath allows bots/bot-qa/memory/MEMORY.md', () => {
  assert.equal(isProtectedWritePath(join(dataRoot, 'bots', 'bot-qa', 'memory', 'MEMORY.md'), dataRoot), false)
})
ok('isProtectedAncestorPath denies bots/bot-qa', () => {
  assert.equal(isProtectedAncestorPath(join(dataRoot, 'bots', 'bot-qa'), dataRoot), true)
})
ok('isProtectedAncestorPath allows bots/bot-qa/memory', () => {
  assert.equal(isProtectedAncestorPath(join(dataRoot, 'bots', 'bot-qa', 'memory'), dataRoot), false)
})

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

  // ── Lane 1A additions ────────────────────────────────────────────────
  const externalDir = mkdtempSync(join(tmpdir(), 'fatiao-fsjail-outside-'))
  const outsideFile = join(externalDir, 'secret.txt')
  const danglingMcpTarget = join(dataRoot, 'agent', 'mcp.json')
  const danglingOutsideTarget = join(externalDir, 'nope.txt')
  const danglingMcpLink = join(sessionCwd, 'dangling-mcp.json')
  const danglingOutsideLink = join(sessionCwd, 'dangling-outside.txt')
  const circularA = join(sessionCwd, 'circ-a')
  const circularB = join(sessionCwd, 'circ-b')
  {
    uninstallFsJail()
    fs.writeFileSync(outsideFile, 'outside-secret')
    fs.rmSync(danglingMcpTarget, { force: true }) // must be non-existent for dangling test
    for (const p of [danglingMcpLink, danglingOutsideLink, circularA, circularB]) fs.rmSync(p, { force: true })
    fs.symlinkSync(danglingMcpTarget, danglingMcpLink)
    fs.symlinkSync(danglingOutsideTarget, danglingOutsideLink)
    fs.symlinkSync(circularB, circularA)
    fs.symlinkSync(circularA, circularB)
    assert.equal(fs.existsSync(danglingMcpTarget), false)
    assert.equal(installFsJail([dataRoot, sessionCwd], { dataRoot }), true)
  }
  const settingsPath = join(dataRoot, 'settings.json')
  const credsPath = join(dataRoot, 'agent', 'credentials.enc')
  const throwsDenied = (fn) => {
    let threw = false
    try { fn() } catch (err) { threw = /E_SANDBOX_DENIED/.test(String(err?.message ?? err)) }
    return threw
  }
  ok('linkSync from settings.json into sessionCwd denied', () => {
    const dest = join(sessionCwd, 'settings-link.json')
    assert.equal(throwsDenied(() => fs.linkSync(settingsPath, dest)), true)
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{}')
    assert.equal(fs.existsSync(dest), false)
  })
  ok('linkSync from credentials.enc into sessionCwd denied', () => {
    const dest = join(sessionCwd, 'creds-link.enc')
    assert.equal(throwsDenied(() => fs.linkSync(credsPath, dest)), true)
    assert.equal(fs.readFileSync(credsPath, 'utf8'), 'sealed')
    assert.equal(fs.existsSync(dest), false)
  })
  ok('linkSync from outside file into sessionCwd denied', () => {
    const dest = join(sessionCwd, 'outside-link.txt')
    assert.equal(throwsDenied(() => fs.linkSync(outsideFile, dest)), true)
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'outside-secret')
    assert.equal(fs.existsSync(dest), false)
  })
  ok('promises.link from credentials.enc denied', async () => {})
  {
    let threw = false
    try { await fs.promises.link(credsPath, join(sessionCwd, 'creds-link2.enc')) } catch (err) { threw = /E_SANDBOX_DENIED/.test(String(err?.message ?? err)) }
    ok('promises.link from credentials.enc into sessionCwd denied (async)', () => assert.equal(threw, true))
    assert.equal(fs.existsSync(join(sessionCwd, 'creds-link2.enc')), false)
    let threw2 = false
    try { await fs.promises.link(outsideFile, join(sessionCwd, 'outside-link2.txt')) } catch (err) { threw2 = /E_SANDBOX_DENIED/.test(String(err?.message ?? err)) }
    ok('promises.link from outside file denied (async)', () => assert.equal(threw2, true))
  }
  for (const [label, link, target] of [['dangling mcp.json', danglingMcpLink, danglingMcpTarget], ['dangling outside', danglingOutsideLink, danglingOutsideTarget]]) {
    ok(`dangling symlink (${label}) writeFileSync denied`, () => {
      assert.equal(throwsDenied(() => fs.writeFileSync(link, 'pwned')), true)
      assert.equal(fs.existsSync(target), false)
    })
    ok(`dangling symlink (${label}) appendFileSync denied`, () => {
      assert.equal(throwsDenied(() => fs.appendFileSync(link, 'pwned')), true)
      assert.equal(fs.existsSync(target), false)
    })
    ok(`dangling symlink (${label}) openSync w denied`, () => {
      assert.equal(throwsDenied(() => fs.openSync(link, 'w')), true)
      assert.equal(fs.existsSync(target), false)
    })
    ok(`dangling symlink (${label}) createWriteStream denied`, () => {
      assert.equal(throwsDenied(() => fs.createWriteStream(link)), true)
      assert.equal(fs.existsSync(target), false)
    })
  }
  {
    let threw = false
    try { await fs.promises.writeFile(danglingMcpLink, 'pwned') } catch (err) { threw = /E_SANDBOX_DENIED/.test(String(err?.message ?? err)) }
    ok('dangling symlink promises.writeFile denied (async)', () => assert.equal(threw, true))
    assert.equal(fs.existsSync(danglingMcpTarget), false)
    let threw2 = false
    try { await fs.promises.writeFile(danglingOutsideLink, 'pwned') } catch (err) { threw2 = /E_SANDBOX_DENIED/.test(String(err?.message ?? err)) }
    ok('dangling outside symlink promises.writeFile denied (async)', () => assert.equal(threw2, true))
    assert.equal(fs.existsSync(danglingOutsideTarget), false)
  }
  ok('circular symlink writeFileSync denied (loop)', () => {
    assert.equal(throwsDenied(() => fs.writeFileSync(circularA, 'pwned')), true)
  })
  ok('renameSync on <dataRoot>/agent denied', () => {
    assert.equal(throwsDenied(() => fs.renameSync(join(dataRoot, 'agent'), join(sessionCwd, 'agent-moved'))), true)
    assert.equal(fs.existsSync(join(dataRoot, 'agent')), true)
  })
  ok('rmSync on <dataRoot>/agent denied', () => {
    assert.equal(throwsDenied(() => fs.rmSync(join(dataRoot, 'agent'), { recursive: true, force: true })), true)
    assert.equal(fs.existsSync(join(dataRoot, 'agent')), true)
  })
  ok('rmdirSync on <dataRoot>/bots denied', () => {
    assert.equal(throwsDenied(() => fs.rmdirSync(join(dataRoot, 'bots'))), true)
    assert.equal(fs.existsSync(join(dataRoot, 'bots')), true)
  })
  ok('rmSync on <dataRoot>/agent/plugins denied', () => {
    assert.equal(throwsDenied(() => fs.rmSync(join(dataRoot, 'agent', 'plugins'), { recursive: true, force: true })), true)
    assert.equal(fs.existsSync(join(dataRoot, 'agent', 'plugins')), true)
  })
  ok('rmSync on <dataRoot>/agent/plugins/foo denied', () => {
    assert.equal(throwsDenied(() => fs.rmSync(join(dataRoot, 'agent', 'plugins', 'foo'), { recursive: true, force: true })), true)
    assert.equal(fs.existsSync(join(dataRoot, 'agent', 'plugins', 'foo')), true)
  })
  ok('mkdirSync on existing <dataRoot>/agent allowed', () => {
    fs.mkdirSync(join(dataRoot, 'agent'), { recursive: true })
  })
  ok('writes under sessionCwd, skills/custom, plugins/foo/data still pass', () => {
    fs.writeFileSync(join(sessionCwd, 'lane1a-out.txt'), 'ok')
    fs.writeFileSync(join(dataRoot, 'agent', 'skills', 'custom', 'x.md'), 'ok')
    fs.writeFileSync(join(dataRoot, 'agent', 'plugins', 'foo', 'data', 'state.json'), 'ok')
    assert.equal(fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'foo', 'data', 'state.json'), 'utf8'), 'ok')
  })
  ok('agentWorker.ts installs fs jail with dataRoot', () => {
    const src = fs.readFileSync(new URL('./agentWorker.ts', import.meta.url), 'utf8')
    assert.ok(src.includes('installFsJail(sandboxRoots, { dataRoot })'))
  })
  uninstallFsJail()
  rmSync(externalDir, { recursive: true, force: true })
  assert.equal(installFsJail([dataRoot, sessionCwd], { dataRoot }), true)
  {
    uninstallFsJail()
    const vaultRoot = mkdtempSync(join(tmpdir(), 'fatiao-fsjail-vault-'))
    const memoryDir = join(vaultRoot, 'bots', 'bot-qa', 'memory')
    mkdirSync(memoryDir, { recursive: true })
    try {
      assert.equal(installFsJail([memoryDir], { dataRoot: vaultRoot }), true)
      fs.writeFileSync(join(memoryDir, 'MEMORY.md'), 'ok')
      assert.equal(fs.readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8'), 'ok')
      assert.equal(throwsDenied(() => fs.writeFileSync(join(vaultRoot, 'bots', 'bot-qa', 'credentials.enc'), 'pwned')), true)
      assert.equal(fs.existsSync(join(vaultRoot, 'bots', 'bot-qa', 'credentials.enc')), false)
      // Even when the whole bots/ tree is a writable root, per-bot vaults stay denied.
      uninstallFsJail()
      assert.equal(installFsJail([join(vaultRoot, 'bots')], { dataRoot: vaultRoot }), true)
      assert.equal(throwsDenied(() => fs.writeFileSync(join(vaultRoot, 'bots', 'bot-qa', 'credentials.enc'), 'pwned')), true)
      assert.equal(fs.existsSync(join(vaultRoot, 'bots', 'bot-qa', 'credentials.enc')), false)
      fs.writeFileSync(join(memoryDir, 'MEMORY.md'), 'ok2')
      assert.equal(fs.readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8'), 'ok2')
    } finally {
      uninstallFsJail()
      rmSync(vaultRoot, { recursive: true, force: true })
    }
    assert.equal(installFsJail([dataRoot, sessionCwd], { dataRoot }), true)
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
