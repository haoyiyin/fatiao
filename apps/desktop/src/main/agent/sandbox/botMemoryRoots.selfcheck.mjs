#!/usr/bin/env node
/**
 * botMemoryRoots.selfcheck — non-default bots must be able to write their
 * per-bot memory dir (<dataRoot>/bots/<botId>/memory) from the sandboxed worker
 * without exposing the parent bot dir (credentials.enc, #120) or <dataRoot>/bots.
 *
 * Regression: createHostMemoryExtension wrote to bots/<botId>/memory and the
 * worker crashed with FATAL: E_SANDBOX_DENIED because workerHost only granted
 * <dataRoot>/agent/plugins (default bot's memory lives there).
 *
 * Run: node --import tsx apps/desktop/src/main/agent/sandbox/botMemoryRoots.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const { resolveBotMemorySandboxDir } = await import('./workerHost.ts')

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-bot-memory-root-'))
let passed = 0
function check(cond, label) {
  assert.ok(cond, label)
  passed++
  console.log(`  ok - ${label}`)
}

try {
  // default bot: null — its memory is under agent/plugins/memory/data, already covered.
  assert.equal(resolveBotMemorySandboxDir(tmp, undefined), null)
  check(true, 'undefined botId → null (default bot already covered by agent/plugins)')
  assert.equal(resolveBotMemorySandboxDir(tmp, 'default'), null)
  check(true, 'default botId → null')

  const custom = resolveBotMemorySandboxDir(tmp, 'bot-qa-1')
  const expected = join(resolve(tmp), 'bots', 'bot-qa-1', 'memory')
  assert.equal(custom, expected)
  check(true, 'custom bot → <dataRoot>/bots/<botId>/memory')
  assert.notEqual(custom, join(resolve(tmp), 'bots', 'bot-qa-1'))
  assert.notEqual(custom, join(resolve(tmp), 'bots'))
  check(true, 'never returns the bot parent dir or <dataRoot>/bots')

  // Unsafe id must fail closed, never become a path.
  assert.throws(() => resolveBotMemorySandboxDir(tmp, '../escape'), /botId/i)
  check(true, "unsafe botId '../escape' fails closed")
  assert.throws(() => resolveBotMemorySandboxDir(tmp, 'a/b'), /botId/i)
  check(true, "unsafe botId 'a/b' fails closed")

  // Source wiring: workerHost must admit the resolved dir into roots AND label it
  // for Windows Low-IL both on fresh spawn and on pooled reuse.
  const src = readFileSync(join(HERE, 'workerHost.ts'), 'utf8')
  check(
    /const customBotMemDir = resolveBotMemorySandboxDir\(dr, resolvedBotId\)[\s\S]*?\.\.\.\(customBotMemDir \? \[customBotMemDir\] : \[\]\)/.test(src),
    'workerHost.ts: custom bot memory dir is wired into start-payload roots',
  )
  const labelCalls = src.match(/applyLowIntegrityLabel\(dr, customBotMemDir\)/g) ?? []
  check(labelCalls.length >= 2, 'workerHost.ts: applies Low-IL label to custom bot memory dir (spawn + reuse)')
  check(
    /mkdirSync\(customBotMemDir, \{ recursive: true \}\)[\s\S]{0,200}applyLowIntegrityLabel\(dr, customBotMemDir\)/.test(src),
    'workerHost.ts: creates the memory dir before applying the Windows Low-IL label',
  )
  check(
    /phase: 'sandbox\.icacls\.botMemory\.end'/.test(src),
    'workerHost.ts: logs icacls timing for the bot memory dir',
  )

  // Regression: on macOS Seatbelt denies writes to <dataRoot>/agent/plugins
  // while permitting <dataRoot>/agent/plugins/<slug>/data/**. On a fresh data
  // root the sandboxed worker crashed with FATAL EPERM on its own mkdirSync
  // because spawnFreshWorker only pre-created runtime dirs inside win32.
  const spawnStart = src.indexOf('async function spawnFreshWorker')
  assert.ok(spawnStart >= 0, 'workerHost.ts: spawnFreshWorker not found')
  const spawnSrc = src.slice(spawnStart)
  const win32At = spawnSrc.indexOf("process.platform === 'win32'")
  assert.ok(win32At > 0, 'workerHost.ts: win32 branch not found in spawnFreshWorker')
  const preWin32 = spawnSrc.slice(0, win32At)
  for (const dirName of ['agentDirPath', 'customSkillsDir', 'agentSessionsDir', 'v8CompileCacheDir']) {
    check(
      preWin32.includes(`const ${dirName} =`),
      `workerHost.ts: ${dirName} is defined before the win32-only branch`,
    )
  }
  check(
    preWin32.includes("join(agentDirPath, 'plugins', 'memory', 'data')"),
    'workerHost.ts: memory data dir is defined before the win32-only branch',
  )
  check(
    /mkdirSync\(agentDirPath, \{ recursive: true \}\)/.test(preWin32) &&
      /mkdirSync\(customSkillsDir, \{ recursive: true \}\)/.test(preWin32) &&
      /mkdirSync\(agentSessionsDir, \{ recursive: true \}\)/.test(preWin32) &&
      /mkdirSync\(v8CompileCacheDir, \{ recursive: true \}\)/.test(preWin32),
    'workerHost.ts: global runtime dirs are created on all platforms before win32',
  )
  check(
    /for \(const dir of packDataDirs\) mkdirSync\(dir, \{ recursive: true \}\)/.test(preWin32),
    'workerHost.ts: packDataDirs (agent/plugins/memory/data) are created before win32',
  )
  check(
    /mkdirSync\(customBotMemDir, \{ recursive: true \}\)/.test(preWin32),
    'workerHost.ts: custom bot memory dir is created on all platforms before win32',
  )
  check(
    /mkdirSync\(sessionCwd, \{ recursive: true \}\)/.test(preWin32) &&
      /mkdirSync\(transcriptDir, \{ recursive: true \}\)/.test(preWin32),
    'workerHost.ts: sessionCwd and transcriptDir are created before win32',
  )

  const spawnerSrc = readFileSync(join(HERE, 'spawnSandboxedWorker.ts'), 'utf8')
  const darwinAt = spawnerSrc.indexOf("process.platform === 'darwin' && seatbeltAvailable()")
  assert.ok(darwinAt >= 0, 'spawnSandboxedWorker.ts: darwin Seatbelt branch not found')
  const darwinSrc = spawnerSrc.slice(darwinAt)
  const seatbeltAt = darwinSrc.indexOf('spawnSeatbeltWorker({')
  assert.ok(seatbeltAt > 0, 'spawnSandboxedWorker.ts: spawnSeatbeltWorker call not found')
  const beforeSeatbelt = darwinSrc.slice(0, seatbeltAt)
  check(
    /mkdirSync\(join\(dataRoot, 'agent', 'plugins', 'memory', 'data'\), \{ recursive: true \}\)/.test(beforeSeatbelt),
    'spawnSandboxedWorker.ts: ensures agent/plugins/memory/data exists on darwin before Seatbelt spawn',
  )
  check(
    /if \(dataRoot\) \{[\s\S]*?try \{[\s\S]*?mkdirSync\([\s\S]*?\} catch/.test(beforeSeatbelt),
    'spawnSandboxedWorker.ts: darwin memory-dir creation is guarded + best-effort',
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\nbotMemoryRoots selfcheck: ${passed} passed`)
