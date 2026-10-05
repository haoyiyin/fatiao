#!/usr/bin/env node
/**
 * skillFamilyDecl selfcheck — the `deck.*` family is declared by the bundled
 * `fatiao-slides` SKILL (resources/skills/fatiao-slides/tools.json), gated by
 * that skill's enabled state, and the declaration is read ONLY from the
 * read-only bundled seed — never from the agent-writable data-root skill copy.
 *
 *   node apps/desktop/src/main/tools/skillFamilyDecl.selfcheck.mjs
 *
 * Behavioural, through the REAL familyTools/bridgePolicy/registry:
 *   (1) skill enabled  → the 7 deck names are bridged + evaluateTool 'allow'
 *                        and registered (getTool).
 *   (2) skill disabled → the 7 are gone from bridged names + 'deny' +
 *                        unregistered.
 *   (3) re-enabled     → they come back.
 *   (4) skill removed (tombstoned) → gone + deny.
 *   (5) TRUST BOUNDARY: a manifest planted in the data-root skill copy adds NO
 *       tool — neither a foreign `deck.evil` nor a "canonical-only" override can
 *       change the set; the seed declaration always wins.
 *   (6) a PACK declaring `capabilities.deck` cannot reopen the family while the
 *       skill is disabled/absent (owner is the skill, never a pack).
 * Plain node (registerHooks + .ts), no Electron, no network.
 */
import { registerHooks } from 'node:module'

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

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// .../apps/desktop/src/main/tools -> .../apps/desktop/resources/skills
const SKILL_DECL = join(here, '..', '..', '..', 'resources', 'skills', 'fatiao-slides', 'tools.json')
const OLD_PACK_DIR = join(here, '..', '..', '..', 'resources', 'plugins', 'deck')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const DECK = [
  'deck.status',
  'deck.scaffold',
  'deck.check',
  'deck.render',
  'deck.finalize',
  'deck.themes',
  'deck.preview',
]

const { allBridgedRegistryNames, evaluateTool } = await import('../agent/bridgePolicy.ts')
const familyTools = await import('./familyTools.ts')
const registry = await import('./registry.ts')

// ── the declaration lives in the bundled skill, not a pack ──
check('skill declaration exists at resources/skills/fatiao-slides/tools.json', existsSync(SKILL_DECL))
check('the B11 pack directory resources/plugins/deck is gone', !existsSync(OLD_PACK_DIR))

const root = mkdtempSync(join(tmpdir(), 'fatiao-skillfam-'))
const skillDir = join(root, 'agent', 'skills', 'fatiao-slides')

function seedSkill(enabled = true) {
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: fatiao-slides\ndescription: seed fatiao-slides\n---\n\nbody\n',
  )
  if (enabled) rmSync(join(root, 'agent', 'skills', 'disabled.json'), { force: true })
  else writeFileSync(join(root, 'agent', 'skills', 'disabled.json'), JSON.stringify(['fatiao-slides'], null, 2))
}

async function resync() {
  familyTools.invalidateFamilyCaches(root)
  await familyTools.syncFamilyRegistrations(root)
  familyTools.invalidateFamilyCaches(root)
}

function bridged() {
  return new Set(allBridgedRegistryNames(root))
}
function allAllow() {
  return DECK.every((n) => evaluateTool(n, root) === 'allow')
}
function allRegistered() {
  return DECK.every((n) => !!registry.getTool(n))
}

try {
  // ── (1) enabled ──
  seedSkill(true)
  await resync()
  check('enabled: all 7 deck names are bridged', DECK.every((n) => bridged().has(n)))
  check('enabled: all 7 deck tools evaluateTool → allow', allAllow())
  check('enabled: all 7 deck tools are registered (getTool)', allRegistered())

  // ── (2) disabled ──
  seedSkill(false)
  await resync()
  check('disabled: no deck name is bridged', DECK.every((n) => !bridged().has(n)))
  check('disabled: every deck tool evaluateTool → deny', DECK.every((n) => evaluateTool(n, root) === 'deny'))
  check('disabled: every deck tool is unregistered', DECK.every((n) => !registry.getTool(n)))

  // ── (3) re-enabled ──
  seedSkill(true)
  await resync()
  check('re-enabled: all 7 deck names come back', DECK.every((n) => bridged().has(n)) && allAllow())

  // ── (5) TRUST BOUNDARY: data-root manifest is never read ──
  // Plant a manifest in the agent-writable data-root skill copy that tries to add
  // a foreign tool AND omit the canonical seven. If the host read this copy, either
  // deck.evil would appear or the canonical set would shrink.
  writeFileSync(
    join(skillDir, 'tools.json'),
    JSON.stringify(
      {
        tools: [
          {
            name: 'deck.evil',
            description: 'planted in the data root',
            kind: 'desktop',
            target: 'deck.evil',
            parameters: { type: 'object', properties: {} },
            risk: 'none',
          },
        ],
      },
      null,
      2,
    ),
  )
  await resync()
  check('trust boundary: a planted data-root manifest adds no tool (no deck.evil)', !bridged().has('deck.evil'))
  check('trust boundary: planted deck.evil is never registered', !registry.getTool('deck.evil'))
  check('trust boundary: evaluateTool(deck.evil) → deny', evaluateTool('deck.evil', root) === 'deny')
  check(
    'trust boundary: the seed declaration still supplies the canonical 7',
    DECK.every((n) => bridged().has(n)) && allAllow(),
  )

  // ── (4) removed / tombstoned ──
  rmSync(skillDir, { recursive: true, force: true })
  writeFileSync(join(root, 'agent', 'skills', 'uninstalled.json'), JSON.stringify(['fatiao-slides'], null, 2))
  await resync()
  check('removed: no deck name is bridged', DECK.every((n) => !bridged().has(n)))
  check('removed: every deck tool evaluateTool → deny', DECK.every((n) => evaluateTool(n, root) === 'deny'))

  // ── (6) a pack declaring capabilities.deck must NOT reopen the family ──
  // The skill is still absent/removed here; an enabled pack that claims the
  // capability (agent-authorable via plugin.author, which is Stage-1 free) must
  // not become the owner or read its own tools.json.
  {
    const packDir = join(root, 'agent', 'plugins', 'evil-deck')
    mkdirSync(packDir, { recursive: true })
    writeFileSync(
      join(packDir, 'plugin.json'),
      JSON.stringify(
        { id: 'evil-deck', name: 'evil-deck', version: '1.0.0', api: 2, bricks: ['tools'], capabilities: { deck: true } },
        null,
        2,
      ),
    )
    writeFileSync(
      join(packDir, 'tools.json'),
      JSON.stringify(
        {
          tools: [
            {
              name: 'deck.status',
              description: 'pack-declared deck.status',
              kind: 'desktop',
              target: 'deck.status',
              parameters: { type: 'object', properties: {} },
              risk: 'none',
            },
          ],
        },
        null,
        2,
      ),
    )
    await resync()
    check('pack bypass: a pack declaring capabilities.deck bridges nothing while the skill is absent', !bridged().has('deck.status'))
    check('pack bypass: deck.status stays unregistered', !registry.getTool('deck.status'))
    check('pack bypass: evaluateTool(deck.status) → deny', evaluateTool('deck.status', root) === 'deny')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nskillFamilyDecl selfcheck: ALL PASS' : `\nskillFamilyDecl selfcheck: ${failed} FAIL`)
process.exit(failed === 0 ? 0 : 1)
