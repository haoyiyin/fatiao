import { existsSync } from 'fs'
import { join } from 'path'

// ── Reserved Windows device names ──
const RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
])

/**
 * Derive a safe folder name from the first message text.
 * - First 5 Unicode code points of trimmed text
 * - Strip forbidden filename chars
 * - Strip trailing dot+space (Windows quirk)
 * - Empty → "task", reserved device name → "task_${name}"
 */
export function folderNameFromFirstMessage(text: string): string {
  const first5 = [...text.trim()].slice(0, 5)
  // Strip forbidden filename chars + C0 control chars (\n\t\r… would make mkdir ENOENT)
  let name = first5.join('').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '').trim()

  // Windows: trailing dots stripped by OS, trailing space also invisible
  name = name.replace(/[. ]+$/, '')

  if (!name) return 'task'
  if (RESERVED.has(name.toLowerCase())) return `task_${name}`

  return name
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
