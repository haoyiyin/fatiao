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

const { buildAppendixes, buildKernelPrompt } = await import('./systemPrompt.ts')
const { authorPlugin } = await import('../pluginsStore.ts')

import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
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

// ── Seed six owner packs so familyTools.readFamilyDecls/familyToolNames see
// declared desktop tools (mirrors systemPrompt.selfcheck.ts): plugin.json
// declares the capability truthy + tools.json declares the owner's desktop
// tool. Kernel renders `label：tool_underscored；已启用（免批）`. ──
function seedFamilies(dataRoot) {
  const packs = [
    { slug: 'fatiao-windows', cap: 'windowsOps', tool: 'mouse.moveTo' },
    { slug: 'fatiao-file', cap: 'file', tool: 'file.search' },
    { slug: 'fatiao-clipboard', cap: 'clipboard', tool: 'clipboard.get' },
    { slug: 'fatiao-notify', cap: 'systemNotify', tool: 'system.notify' },
    { slug: 'fatiao-browser', cap: 'browser', tool: 'browser.open' },
    { slug: 'fatiao-web', cap: 'web', tool: 'web.fetch' },
  ]
  for (const p of packs) {
    const dir = join(dataRoot, 'agent', 'plugins', p.slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify(
        { id: p.slug, name: p.slug, version: '1.0.0', api: 2, bricks: ['tools'], capabilities: { [p.cap]: true } },
        null,
        2,
      ),
    )
    writeFileSync(
      join(dir, 'tools.json'),
      JSON.stringify(
        { tools: [{ name: p.tool, description: 'd', kind: 'desktop', target: p.tool, risk: 'none' }] },
        null,
        2,
      ),
    )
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

// ── windowsOps capability gates the kernel tool list ──
// Closed → koffi names (mouse_moveTo) absent + 停用 copy; open → present.
const woRoot = mkdtempSync(join(tmpdir(), 'kernel-wo-'))
try {
  // Closed uses the default kernel (undefined dataRoot → fail-closed). Never
  // build closed+open from the same root: familyToolNames' one-slot cache would
  // serve the pre-seed empty set to the open build.
  const closedKernel = buildKernelPrompt()
  check(!closedKernel.includes('mouse_moveTo'), 'windowsOps closed: kernel omits mouse_moveTo')
  check(closedKernel.includes('已停用'), 'windowsOps closed: kernel shows 停用 copy')

  seedFamilies(woRoot)
  const openKernel = buildKernelPrompt(woRoot)
  check(openKernel.includes('mouse_moveTo'), 'windowsOps open: kernel includes mouse_moveTo')
  check(openKernel.includes('已启用'), 'windowsOps open: kernel shows 启用 copy')
} finally {
  rmSync(woRoot, { recursive: true, force: true })
}

// ── Five-family capability gate in the kernel prompt ──
// Closed → each family's disabled copy + tool names omitted; open → family
// tool names + 已启用 copy present. Mirrors the windowsOps kernel block above.
const famRoot = mkdtempSync(join(tmpdir(), 'kernel-fam-'))
try {
  const closedKernel = buildKernelPrompt()
  check(closedKernel.includes('已停用（插件未启用，相关工具不可调）'), 'families closed: kernel shows 停用 copy')
  check(!closedKernel.includes('clipboard_get'), 'families closed: kernel omits clipboard_get')
  check(!closedKernel.includes('web_fetch'), 'families closed: kernel omits web_fetch')
  check(!closedKernel.includes('browser_open'), 'families closed: kernel omits browser_open')
  check(!closedKernel.includes('system_notify'), 'families closed: kernel omits system_notify')
  check(!closedKernel.includes('file_search'), 'families closed: kernel omits file_search')
  check(closedKernel.includes('文件搜索=已停用（插件未启用，相关工具不可调）'), 'families closed: kernel file status = 停用 copy')

  // Seed all six owner packs (plugin.json cap + tools.json desktop decl) so
  // readFamilyDecls/familyToolNames see the declared tools (mirrors .ts).
  seedFamilies(famRoot)
  const openKernel = buildKernelPrompt(famRoot)
  // FAMILY_LABELS render enabled: `label：tool_underscored；已启用（免批）`.
  check(openKernel.includes('Windows操作：') && /Windows操作：.+；已启用（免批）/.test(openKernel), 'families open: windowsOps label + enabled line')
  check(openKernel.includes('文件搜索：file_search；已启用（免批）'), 'families open: file enabled line')
  check(openKernel.includes('剪贴板：clipboard_get；已启用（免批）'), 'families open: clipboard enabled line')
  check(openKernel.includes('桌面通知：system_notify；已启用（免批）'), 'families open: systemNotify enabled line')
  check(/内置浏览器：.+；已启用（免批）/.test(openKernel), 'families open: browser enabled line')
  check(openKernel.includes('联网搜索：web_fetch；已启用（免批）'), 'families open: web enabled line')
  // Tool names land in api-underscore form.
  check(openKernel.includes('mouse_moveTo'), 'families open: kernel includes mouse_moveTo')
  check(openKernel.includes('clipboard_get'), 'families open: kernel includes clipboard_get')
  check(openKernel.includes('web_fetch'), 'families open: kernel includes web_fetch')
  check(openKernel.includes('browser_open'), 'families open: kernel includes browser_open')
  check(openKernel.includes('system_notify'), 'families open: kernel includes system_notify')
  check(openKernel.includes('file_search'), 'families open: kernel includes file_search')
  check(openKernel.includes('已启用（免批）'), 'families open: kernel shows 启用 copy')
} finally {
  rmSync(famRoot, { recursive: true, force: true })
}

rmSync(root, { recursive: true, force: true })
rmSync(fallbackRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
