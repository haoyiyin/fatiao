import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

type PackWindow = {
  webContents?: { getURL(): string }
  isDestroyed?(): boolean
  destroy?(): void
}

export function isPackWindowUrl(url: string, packDir: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return false
    const target = resolve(fileURLToPath(parsed))
    const root = resolve(packDir)
    const insensitive = process.platform === 'win32' || process.platform === 'darwin'
    const base = insensitive ? root.toLowerCase() : root
    const path = insensitive ? target.toLowerCase() : target
    const rel = relative(base, path)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    return true
  } catch {
    return false
  }
}

export function closePackWindows(getAllWindows: () => PackWindow[], packDir: string): number {
  let count = 0
  for (const win of getAllWindows()) {
    if (win.isDestroyed?.()) continue
    let url = ''
    try { url = win.webContents?.getURL() ?? '' } catch { continue }
    if (!isPackWindowUrl(url, packDir)) continue
    try {
      if (win.destroy) win.destroy()
      else continue
      count++
    } catch { /* window may already be closing */ }
  }
  return count
}
