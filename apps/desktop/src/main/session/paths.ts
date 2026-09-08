import { existsSync } from 'fs'
import { join } from 'path'

/**
 * Local 时分秒 folder name HHmmss (24h, zero-padded).
 * Pure digits — never a Windows reserved device name.
 */
export function folderNameFromTime(now: Date = new Date()): string {
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  return `${hh}${mm}${ss}`
}

/** 14-digit session folder name YYYYMMDDHHmmss (local time). */
export function sessionFolderName(d: Date = new Date()): string {
  return dateStampLocal(d) + folderNameFromTime(d)
}

/** Local calendar date stamp YYYYMMDD */
export function dateStampLocal(d: Date = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

/**
 * Allocate a unique folder name inside dateDirAbs.
 * Starts with `base`, collides → `${base}_2`, `${base}_3`, …
 * Throws if >10000 attempts exhausted.
 */
export function allocateFolder(dateDirAbs: string, base: string): string {
  let candidate = base
  let n = 1

  while (existsSync(join(dateDirAbs, candidate))) {
    n++
    if (n > 10000) {
      throw new Error(`allocateFolder overflow in ${dateDirAbs} base="${base}"`)
    }
    candidate = `${base}_${n}`
  }

  return candidate
}

/**
 * Reject path separators, "..", empty, non-string — light mirror of
 * workflow id safety without the full id-format regex.
 */
export function assertSafeSessionId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) {
    throw new Error('Invalid session id')
  }
  if (id.includes('..') || /[/\\]/.test(id)) {
    throw new Error('Invalid session id')
  }
  return id
}
