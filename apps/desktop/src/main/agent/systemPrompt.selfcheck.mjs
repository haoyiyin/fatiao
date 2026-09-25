#!/usr/bin/env node
/**
 * systemPrompt selfcheck — run:
 *   node apps/desktop/src/main/agent/systemPrompt.selfcheck.mjs
 *
 * Validates the generic per-session prompt appendix (S1.4):
 *   - a declaring plugin's template renders {{kbs}} JSON + {{mounts.<type>}} JSON
 *   - unknown placeholders render empty (never throw)
 *   - no-declaration fallback = empty appendix (KB text moved to pack manifest)
 * Imports the REAL systemPrompt.ts via Node typeless ESM with a resolve hook
 * mapping extensionless relative specifiers to `.ts`. The chain
 * (systemPrompt → capabilityRegistry → pluginsStore) pulls only node fs/path
 * + zod, so no electron is loaded.
 *
 * 2026-09 (template-owns-everything): the former windowsOps/five-family
 * kernel-gate blocks here are retired with the kernel prompt itself — the
 * registry-generated tool list is gone from the system prompt; tool
 * enablement/enforcement is asserted in bridgePolicy.selfcheck.mjs instead.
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

const { buildAppendixes } = await import('./systemPrompt.ts')
const { authorPlugin } = await import('../pluginsStore.ts')

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const KBS = [
  { id: 'kb1', name: 'Notes' },
  { id: 'kb2', name: 'Docs' },
]

// ── Declaring plugin: template owns the KB text ──
const root = mkdtempSync(join(tmpdir(), 'appendix-'))
authorPlugin(root, {
  slug: 'weather',
  name: 'Weather',
  description: 'Weather lookup',
  version: '1.0.0',
  body: '# Weather\nFetch weather.',
  tools: [
    {
      name: 'lookup',
      description: 'Look up weather',
      kind: 'text',
      template: 'x',
      parameters: { type: 'object', properties: {} },
    },
  ],
})
const pluginDir = join(root, 'agent', 'plugins', 'weather')
const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf-8'))
manifest.capabilities = {
  promptAppendix: {
    template: 'KB {{kbs}} MOUNTS {{mounts.kb}} UNKNOWN {{nope}}',
  },
}
writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2))

const out = buildAppendixes(root, { kb: { pinned: true } }, KBS)
check(out.includes('KB '), 'declaring plugin template renders')
check(out.includes(JSON.stringify(KBS)), '{{kbs}} renders kb list JSON')
check(
  out.includes(JSON.stringify({ pinned: true })),
  '{{mounts.kb}} renders mount value JSON',
)
check(out.endsWith('UNKNOWN '), 'unknown placeholder renders empty (no throw)')
check(!out.includes('{{'), 'all placeholders consumed')

// ── No-declaration fallback: empty appendix (KB text now in pack manifest) ──
const fallbackRoot = mkdtempSync(join(tmpdir(), 'appendix-fb-'))
authorPlugin(fallbackRoot, {
  slug: 'notes',
  name: 'Notes',
  description: 'Notes plugin',
  version: '1.0.0',
  body: '# Notes\nx',
  tools: [
    {
      name: 'get',
      description: 'Get note',
      kind: 'text',
      template: 'x',
      parameters: { type: 'object', properties: {} },
    },
  ],
})
const fallback = buildAppendixes(fallbackRoot, {}, KBS)
check(fallback === '', 'no-declaration fallback = empty appendix')
check(
  buildAppendixes(fallbackRoot, {}, []) === '',
  'fallback empty when no kbs',
)

// ── undefined dataRoot (today's renderer) → empty appendix ──
check(
  buildAppendixes(undefined, {}, KBS) === '',
  'undefined dataRoot → empty appendix',
)

// ── Real bundled knowledge pack: {{kbs}} renders EXACTLY the run's list ──
// (The synthetic template above could pass while the shipped knowledge pack
// leaked ids; this drives the real seeded pack, so the assertion is
// load-bearing — removing {{kbs}} from it must fail the check below.)
{
  const { buildSystemPrompt } = await import('./systemPrompt.ts')
  const { seedBundledPlugins } = await import('../seedPlugins.ts')
  const kbRoot = mkdtempSync(join(tmpdir(), 'appendix-kb-'))
  try {
    seedBundledPlugins(kbRoot)
    const LIST_A = [{ id: 'kb-a', name: 'Alpha' }]
    const LIST_B = [{ id: 'kb-b', name: 'Beta' }]
    const promptA = buildSystemPrompt(undefined, LIST_A, kbRoot)
    const promptB = buildSystemPrompt(undefined, LIST_B, kbRoot)
    const promptNone = buildSystemPrompt(undefined, [], kbRoot)
    check(promptA.includes(JSON.stringify(LIST_A)), 'real knowledge pack renders list A')
    check(promptB.includes(JSON.stringify(LIST_B)), 'real knowledge pack renders list B')
    check(
      !promptA.includes('kb-b') && !promptB.includes('kb-a'),
      'two lists → disjoint KB sections (only @-attached KBs appear)',
    )
    check(
      promptNone.includes('attached to this session:\n[]') &&
        promptNone.includes('no knowledge base is attached') &&
        !promptNone.includes('kb-a') &&
        !promptNone.includes('kb-b'),
      'no attachment → empty mounted list + empty-list instruction (no KB ids leak)',
    )
  } finally {
    rmSync(kbRoot, { recursive: true, force: true })
  }
}

rmSync(root, { recursive: true, force: true })
rmSync(fallbackRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
