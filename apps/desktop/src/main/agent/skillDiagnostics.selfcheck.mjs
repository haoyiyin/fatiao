#!/usr/bin/env node
/**
 * skillDiagnostics contract — run:
 *   node apps/desktop/src/main/agent/skillDiagnostics.selfcheck.mjs
 *
 * The host no longer prechecks SKILL.md frontmatter (it used to copy pi's YAML
 * rules and drifted); it logs pi's own diagnostics after each resource reload
 * instead. This locks the two properties that keep that safe:
 *   - process-wide dedupe on (path|message), so a per-run reload does not spam
 *   - defensive: a weird/throwing loader must never break the run
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('./') &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      context.parentURL?.includes('/apps/desktop/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { reportSkillDiagnostics } = await import('./skillDiagnostics.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const logged = []
const realWarn = console.warn
console.warn = (...args) => {
  logged.push(args.join(' '))
}

const capture = (fn) => {
  logged.length = 0
  fn()
  return logged.slice()
}

// ── dedupe: same (path|message) logs once per process, new message logs again ──
const dupLogs = capture(() => {
  reportSkillDiagnostics({ getSkills: () => ({ diagnostics: [{ type: 'warning', message: 'dedupe-me', path: '/a/SKILL.md' }] }) })
  reportSkillDiagnostics({ getSkills: () => ({ diagnostics: [{ type: 'warning', message: 'dedupe-me', path: '/a/SKILL.md' }] }) })
})
check(dupLogs.length === 1, 'repeated identical diagnostic logs exactly once')
check(dupLogs[0] === '[skills] /a/SKILL.md: dedupe-me', 'log shape is "[skills] <path>: <message>"')

const otherLogs = capture(() =>
  reportSkillDiagnostics({ getSkills: () => ({ diagnostics: [{ type: 'warning', message: 'second-message', path: '/a/SKILL.md' }] }) }),
)
check(otherLogs.length === 1, 'a different message (same path) still logs')

// ── message without a path is still surfaced ─────────────────────────────────
const noPath = capture(() => reportSkillDiagnostics({ getSkills: () => ({ diagnostics: [{ message: 'pathless' }] }) }))
check(noPath.length === 1 && noPath[0] === '[skills] pathless', 'missing path does not suppress the message')

// ── defensive: junk entries and junk loaders never throw, never log ──────────
const junk = capture(() =>
  reportSkillDiagnostics({
    getSkills: () => ({
      diagnostics: [null, 42, 'nope', { message: '' }, { message: '   ' }, { type: 'warning' }],
    }),
  }),
)
check(junk.length === 0, 'blank/invalid diagnostics are skipped')

const hostile = capture(() => {
  reportSkillDiagnostics(undefined)
  reportSkillDiagnostics(null)
  reportSkillDiagnostics({})
  reportSkillDiagnostics({ getSkills: () => { throw new Error('boom') } })
  reportSkillDiagnostics({ getSkills: () => ({ diagnostics: 'not-an-array' }) })
  reportSkillDiagnostics({ getSkills: () => ({}) })
})
check(hostile.length === 0, 'missing/throwing/odd loader shapes are swallowed')

console.warn = realWarn

if (failed) {
  console.error(`skillDiagnostics.selfcheck FAILED (${failed})`)
  process.exit(1)
}
console.log('skillDiagnostics.selfcheck PASSED')
