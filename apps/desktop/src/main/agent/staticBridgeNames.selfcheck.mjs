#!/usr/bin/env node
/**
 * staticBridgeNames selfcheck — run:
 *   node apps/desktop/src/main/agent/staticBridgeNames.selfcheck.mjs
 *
 * 历史（用户决定，2026-10-24）：本门原本校验「**静态**桥名单（STAGE1/2/3）的命名
 * 空间只能是 skill./plugin./artifact.」。静态名单整体删除后，那条断言的对象不存在
 * 了，但**它守的实质**还在：域工具的可见性只能来自「宿主核心模块注册」或「owner
 * pack 的 tools.json 声明 + 启用状态」，**不能**由宿主残留的硬编码名字替一个缺失/
 * 禁用的 pack 兜底。
 *
 * #117 把 file/browser 折进宿主核心工具（registerFileSearchTools /
 * registerBrowserTools），windowsOps/web 仍是 pack 声明的 family。因此本门现在钉：
 *
 *   1. 无 dataRoot（无任何 pack）⇒ bridged 集合的域工具名**只**能是宿主核心注册的
 *      file. / browser. 工具；任何 mouse./key./vision./window./web. 名字都算硬编码泄漏。
 *   2. 用干净的合成 owner pack（声明当前启用的 web 能力）⇒ bridged 域工具名恰好是
 *      宿主核心工具 + 该 pack 的 tools.json 声明（独立读盘，不复用 familyTools 的
 *      解析结果）；非 family 的 browser/file pack 声明不能重新混入。
 *   3. 关掉 web pack ⇒ 它声明的域工具名从 bridged 里消失，宿主核心工具仍在，其它
 *      名字不受影响（用一个全新 dataRoot 强制 familyTools 缓存未命中）。
 *   4. 退役的 deck.* 家族不得复活（slides skill 已删）。
 *
 * 为什么不是「被 bridgedRegistry.selfcheck.mjs 完全覆盖」：那道门只钉「三组静态
 * 宿主工具都进 bridged / 硬拒绝名不进 / 空 dataRoot 下 assert 不抛」，它不断言域
 * 工具名的来源，也不会因为宿主里多出一条硬编码域工具名而变红。所以本门留独立价值。
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

// pluginTools value-imports two IPC modules inside tool fn bodies only; stub
// them so the plain-node import path stays electron-free (same as
// bridgedRegistry.selfcheck.mjs).
const STUBS = {
  '../agent/modelAuthIpc': 'export const notifyProvidersChanged = () => {};',
  '../pluginsIpc': 'export const notifyPluginsChanged = () => {};',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { registerSkillTools } = await import('../tools/skillTools.ts')
const { registerPluginTools } = await import('../tools/pluginTools.ts')
const { registerArtifactImportTools } = await import('../tools/artifactImportTools.ts')
const { registerBrowserTools, BROWSER_TOOL_NAMES } = await import('../tools/browserTools.ts')
const { registerFileSearchTools, FILE_SEARCH_TOOL_NAMES } = await import('../tools/fileSearch.ts')
const { allBridgedRegistryNames } = await import('./bridgePolicy.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

/** Domain tool namespaces. Anything here must be host-core or a pack declaration. */
const DOMAIN_NS_RE = /^(?:mouse|key|vision|window|file|browser|web)\./

/**
 * Host-core domain tools since #117: registered by dedicated host modules, not
 * by pack declarations. They are legal in the bridged set with no packs at all.
 */
const HOST_CORE_DOMAIN_NAMES = new Set([...BROWSER_TOOL_NAMES, ...FILE_SEARCH_TOOL_NAMES])

/** Family namespace each remaining pack-declared owner may use. */
const OWNER_PACKS = [
  { slug: 'web', cap: 'web', ns: /^web\./ },
]

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// Register the production boot-path host groups so all static host names are in
// the bridged set (this gate is about declaration provenance; completeness is
// bridgedRegistry.selfcheck.mjs's job).
registerSkillTools()
registerPluginTools()
registerArtifactImportTools()
registerBrowserTools()
registerFileSearchTools()

// ── 1. No pack ⇒ only host-core domain tools, no undeclared family names ──
const emptyBridged = allBridgedRegistryNames('')
const hardcodedDomain = emptyBridged.filter(
  (n) => DOMAIN_NS_RE.test(n) && !HOST_CORE_DOMAIN_NAMES.has(n),
)
check(
  hardcodedDomain.length === 0,
  hardcodedDomain.length === 0
    ? `no pack-declared domain name is hardcoded in the host (empty dataRoot ⇒ ${emptyBridged.length} bridged names, 0 undeclared domain names)`
    : `domain tool name(s) bridged without any pack declaring them: ${hardcodedDomain
        .map((n) => `${n} (bridgePolicy.allBridgedRegistryNames)`)
        .join(', ')}`,
)
if (hardcodedDomain.length > 0) {
  console.error(
    '  why: domain tool visibility must be decided by pack declaration + enablement (or a host-core module), not a hardcoded host list — otherwise a missing/disabled pack hides behind a green gate.',
  )
  console.error(
    '  fix: declare the name in the owning pack\'s tools.json (kind "desktop", target === name, risk) or register it from a host-core tool module, and delete it from any host-side list.',
  )
}
check(
  emptyBridged.includes('skill.list') &&
    emptyBridged.includes('plugin.list') &&
    emptyBridged.includes('artifact.import'),
  'the static host groups (skill./plugin./artifact.) are bridged independently of any pack',
)
check(
  [...HOST_CORE_DOMAIN_NAMES].every((n) => emptyBridged.includes(n)),
  `the host-core browser/file tools are bridged independently of any pack (${HOST_CORE_DOMAIN_NAMES.size} names)`,
)

function seedPack(root, slug, cap, tools) {
  const dir = join(root, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify(
      {
        id: slug,
        name: slug,
        version: '1.0.0',
        api: 2,
        bricks: ['i18n', 'tools'],
        capabilities: { [cap]: true },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'tools.json'),
    JSON.stringify(
      {
        tools: tools.map((name) => ({
          name,
          description: `seed ${name}`,
          kind: 'desktop',
          target: name,
          parameters: { type: 'object', properties: {} },
          risk: 'network',
        })),
      },
      null,
      2,
    ),
  )
}

// ── 2. Synthetic active owner pack ⇒ exactly host-core + its declarations ──
// No bundled windows/web packs ship anymore; use the active `web` capability
// from familyTools.FAMILY_ORDER (platform-independent) so this proof runs on
// Linux/CI. Decoy browser/file packs declare non-existent names to prove the
// retired namespaces cannot re-enter the declaration-driven family set.
const root = mkdtempSync(join(tmpdir(), 'fatiao-static-bridge-names-'))
try {
  seedPack(root, 'web', 'web', ['web.fetch', 'web.search'])
  seedPack(root, 'browser', 'browser', ['browser.undeclaredProbe'])
  seedPack(root, 'file', 'file', ['file.undeclaredProbe'])

  // Domain names each seeded owner pack declares as a bridged desktop tool,
  // read independently of familyTools.
  const declared = new Map() // name -> slug
  const declaredByPack = new Map()
  for (const pack of OWNER_PACKS) {
    const toolsPath = join(root, 'agent', 'plugins', pack.slug, 'tools.json')
    let parsed
    try {
      parsed = JSON.parse(readFileSync(toolsPath, 'utf8'))
    } catch (err) {
      check(false, `readable tools.json for pack '${pack.slug}' (${err && err.message})`)
      continue
    }
    const names = []
    for (const tool of parsed?.tools ?? []) {
      if (!tool || typeof tool.name !== 'string') continue
      if (tool.kind !== 'desktop' || tool.target !== tool.name) continue
      if (!pack.ns.test(tool.name)) continue
      names.push(tool.name)
      if (!declared.has(tool.name)) declared.set(tool.name, pack.slug)
    }
    declaredByPack.set(pack.slug, names)
    check(
      names.length > 0,
      `synthetic owner pack '${pack.slug}' declares at least one domain tool in its own namespace (${names.length})`,
    )
  }

  const bridged = allBridgedRegistryNames(root)
  const bridgedDomain = bridged.filter((n) => DOMAIN_NS_RE.test(n))

  const undeclared = bridgedDomain.filter(
    (n) => !HOST_CORE_DOMAIN_NAMES.has(n) && !declared.has(n),
  )
  check(
    undeclared.length === 0,
    undeclared.length === 0
      ? `every non-host-core bridged domain name is declared by its owner pack (${bridgedDomain.length} names cross-checked against tools.json)`
      : `bridged domain name(s) with no pack declaration: ${undeclared.join(', ')}`,
  )
  if (undeclared.length > 0) {
    console.error(
      '  why: a bridged domain tool that no enabled pack declares bypasses the declarative path (capability + owner enablement) entirely.',
    )
  }

  const expectedDomain = new Set([...HOST_CORE_DOMAIN_NAMES, ...declared.keys()])
  const missingFromBridge = [...expectedDomain].filter((n) => !bridgedDomain.includes(n))
  check(
    missingFromBridge.length === 0,
    missingFromBridge.length === 0
      ? `every enabled pack declaration reaches the bridge (${expectedDomain.size} expected, ${bridgedDomain.length} bridged)`
      : `declared domain tool(s) missing from the bridged set: ${missingFromBridge.join(', ')}`,
  )
  check(
    bridgedDomain.length === expectedDomain.size,
    `the bridged domain set is exactly host-core + enabled pack declarations (${bridgedDomain.length} === ${expectedDomain.size})`,
  )
  check(
    !bridgedDomain.includes('browser.undeclaredProbe') && !bridgedDomain.includes('file.undeclaredProbe'),
    'retired browser/file pack declarations cannot enter the family set (#117 host-core)',
  )
  check(
    bridgedDomain.every((n) => !n.startsWith('deck.')),
    'no retired deck.* tool is bridged (slides skill removed)',
  )

  // ── 3. Declaration + enablement is the only lever for family tools ──
  // Disable the web owner pack on a FRESH root (familyTools caches per dataRoot,
  // and bridgePolicy exposes no cache-drop hook) → its declared names leave the
  // bridged set while host-core tools and the static groups survive.
  const victim = OWNER_PACKS[0]
  const victimNames = declaredByPack.get(victim.slug) ?? []
  const rootDisabled = mkdtempSync(join(tmpdir(), 'fatiao-static-bridge-names-off-'))
  try {
    seedPack(rootDisabled, 'web', 'web', ['web.fetch', 'web.search'])
    seedPack(rootDisabled, 'browser', 'browser', ['browser.undeclaredProbe'])
    seedPack(rootDisabled, 'file', 'file', ['file.undeclaredProbe'])
    setPluginDisabledKey(rootDisabled, victim.slug, true)
    const bridgedOff = allBridgedRegistryNames(rootDisabled)
    const offDomain = bridgedOff.filter((n) => DOMAIN_NS_RE.test(n))
    const stillThere = victimNames.filter((n) => offDomain.includes(n))
    check(
      victimNames.length > 0 && stillThere.length === 0,
      `disabling pack '${victim.slug}' removes all ${victimNames.length} of its declared domain tools from the bridge`,
    )
    const survivors = [...HOST_CORE_DOMAIN_NAMES]
    check(
      survivors.every((n) => offDomain.includes(n)),
      `disabling pack '${victim.slug}' leaves the host-core tools bridged (${survivors.length} survivor names)`,
    )
    check(
      bridgedOff.includes('skill.list') && bridgedOff.includes('plugin.list') && bridgedOff.includes('artifact.import'),
      `disabling pack '${victim.slug}' leaves the static host groups bridged`,
    )
    check(
      offDomain.every((n) => HOST_CORE_DOMAIN_NAMES.has(n)),
      `disabling pack '${victim.slug}' leaves no undeclared family names bridged`,
    )
  } finally {
    rmSync(rootDisabled, { recursive: true, force: true })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

// ── summary ──
if (failed > 0) {
  console.error(`\n${failed} FAILED`)
  process.exit(1)
}
console.log('\nALL PASS')
