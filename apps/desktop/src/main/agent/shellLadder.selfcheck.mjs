#!/usr/bin/env node
/**
 * shellLadder selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/shellLadder.selfcheck.mjs
 *
 * N1 (issue #1): on Windows without Git Bash, pi's `createLocalBashOperations`
 * resolves the shell at exec time and throws `No bash shell found`, so every
 * terminal command failed with a bare ✗ row. The fix is a ladder — Git Bash →
 * PowerShell 7 → Windows PowerShell 5.1 → cmd.exe — picked per machine and
 * walked on evidence that a shell cannot start.
 *
 * Most assertions are pure (no spawn); the behavioral ones use /bin/echo as a
 * stand-in shell so the whole ladder is provable on any host.
 *
 * WIN-B-tools-01 (added): stock Windows 11 answers `where bash.exe` with
 * `C:\Windows\System32\bash.exe`, the WSL launcher. shellDetect took the first
 * line, labelled it git-bash (the kind came only from `/cmd\.exe$/`) and
 * buildShellCandidates pinned it as candidate 0, so the ladder never advanced —
 * WSL exits non-zero WITHOUT throwing, so neither the throw path nor
 * detectMsysSandboxCrash() fired and the run ended claiming Git Bash was
 * missing. Section 1b pins both ends of the fix: the ladder drops the stub, and
 * the pure `where`-output selector skips it while keeping real Git Bash.
 */
import {
  buildShellCandidates,
  isWslBashStub,
  shellToolDescriptionNote,
  shellArgv,
  shellNote,
  buildShellFloorText,
  PS_UTF8_PREAMBLE,
} from './shellLadder.ts'
import { pickBashFromWhereOutput } from './shellDetect.ts'
import { createBashWithHardTimeout } from './bashGuard.ts'

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const CMD = 'C:\\Windows\\System32\\cmd.exe'
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

// ── 1. ladder order ──
{
  const withBash = buildShellCandidates({
    platform: 'win32',
    preferredShell: 'C:\\Program Files\\Git\\bin\\bash.exe',
    pwshPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    windowsPowerShellPath: PS,
    cmdPath: CMD,
  })
  check(
    withBash.map((c) => c.kind).join('>') === 'git-bash>pwsh>powershell>cmd',
    'win32 + Git Bash: ladder is git-bash>pwsh>powershell>cmd',
  )

  const noBash = buildShellCandidates({
    platform: 'win32',
    preferredShell: null,
    pwshPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    windowsPowerShellPath: PS,
    cmdPath: CMD,
  })
  check(noBash[0].kind === 'pwsh', 'no bash: first rung is PowerShell 7 when installed')
  check(!noBash.some((c) => c.kind === 'git-bash'), 'no bash: git-bash is never a candidate')

  const noBashNoPwsh = buildShellCandidates({
    platform: 'win32',
    preferredShell: null,
    pwshPath: null,
    windowsPowerShellPath: PS,
    cmdPath: CMD,
  })
  check(noBashNoPwsh[0].kind === 'powershell', 'no bash, no pwsh: first rung is Windows PowerShell 5.1')

  const cmdOnly = buildShellCandidates({
    platform: 'win32',
    preferredShell: null,
    pwshPath: null,
    windowsPowerShellPath: null,
    cmdPath: CMD,
  })
  check(cmdOnly.length === 1 && cmdOnly[0].kind === 'cmd', 'no bash, no PowerShell: cmd.exe is the floor')

  const nothing = buildShellCandidates({
    platform: 'win32',
    preferredShell: null,
    pwshPath: null,
    windowsPowerShellPath: null,
    cmdPath: null,
  })
  check(nothing.length === 1 && nothing[0].path === 'cmd.exe', 'empty probe: never returns an empty ladder')

  const explicitCmd = buildShellCandidates({
    platform: 'win32',
    preferredShell: CMD,
    pwshPath: null,
    windowsPowerShellPath: null,
    cmdPath: CMD,
  })
  check(explicitCmd.length === 1 && explicitCmd[0].kind === 'cmd', 'explicit cmd.exe override: no duplicate rung')

  const unix = buildShellCandidates({ platform: 'darwin', preferredShell: '/bin/bash' })
  check(unix.length === 1 && unix[0].kind === 'posix', 'darwin: single posix rung, ladder untouched')
  const unixSh = buildShellCandidates({ platform: 'linux', preferredShell: 'sh' })
  check(unixSh[0].path === 'sh', 'linux bare sh kept as-is (bashGuard drops it for pi)')
}

const WSL_STUB = 'C:\\Windows\\System32\\bash.exe'
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe'

// ── 1b. WIN-B-tools-01: the WSL stub is never a candidate ──
{
  // The exact call shellDetect used to make on stock Win11: the PATH probe
  // answered the System32 stub and handed it over as `preferredShell`.
  const stubPin = buildShellCandidates({
    platform: 'win32',
    preferredShell: WSL_STUB,
    pwshPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    windowsPowerShellPath: PS,
    cmdPath: CMD,
  })
  check(
    stubPin[0].kind === 'pwsh',
    'no-bash PATH: the System32 WSL stub is not rung 0 — PowerShell 7 leads',
  )
  check(
    !stubPin.some((c) => c.path.toLowerCase() === WSL_STUB.toLowerCase()),
    'no-bash PATH: the WSL stub is absent from the candidate list',
  )
  check(
    stubPin.map((c) => c.kind).join('>') === 'pwsh>powershell>cmd',
    'no-bash PATH: ladder is pwsh>powershell>cmd',
  )

  // A REAL Git Bash is untouched — the rejection must be narrow.
  const realBash = buildShellCandidates({
    platform: 'win32',
    preferredShell: GIT_BASH,
    pwshPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    windowsPowerShellPath: PS,
    cmdPath: CMD,
  })
  check(realBash[0].kind === 'git-bash' && realBash[0].path === GIT_BASH, 'real Git Bash still leads the ladder')

  // isWslBashStub — the predicate itself.
  check(isWslBashStub(WSL_STUB), 'isWslBashStub: System32\\bash.exe is the WSL launcher')
  check(
    isWslBashStub('C:\\Windows\\Sysnative\\bash.exe'),
    'isWslBashStub: Sysnative\\bash.exe is the WSL launcher (32-bit view)',
  )
  check(isWslBashStub('c:\\windows\\system32\\BASH.EXE'), 'isWslBashStub: case-insensitive')
  check(!isWslBashStub(GIT_BASH), 'isWslBashStub: Program Files\\Git\\bin\\bash.exe is real')
  check(
    !isWslBashStub('C:\\Program Files\\Git\\usr\\bin\\bash.exe'),
    'isWslBashStub: Git usr\\bin\\bash.exe is real',
  )
  check(
    !isWslBashStub('C:\\Users\\qa\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'),
    'isWslBashStub: a user-scope Git install is real',
  )
  check(!isWslBashStub(CMD), 'isWslBashStub: cmd.exe is never a bash stub')
  check(!isWslBashStub('/bin/bash'), 'isWslBashStub: a POSIX /bin/bash is not a stub')
  check(!isWslBashStub(''), 'isWslBashStub: empty path is not a stub')
  check(!isWslBashStub(null), 'isWslBashStub: null is not a stub')

  // pickBashFromWhereOutput — the pure seam over `where bash.exe` (no spawn).
  const allExist = () => true
  check(
    pickBashFromWhereOutput(`${WSL_STUB}\r\n${GIT_BASH}\r\n`, allExist) === GIT_BASH,
    'where probe: the stub line is skipped and the real Git Bash is chosen',
  )
  check(
    pickBashFromWhereOutput(WSL_STUB, allExist) === null,
    'where probe: a stub-only answer selects nothing (shellSource none, not git-bash)',
  )
  check(
    pickBashFromWhereOutput(`  ${GIT_BASH}  \n${WSL_STUB}\n`, allExist) === GIT_BASH,
    'where probe: surrounding whitespace does not defeat the match',
  )
  check(
    pickBashFromWhereOutput(`${WSL_STUB}\n${GIT_BASH}\n`, (p) => p === GIT_BASH) === GIT_BASH,
    'where probe: a nonexistent match is skipped in favour of a real file',
  )
  check(
    pickBashFromWhereOutput(`${WSL_STUB}\r\nC:\\gone\\bash.exe\r\n`, (p) => p === GIT_BASH) === null,
    'where probe: a nonexistent match alone selects nothing',
  )
  check(pickBashFromWhereOutput('', allExist) === null, 'where probe: empty output selects nothing')
  check(pickBashFromWhereOutput(null, allExist) === null, 'where probe: null output selects nothing')

  // The floor notice must LEAD with what IS available — a model that reads only
  // the first clause still learns the shell and how to read a file.
  const zhFloor = buildShellFloorText('cmd')
  check(
    zhFloor.indexOf('cmd.exe') < zhFloor.indexOf('本机没有 bash'),
    'floor notice: the chosen shell is named before the missing bash',
  )
  check(zhFloor.includes('type <路径>'), 'floor notice: zh says how to read a file (type)')
  check(
    buildShellFloorText('powershell').includes('Get-Content -Encoding UTF8'),
    'floor notice: 5.1 says how to read a file (Get-Content -Encoding UTF8)',
  )
  const enFloor = buildShellFloorText('pwsh', 'en')
  check(
    enFloor.indexOf('PowerShell 7') < enFloor.indexOf('no bash'),
    'floor notice (en): the chosen shell is named before the missing bash',
  )
  check(enFloor.includes('Get-Content -Encoding UTF8'), 'floor notice (en): says how to read a file')
}

// ── 2. hints ──
{
  check(shellToolDescriptionNote('git-bash') === undefined, 'hint: Git Bash keeps pi description')
  check(shellToolDescriptionNote('posix') === undefined, 'hint: posix keeps pi description')
  const cmdNote = shellToolDescriptionNote('cmd')
  check(!!cmdNote && cmdNote.includes('cmd.exe'), 'hint: cmd note names cmd.exe')
  check(!!cmdNote && cmdNote.includes('cmd 语法'), 'hint: cmd note teaches cmd syntax')
  check(!!cmdNote && cmdNote.includes('勿用 POSIX'), 'hint: cmd note forbids POSIX tools')
  const ps7 = shellToolDescriptionNote('pwsh')
  check(!!ps7 && ps7.includes('PowerShell 7'), 'hint: pwsh note names PowerShell 7')
  check(!!ps7 && !ps7.includes('5.1'), 'hint: pwsh note is not the 5.1 text')
  const ps51 = shellToolDescriptionNote('powershell')
  check(!!ps51 && ps51.includes('5.1'), 'hint: 5.1 note names the version')
  check(!!ps51 && ps51.includes('&& 不支持'), 'hint: 5.1 note warns && is unsupported')
}

// ── 3. behavioral: the walker never routes through pi's throwing resolver ──
/** A pi mock whose local ops THROW exactly like pi does with no bash installed. */
function throwingPi(state) {
  return {
    createBashTool: (_cwd, { operations }) => ({ operations, cwd: _cwd, description: 'orig' }),
    createLocalBashOperations: () => {
      state.baseCalls++
      return {
        async exec() {
          throw new Error('No bash shell found. Options:\n  1. Install Git for Windows')
        },
      }
    },
  }
}

async function runWithLadder(ladderOpts) {
  const state = { baseCalls: 0 }
  const tool = createBashWithHardTimeout('/tmp', undefined, throwingPi(state), ladderOpts)
  const out = []
  let error = null
  let exitCode = null
  try {
    const r = await tool.operations.exec('echo ok', '/tmp', {
      onData: (d) => out.push(d.toString()),
      timeout: 10,
    })
    exitCode = r.exitCode
  } catch (e) {
    error = e
  }
  return { state, tool, joined: out.join(''), error, exitCode }
}

// /bin/echo stands in for any shell: asserts argv + hint ordering without a
// Windows box (the ladder never spawns bash for these rungs).
{
  const cmdRun = await runWithLadder({
    platform: 'win32',
    pwshPath: null,
    windowsPowerShellPath: null,
    cmdPath: '/bin/echo',
  })
  check(cmdRun.error === null, 'floor: cmd rung runs instead of throwing')
  check(cmdRun.state.baseCalls === 0, 'floor: pi bash ops never constructed (N1 regression guard)')
  check(
    cmdRun.joined.includes('/d /s /c') && cmdRun.joined.includes('& echo ok'),
    'floor: cmd argv is /d /s /c',
  )
  check(cmdRun.joined.includes('本机没有 bash'), 'floor: model is told there is no bash')
  check(cmdRun.joined.includes('cmd 语法'), 'floor: model is told to use cmd syntax')
  check(
    cmdRun.joined.indexOf('本机没有 bash') < cmdRun.joined.indexOf('& echo ok'),
    'floor: hint precedes command output (buffered)',
  )
  check(
    typeof cmdRun.tool.description === 'string' && cmdRun.tool.description.includes('cmd.exe'),
    'floor: tool description carries the shell note',
  )

  const ps7Run = await runWithLadder({
    platform: 'win32',
    pwshPath: '/bin/echo',
    windowsPowerShellPath: null,
    cmdPath: null,
  })
  check(
    ps7Run.joined.includes('-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command') &&
      ps7Run.joined.includes('echo ok') &&
      ps7Run.joined.includes('[Console]::OutputEncoding = [Text.Encoding]::UTF8'),
    'pwsh rung argv',
  )
  check(ps7Run.joined.includes('PowerShell 7'), 'pwsh rung hint names PowerShell 7')

  // #18: every PowerShell command carries the UTF-8 preamble, and the caller's
  // own command stays verbatim at the end (the preamble must not rewrite it).
  check(
    shellArgv('powershell', 'ls').at(-1)?.endsWith('; ls') === true,
    '#18: the caller command is appended verbatim after the preamble',
  )
  check(
    shellArgv('pwsh', `Get-Content "公司 2026.md"`).at(-1)?.includes(`; Get-Content "公司 2026.md"`) === true,
    '#18: non-ASCII command text survives the preamble untouched',
  )
  check(
    shellArgv('powershell', 'ls').at(-1)?.startsWith(PS_UTF8_PREAMBLE) === true,
    '#18: preamble is the first thing PowerShell runs',
  )
  for (const stmt of [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$OutputEncoding = [Text.Encoding]::UTF8',
    "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Select-String:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Export-Csv:Encoding'] = 'utf8'",
  ]) {
    check(PS_UTF8_PREAMBLE.includes(stmt), `#18: preamble sets ${stmt.slice(0, 34)}…`)
  }
  // Measured on the real box (PS 5.1.20348, cp936): `utf8NoBOM` is not a valid
  // value there and silently degrades to the UTF-16LE default, so it must never
  // appear in the preamble; the write side is pinned to 'utf8' (BOM accepted)
  // because the alternatives lose data outright (Set-Content → cp936,
  // Export-Csv → ASCII with '?').
  check(!PS_UTF8_PREAMBLE.includes('utf8NoBOM'), '#18: no utf8NoBOM (rejected by PS 5.1 → silent UTF-16LE)')
  check(
    PS_UTF8_PREAMBLE.includes("['Export-Csv:Encoding']"),
    '#18: Export-Csv default forced (its ASCII default replaces CJK with ?)',
  )
  check(shellNote('git-bash') === '', '#18: bash hosts get no shell note at all')
  check(shellArgv('git-bash', 'ls').join(' ') === '-c ls', '#18: bash argv unchanged')
  check(
    shellArgv('cmd', 'dir').join(' ') === '/d /s /c chcp 65001>nul & dir',
    '#18: cmd rung switches the child code page, command verbatim after it',
  )
  check(shellArgv('cmd', 'type a.txt').at(-1)?.endsWith('& type a.txt') === true, '#18: cmd command preserved')
  check(shellNote('powershell').includes('-Encoding UTF8'), '#18: the 5.1 hint teaches -Encoding UTF8')
  check(
    shellNote('powershell').includes('BOM') && shellNote('powershell').includes('WriteAllText'),
    '#18: the 5.1 hint names the BOM-free idioms (cmd redirect / WriteAllText)',
  )
  check(shellNote('pwsh').includes('-Encoding UTF8'), '#18: the pwsh hint teaches -Encoding UTF8')
  check(shellNote('cmd').length > 0 && !shellNote('cmd').includes('Encoding'), '#18: cmd hint not touched')
  // #7 N7: the model created literal `%SystemDrive%\…` directories inside a session
  // because PowerShell never expands cmd-style %VAR%. Both notes must say which
  // syntax belongs to which shell.
  check(
    shellNote('powershell').includes('$env:') && shellNote('powershell').includes('%VAR%'),
    '#7 N7: the 5.1 hint maps %VAR% → $env:VAR',
  )
  check(
    shellNote('pwsh').includes('$env:') && shellNote('pwsh').includes('%VAR%'),
    '#7 N7: the pwsh hint maps %VAR% → $env:VAR',
  )
  check(
    shellNote('powershell').includes('字面目录名') || shellNote('powershell').includes('不会被展开'),
    '#7 N7: the hint names the failure (a literal directory gets created)',
  )
  check(
    shellNote('cmd').includes('%VAR%') && shellNote('cmd').includes('$env:'),
    '#7 N7: the cmd hint keeps %VAR% and warns that $env: is PowerShell-only',
  )

  const ps51Run = await runWithLadder({
    platform: 'win32',
    pwshPath: null,
    windowsPowerShellPath: '/bin/echo',
    cmdPath: null,
  })
  check(ps51Run.joined.includes('Windows PowerShell 5.1'), '5.1 rung reachable when pwsh is absent')

  // Nothing on the box can start: fail-closed with the reason, never a hang.
  const deadRun = await runWithLadder({
    platform: 'win32',
    pwshPath: null,
    windowsPowerShellPath: null,
    cmdPath: null,
  })
  check(
    deadRun.error instanceof Error && /cmd\.exe|ENOENT|spawn/i.test(deadRun.error.message),
    'all shells dead: the spawn error surfaces (no silent success, no hang)',
  )
}

// Non-Windows keeps pi's ops (bash/sh resolution stays pi's job).
{
  const state = { baseCalls: 0 }
  const tool = createBashWithHardTimeout('/tmp', undefined, throwingPi(state))
  const out = []
  let error = null
  try {
    await tool.operations.exec('echo ok', '/tmp', { onData: (d) => out.push(d.toString()), timeout: 5 })
  } catch (e) {
    error = e
  }
  check(state.baseCalls === 1, 'posix host: pi bash ops still used')
  check(error instanceof Error, 'posix host: pi error still propagates (no fake fallback)')
  check(!out.join('').includes('本机没有 bash'), 'posix host: no Windows floor hint')
}

// ── 4. fail gate counts a shell that cannot start ──
{
  const state = { baseCalls: 0 }
  const tool = createBashWithHardTimeout('/tmp', undefined, throwingPi(state))
  for (let i = 0; i < 8; i++) {
    try {
      await tool.operations.exec('echo same-command', '/tmp', { onData: () => {}, timeout: 5 })
    } catch {
      /* expected */
    }
  }
  const out = []
  const r = await tool.operations.exec('echo same-command', '/tmp', {
    onData: (d) => out.push(d.toString()),
    timeout: 5,
  })
  check(r.exitCode === 1, 'fail gate: repeated shell-start failures stop the command')
  check(out.join('').includes('连续失败'), 'fail gate: breaker message reaches the model')
  check(state.baseCalls === 8, 'fail gate: breaker fires before the 9th shell attempt')
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed) process.exit(1)
