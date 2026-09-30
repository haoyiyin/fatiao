/**
 * Smoke test for fsJail.
 * Run: node node_modules/tsx/dist/cli.mjs --tsconfig apps/desktop/tsconfig.node.json apps/desktop/src/main/agent/sandbox/fsJail.smoke.ts
 * Delete after verification.
 */

import { createRequire } from 'module'
import * as path from 'path'
import * as os from 'os'

const nodeRequire = createRequire(import.meta.url)
const fs = nodeRequire('fs') as typeof import('fs')

// Pre-patch references: simulate an attacker's unjailed fs when swapping a
// symlink between the jail's canonicalize-time and write-time.
const rawMkdirSync = fs.mkdirSync.bind(fs)
const rawRmdirSync = fs.rmdirSync.bind(fs)
const rawSymlinkSync = fs.symlinkSync.bind(fs)

import { installFsJail, uninstallFsJail, isFsJailInstalled, isPathUnderSafe, canonicalizePath } from './fsJail'

const TS = Date.now()
const SESSION = path.join(os.tmpdir(), 'fatiao-fsjail-session-' + TS)
const TRANSCRIPTS = path.join(SESSION, 'transcripts')
const PRIVATE_TMP = path.join(os.tmpdir(), 'fatiao-fsjail-private-' + TS)
const DATA_ROOT = path.join(os.tmpdir(), 'fatiao-fsjail-dataroot-' + TS)
// Pack-owned runtime stores live in agent/plugins/<slug>/data now (the
// agent/memory + agent/harness host trees are gone). The jail's roots still
// include agent/plugins, so these subtrees stay writable.
const MEMORY = path.join(DATA_ROOT, 'agent', 'plugins', 'memory', 'data')
const HARNESS = path.join(DATA_ROOT, 'agent', 'plugins', 'evolution', 'data')
const SKILLS = path.join(DATA_ROOT, 'agent', 'skills')
const OUTSIDE = path.join(os.tmpdir(), 'fatiao-fsjail-outside-' + TS)

// Pre-opened fd outside the jail: numeric-fd writes must stay passthrough.
let outsideFd: number | null = null

function setup(): void {
  for (const d of [SESSION, TRANSCRIPTS, PRIVATE_TMP, DATA_ROOT, OUTSIDE]) {
    fs.mkdirSync(d, { recursive: true })
  }
  for (const d of [MEMORY, HARNESS, SKILLS]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.mkdirSync(path.join(SKILLS, 'custom'), { recursive: true })
  // Seed read + fd-bypass files BEFORE jail install (writes outside are legal pre-jail).
  fs.writeFileSync(path.join(OUTSIDE, 'seed-read.txt'), 'seed-read-data')
  outsideFd = fs.openSync(path.join(OUTSIDE, 'fd-bypass.txt'), 'w')
}

function teardown(): void {
  if (outsideFd !== null) {
    try { fs.closeSync(outsideFd) } catch {}
    outsideFd = null
  }
  for (const d of [SESSION, PRIVATE_TMP, DATA_ROOT, OUTSIDE]) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch {}
  }
}

let passed = 0
let failed = 0

async function assertAsync(desc: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  PASS: ${desc}`)
  } catch (e: any) {
    failed++
    console.log(`  FAIL: ${desc} — ${e.message}`)
  }
}

function assert(desc: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  PASS: ${desc}`)
  } catch (e: any) {
    failed++
    console.log(`  FAIL: ${desc} — ${e.message}`)
  }
}

async function assertThrowsAsync(desc: string, fn: () => Promise<void>, expectContains: string): Promise<void> {
  try {
    await fn()
    failed++
    console.log(`  FAIL: ${desc} — expected throw, got no throw`)
  } catch (e: any) {
    if (e.message.includes(expectContains)) { passed++; console.log(`  PASS: ${desc}`) }
    else { failed++; console.log(`  FAIL: ${desc} — threw but message didn't contain "${expectContains}": ${e.message}`) }
  }
}

function assertThrows(desc: string, fn: () => void, expectContains: string): void {
  try {
    fn()
    failed++
    console.log(`  FAIL: ${desc} — expected throw, got no throw`)
  } catch (e: any) {
    if (e.message.includes(expectContains)) { passed++; console.log(`  PASS: ${desc}`) }
    else { failed++; console.log(`  FAIL: ${desc} — threw but message didn't contain "${expectContains}": ${e.message}`) }
  }
}

async function run(): Promise<void> {
  setup()

  console.log('\n--- Install ---')
  const installed = installFsJail([SESSION, TRANSCRIPTS, PRIVATE_TMP, MEMORY, HARNESS, SKILLS])
  assert('install returns true', () => { if (!installed) throw new Error('expected true') })
  assert('isFsJailInstalled returns true', () => { if (!isFsJailInstalled()) throw new Error('expected true') })

  const idem = installFsJail([SESSION, TRANSCRIPTS, PRIVATE_TMP, MEMORY, HARNESS, SKILLS])
  assert('install is idempotent (returns false)', () => { if (idem) throw new Error('expected false on second call') })

  console.log('\n--- Workspace-write roots: allowed ---')
  assert('writeFileSync in session cwd', () => fs.writeFileSync(path.join(SESSION, 'a.txt'), 'hello'))
  assert('writeFileSync in transcripts', () => fs.writeFileSync(path.join(TRANSCRIPTS, 'x.jsonl'), 'x'))
  assert('writeFileSync in private tmp', () => fs.writeFileSync(path.join(PRIVATE_TMP, 'tmp.txt'), 'x'))

  console.log('\n--- Fixed SoR subtrees: allowed ---')
  assert('writeFileSync in memory pack data', () => fs.writeFileSync(path.join(MEMORY, 'USER.md'), 'x'))
  assert('writeFileSync in evolution pack data', () => fs.writeFileSync(path.join(HARNESS, 'harness_state.json'), 'x'))
  assert('writeFileSync in agent/skills/custom', () => fs.writeFileSync(path.join(SKILLS, 'custom', 'x.md'), 'x'))

  console.log('\n--- dataRoot secrets: denied ---')
  assertThrows('writeFileSync agent/auth.json denied', () => fs.writeFileSync(path.join(DATA_ROOT, 'agent', 'auth.json'), 'x'), 'E_SANDBOX_DENIED')
  assertThrows('writeFileSync settings.json denied', () => fs.writeFileSync(path.join(DATA_ROOT, 'settings.json'), 'x'), 'E_SANDBOX_DENIED')
  assertThrows('mkdirSync in dataRoot denied', () => fs.mkdirSync(path.join(DATA_ROOT, 'agent'), { recursive: true }), 'E_SANDBOX_DENIED')

  console.log('\n--- Sync writes: allowed inside session root ---')
  assert('appendFileSync inside', () => fs.appendFileSync(path.join(SESSION, 'a.txt'), ' world'))
  assert('mkdirSync inside', () => fs.mkdirSync(path.join(SESSION, 'subdir'), { recursive: true }))
  assert('renameSync inside', () => {
    fs.writeFileSync(path.join(SESSION, 'src.txt'), 'x')
    fs.renameSync(path.join(SESSION, 'src.txt'), path.join(SESSION, 'dst.txt'))
  })
  assert('copyFileSync inside', () => fs.copyFileSync(path.join(SESSION, 'dst.txt'), path.join(SESSION, 'copy.txt')))
  assert('unlinkSync inside', () => fs.unlinkSync(path.join(SESSION, 'dst.txt')))
  assert('mkdtempSync inside', () => { const p = fs.mkdtempSync(path.join(SESSION, 'tmp-')); fs.rmdirSync(p) })

  console.log('\n--- Sync writes: blocked outside roots ---')
  assertThrows('writeFileSync outside', () => fs.writeFileSync(path.join(OUTSIDE, 'bad.txt'), 'x'), 'E_SANDBOX_DENIED')
  assertThrows('mkdirSync outside', () => fs.mkdirSync(path.join(OUTSIDE, 'bad-dir')), 'E_SANDBOX_DENIED')
  assertThrows('renameSync target outside', () => {
    fs.writeFileSync(path.join(SESSION, 'src2.txt'), 'x')
    fs.renameSync(path.join(SESSION, 'src2.txt'), path.join(OUTSIDE, 'bad-rename.txt'))
  }, 'E_SANDBOX_DENIED')
  assertThrows('copyFileSync target outside', () => fs.copyFileSync(path.join(SESSION, 'copy.txt'), path.join(OUTSIDE, 'bad-copy.txt')), 'E_SANDBOX_DENIED')
  assertThrows('unlinkSync outside', () => fs.unlinkSync(path.join(OUTSIDE, 'nonexistent.txt')), 'E_SANDBOX_DENIED')
  assertThrows('linkSync target outside', () => {
    fs.writeFileSync(path.join(SESSION, 'link-src.txt'), 'x')
    fs.linkSync(path.join(SESSION, 'link-src.txt'), path.join(OUTSIDE, 'bad-link.txt'))
  }, 'E_SANDBOX_DENIED')
  assertThrows('mkdtempSync outside', () => fs.mkdtempSync(path.join(OUTSIDE, 'tmp-')), 'E_SANDBOX_DENIED')

  console.log('\n--- fs.promises writes: allowed inside session root ---')
  await assertAsync('promises.writeFile inside', () => fs.promises.writeFile(path.join(SESSION, 'pro-a.txt'), 'hi'))
  await assertAsync('promises.mkdir inside', async () => { await fs.promises.mkdir(path.join(SESSION, 'pro-sub'), { recursive: true }) })
  await assertAsync('promises.rename inside', async () => {
    await fs.promises.writeFile(path.join(SESSION, 'pro-src.txt'), 'x')
    await fs.promises.rename(path.join(SESSION, 'pro-src.txt'), path.join(SESSION, 'pro-dst.txt'))
    await fs.promises.unlink(path.join(SESSION, 'pro-dst.txt'))
  })

  console.log('\n--- fs.promises writes: blocked outside roots ---')
  await assertThrowsAsync('promises.writeFile outside', () => fs.promises.writeFile(path.join(OUTSIDE, 'bad-pro.txt'), 'x'), 'E_SANDBOX_DENIED')
  await assertThrowsAsync('promises.mkdir outside', () => fs.promises.mkdir(path.join(OUTSIDE, 'bad-pro-dir')), 'E_SANDBOX_DENIED')
  await assertThrowsAsync('promises.rename target outside', async () => {
    await fs.promises.writeFile(path.join(SESSION, 'pro-src2.txt'), 'x')
    await fs.promises.rename(path.join(SESSION, 'pro-src2.txt'), path.join(OUTSIDE, 'bad-pro-rename.txt'))
  }, 'E_SANDBOX_DENIED')

  console.log('\n--- Symlink escape (prefix trick) ---')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const link = path.join(SESSION, 'esc-link')
  assert('symlinkSync inside root pointing outside is allowed', () => {
    fs.symlinkSync(DATA_ROOT, link, linkType)
  })
  assertThrows('writeFileSync through symlink pointing outside denied', () => {
    fs.writeFileSync(path.join(link, 'leak.txt'), 'x')
  }, 'E_SANDBOX_DENIED')
  assertThrows('mkdirSync through symlink pointing outside denied', () => {
    fs.mkdirSync(path.join(link, 'leak-dir'), { recursive: true })
  }, 'E_SANDBOX_DENIED')

  console.log('\n--- Reads NOT locked ---')
  assert('readFileSync outside still works', () => {
    const content = fs.readFileSync(path.join(OUTSIDE, 'seed-read.txt'), 'utf8')
    if (content !== 'seed-read-data') throw new Error('unexpected content: ' + content)
  })
  await assertAsync('promises.readFile outside still works', async () => {
    const content = await fs.promises.readFile(path.join(OUTSIDE, 'seed-read.txt'), 'utf8')
    if (content !== 'seed-read-data') throw new Error('unexpected content')
  })

  console.log('\n--- fd-based writes (passthrough) ---')
  assert('writeFileSync with fd outside root bypasses path jail', () => {
    if (outsideFd === null) throw new Error('outsideFd not opened')
    fs.writeFileSync(outsideFd, 'fd-bypass-data')
  })
  assert('writeFileSync with fd inside root works', () => {
    const fd = fs.openSync(path.join(SESSION, 'fd-test.txt'), 'w')
    try { fs.writeFileSync(fd, 'fd-data') } finally { fs.closeSync(fd) }
    const content = fs.readFileSync(path.join(SESSION, 'fd-test.txt'), 'utf8')
    if (content !== 'fd-data') throw new Error('fd write failed')
  })

  console.log('\n--- TOCTOU ancestor-swap (dev/ino walk) ---')
  const swapOutside1 = path.join(OUTSIDE, 'swap-outside-1')
  const swapOutside2 = path.join(OUTSIDE, 'swap-outside-2')
  // Simulate an attacker's unjailed fs: outside dirs + a link inside the root
  // pointing at the first outside dir.
  rawMkdirSync(swapOutside1, { recursive: true })
  rawMkdirSync(swapOutside2, { recursive: true })
  const swapLink = path.join(SESSION, 'toctou-link')
  rawSymlinkSync(swapOutside1, swapLink, linkType)

  // Step 1: resolve (canonicalize) the write target while link -> swapOutside1.
  const resolvedBeforeSwap = canonicalizePath(path.join(swapLink, 'leak.txt'))

  // Step 2: attacker swaps the ancestor link to a different outside dir mid-check.
  rawRmdirSync(swapLink)
  rawSymlinkSync(swapOutside2, swapLink, linkType)

  // The stale resolved path still names swapOutside1; its dev+ino differs from
  // SESSION's, so containment must reject.
  assert('TOCTOU: swapped-ancestor resolved path rejects', () => {
    if (isPathUnderSafe(resolvedBeforeSwap, SESSION)) throw new Error('expected reject')
  })

  // Case-insensitive lexical fast path (win32).
  if (process.platform === 'win32') {
    assert('case-insensitive lexical containment', () => {
      if (!isPathUnderSafe(path.join(SESSION.toUpperCase(), 'FILE.txt'), SESSION)) {
        throw new Error('expected case-insensitive inside')
      }
    })
  }

  console.log('\n--- Uninstall ---')
  uninstallFsJail()
  assert('isFsJailInstalled returns false after uninstall', () => {
    if (isFsJailInstalled()) throw new Error('expected false')
  })

  assert('writeFileSync outside works after uninstall', () => {
    fs.writeFileSync(path.join(OUTSIDE, 'after-uninstall.txt'), 'x')
  })

  console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`)
  teardown()

  if (failed > 0) process.exit(1)
}

run().catch((e) => {
  console.error('Smoke test crashed:', e)
  teardown()
  process.exit(1)
})
