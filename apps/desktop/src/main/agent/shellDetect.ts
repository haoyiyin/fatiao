/**
 * Lightweight shell facts for agent system prompt (+ optional SettingsManager.shellPath pin).
 * Mirrors pi getShellConfig search order with stdlib only (no pi package import — ESM export
 * unusable from bare Node selfcheck; electron-vite bundle still runs pi's own resolver at exec).
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

export type ShellSource = 'settings' | 'git-bash' | 'path' | 'unix-bash' | 'sh' | 'cmd' | 'none'

export type ShellRuntime = {
  platform: NodeJS.Platform
  arch: string
  shellPath: string | null
  shellSource: ShellSource
  note: string
}

function isCmdExe(p: string | null): boolean {
  return !!p && /(?:^|[\\/])cmd\.exe$/i.test(p)
}

function noteFor(platform: NodeJS.Platform, shellPath: string | null, source: ShellSource): string {
  if (platform === 'win32') {
    if (source === 'cmd' || isCmdExe(shellPath)) {
      return 'bash tool host=cmd.exe /d /s /c (restricted-token sandbox; Git Bash/MSYS blocked). Use cmd syntax (echo, dir, type). PowerShell: powershell.exe -NoProfile -Command "..."'
    }
    if (shellPath) {
      return 'bash tool host=Git Bash/MSYS-style; native Win cmds: powershell.exe/cmd.exe -NoProfile -Command ... inside bash。若 Git bash 在沙箱启动崩溃 (0xC0000022)，工具会自动降级 cmd.exe 并在输出中标注，届时请按标注使用 cmd 语法。'
    }
    return 'this machine has no bash (no Git Bash / MSYS in PATH): the bash tool runs through the native shell ladder (PowerShell 7 → Windows PowerShell 5.1 → cmd.exe, picked automatically) and prefixes the first result of a session with ⚠ naming the chosen shell — follow that hint and use that shell\'s own syntax (POSIX ls/cat/grep do not exist there)。若 Git bash 在沙箱启动崩溃 (0xC0000022)，工具会自动降级到阶梯下一个 shell 并在输出中标注。'
  }
  if (shellPath) {
    return `POSIX shell via ${source}; prefer POSIX; retry from stderr`
  }
  return 'shell unresolved; still probe bash/sh once; retry from tool errors'
}

function findBashOnPathWin(): string | null {
  try {
    const result = spawnSync('where', ['bash.exe'], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    })
    if (result.status === 0 && result.stdout) {
      const first = result.stdout.trim().split(/\r?\n/)[0]
      if (first && existsSync(first)) return first
    }
  } catch {
    /* ignore */
  }
  return null
}

function findBashOnPathUnix(): string | null {
  try {
    const result = spawnSync('which', ['bash'], { encoding: 'utf-8', timeout: 5000 })
    if (result.status === 0 && result.stdout) {
      const first = result.stdout.trim().split(/\r?\n/)[0]
      if (first) return first
    }
  } catch {
    /* ignore */
  }
  return null
}

/** Restricted-token Git Bash/MSYS cannot create \\BaseNamedObjects (0xC0000022). */
export function resolveSandboxCmdPath(): string | undefined {
  if (process.platform !== 'win32') return undefined
  if (!process.env.FATIAO_FS_ROOTS) return undefined
  const comspec = process.env.ComSpec || process.env.COMSPEC
  if (comspec && existsSync(comspec)) return comspec
  const fallback = 'C:\\Windows\\System32\\cmd.exe'
  return existsSync(fallback) ? fallback : undefined
}

export function detectShellRuntime(opts?: { shellPathOverride?: string }): ShellRuntime {
  const platform = process.platform
  const arch = process.arch
  const sandboxCmd = resolveSandboxCmdPath()
  if (sandboxCmd) {
    return {
      platform,
      arch,
      shellPath: sandboxCmd,
      shellSource: 'cmd',
      note: noteFor(platform, sandboxCmd, 'cmd'),
    }
  }
  const override = opts?.shellPathOverride?.trim()

  if (override && existsSync(override)) {
    const source: ShellSource = isCmdExe(override) ? 'cmd' : 'settings'
    return {
      platform,
      arch,
      shellPath: override,
      shellSource: source,
      note: noteFor(platform, override, source),
    }
  }

  if (platform === 'win32') {
    const paths: string[] = []
    const pf = process.env.ProgramFiles
    if (pf) paths.push(`${pf}\\Git\\bin\\bash.exe`)
    const pf86 = process.env['ProgramFiles(x86)']
    if (pf86) paths.push(`${pf86}\\Git\\bin\\bash.exe`)
    const pf64 = process.env.ProgramW6432
    if (pf64) paths.push(`${pf64}\\Git\\bin\\bash.exe`)
    // Sandbox worker may omit ProgramFiles* — still probe common installs
    for (const hard of [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ]) {
      if (!paths.includes(hard)) paths.push(hard)
    }
    for (const p of paths) {
      if (existsSync(p)) {
        return {
          platform,
          arch,
          shellPath: p,
          shellSource: 'git-bash',
          note: noteFor(platform, p, 'git-bash'),
        }
      }
    }
    const onPath = findBashOnPathWin()
    if (onPath) {
      return {
        platform,
        arch,
        shellPath: onPath,
        shellSource: 'path',
        note: noteFor(platform, onPath, 'path'),
      }
    }
    return {
      platform,
      arch,
      shellPath: null,
      shellSource: 'none',
      note: noteFor(platform, null, 'none'),
    }
  }

  if (existsSync('/bin/bash')) {
    return {
      platform,
      arch,
      shellPath: '/bin/bash',
      shellSource: 'unix-bash',
      note: noteFor(platform, '/bin/bash', 'unix-bash'),
    }
  }
  const onPath = findBashOnPathUnix()
  if (onPath) {
    return {
      platform,
      arch,
      shellPath: onPath,
      shellSource: 'path',
      note: noteFor(platform, onPath, 'path'),
    }
  }
  // pi falls back to `sh` on unix — surface that
  return {
    platform,
    arch,
    shellPath: 'sh',
    shellSource: 'sh',
    note: noteFor(platform, 'sh', 'sh'),
  }
}
