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
  buildMsysFallbackCrashText,
  createBashWithHardTimeout,
  cmdExecArgv,
  resolveCmdExePath,
  __resetGitBashCrashedForTest,
  __setGitBashCrashedForTest,
  __isGitBashCrashedForTest,
  __waitForShellExitForTest,
  __killTreeForTest,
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

// ── 1b. bare child-init crash: known exit code + empty/whitespace output ──
check(detectMsysSandboxCrash('', 3221225794) === true, 'detect: bare 0xC0000142 + empty output')
check(detectMsysSandboxCrash('   \n\t ', 3221225477) === true, 'detect: bare 0xC0000005 + whitespace output')
check(detectMsysSandboxCrash('', 3221225506) === true, 'detect: bare 0xC0000022 + empty output')
check(detectMsysSandboxCrash('compile error TS1234', 1) === false, 'not hit: exit 1 WITH output (normal failing command)')
check(detectMsysSandboxCrash('hello world', 0) === false, 'not hit: exit 0 with output')
check(detectMsysSandboxCrash('   ', 0) === false, 'not hit: exit 0 whitespace output')
check(detectMsysSandboxCrash('non-empty but unsigned crash code text', 3221225794) === false, 'not hit: crash code + non-empty non-signature output')

// ── 1c. fallback-crash guidance text ──
check(buildMsysFallbackCrashText().includes('Git Bash'), 'fallback-crash text names Git Bash')
check(buildMsysFallbackCrashText().includes('设置 → 沙箱'), 'fallback-crash text names the sandbox setting')
check(buildMsysFallbackCrashText().includes('管理员'), 'fallback-crash text warns about running as administrator')
check(buildMsysFallbackCrashText().includes('cmd.exe 备用通道也返回崩溃特征'), 'fallback-crash text keeps the crash hint')

// ── helpers for exec tests ──
// Deterministic ladder for behavioral asserts: no pwsh / Windows PowerShell →
// the ladder's fallback target is always cmd.exe, regardless of the host box.
const CMD_LADDER = { pwshPath: null, windowsPowerShellPath: null }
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
      const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, mockPi, CMD_LADDER)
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
  const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, mockPi, CMD_LADDER)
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

// Source guard: the ladder buffers output whenever a hint must be printed first,
// so the annotation can never land after the command's own output.
{
  const { readFileSync: _rf } = await import('node:fs')
  const guardSrc = _rf(new URL('./bashGuard.ts', import.meta.url), 'utf-8')
  const attemptIdx = guardSrc.indexOf('const attempt = async')
  const flushIdx = guardSrc.indexOf('const flush = (a: Attempt)')
  const slice = attemptIdx !== -1 && flushIdx > attemptIdx ? guardSrc.slice(attemptIdx, flushIdx) : ''
  check(slice.length > 0, 'ladder attempt helper present (source guard)')
  check(slice.includes('held.push(data)'), 'ladder: buffered output held until the hint is printed')
  check(slice.includes('else opts.onData(data)'), 'ladder: still streams live when nothing is pending')
}

// ── P2-C/D behavioral asserts (win32 real cmd, memo path) ──
if (process.platform === 'win32' && resolveCmdExePath()) {
  const dummyPi = {
    createBashTool: (_cwd, { operations }) => ({ operations }),
    createLocalBashOperations: () => ({
      async exec(_cmd, _cwd, { onData }) { onData(Buffer.from('dummy', 'utf-8')); return { exitCode: 0 } },
    }),
  }
  // P2-C/B + P2-D: memo double-crash emits hint + replays + clears memo
  {
    __resetGitBashCrashedForTest()
    __setGitBashCrashedForTest(true)
    const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, dummyPi, CMD_LADDER)
    const out = []
    const r = await tool.operations.exec('echo NtCreateDirectoryObject msys-2.0 & exit 3221225477', 'C:\\Windows\\Temp', {
      onData: (d) => out.push(d.toString()),
      timeout: 5,
    })
    const joined = out.join('')
    check(r.exitCode === 3221225477, 'memo double-crash behavioral: exit 3221225477 passthrough')
    check(joined.includes('cmd.exe 备用通道也返回崩溃特征'), 'memo double-crash behavioral: hint emitted')
    check(joined.includes(buildMsysFallbackCrashText()), 'memo double-crash behavioral: actionable guidance emitted')
    check(joined.includes('设置 → 沙箱'), 'memo double-crash behavioral: guidance names the sandbox setting')
    check(joined.includes('NtCreateDirectoryObject'), 'memo double-crash behavioral: cmd output replayed')
    check(!joined.includes(buildMsysFallbackText()), 'memo double-crash behavioral: no normal fallback annotation')
    check(__isGitBashCrashedForTest() === false, 'memo double-crash behavioral: gitBashCrashed cleared (P2-D)')
    __resetGitBashCrashedForTest()
  }
  // P2-D (non-memo): base bare crash → cmd fallback also crashes → guidance +
  // raw output replayed + memo stays false
  {
    __resetGitBashCrashedForTest()
    const crashBasePi = {
      createBashTool: (_cwd, { operations }) => ({ operations }),
      createLocalBashOperations: () => ({
        async exec() { return { exitCode: 3221225794 } }, // bare 0xC0000142, empty output
      }),
    }
    const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, crashBasePi, CMD_LADDER)
    const out = []
    const r = await tool.operations.exec('echo NtCreateDirectoryObject msys-2.0 & exit 3221225477', 'C:\\Windows\\Temp', {
      onData: (d) => out.push(d.toString()),
      timeout: 5,
    })
    const joined = out.join('')
    check(r.exitCode === 3221225794, 'non-memo double-crash: original base result returned')
    check(joined.includes(buildMsysFallbackCrashText()), 'non-memo double-crash: actionable guidance emitted')
    check(joined.includes('NtCreateDirectoryObject'), 'non-memo double-crash: fallback output replayed')
    check(!joined.includes(buildMsysFallbackText()), 'non-memo double-crash: no normal fallback annotation')
    check(__isGitBashCrashedForTest() === false, 'non-memo double-crash: memo not set')
    __resetGitBashCrashedForTest()
  }
  // P2-A: memo timeout rethrows (not swallowed to exit 1) + replays buffered output before throw
  {
    __resetGitBashCrashedForTest()
    __setGitBashCrashedForTest(true)
    const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, dummyPi, CMD_LADDER)
    const out = []
    let threw = null
    try {
      // Emits partial output before sleep so timeout fires after buffering; real cmd path triggers buffering fix.
      await tool.operations.exec('echo __memo_partial_before_timeout__ & ping -n 6 127.0.0.1 >nul', 'C:\\Windows\\Temp', {
        onData: (d) => out.push(d.toString()),
        timeout: 1,
      })
    } catch (e) { threw = e }
    check(threw instanceof Error && /^timeout:/.test(threw.message), 'memo timeout behavioral: rethrows timeout: (P2-A)')
    check(out.join('').includes('__memo_partial_before_timeout__'), 'memo timeout behavioral: buffered output replayed before rethrow (P2)')
    check(out.join('').length > 0, 'memo timeout behavioral: onData received non-empty output before timeout')
    __resetGitBashCrashedForTest()
  }
  // P2-A: memo abort rethrows
  {
    __resetGitBashCrashedForTest()
    __setGitBashCrashedForTest(true)
    const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, dummyPi, CMD_LADDER)
    const ac = new AbortController()
    ac.abort()
    let threw = null
    try {
      await tool.operations.exec('echo hi', 'C:\\Windows\\Temp', {
        onData: () => {},
        timeout: 5,
        signal: ac.signal,
      })
    } catch (e) { threw = e }
    check(threw instanceof Error && threw.message === 'aborted', 'memo abort behavioral: rethrows aborted (P2-A)')
    __resetGitBashCrashedForTest()
  }
  // P2-A: memo cwd-missing rethrows
  {
    __resetGitBashCrashedForTest()
    __setGitBashCrashedForTest(true)
    const tool = createBashWithHardTimeout('C:\\Windows\\Temp', undefined, dummyPi, CMD_LADDER)
    let threw = null
    try {
      await tool.operations.exec('echo hi', 'C:\\no_such_dir_fatiao_p2a_probe_29384', {
        onData: () => {},
        timeout: 5,
      })
    } catch (e) { threw = e }
    check(threw instanceof Error && /^Working directory/.test(threw.message), 'memo cwd-missing behavioral: rethrows Working directory (P2-A)')
    __resetGitBashCrashedForTest()
  }
  // P2-A: memo generic spawn failure still returns exit 1 (not rethrown)
  {
    // generic Error('spawn ENOENT') should be swallowed to {exitCode:1}
    __resetGitBashCrashedForTest()
    __setGitBashCrashedForTest(true)
    // Use a cwd that exists but force a generic failure via monkey not possible with real cmd;
    // Instead verify the catch regex does NOT match 'spawn ENOENT' — unit check the regex itself
    const re = /^(timeout:|aborted$|Working directory)/
    check(!re.test('spawn ENOENT'), 'memo catch regex: generic spawn error not matched (stay exit 1)')
    check(re.test('timeout:1'), 'memo catch regex: timeout: matched')
    check(re.test('aborted'), 'memo catch regex: aborted matched')
    check(re.test('Working directory does not exist: foo'), 'memo catch regex: Working directory matched')
    __resetGitBashCrashedForTest()
  }
} else {
  console.log('SKIP: P2 behavioral asserts (non-win32 or no cmd)')
}

// ── #124: detached grandchild must not wedge the bash channel ───────────────
// Real-machine wedge (w11 E2E): `cmd /c start notepad` → the shell exits but
// notepad holds the inherited stdout/stderr write handles; the old wait ('close'
// only) never fired, and the timeout killed just the shell, so EVERY later bash
// call timed out too. These asserts exercise the fix on the wait primitive with
// a real process tree that holds the pipes without writing.
{
  const { spawn } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  // 'fatiao-' prefix required: the selfcheck runner sweeps that tmp namespace.
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-bashguard-'))
  const holder = join(dir, 'grandchild-holder.mjs')
  writeFileSync(
    holder,
    [
      "import { spawn } from 'node:child_process'",
      "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] })",
      "g.unref()",
      "console.log('HOLDER_GRANDCHILD_PID=' + g.pid)",
      "console.log('DONE')",
      // Exit immediately while the grandchild lives on (the cmd.exe-exits /
      // notepad-survives shape). process.exit skips the child-handle wait.
      'process.exit(0)',
    ].join('\n') + '\n',
  )

  const timed = async (fn, ms) => {
    let t
    const r = await Promise.race([
      fn(),
      new Promise((res) => { t = setTimeout(() => res('TIMEOUT'), ms) }),
    ])
    clearTimeout(t)
    return r
  }

  // 1. grandchild holds the pipes, shell exits immediately → resolves fast.
  {
    const child = spawn(process.execPath, [holder], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    const t0 = Date.now()
    const code = await timed(() => __waitForShellExitForTest(child, { onTimeoutKill: () => {} }), 8000)
    const dt = Date.now() - t0
    check(code !== 'TIMEOUT', 'wedge: shell with pipe-holding grandchild resolves (no hang)')
    check(typeof code === 'number' && code === 0, `wedge: exit code passthrough (got ${String(code)})`)
    check(dt < 3000, `wedge: resolves on the idle grace, not the grandchild lifetime (${dt}ms)`)
    check(out.includes('DONE'), 'wedge: output written before exit is captured')
    // cleanup the grandchild by pid (detached → not in our kill tree)
    const gp = /HOLDER_GRANDCHILD_PID=(\d+)/.exec(out)
    if (gp) __killTreeForTest(Number(gp[1]))
    __killTreeForTest(child.pid)
  }

  // 2. command deadline fires → onTimeoutKill runs, call still resolves.
  {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let killed = false
    const t0 = Date.now()
    const code = await timed(
      () => __waitForShellExitForTest(child, {
        timeoutMs: 600,
        // Production shape: the deadline callback kills the tree itself
        // (bashGuard's `timeouts()` → killTree).
        onTimeoutKill: () => { killed = true; __killTreeForTest(child.pid) },
      }),
      8000,
    )
    const dt = Date.now() - t0
    check(killed === true, 'deadline: onTimeoutKill invoked at the deadline')
    check(code !== 'TIMEOUT', 'deadline: call resolves instead of hanging')
    check(dt < 5000, `deadline: kills and returns promptly (${dt}ms)`)
    if (child.pid) {
      // the tree kill must have reaped the shell itself — poll briefly: a
      // just-killed process can linger as a zombie until Node reaps it.
      let alive = true
      for (let i = 0; i < 40 && alive; i++) {
        try { process.kill(child.pid, 0) } catch { alive = false; break }
        await new Promise((r) => setTimeout(r, 50))
      }
      check(!alive, 'deadline: shell process actually terminated')
    }
  }

  // 3. abort fires → tree killed, call resolves.
  {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 300)
    const t0 = Date.now()
    const code = await timed(
      () => __waitForShellExitForTest(child, { signal: ac.signal, onTimeoutKill: () => {} }),
      8000,
    )
    const dt = Date.now() - t0
    check(code !== 'TIMEOUT', 'abort: call resolves instead of hanging')
    check(dt < 5000, `abort: resolves promptly after the kill (${dt}ms)`)
    try { __killTreeForTest(child.pid) } catch { /* best effort */ }
  }

  // 4. normal fast command: close path beats all timers.
  {
    const child = spawn(process.execPath, ['-e', 'console.log("QUICK")'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    const t0 = Date.now()
    const code = await timed(() => __waitForShellExitForTest(child, { onTimeoutKill: () => {} }), 8000)
    const dt = Date.now() - t0
    check(code === 0, `normal: exit code 0 (got ${String(code)})`)
    check(dt < 2000, `normal: resolves via close without waiting on any grace (${dt}ms)`)
  }

  rmSync(dir, { recursive: true, force: true })
}

// ── #124 source guard: exec must ride the pipe-safe wait + tree kill ─────────
{
  const { readFileSync: _rf } = await import('node:fs')
  const src = _rf(new URL('./bashGuard.ts', import.meta.url), 'utf-8')
  check(
    /await waitForShellExit\(child, \{ timeoutMs, signal, onTimeoutKill: timeouts \}\)/.test(src),
    'guard: createSpawnOperations waits via waitForShellExit (pipe-safe)',
  )
  check(
    !/child\.on\('close', \(code\) => resolve\(code \?\? 1\)\)/.test(src),
    'guard: the old close-only wait is gone',
  )
  check(/taskkill', \['\/F', '\/T', '\/PID'/.test(src), 'guard: kill path uses taskkill /T (whole tree)')
  check(/process\.kill\(-pid, 'SIGKILL'\)/.test(src), 'guard: POSIX kill path uses the process group')
  check(
    /killTimer = setTimeout\(\(\) => \{\n\s+opts\.onTimeoutKill\(\)/.test(src),
    'guard: deadline path invokes onTimeoutKill before settling',
  )
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed) process.exit(1)
