#!/usr/bin/env node
/**
 * staticBridgeNames selfcheck — run:
 *   node apps/desktop/src/main/agent/staticBridgeNames.selfcheck.mjs
 *
 * Reverse assertion against the write-hardcoded static bridge list
 * (STAGE1/2/3 in bridgePolicy.ts). Domain tools must be declared by packs
 * (capabilities.<cap> + tools.json), never re-listed statically. Three
 * invariants:
 *
 *   1. namespace whitelist — every static name's prefix is one of
 *      {skill., plugin., artifact.} (management/self-bootstrap + artifact
 *      delivery), plus a TEMPORARY 'deck.' allowance while the deck engine is
 *      still statically staged. Any other domain namespace (office./kb./
 *      vision./mouse./…) → FAIL.
 *   2. single source of truth — the static list must not intersect the names
 *      declared by bundled packs' tools.json. Two mechanisms for one tool means
 *      a broken declarative path lights up no red light.
 *   3. deck self-tightening — once a bundled deck pack exists, the temporary
 *      'deck.' allowance must be gone and no deck.* name may remain static.
 *      Pack json path overridable via FATIAO_DECK_PACK_JSON so this invariant
 *      can be falsified/tested.
 */
import { registerHooks } from 'node:module'
import { readdirSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  STAGE1_FREE_TOOLS,
  STAGE2_GATED_TOOLS,
  STAGE3_GATED_TOOLS,
} = await import('./bridgePolicy.ts')

// Repo root: file lives at apps/desktop/src/main/agent/ → up 5 levels.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..')
const pluginsDir = join(repoRoot, 'apps', 'desktop', 'resources', 'plugins')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const staticNames = [...STAGE1_FREE_TOOLS, ...STAGE2_GATED_TOOLS, ...STAGE3_GATED_TOOLS]

// ── 1. namespace whitelist ──
// A static name may only come from a host self-bootstrap namespace or the
// artifact delivery surface. Domain-namespaced tools MUST be pack-declared:
// their visibility is decided by pack declaration + enablement, so hardcoding
// them here both bypasses that and hides a missing/disabled pack behind a
// green gate.
const ALLOWED_STATIC_PREFIXES = ['skill.', 'plugin.', 'artifact.']
// TEMPORARY: the deck engine is still statically staged (tools/deckTools.ts).
// This entry MUST be deleted once deck migrates to a declarative pack family
// (see invariant 3). Do not add further domain namespaces here.
const TEMP_ALLOWED_PREFIXES = ['deck.']
const prefixWhitelist = [...ALLOWED_STATIC_PREFIXES, ...TEMP_ALLOWED_PREFIXES]

const badNamespace = staticNames.filter(
  (name) => !prefixWhitelist.some((p) => name.startsWith(p)),
)
check(
  badNamespace.length === 0,
  badNamespace.length === 0
    ? 'static bridge names use only whitelisted namespaces (skill./plugin./artifact./deck.*temp)'
    : `domain namespace in static bridge list: ${badNamespace
        .map((n) => `${n} (apps/desktop/src/main/agent/bridgePolicy.ts)`)
        .join(', ')}`,
)
if (badNamespace.length > 0) {
  console.error(
    `  why: ${badNamespace.join(', ')} — domain tool visibility must be decided by pack declaration + enablement, not a hardcoded host list.`,
  )
  console.error(
    `  fix: remove the name from STAGE1_FREE_TOOLS in apps/desktop/src/main/agent/bridgePolicy.ts and declare it in the owning pack's tools.json (capabilities.<cap> + kind/target/risk).`,
  )
}

// ── 2. single source of truth: static list ∩ bundled pack declarations ──
// name → pack slug that declares it via resources/plugins/<slug>/tools.json
const declaredBy = new Map()
if (existsSync(pluginsDir)) {
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const toolsPath = join(pluginsDir, entry.name, 'tools.json')
    if (!existsSync(toolsPath)) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(toolsPath, 'utf8'))
    } catch (err) {
      console.error(`  warn: unreadable ${toolsPath}: ${err && err.message}`)
      continue
    }
    for (const tool of parsed?.tools ?? []) {
      if (tool && typeof tool.name === 'string' && !declaredBy.has(tool.name)) {
        declaredBy.set(tool.name, entry.name)
      }
    }
  }
}

const duplicated = staticNames.filter((name) => declaredBy.has(name))
check(
  duplicated.length === 0,
  duplicated.length === 0
    ? `static bridge list has no overlap with bundled pack declarations (${declaredBy.size} declared names scanned)`
    : `static bridge list duplicates bundled pack declarations: ${duplicated
        .map((n) => `${n} → declared by pack '${declaredBy.get(n)}'`)
        .join('; ')}`,
)
if (duplicated.length > 0) {
  console.error(
    `  why: a tool reachable through both the hardcoded static list and a pack's tools.json has two sources of truth — if the declarative path (capability/enablement) breaks, no red light ever fires.`,
  )
  console.error(
    `  fix: keep only the pack declaration; remove ${duplicated.join(', ')} from apps/desktop/src/main/agent/bridgePolicy.ts.`,
  )
}

// ── 3. deck self-tightening ──
// While no bundled deck pack exists, deck.* may stay statically staged. The
// moment a deck pack lands, the temporary allowance and all static deck.*
// names must be gone.
const deckPackJson =
  process.env.FATIAO_DECK_PACK_JSON ?? join(pluginsDir, 'deck', 'plugin.json')
const deckPackExists = existsSync(deckPackJson)

if (!deckPackExists) {
  check(true, `no bundled deck pack at ${deckPackJson} — temporary 'deck.' allowance permitted`)
} else {
  const tempStillPresent = TEMP_ALLOWED_PREFIXES.includes('deck.')
  check(
    !tempStillPresent,
    tempStillPresent
      ? `deck pack exists (${deckPackJson}) but the temporary 'deck.' whitelist entry is still present in staticBridgeNames.selfcheck.mjs`
      : `deck pack exists (${deckPackJson}) and the temporary 'deck.' whitelist entry has been removed`,
  )
  if (tempStillPresent) {
    console.error(
      `  fix: delete the 'deck.' entry from TEMP_ALLOWED_PREFIXES in apps/desktop/src/main/agent/staticBridgeNames.selfcheck.mjs now that the deck pack is declarative.`,
    )
  }

  const deckStatic = STAGE1_FREE_TOOLS.filter((n) => n.startsWith('deck.'))
  check(
    deckStatic.length === 0,
    deckStatic.length === 0
      ? `deck pack exists and no deck.* name remains in STAGE1_FREE_TOOLS`
      : `deck pack exists (${deckPackJson}) but deck.* is still statically bridged: ${deckStatic.join(', ')}`,
  )
  if (deckStatic.length > 0) {
    console.error(
      `  why: the deck pack now declares its own tools; static duplicates make the declarative path untrustworthy.`,
    )
    console.error(
      `  fix: remove ${deckStatic.join(', ')} from STAGE1_FREE_TOOLS in apps/desktop/src/main/agent/bridgePolicy.ts.`,
    )
  }
}

// ── summary ──
if (failed > 0) {
  console.error(`\n${failed} FAILED`)
  process.exit(1)
}
console.log('\nALL PASS')
