/**
 * workspace/onboardingUpgrade.ts — one-shot upgrade for the bundled
 * "getting started" deck of projects created before the Fatiao re-brand.
 *
 * New projects get the Fatiao onboarding deck from the slides skill scaffold.
 * Projects created by an older app still carry the third-party template at
 * `slides/getting-started/index.tsx`, whose visible text ("open-slide ·
 * getting started") leaks the third-party brand into the workspace gallery.
 *
 * Gate (strict, so user content is never touched):
 *   - the project root has a `slides/getting-started/` DIRECTORY, and
 *   - it has an `index.tsx` entry file, and
 *   - the entry file contains a STRONG third-party signature.
 * Only then is the directory replaced by the bundled Fatiao deck.
 *
 * Idempotent: after the upgrade the entry no longer carries any marker, so the
 * next open is a no-op. Missing bundle → warn + do nothing; a failed copy parks
 * the old deck back. Nothing here throws into the caller: opening a project is
 * never blocked by this upgrade.
 *
 * Pure (node:fs / node:path + the frozen `./protocol` seam): a plain-node
 * selfcheck imports it directly, same discipline as `openRouting.ts`.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'fs'
import { join, resolve } from 'path'
import { PROJECT_SLIDES_DIR, SLIDES_SKILL_SLUG } from './protocol'

/** The bundled onboarding deck's slide id (also its directory name under `slides/`). */
export const ONBOARDING_SLIDE_ID = 'getting-started'

/** Entry file of a slide; identical in both the third-party and the Fatiao deck. */
export const SLIDE_ENTRY_FILE = 'index.tsx'

/** Path (segments) of the bundled Fatiao deck inside the slides skill package. */
export const ONBOARDING_ASSET_SEGMENTS: readonly string[] = [
  'assets',
  'onboarding',
  'getting-started',
]

/**
 * Strong third-party signatures. `@open-slide/core` is deliberately NOT here:
 * every project slide imports it, so it would match user decks too. These three
 * only occur in the vendor's own onboarding tour.
 */
export const THIRD_PARTY_MARKERS: readonly string[] = [
  'OPEN-SLIDE · GETTING STARTED',
  'open-slide · getting started',
  'npx @open-slide/cli init',
]

export type OnboardingUpgradeReason =
  | 'upgraded'
  | 'already-fatiao'
  | 'no-third-party-deck'
  | 'missing-bundled'
  | 'skipped-symlink'
  | 'failed'

export type OnboardingUpgradeResult = {
  replaced: boolean
  reason: OnboardingUpgradeReason
  message?: string
}

export type OnboardingUpgradeOpts = {
  log?: (message: string) => void
  warn?: (message: string) => void
}

/** Where the seeded slides skill keeps the bundled onboarding deck, or null when
 *  the data root is unknown. The caller passes this to `upgradeOnboardingDeck`. */
export function bundledOnboardingDir(dataRoot: string): string | null {
  if (!dataRoot) return null
  return join(resolve(dataRoot), 'agent', 'skills', SLIDES_SKILL_SLUG, ...ONBOARDING_ASSET_SEGMENTS)
}

/** True when the deck entry carries one of the strong third-party signatures. */
export function hasThirdPartySignature(entryText: string): boolean {
  return THIRD_PARTY_MARKERS.some((marker) => entryText.includes(marker))
}

/** Strict shape + content gate: does this project still ship the vendor's deck? */
export function looksLikeThirdPartyOnboarding(root: string): boolean {
  const targetDir = join(root, PROJECT_SLIDES_DIR, ONBOARDING_SLIDE_ID)
  const entry = join(targetDir, SLIDE_ENTRY_FILE)
  try {
    const dirStat = lstatSync(targetDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false
    const entryStat = lstatSync(entry)
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) return false
    return hasThirdPartySignature(readFileSync(entry, 'utf-8'))
  } catch {
    return false
  }
}

/** Recursive copy; symlinks are refused so a malicious bundle cannot escape. */
function copyDir(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true })
  for (const name of readdirSync(src)) {
    const from = join(src, name)
    const to = join(dest, name)
    const st = lstatSync(from)
    if (st.isSymbolicLink()) throw new Error(`symlink not allowed: ${from}`)
    if (st.isDirectory()) copyDir(from, to)
    else if (st.isFile()) copyFileSync(from, to)
  }
}

/**
 * Replace the third-party deck with the bundled Fatiao one when the gate holds.
 * Never throws: every failure is returned (and warned) so the caller can open
 * the project regardless.
 */
export function upgradeOnboardingDeck(
  root: string,
  bundledDir: string | null,
  opts: OnboardingUpgradeOpts = {},
): OnboardingUpgradeResult {
  const log = opts.log ?? ((m: string): void => console.info(m))
  const warn = opts.warn ?? ((m: string): void => console.warn(m))

  const targetDir = join(root, PROJECT_SLIDES_DIR, ONBOARDING_SLIDE_ID)
  const entry = join(targetDir, SLIDE_ENTRY_FILE)

  // (1) Strict shape gate — a symlinked or entry-less dir is left alone.
  let dirStat
  try {
    dirStat = lstatSync(targetDir)
  } catch {
    return { replaced: false, reason: 'no-third-party-deck' }
  }
  if (dirStat.isSymbolicLink()) {
    warn(`[workspace] onboarding upgrade skipped (symlinked deck): ${targetDir}`)
    return { replaced: false, reason: 'skipped-symlink' }
  }
  if (!dirStat.isDirectory()) return { replaced: false, reason: 'no-third-party-deck' }

  let entryStat
  try {
    entryStat = lstatSync(entry)
  } catch {
    return { replaced: false, reason: 'no-third-party-deck' }
  }
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    return { replaced: false, reason: 'no-third-party-deck' }
  }

  // (2) Content gate — no vendor signature means it is already Fatiao (or the
  //     user rewrote it). Both are no-ops.
  let text: string
  try {
    text = readFileSync(entry, 'utf-8')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    warn(`[workspace] onboarding upgrade: cannot read ${entry}: ${message}`)
    return { replaced: false, reason: 'failed', message }
  }
  if (!hasThirdPartySignature(text)) return { replaced: false, reason: 'already-fatiao' }

  // (3) Bundle must exist — otherwise degrade to "do nothing".
  if (!bundledDir || !existsSync(join(bundledDir, SLIDE_ENTRY_FILE))) {
    warn(
      `[workspace] onboarding upgrade: bundled deck missing at ${bundledDir ?? '(unset)'}; ` +
        'leaving the third-party deck in place',
    )
    return { replaced: false, reason: 'missing-bundled' }
  }

  // (4) Park the old dir, copy the Fatiao deck in, then drop the park. A failed
  //     copy restores the original so the project is never left deck-less.
  const park = `${targetDir}.fatiao-upgrade-${process.pid}`
  try {
    if (existsSync(park)) rmSync(park, { recursive: true, force: true })
    renameSync(targetDir, park)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    warn(`[workspace] onboarding upgrade: cannot park ${targetDir}: ${message}`)
    return { replaced: false, reason: 'failed', message }
  }

  try {
    copyDir(bundledDir, targetDir)
  } catch (err) {
    rmSync(targetDir, { recursive: true, force: true })
    try {
      renameSync(park, targetDir)
    } catch {
      // best-effort restore
    }
    const message = err instanceof Error ? err.message : String(err)
    warn(`[workspace] onboarding upgrade: copy failed, restored original: ${message}`)
    return { replaced: false, reason: 'failed', message }
  }

  rmSync(park, { recursive: true, force: true })
  log(`[workspace] onboarding upgrade: replaced third-party getting-started deck with the Fatiao one (${targetDir})`)
  return { replaced: true, reason: 'upgraded' }
}
