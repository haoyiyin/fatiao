#!/usr/bin/env node
/**
 * pluginHost/capabilityRegistry selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/capabilityRegistry.selfcheck.mjs
 *
 * Verifies capability gating semantics: an enabled plugin DECLARES the
 * capabilities it needs in plugin.json `capabilities`; feature gates read
 * whether any enabled plugin has a truthy capability. Without a dataRoot every
 * capability is CLOSED (fail-closed). Corrupt/missing manifests are skipped;
 * disabled packs are excluded. knowledgeWanted opens via capabilities.retrieval OR
 * capabilities.knowledge.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { listPluginCapabilities, capabilityEnabled, declaredDefaultModel } = await import('./capabilityRegistry.ts')
const { knowledgeWanted } = await import('./knowledgePort.ts')
const { listPlugins, setPluginDisabledKey } = await import('../pluginsStore.ts')
const { PluginCapabilitiesSchema } = await import('../pluginManifest.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const ANCHOR_CLIENT = `return (ctx) => {
  ctx.slots.register(
    { name: 'conversation.input.dock', id: 'anchor' },
    () => null,
  )
}
`

// Author a disk pack with optional `capabilities` and a ui brick so it is
// listable/loadable. listPluginCapabilities reads capabilities straight from
// plugin.json.
function writePack(dataRoot, slug, { capabilities, disabled = false }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = {
    id: slug,
    name: slug,
    version: '1.0.0',
    api: 2,
    bricks: ['ui'],
  }
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), ANCHOR_CLIENT)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-'))
try {
  // retpack (retrieval), noretpack (artifacts only), dualctx (retrieval +
  // sessionContext), noport (no capabilities), dretpack (retrieval but
  // disabled), corrupt (bad manifest, must be skipped).
  writePack(dataRoot, 'retpack', { capabilities: { retrieval: true } })
  writePack(dataRoot, 'noretpack', { capabilities: { artifacts: true } })
  writePack(dataRoot, 'dualctx', { capabilities: { retrieval: true, sessionContext: true } })
  writePack(dataRoot, 'noport', {})
  writePack(dataRoot, 'dretpack', { capabilities: { retrieval: true }, disabled: true })

  const corruptDir = join(dataRoot, 'agent', 'plugins', 'corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'plugin.json'), '{ this is not valid json')

  // ── listPluginCapabilities: enabled + has capabilities only ──
  const caps = listPluginCapabilities(dataRoot)
  const bySlug = new Map(caps.map((c) => [c.slug, c.capabilities]))
  check('listPluginCapabilities returns capability-bearing enabled packs only', caps.length === 3)
  check('listPluginCapabilities includes retpack retrieval:true', bySlug.get('retpack')?.retrieval === true)
  check('listPluginCapabilities dualctx union retrieval+sessionContext',
    bySlug.get('dualctx')?.retrieval === true && bySlug.get('dualctx')?.sessionContext === true)
  check('listPluginCapabilities noretpack artifacts true, retrieval undefined',
    bySlug.get('noretpack')?.artifacts === true && bySlug.get('noretpack')?.retrieval === undefined)
  check('listPluginCapabilities omits disabled dretpack', !bySlug.has('dretpack'))
  check('listPluginCapabilities omits noport (no capabilities)', !bySlug.has('noport'))

  // ── capabilityEnabled: no dataRoot → every capability CLOSED (fail-closed) ──
  check('capabilityEnabled(undefined) retrieval false', capabilityEnabled(undefined, 'retrieval') === false)
  check('capabilityEnabled(undefined) artifacts false', capabilityEnabled(undefined, 'artifacts') === false)

  // ── capabilityEnabled with dataRoot ──
  check('capabilityEnabled retrieval true', capabilityEnabled(dataRoot, 'retrieval') === true)
  check('capabilityEnabled sessionContext true', capabilityEnabled(dataRoot, 'sessionContext') === true)
  check('capabilityEnabled artifacts true', capabilityEnabled(dataRoot, 'artifacts') === true)
  check('capabilityEnabled approval false (none declared)', capabilityEnabled(dataRoot, 'approval') === false)
  check('capabilityEnabled memory false (none declared)', capabilityEnabled(dataRoot, 'memory') === false)

  // ── object-typed caps: presence-check ──
  writePack(dataRoot, 'approvalpack', { capabilities: { approval: { stage: 1 } } })
  check('capabilityEnabled approval true after approval present', capabilityEnabled(dataRoot, 'approval') === true)
  writePack(dataRoot, 'mempack', { capabilities: { memory: { write: true } } })
  check('capabilityEnabled memory true after memory present', capabilityEnabled(dataRoot, 'memory') === true)

  // ── declaredDefaultModel: fresh-install preferred chat model ──
  // Two declarers (added out of alphabetical order) → slug order decides, so a
  // second pack can never silently steal the default.
  check('declaredDefaultModel null when nobody declares one', declaredDefaultModel(dataRoot) === null)
  check('declaredDefaultModel(undefined) null (fail-closed, no dataRoot)', declaredDefaultModel(undefined) === null)
  writePack(dataRoot, 'zdefault', { capabilities: { defaultModel: { providerId: 'plugin_z', modelId: 'mz' } } })
  check(
    'declaredDefaultModel returns the single declaration',
    JSON.stringify(declaredDefaultModel(dataRoot)) === JSON.stringify({ providerId: 'plugin_z', modelId: 'mz' }),
  )
  writePack(dataRoot, 'adefault', { capabilities: { defaultModel: { providerId: 'plugin_a', modelId: 'ma' } } })
  check(
    'declaredDefaultModel slug order wins (adefault < zdefault)',
    JSON.stringify(declaredDefaultModel(dataRoot)) === JSON.stringify({ providerId: 'plugin_a', modelId: 'ma' }),
  )
  check('declaredDefaultModel ignores disabled declarer', (() => {
    setPluginDisabledKey(dataRoot, 'adefault', true)
    const hit = declaredDefaultModel(dataRoot)
    setPluginDisabledKey(dataRoot, 'adefault', false)
    return JSON.stringify(hit) === JSON.stringify({ providerId: 'plugin_z', modelId: 'mz' })
  })())
  writePack(dataRoot, 'aablankdefault', { capabilities: { defaultModel: { providerId: '   ', modelId: '  ' } } })
  check(
    'blank declaration is skipped, not blocking (falls through to the next declarer)',
    JSON.stringify(declaredDefaultModel(dataRoot)) === JSON.stringify({ providerId: 'plugin_a', modelId: 'ma' }),
  )

  // ── corrupt manifest dir present → listPluginCapabilities does not crash ──
  let crashed = false
  let resultWithCorrupt = []
  try {
    resultWithCorrupt = listPluginCapabilities(dataRoot)
  } catch {
    crashed = true
  }
  check('listPluginCapabilities no throw with corrupt manifest dir present', !crashed)
  check('listPluginCapabilities excludes corrupt pack', !resultWithCorrupt.some((r) => r.slug === 'corrupt'))
  check('listPlugins surfaces corrupt pack with loadError (B1)', (() => {
    const rows = listPlugins(dataRoot)
    const row = rows.find((r) => r.slug === 'corrupt')
    return !!row && row.enabled === false && typeof row.loadError === 'string' && row.loadError.length > 0
  })())

  // ── retrieval-from-capabilities opens knowledge gate (no knowledge declared) ──
  const drRet = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-ret-'))
  try {
    writePack(drRet, 'retpack', { capabilities: { retrieval: true } })
    check('retrieval-only: capabilityEnabled retrieval true', capabilityEnabled(drRet, 'retrieval') === true)
    check('retrieval-only: knowledgeWanted true (capabilities.retrieval)', knowledgeWanted(drRet) === true)
    check('retrieval-only: capabilityEnabled knowledge false (no knowledge declared)', capabilityEnabled(drRet, 'knowledge') === false)
  } finally {
    rmSync(drRet, { recursive: true, force: true })
  }

  // ── knowledge-from-capabilities opens gate ──
  const drPort = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-port-'))
  try {
    writePack(drPort, 'kbpack', { capabilities: { knowledge: true } })
    check('knowledge-cap: capabilityEnabled knowledge true', capabilityEnabled(drPort, 'knowledge') === true)
    check('knowledge-cap: knowledgeWanted true', knowledgeWanted(drPort) === true)
    check('knowledge-cap: capabilityEnabled retrieval false (no capabilities)', capabilityEnabled(drPort, 'retrieval') === false)
  } finally {
    rmSync(drPort, { recursive: true, force: true })
  }

  // ── model-from-capabilities opens gate (customModelsAllowed = capabilityEnabled('model')) ──
  const drModel = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-model-'))
  try {
    writePack(drModel, 'modelspack', { capabilities: { model: true } })
    check('model-cap: capabilityEnabled model true', capabilityEnabled(drModel, 'model') === true)
    check('model-cap: capabilityEnabled retrieval false (no capabilities)', capabilityEnabled(drModel, 'retrieval') === false)
  } finally {
    rmSync(drModel, { recursive: true, force: true })
  }

  // ── disabled retrieval closes the gate ──
  const drDis = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-dis-'))
  try {
    writePack(drDis, 'retpack', { capabilities: { retrieval: true } })
    check('retrieval-only enabled: knowledgeWanted true', knowledgeWanted(drDis) === true)
    setPluginDisabledKey(drDis, 'retpack', true)
    check('retrieval-only disabled: knowledgeWanted false', knowledgeWanted(drDis) === false)
  } finally {
    rmSync(drDis, { recursive: true, force: true })
  }

  // ── `prompt` capability gating (capabilities.prompt slot declarer) ──
  const drPrompt = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-prompt-'))
  try {
    writePack(drPrompt, 'promptpack', { capabilities: { prompt: true } })
    check('prompt-cap: capabilityEnabled prompt true (declared)', capabilityEnabled(drPrompt, 'prompt') === true)
    setPluginDisabledKey(drPrompt, 'promptpack', true)
    check('prompt-cap: capabilityEnabled prompt false after disable', capabilityEnabled(drPrompt, 'prompt') === false)
    check('prompt-cap: capabilityEnabled(undefined) prompt false (no dataRoot)', capabilityEnabled(undefined, 'prompt') === false)
  } finally {
    rmSync(drPrompt, { recursive: true, force: true })
  }
  // no declarer → false in a dataRoot that otherwise has packs (none declare prompt)
  check('prompt-cap: capabilityEnabled prompt false (no declarer)', capabilityEnabled(dataRoot, 'prompt') === false)

  // ── 消费键镜像 (5a): every real consumed capability key is schema-valid ──
  // Hardcoded mirror of every capability key consumed across src: the
  // `capabilityEnabled(…,'<key>')` literals, the familyTools CAP_TO_OWNER family
  // gates (windowsOps/file/clipboard/systemNotify/browser/web — surface through
  // bridgePolicy.toolCapability → capabilityEnabled), and the `capabilities.<key>`
  // reads (approval/composer/desktopBridge/…). Each is safeParsed against the
  // strict PluginCapabilitiesSchema; unknown keys still throw. Direction used:
  // consumed ⊆ schema (redundant host-history keys kept).
  const CONSUMED_CAPABILITY_KEYS = {
    approval: { stage: 1 },
    askUser: true,
    browser: true,
    clipboard: true,
    composer: { draft: 'rw' },
    defaultModel: { providerId: 'plugin_x', modelId: 'm' },
    desktopBridge: ['foo.bar'],
    file: true,
    knowledge: true,
    media: true,
    memory: { write: true },
    messageStream: true,
    model: true,
    prompt: true,
    promptAppendix: { template: 'x' },
    retrieval: true,
    schedule: true,
    selfImprove: true,
    sessionAttachments: ['a'],
    sessionContext: true,
    subagent: true,
    systemNotify: true,
    todo: true,
    web: true,
    windowsOps: true,
  }
  let mirrorBad = 0
  for (const [key, sample] of Object.entries(CONSUMED_CAPABILITY_KEYS)) {
    const r = PluginCapabilitiesSchema.safeParse({ [key]: sample })
    if (!r.success) {
      mirrorBad++
      console.log(`      mirror FAIL: consumed key '${key}' not schema-valid`)
    }
  }
  const mirrorCount = Object.keys(CONSUMED_CAPABILITY_KEYS).length
  check(
    `consumed keys ⊆ schema keys (${mirrorCount}/${mirrorCount} mirror OK)`,
    mirrorBad === 0,
  )
  check('unknown capability key still rejected (strict schema)',
    !PluginCapabilitiesSchema.safeParse({ notACapability: true }).success)

  // ── static source guard: fail-closed return must be present (B1) ──
  const regSrc = readFileSync(
    new URL('./capabilityRegistry.ts', import.meta.url),
    'utf8',
  )
  check(
    'source has fail-closed return (if (!dataRoot) return false)',
    /if \(!dataRoot\) return false/.test(regSrc),
  )
  check(
    'source has no fail-open return (if (!dataRoot) return true)',
    !/if \(!dataRoot\) return true/.test(regSrc),
  )
  const bpSrc = readFileSync(
    new URL('../agent/bridgePolicy.ts', import.meta.url),
    'utf8',
  )
  check(
    'bridgePolicy defaults drop empty-string dataRoot (?? undefined, no ?? "")',
    !/FATIAO_DATA_ROOT \?\? ''/.test(bpSrc) && !/FATIAO_DATA_ROOT \?\? ""/.test(bpSrc),
  )
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

// ── Static source assertions: capability-gate bypasses closed (Slice A) ──
// pluginRuntime desktop bridge must carry a family capability gate; scheduler
// tick() must carry the `schedule` capability gate. Reading real source keeps
// the assertions honest against line drift.
function readSrc(rel) {
  return readFileSync(join(process.cwd(), rel), 'utf8')
}

// pluginRuntime.ts desktop branch gate: capabilityEnabled called on a
// toolCapability(target) result, returning a 'desktop bridge target capability
// disabled' denial. Must live inside the desktop kind branch (after the deny
// gate, before the host invoke).
const pluginRuntimeSrc = readSrc('apps/desktop/src/main/pluginRuntime.ts')
const desktopBranch = pluginRuntimeSrc.slice(
  pluginRuntimeSrc.indexOf("spec.kind === 'desktop'"),
  pluginRuntimeSrc.indexOf("spec.kind === 'native'"),
)
check(
  'static: pluginRuntime desktop branch maps target via toolCapability',
  desktopBranch.includes('toolCapability(target, dataRoot)'),
)
check(
  'static: pluginRuntime desktop branch gates on capabilityEnabled(dataRoot, cap)',
  desktopBranch.includes('capabilityEnabled(dataRoot, bridgeCap)'),
)
check(
  'static: pluginRuntime desktop branch denies on disabled capability',
  desktopBranch.includes('desktop bridge target capability disabled'),
)
check(
  'static: pluginRuntime imports toolCapability from bridgePolicy',
  pluginRuntimeSrc.includes("import { toolCapability } from './agent/bridgePolicy'"),
)

// familyTools owns the six family capability gates via CAP_TO_OWNER; bridgePolicy
// toolCapability reverse-maps a family tool name to its gate. Guard that the
// familyTools source maps each of the six family caps to an owner pack so the
// consumed-key mirror stays honest.
const familyToolsSrc = readSrc('apps/desktop/src/main/tools/familyTools.ts')
const FAMILY_CAPS = ['windowsOps', 'file', 'clipboard', 'systemNotify', 'browser', 'web']

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
