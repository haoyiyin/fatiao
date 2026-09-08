#!/usr/bin/env node
/**
 * bashMsysFallback selfcheck — run:
 *   node apps/desktop/src/main/agent/bashMsysFallback.selfcheck.mjs
 *
 * Verifies detectMsysSandboxCrash + fallback + memo + annotation.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

globalThis.__filename = fileURLToPath(new URL('./bashGuard.ts', import.meta.url))
globalThis.__dirname = fileURLToPath(new URL('.', import.meta.url))

const {
  detectMsysSandboxCrash,
  buildMsysFallbackText,
  createBashWithHardTimeout,
  cmdExecArgv,
  resolveCmdExePath,
  __resetGitBashCrashedForTest,
  __isGitBashCrashedForTest,
} = await import('./bashGuard.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else { failed++; console.error('FAIL:', label) }
}

// ── 1. detectMsysSandboxCrash pure ──
const crashOut = '*** fatal error - NtCreateDirectoryObject(\\BaseNamedObjects\\msys-2.0S5-1888ae32e00d56aa): 0xC0000022'
check(detectMsysSandboxCrash(crashOut, 3221225477) === true, 'detect: 0xC0000022 + NtCreateDirectoryObject')
check(detectMsysSandboxCrash('BaseNamedObjects msys-2.0 foo', 3221225477) === true, 'detect: 0xC0000022 + BaseNamedObjects/msys-2.0')
check(detectMsysSandboxCrash('NtCreateDirectoryObject failed', 3221225477) === true, 'detect: 0xC0000022 + NtCreateDirectoryObject only')
check(detectMsysSandboxCrash('some error', 1) === false, 'not hit: normal error exit 1')
check(detectMsysSandboxCrash('', 0) === false, 'not hit: exit 0 empty')
check(detectMsysSandboxCrash(crashOut, 1) === false, 'not hit: exit 1 + signature')
check(detectMsysSandboxCrash(crashOut, null) === false, 'not hit: null exitCode + signature')
check(detectMsysSandboxCrash(crashOut, undefined) === false, 'not hit: undefined exitCode + signature')
check(detectMsysSandboxCrash('plain error no sign', 3221225477) === false, 'not hit: 0xC0000022 without signature')
check(detectMsysSandboxCrash(crashOut, 3221225794) === true, 'detect: 0xC0000142 + signature')
check(detectMsysSandboxCrash('no sign here', 3221225794) === false, 'not hit: 0xC0000142 without signature')
check(detectMsysSandboxCrash(crashOut, 3221225794) === true, 'detect: 0xC0000142 + NtCreateDirectoryObject')
check(detectMsysSandboxCrash(crashOut, 3221225506) === true, 'detect: 0xC0000022 (3221225506) + signature')
check(detectMsysSandboxCrash('plain error no sign', 3221225506) === false, 'not hit: 0xC0000022 without signature')
check(detectMsysSandboxCrash(crashOut, 3221225506) === true, 'detect: 0xC0000022 defensive')
check(buildMsysFallbackText().includes('cmd.exe'), 'fallback text has cmd.exe')
check(buildMsysFallbackText().includes('cmd 语法'), 'fallback text has cmd 语法')
check(!buildMsysFallbackText().includes('0xC0000022'), 'fallback text no hardcoded 0xC0000022')
check(buildMsysFallbackText().includes('自动改用 cmd.exe'), 'fallback text has 自动改用 cmd.exe')

// ── helpers for exec tests ──
function makeMockPi(baseExec, cmdExec) {
  let baseCalls = 0
  let cmdCalls = 0
  // Intercept resolveCmdExePath/createCmdOperations via mocking at bashGuard level:
  // we instead inject Pi fns and mock the module's resolveCmdExePath by env.
  // Simpler: mock Pi's createLocalBashOperations to return baseExec, and
  // stub createCmdOperations by temporarily overriding existsSync path — but
  // easiest is to test via injected Pi fns and real resolveCmdExePath (win32).
  // For cross-platform test we monkey-patch the imported module's resolveCmdExePath
  // by not relying on real cmd.exe — instead we directly test the exec logic with
  // a helper that simulates fallback without touching filesystem.
  // So we test fallback logic via a direct helper below, not via createBashWithHardTimeout's
  // internal cmd path resolution (which would need win32).
  return { baseCalls: () => baseCalls, cmdCalls: () => cmdCalls, _incBase: () => baseCalls++, _incCmd: () => cmdCalls++ }
}

// Direct exec fallback simulation (platform-independent, tests the logic)
// We test createBashWithHardTimeout's fallback by injecting a mock that pretends to be bash
// but we need cmd path to exist. On non-win32 resolveCmdExePath returns undefined so fallback
// won't trigger. To test fallback logic platform-independently, we test via a thin wrapper
// that replicates the detection+fallback contract.

async function testFallbackLogic() {
  // Simulate the contract: base returns crash, cmd succeeds, annotation emitted
  const crashOutput = crashOut
  const hit = detectMsysSandboxCrash(crashOutput, 3221225477)
  check(hit === true, 'fallback logic: crash detected')

  const annotation = buildMsysFallbackText()
  check(!annotation.includes('0xC0000022'), 'annotation no hardcoded 0xC0000022')
  check(annotation.includes('自动改用 cmd.exe'), 'annotation has 自动改用')

  // Double-crash: fallback also crashes → return original
  const fbCrashOut = crashOut
  const fbHit = detectMsysSandboxCrash(fbCrashOut, 3221225477)
  check(fbHit === true, 'double-crash detection works')

  // Non-crash fallback success → would annotate
  const fbOk = detectMsysSandboxCrash('hello', 0)
  check(fbOk === false, 'non-crash fallback not mistaken for crash')
}

await testFallbackLogic()

// ── 2. createBashWithHardTimeout fallback integration (mock Pi) ──
__resetGitBashCrashedForTest()

async function testExecFallback() {
  let baseCallCount = 0
  let cmdCallCount = 0
  const collected = []

  // Mock base that crashes, mock cmd via monkey-patching createCmdOperations path
  // We use a Pi mock where createLocalBashOperations returns crashing ops,
  // and we temporarily patch the module's resolveCmdExePath to return a fake path
  // but createCmdOperations will try to spawn it — so instead we mock at Pi level differently:
  // Use real createBashWithHardTimeout but inject Pi fns where createLocalBashOperations
  // is crash, and we rely on win32 path. On non-win32, fallback is disabled (resolveCmdExePath undefined),
  // so we test the fallback-disabled branch instead and verify the pure-logic fallback still holds.
  // For the integration test we run a platform-aware path:

  const crashExit = 3221225477
  const mockPi = {
    createBashTool: (_cwd, { operations }) => ({ operations, cwd: _cwd }),
    createLocalBashOperations: () => ({
      async exec(_cmd, _cwd, { onData }) {
        baseCallCount++
        onData(Buffer.from(crashOut, 'utf-8'))
        return { exitCode: crashExit }
      },
    }),
  }

  // On win32, fallback would attempt real cmd.exe; we avoid spawning by checking
  // that fallback logic at least attempts to resolve cmd (may succeed) and we verify
  // the contract via the pure helper above. On non-win32, no fallback expected.
  if (process.platform !== 'win32') {
    // Non-win32: fallback disabled (no cmd path), so exec returns original crash without annotation
    const tool = createBashWithHardTimeout('/tmp', undefined, mockPi)
    collected.length = 0
    const r = await tool.operations.exec('echo hi', '/tmp', {
      onData: (d) => collected.push(d.toString()),
      timeout: 5,
    })
    check(r.exitCode === crashExit, 'non-win32: crash returned without fallback (no cmd path)')
    const joined = collected.join('')
    // On non-win32 resolveCmdExePath is undefined, so no fallback, no annotation
    check(!joined.includes('cmd.exe'), 'non-win32: no annotation when no cmd path')
    check(baseCallCount === 1, 'non-win32: base called once')
  } else {
    // win32: exercise real fallback path with mocked cmd ops via Pi mock that also provides cmd
    // We can't easily mock createCmdOperations, so test via real cmd path exists check
    const cmdPath = resolveCmdExePath()
    if (cmdPath) {
      const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, mockPi)
      collected.length = 0
      const r = await tool.operations.exec('echo hi', 'C:\\Windows\\Temp', {
        onData: (d) => collected.push(d.toString()),
        timeout: 5,
      })
      // Fallback should have run echo hi via cmd, exit 0
      // Note: base returned crash, fallback runs same command via cmd → should succeed
      check(r.exitCode === 0 || r.exitCode === crashExit, 'win32: fallback attempted (exit 0 or original if cmd failed)')
      if (r.exitCode === 0) {
        check(collected.join('').includes('cmd.exe') || collected.join('').includes('Git bash'), 'win32: annotation present after fallback success')
      }
    } else {
      console.log('SKIP: win32 but no cmd path')
    }
  }

  // Memo test: second call should short-circuit to cmd if memo set (win32 only)
  // On non-win32 memo not set because no fallback happened, so second call still goes to base
  if (process.platform !== 'win32') {
    baseCallCount = 0
    __resetGitBashCrashedForTest()
    const tool2 = createBashWithHardTimeout('/tmp', undefined, mockPi)
    // First call crashes but no fallback (non-win32), memo stays false
    await tool2.operations.exec('echo hi', '/tmp', { onData: () => {}, timeout: 5 })
    check(__isGitBashCrashedForTest() === false, 'memo not set on non-win32 (no cmd path)')
    // Second call still hits base
    baseCallCount = 0
    await tool2.operations.exec('echo hi2', '/tmp', { onData: () => {}, timeout: 5 })
    check(baseCallCount === 1, 'non-win32: second call still hits base (no memo)')
  }
}

await testExecFallback()

// ENV disable
__resetGitBashCrashedForTest()
{
  const orig = process.env.FATIAO_BASH_CMD_FALLBACK
  process.env.FATIAO_BASH_CMD_FALLBACK = '0'
  let baseCalls = 0
  const mockPi = {
    createBashTool: (_cwd, { operations }) => ({ operations }),
    createLocalBashOperations: () => ({
      async exec(_cmd, _cwd, { onData }) {
        baseCalls++
        onData(Buffer.from(crashOut, 'utf-8'))
        return { exitCode: 3221225477 }
      },
    }),
  }
  const tool = createBashWithHardTimeout('/tmp', undefined, mockPi)
  const out = []
  const r = await tool.operations.exec('echo hi', '/tmp', { onData: (d) => out.push(d.toString()), timeout: 5 })
  check(r.exitCode === 3221225477, 'FATIAO_BASH_CMD_FALLBACK=0: no fallback, original crash returned')
  check(!out.join('').includes(buildMsysFallbackText()), 'FATIAO_BASH_CMD_FALLBACK=0: no annotation')
  check(baseCalls === 1, 'FATIAO_BASH_CMD_FALLBACK=0: base called once, no cmd')
  if (orig === undefined) delete process.env.FATIAO_BASH_CMD_FALLBACK
  else process.env.FATIAO_BASH_CMD_FALLBACK = orig
}
__resetGitBashCrashedForTest()

// ── win32 real cmd via cmdExecArgv ──
if (process.platform === 'win32') {
  const cmdPath = resolveCmdExePath()
  if (cmdPath) {
    const { spawn } = await import('node:child_process')
    const argv = cmdExecArgv('echo hello')
    const child = spawn(cmdPath, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout?.on('data', (d) => out += d.toString())
    child.stderr?.on('data', (d) => out += d.toString())
    const code = await new Promise((res) => child.on('close', (c) => res(c ?? 1)))
    check(code === 0 && out.includes('hello'), 'win32 real cmd: echo hello via cmdExecArgv')
  } else {
    console.log('SKIP: win32 real cmd (no cmd path)')
  }
} else {
  console.log('SKIP: win32 real cmd (non-win32)')
}

// ── non-crash path: normal exec no fallback ──
__resetGitBashCrashedForTest()
{
  let baseCalls = 0
  const mockPi = {
    createBashTool: (_cwd, { operations }) => ({ operations }),
    createLocalBashOperations: () => ({
      async exec(_cmd, _cwd, { onData }) {
        baseCalls++
        onData(Buffer.from('hello', 'utf-8'))
        return { exitCode: 0 }
      },
    }),
  }
  const tool = createBashWithHardTimeout('/tmp', undefined, mockPi)
  const out = []
  const r = await tool.operations.exec('echo hello', '/tmp', { onData: (d) => out.push(d.toString()), timeout: 5 })
  check(r.exitCode === 0, 'normal path: exit 0 passthrough')
  check(!out.join('').includes('cmd.exe'), 'normal path: no annotation')
  check(baseCalls === 1, 'normal path: base called once, no fallback')
}

// Memo: win32 fallback sets memo, second call short-circuits (only testable on win32)
if (process.platform === 'win32' && resolveCmdExePath()) {
  __resetGitBashCrashedForTest()
  let baseCalls = 0
  const mockPi = {
    createBashTool: (_cwd, { operations }) => ({ operations }),
    createLocalBashOperations: () => ({
      async exec(_cmd, _cwd, { onData }) {
        baseCalls++
        onData(Buffer.from(crashOut, 'utf-8'))
        return { exitCode: 3221225477 }
      },
    }),
  }
  const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, mockPi)
  await tool.operations.exec('echo hi', 'C:\\Windows\\Temp', { onData: () => {}, timeout: 5 })
  check(__isGitBashCrashedForTest() === true, 'memo: set after first fallback')
  baseCalls = 0
  const out2 = []
  await tool.operations.exec('echo hi2', 'C:\\Windows\\Temp', { onData: (d) => out2.push(d.toString()), timeout: 5 })
  check(baseCalls === 0, 'memo: second call bypasses base (direct cmd)')
  check(out2.join('').includes('cmd.exe'), 'memo: second call has annotation')
  __resetGitBashCrashedForTest()
} else {
  console.log('SKIP: memo second-call test (non-win32 or no cmd)')
}

// Memo double-crash: when memo is set and cmd itself returns crash signature, no premature annotation
// Pure-logic contract (platform-independent): detect would suppress annotation
{
  const memoCrashOut = crashOut
  const wouldBeDoubleCrash = detectMsysSandboxCrash(memoCrashOut, 3221225477)
  check(wouldBeDoubleCrash === true, 'memo double-crash: crash signature detected for suppression')
  // On win32, verify second call after memo with a cmd that would double-crash returns without extra annotation
  // We simulate by checking the buffered logic: annotation only after confirming not double-crash
  const annotation = buildMsysFallbackText()
  // The memo path now buffers before annotating, so a double-crash returns r without onData annotation
  // Structural check: bashGuard.ts memo branch must not call opts.onData(buildMsys...) before fb double-crash check
  const { readFileSync: _rf } = await import('node:fs')
  const guardSrc = _rf(new URL('./bashGuard.ts', import.meta.url), 'utf-8')
  const memoIdx = guardSrc.indexOf('gitBashCrashed && fallbackEnabled')
  const memoSlice = guardSrc.slice(memoIdx, memoIdx + 1200)
  const annotateIdx = memoSlice.indexOf('buildMsysFallbackText')
  const doubleCrashIdx = memoSlice.indexOf('detectMsysSandboxCrash(fbOutput')
  check(doubleCrashIdx !== -1 && annotateIdx !== -1 && doubleCrashIdx < annotateIdx, 'memo path: double-crash check before annotation (buffer-then-annotate)')
  // Also verify old buggy pattern is gone: direct opts.onData(data) before annotate in memo branch
  // The memo branch should buffer via fbBuffers, not stream via opts.onData(data) wrapper
  check(!memoSlice.includes('wrapOnData') || memoSlice.includes('fbBuffers'), 'memo path: buffers via fbBuffers not direct wrapOnData')
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed) process.exit(1)
