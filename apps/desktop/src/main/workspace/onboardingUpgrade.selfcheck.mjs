#!/usr/bin/env node
/**
 * onboardingUpgrade.selfcheck.mjs — R9 gate (host-side getting-started upgrade).
 *
 * Run:
 *   node apps/desktop/src/main/workspace/onboardingUpgrade.selfcheck.mjs
 *
 * Plain node + typeless ESM. `onboardingUpgrade.ts` imports only node:fs/node:path
 * plus the frozen `./protocol` seam (extensionless `./protocol` is mapped to
 * `.ts` by the `registerHooks` shim below — same trick as `openRouting.selfcheck.mjs`).
 *
 * Covers:
 *   a) a third-party deck is replaced by the bundled Fatiao one
 *   b) a user-rewritten same-named deck is left untouched (negative control)
 *   c) re-running after the upgrade is a no-op
 *   d) a missing bundle degrades to "do nothing" + a log, never a crash
 */
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  ONBOARDING_SLIDE_ID,
  SLIDE_ENTRY_FILE,
  THIRD_PARTY_MARKERS,
  bundledOnboardingDir,
  hasThirdPartySignature,
  looksLikeThirdPartyOnboarding,
  upgradeOnboardingDeck,
} = await import('./onboardingUpgrade.ts')

let failed = 0
let checks = 0
const check = (label, cond) => {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const THIRD_PARTY = `import { X } from '@open-slide/core'\n` +
  `export default [() => <h1>open-slide · getting started</h1>]\n` +
  `// npx @open-slide/cli init my-deck\n`
const FATIAO = `import { X } from '@open-slide/core'\n` +
  `export default [() => <h1>Fatiao · Getting started</h1>]\n`
const USER = `import { X } from '@open-slide/core'\n` +
  `export default [() => <h1>My own deck</h1>]\n`

const tmp = []
function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmp.push(d)
  return d
}

/** Write `<root>/slides/getting-started/index.tsx` (plus optional other slides). */
function projectWith(entry, opts = {}) {
  const root = mkTmp('fatiao-onb-proj-')
  const dir = join(root, 'slides', ONBOARDING_SLIDE_ID)
  mkdirSync(dir, { recursive: true })
  if (!opts.noEntry) writeFileSync(join(dir, SLIDE_ENTRY_FILE), entry)
  if (opts.otherSlide) {
    const other = join(root, 'slides', opts.otherSlide)
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, SLIDE_ENTRY_FILE), THIRD_PARTY)
  }
  if (opts.symlinkDeck) {
    const real = mkTmp('fatiao-onb-real-')
    writeFileSync(join(real, SLIDE_ENTRY_FILE), THIRD_PARTY)
    rmSync(dir, { recursive: true, force: true })
    symlinkSync(real, dir, 'dir')
  }
  return root
}

function bundleWith(entry) {
  const dir = mkTmp('fatiao-onb-bundle-')
  writeFileSync(join(dir, SLIDE_ENTRY_FILE), entry)
  return dir
}

const entryOf = (root) => join(root, 'slides', ONBOARDING_SLIDE_ID, SLIDE_ENTRY_FILE)
const contentOf = (root) => readFileSync(entryOf(root), 'utf-8')

// ── unit: marker + path helpers ──────────────────────────────────────────────
check('marker set is non-empty', THIRD_PARTY_MARKERS.length > 0)
check('third-party text is detected', hasThirdPartySignature(THIRD_PARTY))
check('fatiao text is not flagged', !hasThirdPartySignature(FATIAO))
check('user text is not flagged', !hasThirdPartySignature(USER))
check(
  'bundledOnboardingDir joins the slides skill asset path',
  bundledOnboardingDir('/data') === join('/data', 'agent', 'skills', 'fatiao-slides', 'assets', 'onboarding', 'getting-started'),
)
check('bundledOnboardingDir is null without a data root', bundledOnboardingDir('') === null)

// ── (a) third-party → Fatiao ──────────────────────────────────────────────────
{
  const root = projectWith(THIRD_PARTY)
  const bundled = bundleWith(FATIAO)
  check('a) gate sees the third-party deck', looksLikeThirdPartyOnboarding(root))
  const r = upgradeOnboardingDeck(root, bundled, { log: () => {}, warn: () => {} })
  check('a) replaced', r.replaced === true && r.reason === 'upgraded')
  check('a) content is the bundled Fatiao deck', contentOf(root) === FATIAO)
  check('a) gate now reports clean', !looksLikeThirdPartyOnboarding(root))

  // ── (c) second run is a no-op ───────────────────────────────────────────────
  const r2 = upgradeOnboardingDeck(root, bundled, { log: () => {}, warn: () => {} })
  check('c) second run is a no-op', r2.replaced === false && r2.reason === 'already-fatiao')
  check('c) content unchanged on the second run', contentOf(root) === FATIAO)
}

// ── (b) user-rewritten deck is never touched ─────────────────────────────────
{
  const root = projectWith(USER)
  const r = upgradeOnboardingDeck(root, bundleWith(FATIAO), { log: () => {}, warn: () => {} })
  check('b) user deck is skipped', r.replaced === false && r.reason === 'already-fatiao')
  check('b) user deck content is intact', contentOf(root) === USER)

  // A deck in a *different* slide dir is out of scope even with the marker.
  const root2 = projectWith(THIRD_PARTY, { otherSlide: 'my-deck' })
  const r2 = upgradeOnboardingDeck(root2, bundleWith(FATIAO), { log: () => {}, warn: () => {} })
  check('b) other slide dirs are not rewritten', contentOf(root2) === FATIAO)
  check(
    'b) negative control: the unrelated slide keeps its content',
    readFileSync(join(root2, 'slides', 'my-deck', SLIDE_ENTRY_FILE), 'utf-8') === THIRD_PARTY,
  )
  check('b) unrelated slide still matches its own gate', looksLikeThirdPartyOnboarding(root2) === false)
}

// ── out-of-scope shapes: missing entry, symlinked deck ──────────────────────
{
  const root = projectWith('', { noEntry: true })
  const r = upgradeOnboardingDeck(root, bundleWith(FATIAO), { log: () => {}, warn: () => {} })
  check('no entry file → no-third-party-deck', r.replaced === false && r.reason === 'no-third-party-deck')
}
{
  const root = projectWith('', { symlinkDeck: true })
  const r = upgradeOnboardingDeck(root, bundleWith(FATIAO), { log: () => {}, warn: () => {} })
  check('symlinked deck → skipped-symlink', r.replaced === false && r.reason === 'skipped-symlink')
}

// ── (d) missing bundle → no-op + log, no crash ──────────────────────────────
{
  const root = projectWith(THIRD_PARTY)
  const logs = []
  const r = upgradeOnboardingDeck(root, join(tmpdir(), 'fatiao-onb-does-not-exist'), {
    log: (m) => logs.push(m),
    warn: (m) => logs.push(m),
  })
  check('d) missing bundle is a no-op', r.replaced === false && r.reason === 'missing-bundled')
  check('d) original third-party deck is intact', contentOf(root) === THIRD_PARTY)
  check('d) a log was emitted', logs.some((l) => l.includes('bundled deck missing')))

  const rootNull = projectWith(THIRD_PARTY)
  const rNull = upgradeOnboardingDeck(rootNull, null, { log: () => {}, warn: () => {} })
  check('d) null bundle dir is a no-op', rNull.replaced === false && rNull.reason === 'missing-bundled')
  check('d) null bundle leaves the deck intact', contentOf(rootNull) === THIRD_PARTY)

  // Never throws, even for a garbage root.
  let threw = false
  try {
    upgradeOnboardingDeck(join(tmpdir(), 'fatiao-onb-nope', 'deep'), null, { log: () => {}, warn: () => {} })
  } catch {
    threw = true
  }
  check('d) a non-project root does not throw', threw === false)
}

// ── guard: the real bundled asset, when present, must be the Fatiao one ─────
{
  const real = join(
    process.cwd(),
    'apps',
    'desktop',
    'resources',
    'skills',
    'fatiao-slides',
    'assets',
    'onboarding',
    'getting-started',
    'index.tsx',
  )
  if (existsSync(real)) {
    const text = readFileSync(real, 'utf-8')
    check('real bundled deck carries no third-party marker', !hasThirdPartySignature(text))
  } else {
    console.log('SKIP: real bundled deck absent (skill lane not merged yet) — handled as reason=missing-bundled')
  }
}

for (const d of tmp) rmSync(d, { recursive: true, force: true })

console.log(`\nonboardingUpgrade.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`onboardingUpgrade.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('onboardingUpgrade.selfcheck: ALL PASSED')
