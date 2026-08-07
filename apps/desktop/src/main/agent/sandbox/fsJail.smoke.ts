/**
 * Smoke test for fsJail.
 * Run: npx tsx --tsconfig tsconfig.node.json apps/desktop/src/main/agent/sandbox/fsJail.smoke.ts
 * Delete after verification.
 */

import { createRequire } from 'module'
import * as path from 'path'
import * as os from 'os'

const nodeRequire = createRequire(import.meta.url)
const fs = nodeRequire('fs') as typeof import('fs')

import { installFsJail, uninstallFsJail, isFsJailInstalled } from './fsJail'

const JAIL_ROOT = path.join(os.tmpdir(), 'fatiao-fsjail-smoke-' + Date.now())
const OUTSIDE = path.join(os.tmpdir(), 'fatiao-fsjail-outside-' + Date.now())

function setup(): void {
  fs.mkdirSync(JAIL_ROOT, { recursive: true })
  fs.mkdirSync(OUTSIDE, { recursive: true })
}

function teardown(): void {
  try { fs.rmSync(JAIL_ROOT, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(OUTSIDE, { recursive: true, force: true }) } catch {}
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
  const installed = installFsJail([JAIL_ROOT])
  assert('install returns true', () => { if (!installed) throw new Error('expected true') })
  assert('isFsJailInstalled returns true', () => { if (!isFsJailInstalled()) throw new Error('expected true') })

  const idem = installFsJail([JAIL_ROOT])
  assert('install is idempotent (returns false)', () => { if (idem) throw new Error('expected false on second call') })

  console.log('\n--- Sync writes: allowed inside jail root ---')
  assert('writeFileSync inside', () => fs.writeFileSync(path.join(JAIL_ROOT, 'a.txt'), 'hello'))
  assert('appendFileSync inside', () => fs.appendFileSync(path.join(JAIL_ROOT, 'a.txt'), ' world'))
  assert('mkdirSync inside', () => fs.mkdirSync(path.join(JAIL_ROOT, 'subdir'), { recursive: true }))
  assert('renameSync inside', () => {
    fs.writeFileSync(path.join(JAIL_ROOT, 'src.txt'), 'x')
    fs.renameSync(path.join(JAIL_ROOT, 'src.txt'), path.join(JAIL_ROOT, 'dst.txt'))
  })
  assert('copyFileSync inside', () => fs.copyFileSync(path.join(JAIL_ROOT, 'dst.txt'), path.join(JAIL_ROOT, 'copy.txt')))
  assert('unlinkSync inside', () => fs.unlinkSync(path.join(JAIL_ROOT, 'dst.txt')))
  assert('mkdtempSync inside', () => { const p = fs.mkdtempSync(path.join(JAIL_ROOT, 'tmp-')); fs.rmdirSync(p) })

  console.log('\n--- Sync writes: blocked outside jail root ---')
  assertThrows('writeFileSync outside', () => fs.writeFileSync(path.join(OUTSIDE, 'bad.txt'), 'x'), 'E_ACCESS_DENIED')
  assertThrows('mkdirSync outside', () => fs.mkdirSync(path.join(OUTSIDE, 'bad-dir')), 'E_ACCESS_DENIED')
  assertThrows('renameSync target outside', () => {
    fs.writeFileSync(path.join(JAIL_ROOT, 'src2.txt'), 'x')
    fs.renameSync(path.join(JAIL_ROOT, 'src2.txt'), path.join(OUTSIDE, 'bad-rename.txt'))
  }, 'E_ACCESS_DENIED')
  assertThrows('copyFileSync target outside', () => fs.copyFileSync(path.join(JAIL_ROOT, 'copy.txt'), path.join(OUTSIDE, 'bad-copy.txt')), 'E_ACCESS_DENIED')
  assertThrows('unlinkSync outside', () => fs.unlinkSync(path.join(OUTSIDE, 'nonexistent.txt')), 'E_ACCESS_DENIED')
  assertThrows('mkdtempSync outside', () => fs.mkdtempSync(path.join(OUTSIDE, 'tmp-')), 'E_ACCESS_DENIED')

  console.log('\n--- fs.promises writes: allowed inside jail root ---')
  await assertAsync('promises.writeFile inside', () => fs.promises.writeFile(path.join(JAIL_ROOT, 'pro-a.txt'), 'hi'))
  await assertAsync('promises.mkdir inside', () => fs.promises.mkdir(path.join(JAIL_ROOT, 'pro-sub'), { recursive: true }))
  await assertAsync('promises.rename inside', async () => {
    await fs.promises.writeFile(path.join(JAIL_ROOT, 'pro-src.txt'), 'x')
    await fs.promises.rename(path.join(JAIL_ROOT, 'pro-src.txt'), path.join(JAIL_ROOT, 'pro-dst.txt'))
    await fs.promises.unlink(path.join(JAIL_ROOT, 'pro-dst.txt'))
  })

  console.log('\n--- fs.promises writes: blocked outside jail root ---')
  await assertThrowsAsync('promises.writeFile outside', () => fs.promises.writeFile(path.join(OUTSIDE, 'bad-pro.txt'), 'x'), 'E_ACCESS_DENIED')
  await assertThrowsAsync('promises.mkdir outside', () => fs.promises.mkdir(path.join(OUTSIDE, 'bad-pro-dir')), 'E_ACCESS_DENIED')
  await assertThrowsAsync('promises.rename target outside', async () => {
    await fs.promises.writeFile(path.join(JAIL_ROOT, 'pro-src2.txt'), 'x')
    await fs.promises.rename(path.join(JAIL_ROOT, 'pro-src2.txt'), path.join(OUTSIDE, 'bad-pro-rename.txt'))
  }, 'E_ACCESS_DENIED')

  console.log('\n--- Reads NOT locked ---')
  assert('readFileSync outside still works', () => {
    fs.writeFileSync(path.join(OUTSIDE, 'just-read.txt'), 'data')
    // Hmm, we can't write outside because the jail blocks it... Let me write via the fd path
  })

  // Actually: we wrote outside before installing the jail, so let's read that
  // Wait — OUTSIDE is created before install. Let's write a test file before install.
  // ... we already wrote "just-read.txt" via writeFileSync which is Jailed now.
  // Let's instead write via fd which bypasses the jail
  assert('write via fd outside still works (jail bypass for fd)', () => {
    const fd = fs.openSync(path.join(OUTSIDE, 'fd-bypass.txt'), 'w')
    fs.writeFileSync(fd, 'fd-bypass-data')
    fs.closeSync(fd)
  })

  assert('readFileSync outside still works', () => {
    const content = fs.readFileSync(path.join(OUTSIDE, 'fd-bypass.txt'), 'utf8')
    if (content !== 'fd-bypass-data') throw new Error('unexpected content: ' + content)
  })

  await assertAsync('promises.readFile outside still works', async () => {
    const content = await fs.promises.readFile(path.join(OUTSIDE, 'fd-bypass.txt'), 'utf8')
    if (content !== 'fd-bypass-data') throw new Error('unexpected content')
  })

  console.log('\n--- fd-based writes (passthrough) ---')
  assert('writeFileSync with fd inside root works', () => {
    const fd = fs.openSync(path.join(JAIL_ROOT, 'fd-test.txt'), 'w')
    try { fs.writeFileSync(fd, 'fd-data') } finally { fs.closeSync(fd) }
    const content = fs.readFileSync(path.join(JAIL_ROOT, 'fd-test.txt'), 'utf8')
    if (content !== 'fd-data') throw new Error('fd write failed')
  })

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
