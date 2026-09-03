#!/usr/bin/env node
/**
 * pluginManifest selfcheck — run:
 *   node apps/desktop/src/main/pluginManifest.selfcheck.mjs
 *
 * Imports the REAL pluginManifest.ts via Node typeless ESM with a resolve
 * hook mapping extensionless relative specifiers to `.ts` (same mechanism as
 * pluginSeats.selfcheck.mjs). Resolve `@fatiao/shared` to the real source file
 * via pathToFileURL. zod is loaded for real from the worktree node_modules
 * junction — NO stubbing.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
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

const {
  parsePluginManifest,
  readPluginManifestFile,
  userPackHasBrick,
  declaredBricksPresent,
  isFactoryPluginId,
  slugCollides,
  readUserPluginRow,
  LOCALE_CODE,
} = await import('./pluginManifest.ts')

const { readPluginLocales, collectEnabledPluginLocales } = await import('./pluginLocales.ts')

const { PLUGIN_ERR } = await import('./pluginHost/pluginErrors.ts')

// provider.json reader (manifest-independent: reads the brick file directly).
const { readPluginProvider } = await import('./pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── Fixture helpers ──

function makeDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'pluginManifest-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

// 1. valid user slug + api 2 + provider brick on disk → parse ok
{
  const manifest = {
    id: 'weather',
    name: 'Weather',
    version: '1.2.0',
    api: 2,
    bricks: ['provider'],
  }
  let ok = false
  try {
    const parsed = parsePluginManifest(manifest)
    ok = parsed.id === 'weather' && parsed.api === 2
  } catch {
    ok = false
  }
  check('valid user manifest parses', ok)

  const dir = makeDir({
    'plugin.json': JSON.stringify(manifest),
    'provider.json': '{}',
  })
  const read = readPluginManifestFile(dir)
  check('readPluginManifestFile reads valid', read !== null && read.id === 'weather')
  const row = readUserPluginRow(dir, 'weather')
  check('readUserPluginRow yields manifest for valid user pack', row !== null)
  rmSync(dir, { recursive: true, force: true })
}

// 2. PLUGIN.md-only dir → readPluginManifestFile null; readUserPluginRow null
{
  const dir = makeDir({ 'PLUGIN.md': '---\nname: Old\n---\n# Old\n' })
  const read = readPluginManifestFile(dir)
  check('PLUGIN.md-only dir → readPluginManifestFile null', read === null)
  const row = readUserPluginRow(dir, 'old')
  check('PLUGIN.md-only dir → readUserPluginRow null', row === null)
  rmSync(dir, { recursive: true, force: true })
}

// 3. extra unknown key → throw (strict)
{
  let threw = false
  try {
    parsePluginManifest({ id: 'x', name: 'X', version: '0.0.1', api: 2, bogus: 1 })
  } catch {
    threw = true
  }
  check('extra unknown key → parse throws (strict)', threw)
}

// 4. api:1 → throw
{
  let threw = false
  try {
    parsePluginManifest({ id: 'x', name: 'X', version: '0.0.1', api: 1 })
  } catch {
    threw = true
  }
  check('api:1 → parse throws', threw)
}

// 5. factory id `fatiao.models` parses; disk row null if folder slug
//    is fatiao-models without matching id, and reserved → null.
{
  let parsed = false
  try {
    parsePluginManifest({ id: 'fatiao.models', name: 'Models', version: '1.0.0', api: 2 })
    parsed = true
  } catch {
    parsed = false
  }
  check('factory id fatiao.models parses', parsed)

  const dir = makeDir({ 'plugin.json': JSON.stringify({ id: 'fatiao.models', name: 'Models', version: '1.0.0', api: 2, provider: '{}' }) })
  // folder slug is fatiao-models, manifest id is fatiao.models → mismatch
  const mismatch = readUserPluginRow(dir, 'fatiao-models')
  check('disk id/slug mismatch (factory id, user slug) → null', mismatch === null)
  // hyphenated factory folder slug without allowFactory → null (factory dotted
  // id cannot load as a user pack; collision protection now lives in
  // slugCollides, asserted below)
  const noFactory = readUserPluginRow(dir, 'fatiao-models')
  check('factory hyphenated slug w/o allowFactory → null', noFactory === null)
  rmSync(dir, { recursive: true, force: true })

  check('isFactoryPluginId fatiao.models', isFactoryPluginId('fatiao.models'))
  check('isFactoryPluginId fatiao.workspace false', !isFactoryPluginId('fatiao.workspace'))
  check('isFactoryPluginId weather false', !isFactoryPluginId('weather'))

  // ── slug collision: only active installed dirs collide. Bundled seed
  //    slugs and tombstoned slugs are CLAIMABLE (ordinary assets). ──
  const collisionRoot = mkdtempSync(join(tmpdir(), 'pluginManifest-collide-'))
  try {
    const agent = join(collisionRoot, 'agent', 'plugins')
    mkdirSync(agent, { recursive: true })
    // tombstoned slug is claimable (no longer a collision)
    writeFileSync(join(agent, 'uninstalled.json'), JSON.stringify(['tomb-workspace'], null, 2))
    check('collision: tombstoned slug is claimable (not a collision)', slugCollides(collisionRoot, 'tomb-workspace') === false)
    // bundled seed slug is claimable (no active dir)
    check('collision: bundled seed slug is claimable (no active dir)', slugCollides(collisionRoot, 'locale-ja') === false)
    // ordinary free slug passes
    check('collision: ordinary free slug passes', slugCollides(collisionRoot, 'weather') === false)
    // active installed slug collides
    mkdirSync(join(agent, 'mypack'), { recursive: true })
    check('collision: active installed slug rejected', slugCollides(collisionRoot, 'mypack') === true)
    // tombstoned slug WITH active dir still collides via active
    mkdirSync(join(agent, 'tomb-workspace'), { recursive: true })
    check('collision: tombstoned slug with active dir still collides (active)', slugCollides(collisionRoot, 'tomb-workspace') === true)
  } finally {
    rmSync(collisionRoot, { recursive: true, force: true })
  }
}

// 6. empty pack (plugin.json but no bricks) → row null
{
  const manifest = { id: 'empty', name: 'Empty', version: '0.0.1', api: 2 }
  const dir = makeDir({ 'plugin.json': JSON.stringify(manifest) })
  const row = readUserPluginRow(dir, 'empty')
  check('empty pack (no bricks) → row null', row === null)
  rmSync(dir, { recursive: true, force: true })
}

// 7. legacy `ports` key is dropped from the schema → strict parse rejects it.
//    disk SAFE_SLUG pack with a stray ports key and no brick files → null.
{
  let parsed = false
  try {
    parsePluginManifest({ id: 'mypack', name: 'My', version: '0.0.1', api: 2, ports: ['model'] })
    parsed = true
  } catch {
    parsed = false
  }
  check('manifest carrying dropped `ports` key fails strict parse', !parsed)

  const dir = makeDir({ 'plugin.json': JSON.stringify({ id: 'mypack', name: 'My', version: '0.0.1', api: 2, ports: ['model'] }) })
  const row = readUserPluginRow(dir, 'mypack')
  check('SAFE_SLUG pack with stray ports key and no brick files → null', row === null)
  rmSync(dir, { recursive: true, force: true })
}

// 12. provider brick equivalence (freeai migration target — Slice 5.2)
// Proves provider loading is independent of manifest content beyond the brick
// declaration: a manifest declaring bricks:['provider'] is loadable iff
// provider.json is on disk, and readPluginProvider reads it straight off disk.
{
  const freeaiProvider = {
    baseUrl: 'https://opencode.ai/zen/v1',
    models: [
      'hy3-free',
      'deepseek-v4-flash-free',
      'big-pickle',
      'x-preview-f-free',
      'muse-spark-1.2-contributor-free',
      'mimo-v2.5-free',
      'nemotron-3-ultra-free',
      'nemotron-3.5-lightning-free',
      'laguna-s-2.1-free',
    ].map((id) => ({ id, name: 'FreeAI / 免费 AI' })),
    modelConfigKey: 'model',
    headers: { Authorization: 'Bearer public' },
  }
  const manifest = parsePluginManifest({
    id: 'freeai',
    name: 'FreeAI / 免费 AI',
    version: '1.0.7',
    api: 2,
    bricks: ['provider'],
  })
  const withProvider = makeDir({
    'plugin.json': JSON.stringify(manifest),
    'provider.json': JSON.stringify(freeaiProvider),
  })
  check('declaredBricksPresent true when provider.json on disk', declaredBricksPresent(withProvider, manifest) === true)
  const withoutProvider = makeDir({ 'plugin.json': JSON.stringify(manifest) })
  check('declaredBricksPresent false when provider.json missing', declaredBricksPresent(withoutProvider, manifest) === false)
  const parsed = readPluginProvider(withProvider)
  check('readPluginProvider roundtrip returns 9 models for freeai fixture', parsed !== null && parsed.models.length === 9)
  rmSync(withProvider, { recursive: true, force: true })
  rmSync(withoutProvider, { recursive: true, force: true })
}

// 13. tools+ui brick equivalence (three-tone-chime migration target — Slice 5.3)
// A manifest declaring bricks:['tools','ui'] is loadable iff BOTH tools.json and
// ui/client.js are on disk; declaredBricksPresent passes with both present and
// fails when one is missing (the chime pack has no provider).
{
  const manifest = parsePluginManifest({
    id: 'three-tone-chime',
    name: '三连音提示音 Three-Tone Chime',
    version: '2.0.0',
    api: 2,
    bricks: ['tools', 'ui'],
  })
  const withBoth = makeDir({
    'plugin.json': JSON.stringify(manifest),
    'tools.json': JSON.stringify({ tools: [{ name: 'play-now', description: 'Play now', kind: 'text', template: 'chime:play' }] }),
    'ui/client.js': 'return { inject: ["slots"], apply() {} }\n',
  })
  check('declaredBricksPresent true when tools.json + ui/client.js on disk', declaredBricksPresent(withBoth, manifest) === true)
  const noUi = makeDir({
    'plugin.json': JSON.stringify(manifest),
    'tools.json': JSON.stringify({ tools: [{ name: 'play-now', description: 'Play now', kind: 'text', template: 'chime:play' }] }),
  })
  check('declaredBricksPresent false when ui/client.js missing', declaredBricksPresent(noUi, manifest) === false)
  const noTools = makeDir({
    'plugin.json': JSON.stringify(manifest),
    'ui/client.js': 'return { inject: ["slots"], apply() {} }\n',
  })
  check('declaredBricksPresent false when tools.json missing', declaredBricksPresent(noTools, manifest) === false)
  const row = readUserPluginRow(withBoth, 'three-tone-chime')
  check('readUserPluginRow loads tools+ui pack', row !== null && row.name === '三连音提示音 Three-Tone Chime')
  rmSync(withBoth, { recursive: true, force: true })
  rmSync(noUi, { recursive: true, force: true })
  rmSync(noTools, { recursive: true, force: true })
}

// 8. userPackHasBrick detects files
{
  const dir = makeDir({ 'tools.json': '{}' })
  check('userPackHasBrick true with tools.json', userPackHasBrick(dir) === true)
  const empty = makeDir({ 'plugin.json': '{}' })
  check('userPackHasBrick false without brick files', userPackHasBrick(empty) === false)
  rmSync(dir, { recursive: true, force: true })
  rmSync(empty, { recursive: true, force: true })
}

// ── Errors: assert the four FatiaoErrorCode strings exist ──
check('E_PLUGIN_NEEDS_MANIFEST exists', PLUGIN_ERR.NEEDS_MANIFEST === 'E_PLUGIN_NEEDS_MANIFEST')
check('E_PLUGIN_DISABLED exists', PLUGIN_ERR.DISABLED === 'E_PLUGIN_DISABLED')
check('E_PLUGIN_PANE_TAKEN exists', PLUGIN_ERR.PANE_TAKEN === 'E_PLUGIN_PANE_TAKEN')
check('E_PLUGIN_RESERVED_SLUG exists', PLUGIN_ERR.RESERVED_SLUG === 'E_PLUGIN_RESERVED_SLUG')

// 9. bricks enum gains 'i18n'; locales.json validates (data-only, never eval)
{
  check('LOCALE_CODE matches en', LOCALE_CODE.test('en'))
  check('LOCALE_CODE matches zh-CN', LOCALE_CODE.test('zh-CN'))
  check('LOCALE_CODE rejects zh_CN', !LOCALE_CODE.test('zh_CN'))
  check('LOCALE_CODE rejects ZH', !LOCALE_CODE.test('ZH'))
  check('LOCALE_CODE rejects en-', !LOCALE_CODE.test('en-'))

  let i18nParses = false
  try {
    parsePluginManifest({ id: 'i18n-pack', name: 'I18n', version: '0.0.1', api: 2, bricks: ['i18n'] })
    i18nParses = true
  } catch {
    i18nParses = false
  }
  check('bricks enum accepts i18n', i18nParses)

  // good locales.json parses via readPluginLocales
  const goodDir = makeDir({
    'plugin.json': JSON.stringify({ id: 'i18n-pack', name: 'I18n', version: '0.0.1', api: 2, bricks: ['tools', 'i18n'] }),
    'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
    'locales.json': JSON.stringify({ en: { hello: 'Hello' }, 'zh-CN': { hello: '你好' } }),
  })
  let good = null
  let goodThrew = false
  try { good = readPluginLocales(goodDir) } catch { goodThrew = true }
  check('good locales.json parses (no throw)', !goodThrew && good !== null)
  check('good locales.json en.hello', good?.en?.hello === 'Hello')
  check('good locales.json zh-CN.hello', good?.['zh-CN']?.hello === '你好')
  rmSync(goodDir, { recursive: true, force: true })

  // bad locale code throws
  const badCodeDir = makeDir({
    'locales.json': JSON.stringify({ 'zh_CN': { hello: 'x' } }),
  })
  let badCodeThrew = false
  try { readPluginLocales(badCodeDir) } catch { badCodeThrew = true }
  check('bad locale code throws', badCodeThrew)
  rmSync(badCodeDir, { recursive: true, force: true })

  // non-object value throws
  const badValDir = makeDir({
    'locales.json': JSON.stringify({ en: { hello: 42 } }),
  })
  let badValThrew = false
  try { readPluginLocales(badValDir) } catch { badValThrew = true }
  check('non-string locale value throws', badValThrew)
  rmSync(badValDir, { recursive: true, force: true })

  // oversize file (>256KB) throws before deep validation
  const big = {}
  for (let i = 0; i < 300; i++) big['k' + i] = 'v'.repeat(1000)
  const overDir = makeDir({
    'locales.json': JSON.stringify({ en: big }),
  })
  let overThrew = false
  try { readPluginLocales(overDir) } catch { overThrew = true }
  check('oversize locales.json (>256KB) throws', overThrew)
  rmSync(overDir, { recursive: true, force: true })

  // brick i18n but no locales.json → readPluginLocales null, row still loads
  const noFileDir = makeDir({
    'plugin.json': JSON.stringify({ id: 'i18n-only', name: 'I18nOnly', version: '0.0.1', api: 2, bricks: ['tools', 'i18n'] }),
    'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  })
  let noFileNull = false
  let noFileThrew = false
  try { noFileNull = readPluginLocales(noFileDir) === null } catch { noFileThrew = true }
  check('brick i18n with no file → readPluginLocales null', noFileNull && !noFileThrew)
  const rowLoaded = readUserPluginRow(noFileDir, 'i18n-only')
  check('brick i18n with no file → row still loads', rowLoaded !== null)
  rmSync(noFileDir, { recursive: true, force: true })

  // collectEnabledPluginLocales only includes plugins with locales.json
  const dataRoot = mkdtempSync(join(tmpdir(), 'pluginLocales-'))
  const withLocales = join(dataRoot, 'agent', 'plugins', 'with-loc')
  mkdirSync(withLocales, { recursive: true })
  writeFileSync(join(withLocales, 'plugin.json'), JSON.stringify({ id: 'with-loc', name: 'WithLoc', version: '0.0.1', api: 2, bricks: ['tools', 'i18n'] }))
  writeFileSync(join(withLocales, 'tools.json'), JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }))
  writeFileSync(join(withLocales, 'locales.json'), JSON.stringify({ en: { hi: 'Hi' } }))
  const withoutLocales = join(dataRoot, 'agent', 'plugins', 'no-loc')
  mkdirSync(withoutLocales, { recursive: true })
  writeFileSync(join(withoutLocales, 'plugin.json'), JSON.stringify({ id: 'no-loc', name: 'NoLoc', version: '0.0.1', api: 2, bricks: ['tools', 'i18n'] }))
  writeFileSync(join(withoutLocales, 'tools.json'), JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }))
  const collected = collectEnabledPluginLocales(dataRoot)
  check('collectEnabledPluginLocales includes with-loc', collected.some((e) => e.slug === 'with-loc' && e.locales.en.hi === 'Hi'))
  check('collectEnabledPluginLocales omits no-loc', !collected.some((e) => e.slug === 'no-loc'))
  rmSync(dataRoot, { recursive: true, force: true })
}

// 10. allowFactory opt lets a dotted-id factory pack (dir slug fatiao-knowledge,
//     manifest id fatiao.knowledge) resolve; without opts it is null.
{
  const dir = makeDir({
    'plugin.json': JSON.stringify({ id: 'fatiao.knowledge', name: '知识库', version: '1.0.0', api: 2, bricks: ['ui'] }),
    'ui/client.js': 'return (ctx) => null\n',
  })
  const withOpt = readUserPluginRow(dir, 'fatiao-knowledge', { allowFactory: true })
  check('allowFactory: dotted-id factory pack resolves', withOpt !== null && withOpt.id === 'fatiao.knowledge')
  const noOpt = readUserPluginRow(dir, 'fatiao-knowledge')
  check('without allowFactory: factory pack → null', noOpt === null)
  rmSync(dir, { recursive: true, force: true })
}

// 11. capabilities (api:2) schema — valid accepted, unknown key / bad stage /
//     bad desktopBridge rejected, empty ok, legacy (no capabilities) ok.
{
  const base = { id: 'caps', name: 'Caps', version: '0.0.1', api: 2, bricks: ['tools'], 'tools.json': '{}' }

  // valid capabilities object accepted
  let validOk = false
  try {
    parsePluginManifest({
      id: 'caps', name: 'Caps', version: '0.0.1', api: 2,
      capabilities: {
        sessionContext: true,
        sessionAttachments: ['kb'],
        promptAppendix: { template: 'append' },
        artifacts: true,
        sessionFiles: true,
        approval: { stage: 1 },
        inputMutex: true,
        composer: { draft: 'rw', attachments: true },
        messageStream: true,
        todo: true,
        askUser: true,
        approvalUi: true,
        desktopBridge: ['tidy.up', 'clipboard'],
        retrieval: true,
        memory: { write: true },
        schedule: true,
      },
    })
    validOk = true
  } catch {
    validOk = false
  }
  check('valid capabilities object accepted', validOk)

  let approvalDefault = false
  try {
    const p = parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2, capabilities: { approval: {} } })
    approvalDefault = p.capabilities?.approval?.stage === 2
  } catch {
    approvalDefault = false
  }
  check('capabilities.approval default stage 2', approvalDefault)

  // unknown key rejected
  let unknownThrew = false
  try {
    parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2, capabilities: { sessionContext: true, bogusCap: 1 } })
  } catch {
    unknownThrew = true
  }
  check('capabilities unknown key → parse throws (strict)', unknownThrew)

  // bad stage (0 or 3) rejected
  let stage0Threw = false
  try {
    parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2, capabilities: { approval: { stage: 0 } } })
  } catch {
    stage0Threw = true
  }
  check('capabilities.approval.stage 0 → parse throws', stage0Threw)
  let stage3Threw = false
  try {
    parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2, capabilities: { approval: { stage: 3 } } })
  } catch {
    stage3Threw = true
  }
  check('capabilities.approval.stage 3 → parse throws', stage3Threw)

  // bad desktopBridge string rejected
  let badBridgeThrew = false
  try {
    parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2, capabilities: { desktopBridge: ['Bad_Bridge'] } })
  } catch {
    badBridgeThrew = true
  }
  check('capabilities.desktopBridge bad slug → parse throws', badBridgeThrew)

  // empty capabilities ok
  let emptyOk = false
  try {
    parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2, capabilities: {} })
    emptyOk = true
  } catch {
    emptyOk = false
  }
  check('empty capabilities object accepted', emptyOk)

  // legacy manifest (no capabilities) ok
  let legacyOk = false
  try {
    parsePluginManifest({ id: 'caps', name: 'Caps', version: '0.0.1', api: 2 })
    legacyOk = true
  } catch {
    legacyOk = false
  }
  check('legacy manifest (no capabilities) accepted', legacyOk)
}

// 14. nameEn / descriptionEn optional on manifest (bilingual, Slice W2)
// `name` stays required (back-compat); `nameEn` may be present (≤80), too-long
// throws; manifest without nameEn still parses; descriptionEn optional.
{
  // back-compat: no nameEn parses
  let noEnOk = false
  try {
    parsePluginManifest({ id: 'noen', name: '中文名', version: '0.0.1', api: 2 })
    noEnOk = true
  } catch { noEnOk = false }
  check('manifest without nameEn parses (back-compat)', noEnOk)

  // nameEn present parses and is carried
  let withEnOk = false
  let withEnVal = undefined
  try {
    const p = parsePluginManifest({ id: 'withen', name: '中文名', nameEn: 'English Name', version: '0.0.1', api: 2 })
    withEnOk = true
    withEnVal = p.nameEn
  } catch { withEnOk = false }
  check('manifest with nameEn parses', withEnOk)
  check('manifest with nameEn carries nameEn', withEnVal === 'English Name')

  // too-long nameEn throws
  let tooLongThrew = false
  try {
    parsePluginManifest({ id: 'long', name: '中文名', nameEn: 'x'.repeat(81), version: '0.0.1', api: 2 })
  } catch { tooLongThrew = true }
  check('nameEn >80 chars → parse throws', tooLongThrew)

  // descriptionEn present parses
  let descEnOk = false
  try {
    parsePluginManifest({ id: 'descen', name: '中文名', nameEn: 'EN', descriptionEn: 'English desc', version: '0.0.1', api: 2 })
    descEnOk = true
  } catch { descEnOk = false }
  check('manifest with descriptionEn parses', descEnOk)
}

// 15. declarative purge whitelist (steps ②): valid keys parse, invalid / too-
//     long / non-array purge values are rejected by the strict schema.
{
  // valid single purge key parses and is carried
  let memOk = false
  let memVal = undefined
  try {
    const p = parsePluginManifest({ id: 'purgep', name: 'P', version: '0.0.1', api: 2, purge: ['memory'] })
    memOk = true
    memVal = p.purge
  } catch { memOk = false }
  check('purge: memory parses', memOk)
  check('purge: memory carried', memVal?.[0] === 'memory')

  // all five whitelist keys parse
  let allOk = false
  try {
    parsePluginManifest({ id: 'purgeall', name: 'P', version: '0.0.1', api: 2, purge: ['memory', 'knowledge', 'jobs', 'evolution', 'subagents'] })
    allOk = true
  } catch { allOk = false }
  check('purge: all five whitelist keys parse', allOk)

  // invalid (non-whitelist) value rejected
  let badValThrew = false
  try {
    parsePluginManifest({ id: 'purgebad', name: 'P', version: '0.0.1', api: 2, purge: ['nope'] })
  } catch { badValThrew = true }
  check('purge: unknown key rejected', badValThrew)

  // too-long (>5) rejected
  let tooLongThrew = false
  try {
    parsePluginManifest({ id: 'purgelong', name: 'P', version: '0.0.1', api: 2, purge: ['memory', 'knowledge', 'jobs', 'evolution', 'subagents', 'memory'] })
  } catch { tooLongThrew = true }
  check('purge: >5 keys rejected (max 5)', tooLongThrew)

  // non-array purge rejected
  let nonArrayThrew = false
  try {
    parsePluginManifest({ id: 'purgenon', name: 'P', version: '0.0.1', api: 2, purge: 'memory' })
  } catch { nonArrayThrew = true }
  check('purge: non-array rejected', nonArrayThrew)

  // absent purge ok (legacy manifest)
  let absentOk = false
  try {
    parsePluginManifest({ id: 'purgeab', name: 'P', version: '0.0.1', api: 2 })
    absentOk = true
  } catch { absentOk = false }
  check('purge absent accepted', absentOk)
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
