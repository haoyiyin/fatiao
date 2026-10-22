/**
 * Windows shell ladder: Git Bash → PowerShell 7 → Windows PowerShell → cmd.exe.
 *
 * Why this exists: pi's `createLocalBashOperations` resolves the shell at EXEC
 * time and throws `No bash shell found` on a Windows box without Git Bash, so
 * the bash tool was 100% dead for those users. We hand pi our own operations,
 * so the choice of shell is ours — and so is the fallback chain.
 *
 * Pure (node:fs / node:child_process probing only): no electron, so
 * shellLadder.selfcheck can assert order / argv / hints without a shell.
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

export type ShellKind = 'git-bash' | 'posix' | 'pwsh' | 'powershell' | 'cmd'

export type ShellCandidate = {
  kind: ShellKind
  path: string
}

export type ShellLadderOptions = {
  platform?: NodeJS.Platform
  preferredShell?: string | null
  /** undefined = probe the system; null = force-absent (selfcheck injection). */
  pwshPath?: string | null
  windowsPowerShellPath?: string | null
  cmdPath?: string | null
}

export type FloorLocale = 'zh' | 'en'

/** Omitted/empty → zh so existing floor asserts stay green. Any non-zh UI → en. */
export function resolveFloorLocale(raw?: string | null): FloorLocale {
  if (raw == null || String(raw).trim() === '') return 'zh'
  return /^zh/i.test(String(raw)) ? 'zh' : 'en'
}

export function shellLabel(kind: ShellKind): string {
  switch (kind) {
    case 'git-bash':
      return 'Git Bash'
    case 'pwsh':
      return 'PowerShell 7'
    case 'powershell':
      return 'Windows PowerShell 5.1'
    case 'cmd':
      return 'cmd.exe'
    default:
      return 'bash'
  }
}

const SHELL_NOTE: Record<FloorLocale, Record<'pwsh' | 'powershell' | 'cmd', string>> = {
  zh: {
    pwsh:
      '⚠ 当前终端 shell = PowerShell 7（不是 bash）：ls/cat/rm/cp 是对应 cmdlet 的内置别名可用，但 POSIX 参数（ls -l）无效；管道与 && 可用。环境变量一律写 $env:VAR —— cmd 风格的 %VAR%（如 %SystemDrive%）在 PowerShell 里不会被展开，会被当字面目录名创建出来（issue #7 N7）。读文件与写文件宿主都已按 UTF-8 设置（PowerShell 7 本身默认就是 UTF-8，且不带 BOM）；若仍见乱码，显式加 -Encoding UTF8 再读一次。',
    powershell:
      '⚠ 当前终端 shell = Windows PowerShell 5.1（不是 bash）：ls/cat/rm/cp 是对应 cmdlet 的内置别名可用，但 POSIX 参数（ls -l）无效；&& 不支持，请用 ; 或分两条命令。环境变量一律写 $env:VAR —— cmd 风格的 %VAR%（如 %SystemDrive%）不会被展开，会被当字面目录名创建并写进会话目录（issue #7 N7）。读文件一律按 UTF-8：宿主已在每条命令前把 [Console]::OutputEncoding 与 Get-Content/Select-String 的默认编码置为 UTF-8（本机代码页常为 936）；若仍见乱码，显式加 -Encoding UTF8 再读一次。写文件同样已默认 UTF-8，但 5.1 的 utf8 一定带 BOM，且它不支持无 BOM 选项：需要无 BOM 的 UTF-8 就改用 cmd 重定向（cmd /c "<命令> > 文件"）或 [IO.File]::WriteAllText(路径,文本,[Text.UTF8Encoding]::new($false))；写产物优先用产物工具而不是 shell 重定向。',
    cmd: '⚠ 当前终端 shell = cmd.exe（不是 bash）：命令请用 cmd 语法 (dir/type/echo/copy/findstr)，勿用 POSIX (ls/cat/grep)。环境变量用 %VAR%（如 %SystemDrive%）；$env:VAR 是 PowerShell 写法，cmd 里不生效。',
  },
  en: {
    pwsh:
      '⚠ Current shell = PowerShell 7 (not bash): ls/cat/rm/cp are aliases for the matching cmdlets, but POSIX flags (ls -l) do not work; pipelines and && work. Always write env vars as $env:VAR — cmd-style %VAR% (e.g. %SystemDrive%) is not expanded in PowerShell and will be created as a literal directory name (issue #7 N7). Read and write already default to UTF-8 (PowerShell 7 is UTF-8 with no BOM); if you still see mojibake, retry with -Encoding UTF8.',
    powershell:
      '⚠ Current shell = Windows PowerShell 5.1 (not bash): ls/cat/rm/cp are aliases for the matching cmdlets, but POSIX flags (ls -l) do not work; && is not supported — use ; or two separate commands. Always write env vars as $env:VAR — cmd-style %VAR% (e.g. %SystemDrive%) is not expanded and will be created as a literal directory name in the session folder (issue #7 N7). Reads are forced to UTF-8: the host sets [Console]::OutputEncoding and Get-Content/Select-String defaults to UTF-8 before every command (the box code page is often 936); if you still see mojibake, retry with -Encoding UTF8. Writes are also UTF-8 by default, but 5.1\'s utf8 always writes a BOM and has no BOM-free option: for UTF-8 without BOM use a cmd redirect (cmd /c "<command> > file") or [IO.File]::WriteAllText(path, text, [Text.UTF8Encoding]::new($false)); prefer artifact tools over shell redirects.',
    cmd: '⚠ Current shell = cmd.exe (not bash): use cmd syntax (dir/type/echo/copy/findstr), not POSIX (ls/cat/grep). Env vars use %VAR% (e.g. %SystemDrive%); $env:VAR is PowerShell and does nothing in cmd.',
  },
}

/**
 * True for the WSL launcher stub: a `bash.exe` that lives in a Windows
 * System32 / Sysnative directory.
 *
 * Measured on stock Windows 11: `where bash.exe` answers
 * `C:\Windows\System32\bash.exe`. That file EXISTS, but it is the WSL entry
 * point, not Git Bash. Before this predicate the probe accepted it, labelled it
 * git-bash (the kind was derived only from `/cmd\.exe$/`), and
 * buildShellCandidates pinned it as candidate 0 — so the ladder never advanced:
 * WSL exits non-zero without throwing, so neither the throw path nor
 * detectMsysSandboxCrash() fired, and the run ended claiming Git Bash was
 * missing. Real bash always sits inside a Git install
 * (`Git\bin\bash.exe`, `Git\usr\bin\bash.exe`,
 * `Program Files\Git\bin\bash.exe`).
 *
 * Pure on purpose: the same predicate is applied by shellDetect's Windows probe
 * and by buildShellCandidates, so a stub can be rejected at both ends.
 */
export function isWslBashStub(p: string | null | undefined): boolean {
  const s = String(p ?? '').trim()
  if (!s) return false
  if (!/(?:^|[\\/])bash(?:\.exe)?$/i.test(s)) return false
  return /(?:^|[\\/])System32[\\/]/i.test(s) || /(?:^|[\\/])Sysnative[\\/]/i.test(s)
}

/**
 * One-time hint prepended to the first command result so the model stops
 * reaching for POSIX syntax the chosen shell cannot run. Empty for bash.
 * locale defaults to zh so existing asserts that pin 字面目录名 stay green.
 */
export function shellNote(kind: ShellKind, locale: string = 'zh'): string {
  if (kind !== 'pwsh' && kind !== 'powershell' && kind !== 'cmd') return ''
  return SHELL_NOTE[resolveFloorLocale(locale)][kind]
}

/**
 * UTF-8 preamble for every PowerShell command (issue #18).
 *
 * On a cp936 box with no Git Bash, PowerShell is the only shell and it mangles
 * UTF-8 in both directions: `Get-Content`/`Select-String` decode files with the
 * ANSI code page, so a UTF-8 artifact the model itself wrote comes back as 乱码;
 * `[Console]::OutputEncoding` (gb2312 there) decides how a native child's stdout
 * is decoded; and the write side is worse — measured on Windows PowerShell 5.1
 * (10.0.20348.5622, cp936): `>` and `Out-File` default to **UTF-16LE + BOM**,
 * `Set-Content`/`Add-Content` to **cp936** and `Export-Csv` to **ASCII with every
 * non-ASCII character replaced by `?`** (silent data loss). A redirected file is
 * therefore unreadable to anything but PS, and CSV loses its Chinese outright.
 *
 * These statements print nothing and never rewrite the caller's own command
 * (appended verbatim after them).
 *
 * Two deliberate limits, both measured rather than assumed:
 * - PS 5.1's `utf8` always writes a **BOM**, and there is no BOM-free option:
 *   `-Encoding utf8NoBOM` is rejected and assigning a UTF8Encoding object to the
 *   parameter default is rejected too ("does not belong to the set"). BOM-free
 *   UTF-8 needs `cmd /c "... > file"` (raw byte pass-through) or
 *   `[IO.File]::WriteAllText($p, $t, [Text.UTF8Encoding]::new($false))`.
 * - Byte-identity with the child's stdout is NOT attainable through PS `>`
 *   (it decodes the child's bytes and re-encodes them with Out-File's encoding,
 *   and writes CRLF); the win here is correct characters plus a stable encoding,
 *   not byte-equality.
 */
/**
 * "How do I read a file in THIS shell" — one short line, the second thing the
 * floor notice has to say after naming the shell it picked.
 *
 * Why: the notice used to lead with what was MISSING ("no bash on this
 * machine"), which reads as "the terminal is broken" and left the model with no
 * next step. Leading with the shell it actually got plus the one idiom that
 * reads a file keeps the first tool result actionable. Empty for bash hosts —
 * they need no hint (see shellNote).
 */
export function shellReadHint(kind: ShellKind, locale: string = 'zh'): string {
  const loc = resolveFloorLocale(locale)
  switch (kind) {
    case 'pwsh':
    case 'powershell':
      return loc === 'en'
        ? 'Read a file with Get-Content -Encoding UTF8 <path>; list a folder with Get-ChildItem.'
        : '读文件用 Get-Content -Encoding UTF8 <路径>，列目录用 Get-ChildItem。'
    case 'cmd':
      return loc === 'en'
        ? 'Read a file with type <path>; list a folder with dir.'
        : '读文件用 type <路径>，列目录用 dir。'
    default:
      return ''
  }
}

export const PS_UTF8_PREAMBLE = [
  'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
  '$OutputEncoding = [Text.Encoding]::UTF8',
  "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Select-String:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Import-Csv:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'",
  "$PSDefaultParameterValues['Export-Csv:Encoding'] = 'utf8'",
].join('; ')

/** argv for `<shell> <argv...> <command>` — cmd needs /d /s /c (pi's `-c` is interactive for cmd). */
export function shellArgv(kind: ShellKind, command: string): string[] {
  // cmd.exe's own `dir`/`type` output is written in the console code page (cp936
  // on the boxes that need this rung) and reaches the model as U+FFFD for the
  // same reason PowerShell's does. `chcp 65001` fixes the child's code page;
  // `&` (not `&&`) keeps the command running even if chcp is unavailable.
  if (kind === 'cmd') return ['/d', '/s', '/c', `chcp 65001>nul & ${command}`]
  if (kind === 'pwsh' || kind === 'powershell') {
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${PS_UTF8_PREAMBLE}; ${command}`]
  }
  return ['-c', command]
}

/**
 * pi's getShellConfig(customShellPath) requires an absolute existing path —
 * a bare `sh` makes it throw `Custom shell path not found: sh`. Bare names are
 * dropped so pi resolves its own unix fallback instead.
 */
export function isResolvableShellPath(p: string | null | undefined): boolean {
  return !!p && /[\\/]/.test(p)
}

/** First `where`/`which` hit that actually exists on disk. */
export function whereFirst(exe: string): string | null {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  try {
    const r = spawnSync(finder, [exe], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
    if (r.status !== 0 || !r.stdout) return null
    const first = r.stdout.trim().split(/\r?\n/)[0]
    if (!first) return null
    // unix: `which` may point at a shell function / alias — trust only real files
    return process.platform === 'win32' ? (existsSync(first) ? first : null) : first
  } catch {
    return null
  }
}

export function findPwshPath(): string | null {
  const onPath = whereFirst('pwsh.exe')
  if (onPath) return onPath
  const pf = process.env.ProgramFiles
  const hard = pf ? `${pf}\\PowerShell\\7\\pwsh.exe` : null
  return hard && existsSync(hard) ? hard : null
}

export function findWindowsPowerShellPath(): string | null {
  const root = process.env.SystemRoot || 'C:\\Windows'
  const p = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  return existsSync(p) ? p : null
}

/** cmd.exe without the FATIAO_FS_ROOTS sandbox gate (ComSpec → System32 fallback). */
export function resolveCmdExePath(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null
  const comspec = process.env.ComSpec || process.env.COMSPEC
  if (comspec && existsSync(comspec)) return comspec
  const fallback = 'C:\\Windows\\System32\\cmd.exe'
  return existsSync(fallback) ? fallback : null
}

/**
 * Ladder for this machine. Order = best → last resort; bashGuard walks it,
 * advancing on evidence that the current shell cannot start. Non-Windows keeps
 * a single POSIX candidate (pi resolves bash/sh itself when the path is bare).
 */
export function buildShellCandidates(opts: ShellLadderOptions = {}): ShellCandidate[] {
  const platform = opts.platform ?? process.platform
  const preferred = (opts.preferredShell ?? null)?.trim() || null

  if (platform !== 'win32') {
    return [{ kind: 'posix', path: preferred ?? 'sh' }]
  }

  const out: ShellCandidate[] = []
  const push = (kind: ShellKind, path: string | null): void => {
    if (!path) return
    if (out.some((c) => c.path.toLowerCase() === path.toLowerCase())) return
    out.push({ kind, path })
  }

  // A caller-supplied shell is trusted as-is (shellDetect already verified it;
  // a stale path simply fails at exec and the ladder advances past it) — with
  // one exception: the WSL stub. Stock Win11's `where bash.exe` answers
  // `C:\Windows\System32\bash.exe`; pinning that as candidate 0 makes the walk
  // stop there, because WSL exits non-zero WITHOUT throwing and prints nothing
  // detectMsysSandboxCrash() recognises. Dropping it here keeps the ladder
  // advancing even if a caller still hands us the stub (shellDetect rejects it
  // too — both ends, because either alone can be bypassed).
  if (preferred && !isWslBashStub(preferred)) {
    push(/(?:^|[\\/])cmd\.exe$/i.test(preferred) ? 'cmd' : 'git-bash', preferred)
  }
  push('pwsh', opts.pwshPath !== undefined ? opts.pwshPath : findPwshPath())
  push('powershell', opts.windowsPowerShellPath !== undefined ? opts.windowsPowerShellPath : findWindowsPowerShellPath())
  push('cmd', opts.cmdPath !== undefined ? opts.cmdPath : resolveCmdExePath(platform))
  // Safety net: a Windows box always has ONE of these. Never hand back an empty
  // ladder — an empty list would crash the walker instead of failing a command.
  if (out.length === 0) out.push({ kind: 'cmd', path: 'cmd.exe' })
  return out
}

/**
 * First shell the machine has no bash for: the model must be told what it got.
 *
 * The notice LEADS with the shell that is available and with how to read a file
 * in it; the missing bash is a parenthesis, not the headline — a model that only
 * reads the first clause must still know how to open a file. The shell note
 * (syntax traps, encodings) follows unchanged.
 */
export function buildShellFloorText(kind: ShellKind, locale: string = 'zh'): string {
  const loc = resolveFloorLocale(locale)
  const note = shellNote(kind, loc)
  const read = shellReadHint(kind, loc)
  return loc === 'en'
    ? `⚠ Commands run in ${shellLabel(kind)} (this machine has no bash — Git Bash is not installed). ${read} ${note}`
    : `⚠ 终端命令由 ${shellLabel(kind)} 执行（本机没有 bash，也未安装 Git Bash）。${read}${note}`
}

export function buildShellSwitchText(from: ShellKind, to: ShellKind, locale: string = 'zh'): string {
  const loc = resolveFloorLocale(locale)
  const note = shellNote(to, loc)
  const read = shellReadHint(to, loc)
  return loc === 'en'
    ? `⚠ ${shellLabel(from)} failed to start (process crash / system limit); switched to ${shellLabel(to)}. ${read} ${note}`
    : `⚠ ${shellLabel(from)} 启动失败（进程崩溃/系统限制），已自动切换到 ${shellLabel(to)}。${read}${note}`
}

/** Model-facing bash tool description for a non-bash shell (undefined = leave pi's text). */
export function shellToolDescriptionNote(kind: ShellKind, locale: string = 'zh'): string | undefined {
  return kind === 'git-bash' || kind === 'posix' ? undefined : shellNote(kind, locale)
}
