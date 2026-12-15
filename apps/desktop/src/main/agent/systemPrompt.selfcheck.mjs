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

import { mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync, existsSync, mkdirSync } from 'node:fs'
import { join, sep } from 'node:path'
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

// ── Real bundled knowledge pack: no KB state leaks into the prompt ──
// Since 2026-09-29 the knowledge pack is STATELESS about which KBs a conversation
// uses (the composer `@` picker and the pack's mount scope are both gone — the
// model picks a KB from the conversation history plus plugin.knowledge.kb list).
// So the pack's {{kbs}} section is gone and the run's kb input must not change
// the prompt at all. Load-bearing: re-adding {{kbs}} to the shipped template
// fails the equality check below.
{
  const { buildSystemPrompt } = await import('./systemPrompt.ts')
  const { seedBundledPlugins } = await import('../seedPlugins.ts')
  const kbRoot = mkdtempSync(join(tmpdir(), 'appendix-kb-'))
  try {
    seedBundledPlugins(kbRoot)
    const LIST_A = [{ id: 'kb-a', name: 'Alpha' }]
    const LIST_B = [{ id: 'kb-b', name: 'Beta' }]
    const promptFresh = buildSystemPrompt(undefined, LIST_A, kbRoot)
    check(
      !promptFresh.includes('plugin.knowledge.ask'),
      'fresh seedBundledPlugins does NOT inject plugin.knowledge.ask (#31 workshop-only)',
    )
    // Manually install knowledge (Workshop path) into the data root.
    const realKbPack = join(process.cwd(), 'apps', 'desktop', 'resources', 'plugins', 'knowledge')
    const altKbPack = join(process.cwd(), 'resources', 'plugins', 'knowledge')
    const kbSrc = existsSync(join(realKbPack, 'plugin.json')) ? realKbPack : altKbPack
    const kbDest = join(kbRoot, 'agent', 'plugins', 'knowledge')
    mkdirSync(join(kbRoot, 'agent', 'plugins'), { recursive: true })
    cpSync(kbSrc, kbDest, {
      recursive: true,
      filter: (s) => !s.includes(`${sep}vendor${sep}`) && !s.endsWith(`${sep}vendor`),
    })
    const promptA = buildSystemPrompt(undefined, LIST_A, kbRoot)
    const promptB = buildSystemPrompt(undefined, LIST_B, kbRoot)
    const promptNone = buildSystemPrompt(undefined, [], kbRoot)
    check(
      promptA.includes('plugin.knowledge.ask'),
      'real knowledge pack routes document questions through plugin.knowledge.ask',
    )
    check(
      promptA.includes('plugin.knowledge.kb'),
      'real knowledge pack tells the model to find a KB with plugin.knowledge.kb',
    )
    check(
      !promptA.includes('{{kbs}}') && !promptA.includes('no knowledge base is attached'),
      'real knowledge pack has no attachment state left (no {{kbs}}, no empty-attachment wording)',
    )
    check(
      promptA === promptB && promptNone === promptA,
      'the run kb input does not change the prompt (stateless)',
    )
    check(
      !promptNone.includes('kb-a') && !promptNone.includes('kb-b'),
      'no KB ids leak into the prompt',
    )
  } finally {
    rmSync(kbRoot, { recursive: true, force: true })
  }
}

rmSync(root, { recursive: true, force: true })
rmSync(fallbackRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
