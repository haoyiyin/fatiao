// bots/builtinAvatars.ts — renderer-side registry of the 100 bundled clay avatars.
//
// Every `new URL(..., import.meta.url)` uses a static string literal so Vite/Rollup
// statically emits all 100 WebP assets, and plain-Node `tsx` selfchecks import this
// module without an asset loader (the URL is resolved to a plain file URL).

export const BUILTIN_AVATAR_PREFIX = 'builtin:'
export const BUILTIN_AVATAR_COUNT = 100

export interface BuiltinAvatarItem {
  id: string
  src: string
}

const AVATAR_FILES: readonly (readonly [string, string])[] = [
  ['clay-001', new URL('../assets/avatars/clay-001.webp', import.meta.url).href],
  ['clay-002', new URL('../assets/avatars/clay-002.webp', import.meta.url).href],
  ['clay-003', new URL('../assets/avatars/clay-003.webp', import.meta.url).href],
  ['clay-004', new URL('../assets/avatars/clay-004.webp', import.meta.url).href],
  ['clay-005', new URL('../assets/avatars/clay-005.webp', import.meta.url).href],
  ['clay-006', new URL('../assets/avatars/clay-006.webp', import.meta.url).href],
  ['clay-007', new URL('../assets/avatars/clay-007.webp', import.meta.url).href],
  ['clay-008', new URL('../assets/avatars/clay-008.webp', import.meta.url).href],
  ['clay-009', new URL('../assets/avatars/clay-009.webp', import.meta.url).href],
  ['clay-010', new URL('../assets/avatars/clay-010.webp', import.meta.url).href],
  ['clay-011', new URL('../assets/avatars/clay-011.webp', import.meta.url).href],
  ['clay-012', new URL('../assets/avatars/clay-012.webp', import.meta.url).href],
  ['clay-013', new URL('../assets/avatars/clay-013.webp', import.meta.url).href],
  ['clay-014', new URL('../assets/avatars/clay-014.webp', import.meta.url).href],
  ['clay-015', new URL('../assets/avatars/clay-015.webp', import.meta.url).href],
  ['clay-016', new URL('../assets/avatars/clay-016.webp', import.meta.url).href],
  ['clay-017', new URL('../assets/avatars/clay-017.webp', import.meta.url).href],
  ['clay-018', new URL('../assets/avatars/clay-018.webp', import.meta.url).href],
  ['clay-019', new URL('../assets/avatars/clay-019.webp', import.meta.url).href],
  ['clay-020', new URL('../assets/avatars/clay-020.webp', import.meta.url).href],
  ['clay-021', new URL('../assets/avatars/clay-021.webp', import.meta.url).href],
  ['clay-022', new URL('../assets/avatars/clay-022.webp', import.meta.url).href],
  ['clay-023', new URL('../assets/avatars/clay-023.webp', import.meta.url).href],
  ['clay-024', new URL('../assets/avatars/clay-024.webp', import.meta.url).href],
  ['clay-025', new URL('../assets/avatars/clay-025.webp', import.meta.url).href],
  ['clay-026', new URL('../assets/avatars/clay-026.webp', import.meta.url).href],
  ['clay-027', new URL('../assets/avatars/clay-027.webp', import.meta.url).href],
  ['clay-028', new URL('../assets/avatars/clay-028.webp', import.meta.url).href],
  ['clay-029', new URL('../assets/avatars/clay-029.webp', import.meta.url).href],
  ['clay-030', new URL('../assets/avatars/clay-030.webp', import.meta.url).href],
  ['clay-031', new URL('../assets/avatars/clay-031.webp', import.meta.url).href],
  ['clay-032', new URL('../assets/avatars/clay-032.webp', import.meta.url).href],
  ['clay-033', new URL('../assets/avatars/clay-033.webp', import.meta.url).href],
  ['clay-034', new URL('../assets/avatars/clay-034.webp', import.meta.url).href],
  ['clay-035', new URL('../assets/avatars/clay-035.webp', import.meta.url).href],
  ['clay-036', new URL('../assets/avatars/clay-036.webp', import.meta.url).href],
  ['clay-037', new URL('../assets/avatars/clay-037.webp', import.meta.url).href],
  ['clay-038', new URL('../assets/avatars/clay-038.webp', import.meta.url).href],
  ['clay-039', new URL('../assets/avatars/clay-039.webp', import.meta.url).href],
  ['clay-040', new URL('../assets/avatars/clay-040.webp', import.meta.url).href],
  ['clay-041', new URL('../assets/avatars/clay-041.webp', import.meta.url).href],
  ['clay-042', new URL('../assets/avatars/clay-042.webp', import.meta.url).href],
  ['clay-043', new URL('../assets/avatars/clay-043.webp', import.meta.url).href],
  ['clay-044', new URL('../assets/avatars/clay-044.webp', import.meta.url).href],
  ['clay-045', new URL('../assets/avatars/clay-045.webp', import.meta.url).href],
  ['clay-046', new URL('../assets/avatars/clay-046.webp', import.meta.url).href],
  ['clay-047', new URL('../assets/avatars/clay-047.webp', import.meta.url).href],
  ['clay-048', new URL('../assets/avatars/clay-048.webp', import.meta.url).href],
  ['clay-049', new URL('../assets/avatars/clay-049.webp', import.meta.url).href],
  ['clay-050', new URL('../assets/avatars/clay-050.webp', import.meta.url).href],
  ['clay-051', new URL('../assets/avatars/clay-051.webp', import.meta.url).href],
  ['clay-052', new URL('../assets/avatars/clay-052.webp', import.meta.url).href],
  ['clay-053', new URL('../assets/avatars/clay-053.webp', import.meta.url).href],
  ['clay-054', new URL('../assets/avatars/clay-054.webp', import.meta.url).href],
  ['clay-055', new URL('../assets/avatars/clay-055.webp', import.meta.url).href],
  ['clay-056', new URL('../assets/avatars/clay-056.webp', import.meta.url).href],
  ['clay-057', new URL('../assets/avatars/clay-057.webp', import.meta.url).href],
  ['clay-058', new URL('../assets/avatars/clay-058.webp', import.meta.url).href],
  ['clay-059', new URL('../assets/avatars/clay-059.webp', import.meta.url).href],
  ['clay-060', new URL('../assets/avatars/clay-060.webp', import.meta.url).href],
  ['clay-061', new URL('../assets/avatars/clay-061.webp', import.meta.url).href],
  ['clay-062', new URL('../assets/avatars/clay-062.webp', import.meta.url).href],
  ['clay-063', new URL('../assets/avatars/clay-063.webp', import.meta.url).href],
  ['clay-064', new URL('../assets/avatars/clay-064.webp', import.meta.url).href],
  ['clay-065', new URL('../assets/avatars/clay-065.webp', import.meta.url).href],
  ['clay-066', new URL('../assets/avatars/clay-066.webp', import.meta.url).href],
  ['clay-067', new URL('../assets/avatars/clay-067.webp', import.meta.url).href],
  ['clay-068', new URL('../assets/avatars/clay-068.webp', import.meta.url).href],
  ['clay-069', new URL('../assets/avatars/clay-069.webp', import.meta.url).href],
  ['clay-070', new URL('../assets/avatars/clay-070.webp', import.meta.url).href],
  ['clay-071', new URL('../assets/avatars/clay-071.webp', import.meta.url).href],
  ['clay-072', new URL('../assets/avatars/clay-072.webp', import.meta.url).href],
  ['clay-073', new URL('../assets/avatars/clay-073.webp', import.meta.url).href],
  ['clay-074', new URL('../assets/avatars/clay-074.webp', import.meta.url).href],
  ['clay-075', new URL('../assets/avatars/clay-075.webp', import.meta.url).href],
  ['clay-076', new URL('../assets/avatars/clay-076.webp', import.meta.url).href],
  ['clay-077', new URL('../assets/avatars/clay-077.webp', import.meta.url).href],
  ['clay-078', new URL('../assets/avatars/clay-078.webp', import.meta.url).href],
  ['clay-079', new URL('../assets/avatars/clay-079.webp', import.meta.url).href],
  ['clay-080', new URL('../assets/avatars/clay-080.webp', import.meta.url).href],
  ['clay-081', new URL('../assets/avatars/clay-081.webp', import.meta.url).href],
  ['clay-082', new URL('../assets/avatars/clay-082.webp', import.meta.url).href],
  ['clay-083', new URL('../assets/avatars/clay-083.webp', import.meta.url).href],
  ['clay-084', new URL('../assets/avatars/clay-084.webp', import.meta.url).href],
  ['clay-085', new URL('../assets/avatars/clay-085.webp', import.meta.url).href],
  ['clay-086', new URL('../assets/avatars/clay-086.webp', import.meta.url).href],
  ['clay-087', new URL('../assets/avatars/clay-087.webp', import.meta.url).href],
  ['clay-088', new URL('../assets/avatars/clay-088.webp', import.meta.url).href],
  ['clay-089', new URL('../assets/avatars/clay-089.webp', import.meta.url).href],
  ['clay-090', new URL('../assets/avatars/clay-090.webp', import.meta.url).href],
  ['clay-091', new URL('../assets/avatars/clay-091.webp', import.meta.url).href],
  ['clay-092', new URL('../assets/avatars/clay-092.webp', import.meta.url).href],
  ['clay-093', new URL('../assets/avatars/clay-093.webp', import.meta.url).href],
  ['clay-094', new URL('../assets/avatars/clay-094.webp', import.meta.url).href],
  ['clay-095', new URL('../assets/avatars/clay-095.webp', import.meta.url).href],
  ['clay-096', new URL('../assets/avatars/clay-096.webp', import.meta.url).href],
  ['clay-097', new URL('../assets/avatars/clay-097.webp', import.meta.url).href],
  ['clay-098', new URL('../assets/avatars/clay-098.webp', import.meta.url).href],
  ['clay-099', new URL('../assets/avatars/clay-099.webp', import.meta.url).href],
  ['clay-100', new URL('../assets/avatars/clay-100.webp', import.meta.url).href],
]

export const BUILTIN_AVATARS: readonly BuiltinAvatarItem[] = AVATAR_FILES.map(([file, src]) => ({
  id: `${BUILTIN_AVATAR_PREFIX}${file}`,
  src,
}))

const BUILTIN_AVATAR_SRC_BY_ID: ReadonlyMap<string, string> = new Map(
  BUILTIN_AVATARS.map((item) => [item.id, item.src]),
)

export function isBuiltinAvatarId(value: unknown): value is string {
  return typeof value === 'string' && BUILTIN_AVATAR_SRC_BY_ID.has(value)
}

export function resolveBuiltinAvatarSrc(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const key = value.trim()
  if (!key || !key.startsWith(BUILTIN_AVATAR_PREFIX)) return null
  return BUILTIN_AVATAR_SRC_BY_ID.get(key) ?? null
}

export function pickRandomBuiltinAvatar(
  usedAvatars?: Iterable<string | undefined>,
  excludeCurrent?: string,
): string {
  const used = new Set<string>()
  for (const value of usedAvatars ?? []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed) used.add(trimmed)
  }
  const current = typeof excludeCurrent === 'string' ? excludeCurrent.trim() : ''
  const all = BUILTIN_AVATARS.map((item) => item.id)
  const unused = all.filter((id) => !used.has(id) && id !== current)
  const excludingCurrent = all.filter((id) => id !== current)
  const pool = unused.length > 0 ? unused : excludingCurrent.length > 0 ? excludingCurrent : all
  const index = Math.floor(Math.random() * pool.length)
  return pool[Math.min(pool.length - 1, Math.max(0, index))]
}
