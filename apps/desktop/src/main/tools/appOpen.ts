import { shell } from 'electron'
import path from 'path'
import { spawn } from 'child_process'
import fs from 'fs'
import { assertOpenExternalUrl } from '../agent/modelAuth'

const NULL_BYTE = '\x00'

function isUncOrDevice(p: string): boolean {
  // UNC: \\server\share or //server/share
  if (p.startsWith('\\\\') || p.startsWith('//')) return true
  // device / extended prefixes
  if (p.includes('\\\\.\\') || p.includes('\\\\?\\')) return true
  return false
}

/**
 * Validate + resolve a path for shell.openPath.
 */
function validatePath(raw: unknown): { ok: true; path: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') return { ok: false, message: 'path must be a string' }
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { ok: false, message: 'path is empty' }
  if (trimmed.includes(NULL_BYTE)) return { ok: false, message: 'path contains null bytes' }
  if (isUncOrDevice(trimmed)) {
    return { ok: false, message: 'UNC/device paths not allowed' }
  }
  const resolved = path.resolve(trimmed)
  if (!fs.existsSync(resolved)) {
    return { ok: false, message: `path not found: ${resolved}` }
  }
  return { ok: true, path: resolved }
}

export async function openPath(
  args: { path: string },
): Promise<{ ok: true; value: { path: string } } | { ok: false; message: string }> {
  const v = validatePath(args.path)
  if (!v.ok) return v
  const errStr = await shell.openPath(v.path)
  if (errStr === '') return { ok: true, value: { path: v.path } }
  return { ok: false, message: errStr }
}

export async function openUrl(
  args: { url: string },
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!assertOpenExternalUrl(args.url)) {
    return { ok: false, message: 'URL not allowed' }
  }
  await shell.openExternal(args.url)
  return { ok: true }
}

// Allowlist: basename (case-insensitive)
const ALLOWLIST_BARE: ReadonlySet<string> = new Set([
  'notepad.exe',
  'notepad',
  'explorer.exe',
  'explorer',
  'calc.exe',
  'calc',
  'mspaint.exe',
  'mspaint',
])

// Deny-list for absolute .exe paths and bare names
const DENY_BARES: ReadonlySet<string> = new Set([
  'cmd.exe',
  'cmd',
  'powershell.exe',
  'powershell',
  'pwsh.exe',
  'pwsh',
  'wscript.exe',
  'wscript',
  'cscript.exe',
  'cscript',
  'mshta.exe',
  'mshta',
  'regsvr32.exe',
  'regsvr32',
  'rundll32.exe',
  'rundll32',
  'certutil.exe',
  'certutil',
  'bitsadmin.exe',
  'bitsadmin',
  'bash.exe',
  'bash',
  'sh.exe',
  'sh',
])

function isAbsoluteExePath(target: string): boolean {
  return path.isAbsolute(target) && target.toLowerCase().endsWith('.exe')
}

function basenameLower(target: string): string {
  return path.basename(target).toLowerCase()
}

/**
 * Validate target for app.start.
 * Exported for testability.
 */
export function assertStartTarget(
  target: string,
): { ok: true; command: string } | { ok: false; message: string } {
  if (!target || target.trim().length === 0) return { ok: false, message: 'target is empty' }
  if (target.includes(NULL_BYTE)) return { ok: false, message: 'target contains null bytes' }

  const bn = basenameLower(target)

  if (isAbsoluteExePath(target)) {
    if (DENY_BARES.has(bn)) return { ok: false, message: `target "${target}" is denied` }
    const normalized = path.normalize(target)
    if (isUncOrDevice(normalized)) {
      return { ok: false, message: `UNC paths are not allowed: ${target}` }
    }
    if (!fs.existsSync(normalized)) return { ok: false, message: `file not found: ${normalized}` }
    if (!isAbsoluteExePath(normalized)) {
      return { ok: false, message: `path must be an absolute .exe: ${target}` }
    }
    return { ok: true, command: normalized }
  }

  if (ALLOWLIST_BARE.has(bn)) {
    return { ok: true, command: bn }
  }

  return {
    ok: false,
    message: `target "${target}" is not in allowlist and is not an allowed absolute .exe`,
  }
}

export function startApp(
  target: string,
  rawArgs?: string[],
): { ok: true; value: { pid?: number; target: string } } | { ok: false; message: string } {
  const v = assertStartTarget(target)
  if (!v.ok) return v

  const args = rawArgs ?? []
  if (args.length > 8) return { ok: false, message: 'args must have at most 8 elements' }
  for (const a of args) {
    if (typeof a !== 'string' || a.includes(NULL_BYTE) || a.length > 260) {
      return { ok: false, message: 'invalid args entry' }
    }
  }

  try {
    // GUI allowlist apps (notepad/calc/…) need a visible window.
    // windowsHide:true → process lives but MainWindowHandle=0 (invisible notepad).
    const child = spawn(v.command, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    })
    child.unref()
    return { ok: true, value: { pid: child.pid ?? undefined, target: v.command } }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: `spawn failed: ${msg}` }
  }
}
