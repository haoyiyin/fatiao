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
 *      delivery). Any domain namespace (deck./office./kb./vision./mouse./…) →
 *      FAIL: domain tools are declared, never staged.
 *   2. single source of truth — the static list must not intersect the names
 *      declared by bundled packs' tools.json. Two mechanisms for one tool means
 *      a broken declarative path lights up no red light.
 *   3. deck self-tightening — the deck family is declared by the bundled
 *      fatiao-slides skill (resources/skills/fatiao-slides/tools.json), gated by
 *      that skill's enabled state. No deck.* name may be static, and no
 *      temporary 'deck.' allowance may exist. Declaration path overridable via
 *      FATIAO_DECK_DECL_JSON so this invariant can be falsified/tested.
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
// No temporary domain allowance: the deck engine migrated to a declaration
// (bundled skill + capabilities.deck — see invariant 3). Never re-add a domain
// namespace here; declare it instead.
const TEMP_ALLOWED_PREFIXES = []
const prefixWhitelist = [...ALLOWED_STATIC_PREFIXES, ...TEMP_ALLOWED_PREFIXES]

const badNamespace = staticNames.filter(
  (name) => !prefixWhitelist.some((p) => name.startsWith(p)),
)
check(
  badNamespace.length === 0,
  badNamespace.length === 0
    ? 'static bridge names use only whitelisted namespaces (skill./plugin./artifact.)'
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
// deck.* is declared by the bundled fatiao-slides skill (read-only seed), gated
// by that skill's enabled state. So while that declaration exists, no deck.*
// name may be static and no temporary allowance may exist. Path overridable via
// FATIAO_DECK_DECL_JSON so a test can falsify the trigger.
const deckDeclJson =
  process.env.FATIAO_DECK_DECL_JSON ??
  join(repoRoot, 'apps', 'desktop', 'resources', 'skills', 'fatiao-slides', 'tools.json')
const deckDeclExists = existsSync(deckDeclJson)

if (!deckDeclExists) {
  check(true, `no bundled deck declaration at ${deckDeclJson} — nothing to tighten`)
} else {
  const tempStillPresent = TEMP_ALLOWED_PREFIXES.some((p) => p.startsWith('deck.'))
  check(
    !tempStillPresent,
    tempStillPresent
      ? `deck declaration exists (${deckDeclJson}) but a temporary 'deck.' whitelist entry is present in staticBridgeNames.selfcheck.mjs`
      : `deck declaration exists (${deckDeclJson}) and no temporary 'deck.' whitelist entry exists`,
  )
  if (tempStillPresent) {
    console.error(
      `  fix: delete the 'deck.' entry from TEMP_ALLOWED_PREFIXES in apps/desktop/src/main/agent/staticBridgeNames.selfcheck.mjs — deck is declarative.`,
    )
  }

  const deckStatic = STAGE1_FREE_TOOLS.filter((n) => n.startsWith('deck.'))
  check(
    deckStatic.length === 0,
    deckStatic.length === 0
      ? `deck declaration exists and no deck.* name remains in STAGE1_FREE_TOOLS`
      : `deck declaration exists (${deckDeclJson}) but deck.* is still statically bridged: ${deckStatic.join(', ')}`,
  )
  if (deckStatic.length > 0) {
    console.error(
      `  why: the bundled skill declares these tools; static duplicates make the declarative path untrustworthy.`,
    )
    console.error(
      `  fix: remove ${deckStatic.join(', ')} from STAGE1_FREE_TOOLS in apps/desktop/src/main/agent/bridgePolicy.ts and declare them in resources/skills/fatiao-slides/tools.json.`,
    )
  }
}

// ── summary ──
if (failed > 0) {
  console.error(`\n${failed} FAILED`)
  process.exit(1)
}
console.log('\nALL PASS')
