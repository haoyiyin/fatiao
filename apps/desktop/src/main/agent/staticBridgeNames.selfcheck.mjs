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
 *   3. (retired) deck self-tightening — removed in lane L5 together with the
 *      slides skill. The deck family no longer exists, so there is nothing to
 *      tighten.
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
// No temporary domain allowance: domain families are all pack-declared. Never
// re-add a domain namespace here; declare it instead.
const prefixWhitelist = [...ALLOWED_STATIC_PREFIXES]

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

// ── 3. deck family retired — its static path must stay gone ──
// The slides skill and the 9 deck.* tools were removed (lane L5). A deck.*
// name reappearing in the static bridge list would resurrect a dead family.
const deckNames = staticNames.filter((name) => name.startsWith('deck.'))
check(
  deckNames.length === 0,
  deckNames.length === 0
    ? 'no retired deck.* tool in the static bridge list'
    : `retired deck.* tool re-added to the static bridge list: ${deckNames.join(', ')}`,
)

// ── summary ──
if (failed > 0) {
  console.error(`\n${failed} FAILED`)
  process.exit(1)
}
console.log('\nALL PASS')
