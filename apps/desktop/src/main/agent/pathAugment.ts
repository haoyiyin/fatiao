/**
 * pathAugment — POSIX PATH augmentation for a GUI-launched macOS app.
 *
 * PROBLEM (plan Phase 3.1): when the app is launched from Finder / Dock / Steam,
 * it inherits launchd's minimal environment, not a login shell's. `PATH` is
 * typically just `/usr/bin:/bin:/usr/sbin:/sbin`, so the agent's bash tool
 * cannot find user-installed tools that several bundled skills depend on —
 * `node`, `python3` (Homebrew), `brew`, `ffmpeg`, `yt-dlp`, `soffice`, …
 * Windows does not have this problem (the shell PATH is inherited), so this
 * module is a strict no-op off darwin.
 *
 * DESIGN: pure and testable. `augmentPathForPlatform` takes the current PATH
 * (possibly undefined), the platform and the user's home dir, and returns the
 * augmented PATH string. Existing entries are preserved verbatim, in order, and
 * the standard user locations are appended only when absent, so the helper is
 * idempotent and never removes or reorders anything. No I/O, no login-shell
 * spawn (plan risk: a broken rc file can hang the capture).
 */

import { posix } from 'node:path'

/**
 * NOTE (Windows CI portability — measured regression):
 * these are **macOS PATH entries**, so they must be POSIX-shaped no matter which
 * host computes them. Using the platform-dependent `join` from `node:path`
 * produced `\Users\yi\.local\bin` when the selfcheck ran on Windows, which is
 * both a wrong darwin PATH *and* an unconditional Windows-CI failure (the CI
 * job runs the selfcheck suite and fails on any red). `posix.join` makes the
 * output host-independent; runtime behaviour is unchanged because the darwin
 * branch is the only caller and it only ever runs on darwin, where
 * `join === posix.join`.
 */
const darwinJoin = (...parts: string[]): string => posix.join(...parts)

/** Homebrew + Intel-prefix tools; the same on both Apple-silicon and Intel macs. */
export const DARWIN_STANDARD_BIN_DIRS: readonly string[] = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
]

/**
 * The full ordered list of darwin user locations to append, home-relative
 * entries derived from `home`. Order is stable and matches the plan (3.1).
 */
export function darwinPathAdditions(home: string): string[] {
  return [
    ...DARWIN_STANDARD_BIN_DIRS,
    darwinJoin(home, '.local', 'bin'),
    darwinJoin(home, '.cargo', 'bin'),
    darwinJoin(home, 'Library', 'pnpm'),
  ]
}

/**
 * Pure PATH augmenter.
 *
 * - darwin: append every standard user location not already present, keeping the
 *   existing entries (and their order) exactly as given. An empty/undefined
 *   input yields just the additions (no leading separator).
 * - anything else (incl. win32): returned unchanged — this port must not alter
 *   Windows behavior.
 *
 * Idempotent: applying the result again is a no-op.
 */
export function augmentPathForPlatform(
  currentPath: string | undefined,
  platform: string,
  home: string,
): string {
  const original = currentPath ?? ''
  if (platform !== 'darwin') return original
  if (!original) return darwinPathAdditions(home).join(':')

  const existing = original.split(':')
  const seen = new Set(existing)
  const out = existing.slice()
  for (const dir of darwinPathAdditions(home)) {
    if (!seen.has(dir)) {
      seen.add(dir)
      out.push(dir)
    }
  }
  return out.join(':')
}

/**
 * In-place variant used at boot: augments `env.PATH` on darwin only and returns
 * whether it changed anything (so the caller can log a one-liner). Off darwin it
 * leaves `env.PATH` untouched, even when undefined.
 */
export function applyDarwinPathAugmentation(
  env: { PATH?: string },
  platform: string,
  home: string,
): boolean {
  const next = augmentPathForPlatform(env.PATH, platform, home)
  if (next === (env.PATH ?? '')) return false
  env.PATH = next
  return true
}
