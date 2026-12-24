// bots/builtinAvatars.ts — the host-side catalog of bundled clay avatars.
//
// ELECTRON-FREE on purpose: plain node, so `bots.selfcheck.mjs` and
// `botTools.selfcheck.mjs` can prove selection without an app instance.

export const BUILTIN_AVATAR_PREFIX = 'builtin:'
export const BUILTIN_AVATAR_COUNT = 100

export const BUILTIN_AVATAR_IDS: readonly string[] = Array.from(
  { length: BUILTIN_AVATAR_COUNT },
  (_, i) => `builtin:clay-${String(i + 1).padStart(3, '0')}`,
)

const BUILTIN_AVATAR_SET: ReadonlySet<string> = new Set(BUILTIN_AVATAR_IDS)

export function isBuiltinAvatarId(value: unknown): value is string {
  return typeof value === 'string' && BUILTIN_AVATAR_SET.has(value)
}

import { randomInt } from 'node:crypto'

export function pickRandomBuiltinAvatar(
  usedAvatars?: Iterable<string | undefined>,
  randomIndex?: (max: number) => number,
): string {
  const used = new Set<string>()
  for (const value of usedAvatars ?? []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed) used.add(trimmed)
  }
  const unused = BUILTIN_AVATAR_IDS.filter((id) => !used.has(id))
  const pool = unused.length > 0 ? unused : BUILTIN_AVATAR_IDS
  const raw = randomIndex ? randomIndex(pool.length) : randomInt(0, pool.length)
  const index = Number.isFinite(raw)
    ? Math.min(pool.length - 1, Math.max(0, Math.trunc(raw)))
    : 0
  return pool[index]
}
