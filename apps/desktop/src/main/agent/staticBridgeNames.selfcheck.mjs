#!/usr/bin/env node
/**
 * staticBridgeNames selfcheck — run:
 *   node apps/desktop/src/main/agent/staticBridgeNames.selfcheck.mjs
 *
 * 历史（用户决定，2026-10-24）：本门原本校验「**静态**桥名单（STAGE1/2/3）的命名
 * 空间只能是 skill./plugin./artifact.」。静态名单整体删除后，那条断言的对象不存在
 * 了，但**它守的实质**还在：域工具（mouse./key./vision./window./file./browser./
 * web.）的可见性只能来自 owner pack 的 tools.json 声明 + 启用状态，**不能**由宿主
 * 硬编码。本门改成直接钉这个实质，用 bundled 真 pack 而不是合成夹具：
 *
 *   1. 无 dataRoot（无任何 pack）⇒ bridged 集合里**一个域工具名都没有**。
 *      宿主里只要还残留一条硬编码的域工具名，这条立刻红 —— 这是原「命名空间白名单」
 *      断言的反向版本。
 *   2. 把 bundled 的四个 owner pack 原样拷进干净 dataRoot ⇒ bridged 里的域工具名
 *      **逐个**都能在对应 pack 的 tools.json 里找到（独立读盘，不复用 familyTools
 *      的解析结果），且一个不多一个不少。
 *   3. 关掉一个 pack ⇒ 它声明的域工具名从 bridged 里消失，其它 family 不受影响。
 *   4. 退役的 deck.* 家族不得复活（slides skill 已删）。
 *
 * 为什么不是「被 bridgedRegistry.selfcheck.mjs 完全覆盖」：那道门只钉
 * 「四组静态宿主工具都进 bridged / 硬拒绝名不进 / 空 dataRoot 下 assert 不抛」，
 * 它不断言域工具名的来源，也不会因为宿主里多出一条硬编码域工具名而变红（那条硬编码
 * 名若没注册，只会撞上 assert；注册了则该门是绿的）。所以本门留独立价值。
 */
import { registerHooks } from 'node:module'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
const { allBridgedRegistryNames } = await import('./bridgePolicy.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

// Repo root: file lives at apps/desktop/src/main/agent/ → up 5 levels.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..')
const bundledPacksDir = join(repoRoot, 'apps', 'desktop', 'resources', 'plugins')

/** Domain tool namespaces. Anything here must come from a pack declaration. */
const DOMAIN_NS_RE = /^(?:mouse|key|vision|window|file|browser|web)\./

/**
 * The four owner packs, and the domain namespace each one is allowed to
 * declare (mirrors familyTools.FAMILY_NAMESPACE) plus the family capability its
 * plugin.json must declare.
 */
const OWNER_PACKS = [
  { slug: 'windows', cap: 'windowsOps', ns: /^(?:mouse|key|vision|window)\./ },
  { slug: 'file', cap: 'file', ns: /^file\./ },
  { slug: 'browser', cap: 'browser', ns: /^browser\./ },
  { slug: 'web', cap: 'web', ns: /^web\./ },
].filter((p) => existsSync(join(bundledPacksDir, p.slug)))

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// Register the static host groups so the four boot-path groups are present in
// the bridged set (this gate is about the DECLARED half; the static half is
// bridgedRegistry.selfcheck.mjs's job).
registerSkillTools()
registerPluginTools()
registerArtifactImportTools()

// ── 1. No pack ⇒ no domain tool name, at all ──
// The host carries no hardcoded domain name: with an empty dataRoot the bridged
// set is exactly the registered static host groups, and none of them is
// domain-namespaced.
const emptyBridged = allBridgedRegistryNames('')
const hardcodedDomain = emptyBridged.filter((n) => DOMAIN_NS_RE.test(n))
check(
  hardcodedDomain.length === 0,
  hardcodedDomain.length === 0
    ? `no domain tool name is hardcoded in the host (empty dataRoot ⇒ ${emptyBridged.length} static host names, 0 domain names)`
    : `domain tool name(s) bridged without any pack declaring them: ${hardcodedDomain
        .map((n) => `${n} (bridgePolicy.allBridgedRegistryNames)`)
        .join(', ')}`,
)
if (hardcodedDomain.length > 0) {
  console.error(
    '  why: domain tool visibility must be decided by pack declaration + enablement, not a hardcoded host list — otherwise a missing/disabled pack hides behind a green gate.',
  )
  console.error(
    '  fix: declare the name in the owning pack\'s tools.json (kind "desktop", target === name, risk) and delete it from any host-side list.',
  )
}
check(
  emptyBridged.includes('skill.list') && emptyBridged.includes('plugin.list') && emptyBridged.includes('artifact.import'),
  'the static host groups (skill./plugin./artifact.) are bridged independently of any pack',
)

// ── 2. Bundled owner packs ⇒ exactly their declarations ──
// A clean dataRoot seeded with the real bundled packs (not fixtures). Every
// domain name the bridge hands the agent must be findable in that pack's
// tools.json, read here independently of familyTools.
const root = mkdtempSync(join(tmpdir(), 'fatiao-static-bridge-names-'))
try {
  for (const pack of OWNER_PACKS) {
    const src = join(bundledPacksDir, pack.slug)
    if (!existsSync(src)) {
      check(false, `bundled seed pack '${pack.slug}' exists at resources/plugins/${pack.slug}`)
      continue
    }
    cpSync(src, join(root, 'agent', 'plugins', pack.slug), { recursive: true })
  }

  // Domain names each seeded pack declares as a bridged desktop tool.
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
    check(names.length > 0, `bundled pack '${pack.slug}' declares at least one domain tool in its own namespace (${names.length})`)
  }

  // Windows-only family: this family registers on Windows ONLY (koffi Win32).
  const winHost = process.platform === 'win32'
  const bridged = allBridgedRegistryNames(root)
  const bridgedDomain = bridged.filter((n) => DOMAIN_NS_RE.test(n))

  const undeclared = bridgedDomain.filter((n) => !declared.has(n))
  check(
    undeclared.length === 0,
    undeclared.length === 0
      ? `every bridged domain name is declared by its owner pack (${bridgedDomain.length} names cross-checked against tools.json)`
      : `bridged domain name(s) with no pack declaration: ${undeclared.join(', ')}`,
  )
  if (undeclared.length > 0) {
    console.error(
      '  why: a bridged domain tool that no enabled pack declares bypasses the declarative path (capability + owner enablement) entirely.',
    )
  }

  const expectedDomain = new Set(
    [...declared.keys()].filter((n) => winHost || !/^(?:mouse|key|vision|window)\./.test(n)),
  )
  const missingFromBridge = [...expectedDomain].filter((n) => !bridgedDomain.includes(n))
  check(
    missingFromBridge.length === 0,
    missingFromBridge.length === 0
      ? `every enabled pack declaration reaches the bridge (${expectedDomain.size} expected, ${bridgedDomain.length} bridged)`
      : `declared domain tool(s) missing from the bridged set: ${missingFromBridge.join(', ')}`,
  )
  check(
    bridgedDomain.length === expectedDomain.size,
    `the bridged domain set is exactly the enabled packs' declarations (${bridgedDomain.length} === ${expectedDomain.size})`,
  )
  check(
    bridgedDomain.every((n) => !n.startsWith('deck.')),
    'no retired deck.* tool is bridged (slides skill removed)',
  )

  // ── 3. Declaration + enablement is the only lever ──
  // Disable one pack → exactly its declared names leave the bridged set. The
  // `file` family is used because it is platform-independent (windowsOps is
  // Windows-only, so its absence would not prove anything on CI).
  const victim = OWNER_PACKS.find((p) => p.slug === 'file')
  const victimNames = declaredByPack.get(victim.slug) ?? []
  // familyTools caches per dataRoot, and bridgePolicy exposes no cache-drop
  // hook, so the disabled key must land on a FRESH root (same seed) to force a
  // cache miss — mutating disabled.json on the already-read root would be
  // invisible here.
  const rootDisabled = mkdtempSync(join(tmpdir(), 'fatiao-static-bridge-names-off-'))
  try {
    for (const pack of OWNER_PACKS) {
      cpSync(join(bundledPacksDir, pack.slug), join(rootDisabled, 'agent', 'plugins', pack.slug), {
        recursive: true,
      })
    }
    setPluginDisabledKey(rootDisabled, victim.slug, true)
    const bridgedOff = allBridgedRegistryNames(rootDisabled).filter((n) => DOMAIN_NS_RE.test(n))
    const stillThere = victimNames.filter((n) => bridgedOff.includes(n))
    check(
      victimNames.length > 0 && stillThere.length === 0,
      `disabling pack '${victim.slug}' removes all ${victimNames.length} of its declared domain tools from the bridge`,
    )
    const survivors = [...expectedDomain].filter((n) => !victimNames.includes(n))
    check(
      survivors.every((n) => bridgedOff.includes(n)),
      `disabling pack '${victim.slug}' leaves the other families bridged (${survivors.length} survivor names)`,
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
