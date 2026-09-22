/**
 * Package version comparison for the workshop sync.
 *
 * Why it exists: the workshop copy of a pack and the copy bundled inside the app
 * package are two separate deliveries. A Steam client that has not finished
 * downloading the latest item yet hands the sync an older tree, and the import used
 * to replace the newer local copy with it - so a freshly installed app could end up
 * running the previous revision of a payload pack.
 */

export type PkgVersion = [number, number, number]

/** Leading major.minor.patch of a package version, or null when unparseable. */
export function parsePkgVersion(raw: unknown): PkgVersion | null {
  if (typeof raw !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** -1 / 0 / 1 for two versions, or null when either side is unparseable. */
export function comparePkgVersions(a: string, b: string): number | null {
  const pa = parsePkgVersion(a)
  const pb = parsePkgVersion(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}
