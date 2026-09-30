#!/usr/bin/env node
/**
 * residentPromptInputs selfcheck — run:
 *   node apps/desktop/src/main/agent/residentPromptInputs.selfcheck.mjs
 *
 * Guards the resident-session rebuild rule (KNOWLEDGE PROMPT SCOPING):
 * pi's DefaultResourceLoader computes this.systemPrompt ONCE in load() and
 * caches it, so a resident session must rebuild whenever any per-run
 * system-prompt input changes — currently the enabled-skill set and the
 * @-attached KB list. Before this rule existed, a run without @ attachments
 * could still be answered against the FIRST run's KB list.
 *
 *   1. computePromptInputsFingerprint (residentSessions.ts) is order-preserving,
 *      folds undefined / [] to the same value, and reacts to BOTH inputs.
 *   2. Source-level guard: the piSession.ts cache-hit condition references
 *      promptInputsFingerprint and computes it from skillPaths + opts.kbs.
 *
 * Style mirrors piSession.gating.selfcheck.mjs: import the real module via a
 * resolve hook, and read piSession.ts as plain source text.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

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

const HERE = dirname(fileURLToPath(import.meta.url))
const { computePromptInputsFingerprint } = await import('./residentSessions.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log(`PASS: ${label}`)
  else {
    failed++
    console.error(`FAIL: ${label}`)
  }
}

const SKILLS = ['skill-a', 'skill-b']
const KB_A = [{ id: 'kb1', name: 'Notes' }]
const KB_B = [{ id: 'kb2', name: 'Docs' }]
const fp = (skills, kbs) => computePromptInputsFingerprint({ skillPaths: skills, kbs })

// ── fingerprint semantics ──────────────────────────────────────────────────
check(fp(SKILLS, KB_A) === fp(SKILLS, KB_A), 'same inputs → same fingerprint')
check(fp(['skill-a'], KB_A) !== fp(SKILLS, KB_A), 'skill set change → different fingerprint')
check(fp(SKILLS, KB_B) !== fp(SKILLS, KB_A), 'kb list change → different fingerprint')
check(
  fp(SKILLS, [...KB_A, ...KB_B]) !== fp(SKILLS, KB_A),
  'added kb → different fingerprint',
)
check(fp(SKILLS, undefined) === fp(SKILLS, []), 'undefined and [] kbs fold to the same value')
check(fp([], undefined) === fp([], []), 'no skills + no kbs is stable')
check(fp(SKILLS, undefined) !== fp(SKILLS, KB_A), 'kbs undefined differs from a mounted list')
check(
  fp(SKILLS, [...KB_A, ...KB_B]) !== fp(SKILLS, [...KB_B, ...KB_A]),
  'kb order matters → reorder yields a different fingerprint',
)
check(
  fp(SKILLS, [{ id: 'kb1', name: 'Renamed' }]) !== fp(SKILLS, KB_A),
  'kb name change → different fingerprint',
)
check(fp(['skill-a'], undefined) !== fp(['skill-b'], undefined), 'skill-only lists stay distinct')

// ── agent-bot: per-agent skill sets must never reuse each other's prompt ────
const OWN_A = ['/dr/agent/plugins/agent-bot/data/agents/a1/skills/notes']
const OWN_B = ['/dr/agent/plugins/agent-bot/data/agents/a2/skills/notes']
const GLOBAL = ['/dr/agent/skills/global-a', '/dr/agent/skills/global-b']
check(
  fp(OWN_A, undefined) !== fp(OWN_B, undefined),
  'two agents with a same-named skill in different dirs → different fingerprints (switch rebuilds)',
)
check(
  fp(OWN_A, undefined) !== fp([...OWN_A, ...GLOBAL], undefined),
  'toggling reuseFatiaoSkills changes the fingerprint (rebuild, no stale skill list)',
)
check(fp([], undefined) !== fp(GLOBAL, undefined), 'an empty agent dir differs from the global set (no fallback reuse)')
check(fp([...OWN_A, ...GLOBAL], undefined) !== fp([...GLOBAL, ...OWN_A], undefined), 'own-then-global order is part of the fingerprint')

// ── source guard: piSession must rebuild through this fingerprint ──────────
const src = readFileSync(join(HERE, 'piSession.ts'), 'utf8')
const cacheLine = src.split('\n').find((l) => /if\s*\(\s*cached\s*&&/.test(l))
check(Boolean(cacheLine), 'piSession cache-hit condition found')
check(
  Boolean(cacheLine && cacheLine.includes('promptInputsFingerprint')),
  'cache-hit condition references promptInputsFingerprint (not just skills)',
)
check(
  /setResident\(sessionId,\s*\{[\s\S]*?promptInputsFingerprint[\s\S]*?\}\)/.test(src),
  'setResident(...) stores promptInputsFingerprint',
)
check(
  // The skill side is now the per-run resolved set (agent-bot port / skillPaths.ts):
  // undefined → global, [] → no skills. Guard the variable so the fingerprint can
  // never silently fall back to an empty list.
  /computePromptInputsFingerprint\(\s*\{[\s\S]*?skillPaths:\s*runSkillPaths[\s\S]*?kbs:\s*opts\.kbs[\s\S]*?\}\s*\)/.test(src),
  'piSession computes the fingerprint from skillPaths + opts.kbs',
)
check(
  /const cached = getResident\(sessionId\)/.test(src),
  'the resident cache is keyed by the run sessionId (two agents can never share one session)',
)
check(
  /setResident\(sessionId,\s*\{/.test(src),
  'the resident cache is stored under that same sessionId',
)
// Rebuild must not silently drop the Stop-preserved native queue: pi's
// dispose() would, so the queue is cleared onto a local and re-enqueued.
check(
  /clearQueue\(\)[\s\S]{0,400}disposeResidentSession\(sessionId\)/.test(src),
  'rebuild salvages the native queue before disposing the resident session',
)
check(
  /salvagedQueue[\s\S]{0,800}session\.steer\(/.test(src) && /salvagedQueue[\s\S]{0,1200}session\.followUp\(/.test(src),
  'rebuild re-enqueues the salvaged queue on the fresh session',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
