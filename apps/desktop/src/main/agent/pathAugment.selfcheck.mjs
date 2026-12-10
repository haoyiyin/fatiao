#!/usr/bin/env node
/**
 * pathAugment selfcheck — run:
 *   node apps/desktop/src/main/agent/pathAugment.selfcheck.mjs
 *
 * Stage 7 / plan task 3.1 — POSIX PATH augmentation for a GUI-launched macOS app.
 *
 * MEASURED PROBLEM this locks down: a Finder/Dock/Steam-launched app inherits
 * launchd's minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), so the agent's bash
 * tool cannot find Homebrew node/python3/brew/ffmpeg/yt-dlp/soffice that several
 * bundled skills depend on. The fix is the pure `augmentPathForPlatform` helper;
 * these assertions pin its contract:
 *   • appends every missing darwin user location,
 *   • never duplicates an entry,
 *   • preserves existing entries and their exact order,
 *   • leaves win32 (and unknown platforms) untouched,
 *   • tolerates an empty / undefined PATH,
 *   • is idempotent when applied twice.
 *
 * Node's native type stripping lets us import the .ts source directly, so this
 * also runs under the repo's `node --import tsx` selfcheck harness.
 */
import { augmentPathForPlatform, applyDarwinPathAugmentation, darwinPathAdditions } from './pathAugment.ts'

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}
function eq(actual, expected, label) {
  check(
    actual === expected,
    `${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}

const HOME = '/Users/example'
const GUI_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
const ADDED = darwinPathAdditions(HOME)

// ── sanity: the advertised standard locations are exactly what the plan lists ──
check(ADDED.includes('/opt/homebrew/bin'), 'additions include /opt/homebrew/bin')
check(ADDED.includes('/opt/homebrew/sbin'), 'additions include /opt/homebrew/sbin')
check(ADDED.includes('/usr/local/bin'), 'additions include /usr/local/bin')
check(ADDED.includes(`${HOME}/.local/bin`), 'additions include ~/.local/bin')
check(ADDED.includes(`${HOME}/.cargo/bin`), 'additions include ~/.cargo/bin')
check(ADDED.includes(`${HOME}/Library/pnpm`), 'additions include ~/Library/pnpm')

// ── regression lock (Windows CI portability) ──────────────────────────────────
// The additions are DARWIN path entries, so they must be POSIX-shaped on every
// host. `join` from node:path is platform-dependent: on win32 it produced
// `\Users\example\.local\bin`, which is a wrong darwin PATH and turned this file red
// in Windows CI (the CI job runs the selfcheck suite and fails on any red).
// These assertions fail on win32 if that regresses again.
check(
  ADDED.every((d) => !d.includes('\\')),
  'every darwin addition is POSIX-shaped (no backslash on any host)',
)
check(
  ADDED.every((d) => d.startsWith('/')),
  'every darwin addition is an absolute POSIX path',
)
check(
  augmentPathForPlatform(undefined, 'darwin', HOME).split(':').every((d) => !d.includes('\\')),
  'the augmented darwin PATH contains no backslash on any host',
)

// ── (a) darwin: append missing entries, keep the originals verbatim & in order ─
{
  const out = augmentPathForPlatform(GUI_PATH, 'darwin', HOME)
  const parts = out.split(':')
  eq(parts.slice(0, 4).join(':'), GUI_PATH, 'darwin: original entries preserved at the front, in order')
  for (const dir of ADDED) check(parts.includes(dir), `darwin: ${dir} appended`)
  eq(parts.length, new Set(parts).size, 'darwin: no duplicates introduced')
}

// ── (b) never duplicates an entry that is already present (any position) ──────
{
  const withHomebrew = `/usr/local/bin:${GUI_PATH}:/opt/homebrew/bin`
  const out = augmentPathForPlatform(withHomebrew, 'darwin', HOME)
  const parts = out.split(':')
  eq(parts.filter((p) => p === '/usr/local/bin').length, 1, 'darwin: pre-existing /usr/local/bin not duplicated')
  eq(parts.filter((p) => p === '/opt/homebrew/bin').length, 1, 'darwin: pre-existing /opt/homebrew/bin not duplicated')
  eq(parts[0], '/usr/local/bin', 'darwin: pre-existing entry keeps its original position')
  for (const dir of ADDED) {
    if (withHomebrew.split(':').includes(dir)) {
      eq(parts.filter((p) => p === dir).length, 1, `darwin: ${dir} stays unique`)
    }
  }
}

// ── (c) never removes an existing entry (even a bogus one) ────────────────────
{
  const weird = `/custom/tooling:/opt/homebrew/bin:${HOME}/.npm-global/bin`
  const parts = augmentPathForPlatform(weird, 'darwin', HOME).split(':')
  for (const kept of weird.split(':')) check(parts.includes(kept), `darwin: existing ${kept} survives`)
}

// ── (d) empty / undefined PATH → just the additions, no leading separator ─────
{
  eq(augmentPathForPlatform('', 'darwin', HOME), ADDED.join(':'), 'darwin: empty PATH yields additions only')
  check(!augmentPathForPlatform('', 'darwin', HOME).startsWith(':'), 'darwin: empty PATH has no leading colon')
  eq(augmentPathForPlatform(undefined, 'darwin', HOME), ADDED.join(':'), 'darwin: undefined PATH yields additions only')
  eq(augmentPathForPlatform(undefined, 'win32', HOME), '', 'win32: undefined PATH stays undefined (empty string)')
}

// ── (e) win32 / unknown platforms are untouched ───────────────────────────────
{
  const win = 'C:\\Windows\\System32;C:\\Program Files\\Git\\bin'
  eq(augmentPathForPlatform(win, 'win32', HOME), win, 'win32: PATH returned unchanged')
  eq(augmentPathForPlatform('/usr/bin', 'linux', HOME), '/usr/bin', 'unknown platform: PATH returned unchanged')
}

// ── (f) idempotent when applied twice ────────────────────────────────────────
{
  const once = augmentPathForPlatform(GUI_PATH, 'darwin', HOME)
  const twice = augmentPathForPlatform(once, 'darwin', HOME)
  eq(twice, once, 'darwin: applying augmentation twice is a no-op')
  eq(
    augmentPathForPlatform(augmentPathForPlatform(undefined, 'darwin', HOME), 'darwin', HOME),
    ADDED.join(':'),
    'darwin: idempotent from an empty start too',
  )
}

// ── (g) applyDarwinPathAugmentation env helper ────────────────────────────────
{
  const env = { PATH: GUI_PATH }
  check(applyDarwinPathAugmentation(env, 'darwin', HOME) === true, 'apply helper reports a change on darwin')
  check(env.PATH === augmentPathForPlatform(GUI_PATH, 'darwin', HOME), 'apply helper writes the augmented PATH')
  check(applyDarwinPathAugmentation(env, 'darwin', HOME) === false, 'apply helper is a no-op the second time')

  const winEnv = { PATH: 'C:\\Windows' }
  check(applyDarwinPathAugmentation(winEnv, 'win32', HOME) === false, 'apply helper never changes win32')
  eq(winEnv.PATH, 'C:\\Windows', 'apply helper leaves win32 PATH byte-identical')

  const emptyEnv = {}
  check(applyDarwinPathAugmentation(emptyEnv, 'win32', HOME) === false, 'apply helper leaves win32 undefined PATH untouched')
  check(!('PATH' in emptyEnv), 'apply helper does not invent PATH on win32')
  check(applyDarwinPathAugmentation(emptyEnv, 'darwin', HOME) === true, 'apply helper fills an undefined darwin PATH')
  check(emptyEnv.PATH === ADDED.join(':'), 'apply helper writes additions when PATH was undefined')
}

console.log(failed === 0 ? '\npathAugment.selfcheck: OK' : `\npathAugment.selfcheck: ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)
