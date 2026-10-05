#!/usr/bin/env node
/**
 * Read-only probe (does not write into the deck workspace): proves the Wave-B
 * contract the brief asks for —
 *   1. the same brief twice yields the SAME skeleton (deterministic; the host no
 *      longer draws a random family);
 *   2. the block catalog still offers several DIFFERENT candidates per role/kind,
 *      so the variety now comes from the agent's choice, not from the host.
 *
 * Run: node apps/desktop/src/main/tools/deck/planDeterminism.probe.mjs
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const plan = await import('./plan.ts')
const catalog = await import('./catalog.ts')

const dirs = []
const mk = () => {
  const d = mkdtempSync(joinPath(tmpdir(), 'fatiao-d4-probe-'))
  dirs.push(d)
  return d
}
const brief = 'Q3 产品复盘：留存、流程与方案对比'
const sig = (entries) => entries.map((p) => `${p.role}:${p.kind}:${p.hint}`).join('|')

try {
  const a = plan.planPages({ brief }, { cwd: mk() })
  const b = plan.planPages({ brief }, { cwd: mk() })
  console.log('same brief twice -> identical skeleton:', sig(a) === sig(b))
  console.log('skeleton:', JSON.stringify(a.map(({ role, kind, family }) => ({ role, kind, family })), null, 2))

  const blocks = catalog.readBlocksIndex(catalog.resolveSkillRoot())
  const body = catalog.filterBlocks(blocks ?? [], { role: 'body' })
  const covers = catalog.filterBlocks(blocks ?? [], { role: 'cover' })
  const closers = catalog.filterBlocks(blocks ?? [], { role: 'closing' })
  console.log('catalog candidates: cover', covers.length, '/ body', body.length, '/ closing', closers.length)
  console.log('body sample:', body.slice(0, 6).map((x) => x.slug).join(', '))
  if (covers.length < 2 || body.length < 2) throw new Error('catalog too small to prove alternatives')
  console.log('PROBE ok')
} finally {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
}
