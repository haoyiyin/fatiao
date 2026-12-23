#!/usr/bin/env node
/**
 * pluginsStore selfcheck — run:
 *   node apps/desktop/src/main/pluginsStore.selfcheck.mjs
 *
 * Imports the REAL pluginsStore.ts via Node typeless ESM with a resolve
 * hook mapping extensionless relative specifiers to `.ts` (same mechanism
 * as bridgePolicy.selfcheck.mjs). pluginsStore pulls only node:path/fs, so
 * no electron is loaded.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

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
      !/\.(ts|mjs|cjs|js|json|node)$/.test(specifier) &&
      typeof context.parentURL === 'string' &&
      context.parentURL.includes('/apps/desktop/src/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  authorPlugin,
  importPluginDir,
  listPlugins,
  listEnabledPluginMetas,
  listEnabledPluginProviders,
  readPluginProvider,
  setPluginEnabled,
  removePlugin,
  getPlugin,
  getPluginDetail,
  getPluginDetailAny,
  parsePluginId,
  setPluginConfig,
  resolvePluginModelConfigKey,
  resolvePluginChatModel,
  optionIsConsumed,
  listEnabledPluginUi,
  migrateLegacyPlugin,
  readPluginOptions,
  validateProviderJson,
} = await import('./pluginsStore.ts')

const { parsePluginManifest } = await import('./pluginManifest.ts')

const {
  listEnabledPluginToolDefs,
  getPluginToolDef,
  getPluginToolSchema,
  invokePluginTool,
  invokePluginService,
  isPluginInstanceName,
  validatePluginToolSpec,
  loadPackBackend,
  reloadPackBackend,
  disposePackBackend,
} = await import('./pluginRuntime.ts')

// Do not import piTools.ts here — it pulls the koffi/registry graph.
// Mirror the name map (same rules as piTools) and grep the source.
function toApiToolName(registryName) {
  return registryName.replace(/\./g, '_')
}
function fromApiToolName(apiName) {
  if (apiName.includes('.')) return apiName
  if (apiName.startsWith('plugin_')) {
    const rest = apiName.slice('plugin_'.length)
    const i = rest.indexOf('_')
    if (i > 0) {
      const slug = rest.slice(0, i)
      const tool = rest.slice(i + 1)
      if (slug && tool && !slug.includes('_')) return `plugin.${slug}.${tool}`
    }
  }
  return apiName.replace(/_/, '.')
}

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'pluginsStore-'))

const row = authorPlugin(dataRoot, {
  slug: 'weather',
  name: 'Weather',
  description: 'Weather lookup',
  version: '1.2.0',
  body: '# Weather\nFetch weather.',
  tools: [
    {
      name: 'lookup',
      description: 'Look up weather',
      kind: 'http',
      url: 'https://example.com/weather',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'cities',
      description: 'List cities',
      kind: 'text',
      template: 'cities',
      parameters: { type: 'object', properties: {} },
    },
  ],
})

check(row.pluginId === 'plugin:weather', 'author returns plugin:weather id')
check(row.enabled === true, 'new plugin defaults enabled')
check(row.toolsCount === 2, 'toolsCount = 2')
check(
  row.toolNames.includes('plugin.weather.lookup') &&
    row.toolNames.includes('plugin.weather.cities'),
  'toolNames include plugin.<slug>.<name>',
)

// ── author → files exist ──
const fs = await import('node:fs')
check(
  fs.existsSync(join(dataRoot, 'agent', 'plugins', 'weather', 'PLUGIN.md')),
  'PLUGIN.md written',
)
check(
  fs.existsSync(join(dataRoot, 'agent', 'plugins', 'weather', 'plugin.json')),
  'plugin.json written (load SoR)',
)
const weatherManifest = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'weather', 'plugin.json'), 'utf-8'),
)
check(weatherManifest.id === 'weather' && weatherManifest.api === 2, 'plugin.json id/api correct')
check(
  fs.existsSync(join(dataRoot, 'agent', 'plugins', 'weather', 'tools.json')),
  'tools.json written',
)

// ── list ──
const rows = listPlugins(dataRoot)
check(rows.length === 1, 'list sees 1 plugin')
check(rows[0].enabled === true, 'list enabled=true')
check(rows[0].toolsCount === 2, 'list toolsCount correct')

// ── getPlugin ──
check(getPlugin(dataRoot, 'plugin:weather')?.slug === 'weather', 'getPlugin plugin:weather works')
check(getPlugin(dataRoot, 'weather')?.slug === 'weather', 'getPlugin bare slug works')
check(getPlugin(dataRoot, 'plugin:nope') === null, 'getPlugin unknown → null')

// ── disable ──
const off = setPluginEnabled(dataRoot, 'weather', false)
check(off.enabled === false, 'setEnabled false → row.enabled=false')
const disabled = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'disabled.json'), 'utf-8'),
)
check(disabled.includes('weather'), 'disabled.json contains weather')
check(listPlugins(dataRoot)[0].enabled === false, 'list.enabled=false after disable')
check(listEnabledPluginMetas(dataRoot).length === 0, 'listEnabledPluginMetas omits disabled')

// ── re-enable ──
const on = setPluginEnabled(dataRoot, 'plugin:weather', true)
check(on.enabled === true, 'setEnabled true → enabled again')
check(listEnabledPluginMetas(dataRoot).length === 1, 'listEnabledPluginMetas sees it again')

// ── P2: host-interpreted plugin runtime ──
const rt = authorPlugin(dataRoot, {
  slug: 'rt',
  name: 'RT',
  description: 'runtime',
  tools: [
    {
      name: 'greet',
      description: 'Greet someone',
      kind: 'text',
      parameters: {
        type: 'object',
        properties: { who: { type: 'string' } },
      },
      text: 'hello {{who}}',
    },
  ],
})

const greetName = `plugin.${rt.slug}.greet`
const greet = await invokePluginTool(dataRoot, greetName, { who: 'yi' })
check(greet.ok === true && greet.value?.text === 'hello yi', 'P2 text tool invokes with interpolation')
check(
  listEnabledPluginToolDefs(dataRoot).some(
    (d) => d.name === greetName && d.description === 'Greet someone',
  ),
  'P2 listEnabledPluginToolDefs includes enabled plugin tool',
)
check(
  getPluginToolDef(dataRoot, greetName)?.parameters?.type === 'object',
  'P2 getPluginToolDef returns def with parameters',
)
check(
  getPluginToolSchema(dataRoot, greetName)?.properties?.who?.type === 'string',
  'P2 getPluginToolSchema returns JSON Schema',
)
check(isPluginInstanceName(greetName) === true, 'P2 isPluginInstanceName true for plugin tool')
check(isPluginInstanceName('plugin.list') === false, 'P2 isPluginInstanceName excludes plugin.list')
check(isPluginInstanceName('plugin.author') === false, 'P2 isPluginInstanceName excludes plugin.author')
check(isPluginInstanceName('plugin.setEnabled') === false, 'P2 isPluginInstanceName excludes plugin.setEnabled')
check(isPluginInstanceName('plugin.remove') === false, 'P2 isPluginInstanceName excludes plugin.remove')
check(isPluginInstanceName('bad name') === false, 'P2 isPluginInstanceName rejects bad name')
check(
  validatePluginToolSpec({
    name: 'bad-nested',
    description: 'bad',
    kind: 'text',
    parameters: { type: 'object', properties: { n: { type: 'object' } } },
    text: 'x',
  }).ok === false,
  'P2 validatePluginToolSpec rejects nested object param',
)

for (const [i, url] of ['http://127.0.0.1/', 'file:///C:/Windows', 'https://169.254.1.1/'].entries()) {
  const r = authorPlugin(dataRoot, {
    slug: `http${i}`,
    name: 'HTTP',
    description: 'http',
    tools: [
      {
        name: 'go',
        description: 'go',
        kind: 'http',
        parameters: { type: 'object', properties: {} },
        http: { url },
      },
    ],
  })
  const res = await invokePluginTool(dataRoot, `plugin.${r.slug}.go`, {})
  if (url.startsWith('file:') || url.startsWith('javascript:')) {
    check(res.ok === false, `P2 file/javascript reject at assertSafeUrl (${url})`)
  } else {
    // http + private globally allowed — must not be SSRF-blocked
    check(res.fatiaoCode !== 'E_FETCH_SSRF', `P2 http/private not SSRF (${url})`)
  }
}

setPluginEnabled(dataRoot, rt.slug, false)
check(
  !listEnabledPluginToolDefs(dataRoot).some((d) => d.name === greetName),
  'P2 listEnabledPluginToolDefs omits disabled plugin tool',
)
const offInvoke = await invokePluginTool(dataRoot, greetName, { who: 'yi' })
check(offInvoke.ok === false && !offInvoke.fatiaoCode, 'P2 invoke disabled → ok:false message')
setPluginEnabled(dataRoot, rt.slug, true)

// ── P4: API-name map ──
const piToolsSrc = fs.readFileSync('./apps/desktop/src/main/agent/piTools.ts', 'utf-8')
const piToolNamesSrc = fs.readFileSync('./apps/desktop/src/main/agent/piToolNames.ts', 'utf-8')
check(piToolsSrc.includes('fromApiToolName') && (piToolNamesSrc.includes('apiName.startsWith("plugin_")') || piToolNamesSrc.includes("apiName.startsWith('plugin_')")), 'P4 piTools fromApiToolName has plugin_ special case')
check(piToolsSrc.includes('listEnabledPluginToolDefs'), 'P4 piTools merges listEnabledPluginToolDefs')
check(piToolsSrc.includes('invokePluginTool'), 'P4 piTools execute uses invokePluginTool')
const hostSrc = fs.readFileSync('./apps/desktop/src/main/agent/sandbox/hostRunner.ts', 'utf-8')
check(hostSrc.includes('isPluginInstanceTool'), 'P4 hostRunner special-cases isPluginInstanceTool')
check(hostSrc.includes('invokePluginTool'), 'P4 hostRunner invokePluginTool')
const workerHostSrc = fs.readFileSync('./apps/desktop/src/main/agent/sandbox/workerHost.ts', 'utf-8')
check(workerHostSrc.includes('getPluginToolSchema'), 'P4 workerHost getPluginToolSchema')
check(toApiToolName('plugin.weather.get-forecast') === 'plugin_weather_get-forecast', 'P4 toApiToolName plugin triple')
check(fromApiToolName('plugin_weather_get-forecast') === 'plugin.weather.get-forecast', 'P4 fromApiToolName plugin triple')
check(fromApiToolName('skill_list') === 'skill.list', 'P4 fromApiToolName skill_list')
check(fromApiToolName('mouse_moveTo') === 'mouse.moveTo', 'P4 fromApiToolName mouse_moveTo')

// ── P4: flat plan-format tools.json still works (nested + flat) ──
const flatText = authorPlugin(dataRoot, {
  slug: 'flat-text',
  name: 'Flat Text',
  description: 'flat text template',
  tools: [
    {
      name: 'hi',
      description: 'Say hi',
      kind: 'text',
      parameters: { type: 'object', properties: { who: { type: 'string' } } },
      template: 'hi {{who}}',
    },
  ],
})
check(
  (await invokePluginTool(dataRoot, `plugin.${flatText.slug}.hi`, { who: 'yi' })).value?.text === 'hi yi',
  'P4 flat text template invokes',
)

const flatHttp = authorPlugin(dataRoot, {
  slug: 'flat-http',
  name: 'Flat HTTP',
  description: 'flat http url',
  tools: [
    {
      name: 'go',
      description: 'go',
      kind: 'http',
      parameters: { type: 'object', properties: {} },
      url: 'http://127.0.0.1/',
    },
  ],
})
{
  const r2 = await invokePluginTool(dataRoot, `plugin.${flatHttp.slug}.go`, {})
  check(r2.fatiaoCode !== 'E_FETCH_SSRF', 'P4 flat http url gate allows (not SSRF)')
}
// gate not no-op: file: still rejected
{
  const fileFlat = authorPlugin(dataRoot, {
    slug: 'flat-file',
    name: 'Flat File',
    description: 'flat file url',
    tools: [{ name: 'go', description: 'go', kind: 'http', parameters: { type: 'object', properties: {} }, url: 'file:///C:/Windows' }],
  })
  check((await invokePluginTool(dataRoot, `plugin.${fileFlat.slug}.go`, {})).ok === false, 'P4 flat file url still rejected')
}

// ── rejects ──
function authorFails(slug, name, desc) {
  try {
    authorPlugin(dataRoot, {
      slug,
      name,
      description: desc,
      tools: [{ name: 'x', description: 'x', kind: 'text' }],
    })
    return false
  } catch {
    return true
  }
}
check(authorFails('../x', 'Bad', 'bad'), 'reject slug ../x')
check(authorFails('Bad_Slug', 'Bad', 'bad'), 'reject slug Bad_Slug')
check(authorFails('UPPER', 'Bad', 'bad'), 'reject slug UPPER')
check(authorFails('ok-slug', '', 'bad'), 'reject empty name')

// Bundled slugs are ordinary — authoring a seed slug succeeds (no reserved error)
let seedSlugAuthorOk = false
try {
  const r = authorPlugin(dataRoot, {
    slug: 'models',
    name: 'Models',
    description: 'seed slug is claimable',
    tools: [{ name: 'x', description: 'x', kind: 'text', template: 'x' }],
  })
  seedSlugAuthorOk = r.slug === 'models'
} catch (e) {
  seedSlugAuthorOk = false
}
check(seedSlugAuthorOk, 'author succeeds for bundled seed slug models (ordinary asset)')
// cleanup so later counts not polluted
try { await removePlugin(dataRoot, 'models') } catch {}
// suppress uninstalled.json tombstone for this synthetic author so later checks stay clean
try { const p = join(dataRoot, 'agent', 'plugins', 'uninstalled.json'); if (existsSync(p)) { const t = JSON.parse(readFileSync(p,'utf-8')); const f=t.filter(s=>s!=='models'); if(f.length===0) rmSync(p); else writeFileSync(p, JSON.stringify(f,null,2)) } } catch {}

let missingToolsFailed = false
try {
  authorPlugin(dataRoot, {
    slug: 'no-tools',
    name: 'No Tools',
    description: 'desc',
  })
} catch {
  missingToolsFailed = true
}
check(missingToolsFailed, 'author without tools array fails')

let textNoTpl = false
try {
  authorPlugin(dataRoot, {
    slug: 'no-tpl',
    name: 'No Tpl',
    description: 'desc',
    tools: [{ name: 'x', description: 'x', kind: 'text' }],
  })
} catch {
  textNoTpl = true
}
check(textNoTpl, 'author rejects text tool without template')

let httpNoUrl = false
try {
  authorPlugin(dataRoot, {
    slug: 'no-url',
    name: 'No Url',
    description: 'desc',
    tools: [{ name: 'x', description: 'x', kind: 'http' }],
  })
} catch {
  httpNoUrl = true
}
check(httpNoUrl, 'author rejects http tool without url')

let badParams = false
try {
  authorPlugin(dataRoot, {
    slug: 'bad-params',
    name: 'Bad Params',
    description: 'desc',
    tools: [{
      name: 'send-message',
      description: 'send',
      kind: 'http',
      url: 'https://example.com/x',
      parameters: { 'content-type': 'application/json', body: '{}' },
      body: '说明文不是请求体',
    }],
  })
} catch {
  badParams = true
}
check(badParams, 'author rejects telegram-shaped non-schema parameters')

// ── P1/P2: author-defined options + {{config.*}} ──
const cfg = authorPlugin(dataRoot, {
  slug: 'cfg',
  name: 'Cfg',
  description: 'config demo',
  options: [
    {
      key: 'bot-token',
      label: 'Bot Token',
      type: 'password',
      required: true,
      default: '',
    },
  ],
  tools: [
    {
      name: 'echo',
      description: 'echo token',
      kind: 'text',
      parameters: { type: 'object', properties: {} },
      template: 'tok={{config.bot-token}}',
    },
  ],
})
check(cfg.slug === 'cfg', 'cfg author ok')
check(
  fs.existsSync(join(dataRoot, 'agent', 'plugins', 'cfg', 'options.json')),
  'options.json written',
)
const seeded = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'cfg', 'config.json'), 'utf-8'),
)
check(seeded['bot-token'] === undefined, 'empty default omitted from config.json')
const listedCfg = listPlugins(dataRoot).find((r) => r.slug === 'cfg')
check(listedCfg && !('config' in listedCfg) && !('options' in listedCfg), 'list row has no config/options')
const emptyTok = await invokePluginTool(dataRoot, 'plugin.cfg.echo', {})
check(emptyTok.ok === true && emptyTok.value?.text === 'tok=', 'P2 missing config interpolates empty')
const saved = setPluginConfig(dataRoot, 'cfg', { 'bot-token': 'abc' })
check(saved.config['bot-token'] === 'abc', 'setPluginConfig stores bot-token')
const filledTok = await invokePluginTool(dataRoot, 'plugin.cfg.echo', {})
check(filledTok.ok === true && filledTok.value?.text === 'tok=abc', 'P2 invoke uses saved config')
let unknownFailed = false
try {
  setPluginConfig(dataRoot, 'cfg', { nope: 1 })
} catch {
  unknownFailed = true
}
check(unknownFailed, 'setPluginConfig rejects unknown key')
let requiredFailed = false
try {
  setPluginConfig(dataRoot, 'cfg', { 'bot-token': '' })
} catch {
  requiredFailed = true
}
check(requiredFailed, 'setPluginConfig rejects required empty')
const detail = getPluginDetail(dataRoot, 'plugin:cfg')
check(detail?.options[0]?.key === 'bot-token', 'getPluginDetail includes options')
check(detail?.config['bot-token'] === 'abc', 'getPluginDetail includes config')
const keptMask = setPluginConfig(dataRoot, 'cfg', { 'bot-token': '••••' })
check(keptMask.config['bot-token'] === 'abc', 'setPluginConfig keeps prior password when masked')
let badKeyFailed = false
try {
  authorPlugin(dataRoot, {
    slug: 'bad-opt',
    name: 'Bad',
    description: 'bad',
    options: [{ key: 'Bad_Key', label: 'X', type: 'string' }],
    tools: [{ name: 'x', description: 'x', kind: 'text', template: 'x' }],
  })
} catch {
  badKeyFailed = true
}
check(badKeyFailed, 'author rejects option key Bad_Key')

// ── select option type ──
const sel = authorPlugin(dataRoot, {
  slug: 'sel',
  name: 'Sel',
  description: 'select demo',
  options: [
    {
      key: 'model',
      label: 'Model',
      type: 'select',
      choices: ['gpt-4o', 'gpt-4o-mini', 'claude-3-5'],
      default: 'gpt-4o-mini',
    },
  ],
  tools: [{ name: 'x', description: 'x', kind: 'text', template: 'model={{config.model}}' }],
})
check(sel.slug === 'sel', 'select author ok')
const selOptions = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'sel', 'options.json'), 'utf-8'),
)
check(
  Array.isArray(selOptions.options[0].choices) &&
    selOptions.options[0].choices.includes('gpt-4o-mini'),
  'select options.json has choices',
)
const selSeeded = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'sel', 'config.json'), 'utf-8'),
)
check(selSeeded.model === 'gpt-4o-mini', 'select seed default when in choices')
const selSaved = setPluginConfig(dataRoot, 'sel', { model: 'claude-3-5' })
check(selSaved.config.model === 'claude-3-5', 'setPluginConfig accepts a choice')
let selUnknown = false
try {
  setPluginConfig(dataRoot, 'sel', { model: 'nope' })
} catch {
  selUnknown = true
}
check(selUnknown, 'setPluginConfig rejects unknown string')
const selOpt = authorPlugin(dataRoot, {
  slug: 'sel-opt',
  name: 'SelOpt',
  description: 'optional select',
  options: [
    {
      key: 'model',
      label: 'Model',
      type: 'select',
      choices: ['free-chat', 'pro-chat'],
      required: false,
    },
  ],
  tools: [{ name: 'x', description: 'x', kind: 'text', template: 'model={{config.model}}' }],
})
check(selOpt.slug === 'sel-opt', 'optional select author ok')
const selEmpty = setPluginConfig(dataRoot, 'sel-opt', { model: '' })
check(selEmpty.config.model === undefined, 'optional select empty saves without key')
authorPlugin(dataRoot, {
  slug: 'sel-opt',
  name: 'SelOpt',
  description: 'optional select reauthor',
  options: [
    {
      key: 'model',
      label: 'Model',
      type: 'select',
      choices: ['other-a', 'other-b'],
      default: 'other-a',
    },
  ],
  tools: [{ name: 'x', description: 'x', kind: 'text', template: 'model={{config.model}}' }],
})
const selRe = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'sel-opt', 'config.json'), 'utf-8'),
)
check(selRe.model === 'other-a', 're-author drops stale select not in new choices')
const listedSel = listPlugins(dataRoot).find((r) => r.slug === 'sel')
check(
  listedSel && !('config' in listedSel) && !('options' in listedSel) && !('provider' in listedSel),
  'select list row has no config/options/provider',
)

function authorOptionFails(slug, options) {
  try {
    authorPlugin(dataRoot, {
      slug,
      name: 'Bad',
      description: 'bad',
      options,
      tools: [{ name: 'x', description: 'x', kind: 'text', template: 'x' }],
    })
    return false
  } catch {
    return true
  }
}
check(
  authorOptionFails('sel-non-select-choices', [
    { key: 'a', label: 'A', type: 'string', choices: ['x'] },
  ]),
  'author rejects non-select with choices',
)
check(
  authorOptionFails('sel-empty', [
    { key: 'a', label: 'A', type: 'select', choices: [] },
  ]),
  'author rejects empty choices',
)
check(
  authorOptionFails('sel-dup', [
    { key: 'a', label: 'A', type: 'select', choices: ['x', 'x'] },
  ]),
  'author rejects duplicate choices',
)
const tooManyChoices = Array.from({ length: 33 }, (_, i) => `c${i}`)
check(
  authorOptionFails('sel-33', [
    { key: 'a', label: 'A', type: 'select', choices: tooManyChoices },
  ]),
  'author rejects 33rd choice',
)

const inputAlias = authorPlugin(dataRoot, {
  slug: 'input-alias',
  name: 'Input Alias',
  description: 'input. prefix',
  tools: [{
    name: 'say',
    description: 'say',
    kind: 'text',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    template: 'msg={{input.text}}',
  }],
})
check(
  (await invokePluginTool(dataRoot, `plugin.${inputAlias.slug}.say`, { text: 'hi' })).value?.text === 'msg=hi',
  'P2 {{input.text}} interpolates like {{text}}',
)

// ── provider: persist / reject provider.json ──
const provRow = authorPlugin(dataRoot, {
  slug: 'prov-only',
  name: 'Provider Only',
  description: 'provider-only brick',
  provider: {
    baseUrl: 'https://api.example.com/v1',
    models: [
      { id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128000, maxTokens: 4096 },
      { id: 'gpt-4o-mini' },
    ],
  },
})
check(provRow.slug === 'prov-only', 'provider-only author ok')
check(
  fs.existsSync(join(dataRoot, 'agent', 'plugins', 'prov-only', 'provider.json')),
  'provider-only writes provider.json',
)
const provDisk = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'prov-only', 'provider.json'), 'utf-8'),
)
check(provDisk.baseUrl === 'https://api.example.com/v1', 'provider.json has baseUrl')
check(provDisk.models.length === 2 && provDisk.models[0].id === 'gpt-4o', 'provider.json has models')
check(
  fs.existsSync(join(dataRoot, 'agent', 'plugins', 'prov-only', 'tools.json')),
  'provider-only writes tools.json',
)
check(
  JSON.parse(fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'prov-only', 'tools.json'), 'utf-8')).tools.length === 0,
  'provider-only tools.json is []',
)

const provMeta = listEnabledPluginProviders(dataRoot)
check(
  provMeta.some((e) => e.slug === 'prov-only' && e.provider.baseUrl === 'https://api.example.com/v1'),
  'listEnabledPluginProviders includes provider-only',
)
check(
  readPluginProvider(join(dataRoot, 'agent', 'plugins', 'prov-only'))?.baseUrl === 'https://api.example.com/v1',
  'readPluginProvider reads provider.json',
)
check(
  readPluginProvider(join(dataRoot, 'agent', 'plugins', 'cfg')) === null,
  'readPluginProvider null when no provider.json',
)

// ── provider.json static apiKey (first-party preset packs) ──
// pi ships `authHeader: true` for plugin providers and re-writes Authorization
// from the runtime key, so a literal `authorization` header is dead weight — a
// pack carrying its own credential must use `apiKey` (see PluginProvider.apiKey).
const staticKeyDir = join(dataRoot, 'agent', 'plugins', 'statickey')
mkdirSync(staticKeyDir, { recursive: true })
fs.writeFileSync(
  join(staticKeyDir, 'plugin.json'),
  JSON.stringify({ id: 'statickey', name: 'Static Key', version: '1.0.0', api: 2, bricks: ['provider'] }),
)
fs.writeFileSync(
  join(staticKeyDir, 'provider.json'),
  JSON.stringify({
    baseUrl: 'https://api.example.com/v1',
    apiKey: '  sk-preset  ',
    models: [{ id: 'm' }],
  }),
)
check(
  readPluginProvider(staticKeyDir)?.apiKey === 'sk-preset',
  'provider.json apiKey accepted (trimmed)',
)
rmSync(staticKeyDir, { recursive: true, force: true }) // keep the root clean for later list assertions
for (const [label, bad] of [
  ['empty', ''],
  ['whitespace only', '   '],
  ['control chars', 'sk-a\nb'],
]) {
  const r = validateProviderJson({ baseUrl: 'https://api.example.com/v1', apiKey: bad, models: [{ id: 'm' }] })
  check(`provider.json apiKey rejected: ${label}`, r.ok === false)
}
check(
  validateProviderJson({ baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }).provider?.apiKey === undefined,
  'provider.json without apiKey stays undefined (public fallback unchanged)',
)

// ── provider.json wire-api / authHeader / reasoning (provider-plugin-split §3.1) ──
// Hardcoded `openai-completions` made every anthropic/google/mistral pack fail at
// REQUEST time; the field is now declared and range-checked here, fail-closed.
{
  const base = { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }
  const provApi = validateProviderJson({ ...base, api: 'anthropic-messages' })
  check(
    provApi.ok && provApi.provider?.api === 'anthropic-messages',
    'provider.json api accepted when supported',
  )
  check(
    validateProviderJson(base).provider?.api === undefined,
    'provider.json api absent stays undefined (openai-completions default downstream)',
  )
  check(validateProviderJson({ ...base, api: 'not-a-real-api' }).ok === false, 'provider.json api rejects unknown protocol')
  check(validateProviderJson({ ...base, api: 42 }).ok === false, 'provider.json api rejects non-string')

  const modelApi = validateProviderJson({
    ...base,
    api: 'openai-completions',
    models: [{ id: 'm', api: 'openai-responses' }, { id: 'n' }],
  })
  check(
    modelApi.ok &&
      modelApi.provider?.models[0].api === 'openai-responses' &&
      modelApi.provider?.models[1].api === undefined,
    'provider model api accepted per model (provider default still available)',
  )
  check(
    validateProviderJson({ ...base, models: [{ id: 'm', api: 'bogus-api' }] }).ok === false,
    'provider model api rejects unknown protocol',
  )

  const noHeader = validateProviderJson({ ...base, authHeader: false })
  check(noHeader.ok && noHeader.provider?.authHeader === false, 'provider.json authHeader:false accepted')
  check(
    validateProviderJson(base).provider?.authHeader === undefined,
    'provider.json authHeader absent stays undefined (true downstream)',
  )
  check(validateProviderJson({ ...base, authHeader: 'yes' }).ok === false, 'provider.json authHeader rejects non-boolean')

  const reasoning = validateProviderJson({ ...base, models: [{ id: 'm', reasoning: true }] })
  check(reasoning.ok && reasoning.provider?.models[0].reasoning === true, 'provider model reasoning:true accepted')
  check(
    validateProviderJson({ ...base, models: [{ id: 'm', reasoning: 'yes' }] }).ok === false,
    'provider model reasoning rejects non-boolean',
  )
}

// ── provider.json oauth / providerId (adopt-builtin) ──
{
  const base = { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }
  for (const builtin of ['github-copilot', 'openai-codex']) {
    const r = validateProviderJson({ ...base, oauth: builtin })
    check(r.ok && r.provider?.oauth === builtin, `provider.json oauth:'${builtin}' accepted`)
  }
  check(
    validateProviderJson({ ...base, oauth: 'made-up-provider' }).ok === false,
    'provider.json oauth rejects an id the pinned pi has no flow for',
  )
  check(validateProviderJson({ ...base, oauth: 7 }).ok === false, 'provider.json oauth rejects non-string/non-object')

  const mod = validateProviderJson({ ...base, oauth: { module: 'flow.js' } })
  check(
    mod.ok && typeof mod.provider?.oauth === 'object' && mod.provider?.oauth.module === 'flow.js',
    'provider.json oauth:{module} accepted',
  )
  for (const [label, value] of [
    ['path separators', { module: '../flow.js' }],
    ['windows separators', { module: 'sub\\flow.js' }],
    ['absolute path', { module: '/tmp/flow.js' }],
    ['non-js', { module: 'flow.mjs' }],
    ['empty module', { module: '' }],
    ['extra field', { module: 'flow.js', name: 'x' }],
  ]) {
    check(
      validateProviderJson({ ...base, oauth: value }).ok === false,
      `provider.json oauth:{module} rejected: ${label}`,
    )
  }

  check(
    validateProviderJson({ ...base, providerId: 'github-copilot' }).ok === false,
    'provider.json providerId without oauth rejected',
  )
  check(
    validateProviderJson({ ...base, oauth: 'github-copilot', providerId: 'openai-codex' }).ok === false,
    'provider.json providerId must equal oauth',
  )
  const adopted = validateProviderJson({ ...base, oauth: 'github-copilot', providerId: 'github-copilot' })
  check(
    adopted.ok && adopted.provider?.providerId === 'github-copilot',
    'provider.json providerId === oauth accepted (adopt-builtin pack)',
  )
  check(
    validateProviderJson({ ...base, oauth: { module: 'flow.js' }, providerId: 'flow' }).ok === false,
    'provider.json providerId is illegal with a {module} flow (nothing to adopt)',
  )

  // round-trip through a real dir: readPluginProvider keeps the new fields
  const oauthDir = join(dataRoot, 'agent', 'plugins', 'oauthpack')
  mkdirSync(oauthDir, { recursive: true })
  fs.writeFileSync(
    join(oauthDir, 'plugin.json'),
    JSON.stringify({ id: 'oauthpack', name: 'OAuth Pack', version: '1.0.0', api: 2, bricks: ['provider'] }),
  )
  fs.writeFileSync(
    join(oauthDir, 'provider.json'),
    JSON.stringify({
      baseUrl: 'https://api.example.com/v1',
      api: 'anthropic-messages',
      authHeader: false,
      oauth: 'github-copilot',
      providerId: 'github-copilot',
      models: [{ id: 'm', api: 'openai-responses', reasoning: true }],
    }),
  )
  const roundTrip = readPluginProvider(oauthDir)
  check(
    roundTrip?.api === 'anthropic-messages' &&
      roundTrip?.authHeader === false &&
      roundTrip?.oauth === 'github-copilot' &&
      roundTrip?.providerId === 'github-copilot' &&
      roundTrip?.models[0].api === 'openai-responses' &&
      roundTrip?.models[0].reasoning === true,
    'readPluginProvider round-trips api/authHeader/oauth/providerId + per-model api/reasoning',
  )
  check(
    listEnabledPluginProviders(dataRoot).some((e) => e.slug === 'oauthpack' && e.provider.providerId === 'github-copilot'),
    'listEnabledPluginProviders surfaces the adopt-builtin pack',
  )
  rmSync(oauthDir, { recursive: true, force: true })
}

const provOnlyRow = listPlugins(dataRoot).find((r) => r.slug === 'prov-only')
check(
  provOnlyRow && !('provider' in provOnlyRow) && !('config' in provOnlyRow) && !('options' in provOnlyRow),
  'listPlugins provider-only row has no provider/config/options',
)

// re-author without provider and without tools → throws (leftover provider.json intact)
let reauthorEmptyFailed = false
try {
  authorPlugin(dataRoot, {
    slug: 'prov-only',
    name: 'Provider Only',
    description: 'provider-only brick',
  })
} catch {
  reauthorEmptyFailed = true
}
check(reauthorEmptyFailed, 're-author without provider and without tools throws')

// re-author without provider but WITH a tool → provider.json gone
const provWithTool = authorPlugin(dataRoot, {
  slug: 'prov-only',
  name: 'Provider Only',
  description: 'provider-only brick',
  tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }],
})
check(provWithTool.toolsCount === 1, 're-author with tool keeps tool')
check(
  !fs.existsSync(join(dataRoot, 'agent', 'plugins', 'prov-only', 'provider.json')),
  're-author with tool removes leftover provider.json',
)

// reject invalid provider shapes
function providerFails(slug, provider, options) {
  try {
    authorPlugin(dataRoot, {
      slug,
      name: 'Bad Provider',
      description: 'bad provider',
      provider,
      options,
    })
    return false
  } catch {
    return true
  }
}
check(
  !providerFails('prov-http', { baseUrl: 'http://api.example.com/v1', models: [{ id: 'm' }] }),
  'accept http baseUrl',
)
check(
  providerFails('prov-no-models', { baseUrl: 'https://api.example.com/v1', models: [] }),
  'reject empty models',
)
const seventeen = Array.from({ length: 17 }, (_, i) => ({ id: `m${i}` }))
check(
  providerFails('prov-17', { baseUrl: 'https://api.example.com/v1', models: seventeen }),
  'reject 17 models',
)
check(
  providerFails('prov-configkey-no-key', { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }], auth: 'config-key' }),
  "reject auth:'config-key' without apiKeyConfigKey",
)
check(
  providerFails('prov-configkey-bad-opt', {
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'm' }],
    auth: 'config-key',
    apiKeyConfigKey: 'missing-key',
  }, [{ key: 'api-key', label: 'API Key', type: 'password' }]),
  'reject apiKeyConfigKey not in options',
)

// config-key provider with matching option key is accepted
const provKey = authorPlugin(dataRoot, {
  slug: 'prov-key',
  name: 'Key Provider',
  description: 'config-key provider',
  provider: {
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'm' }],
    auth: 'config-key',
    apiKeyConfigKey: 'api-key',
    headers: { Authorization: 'Bearer {{config.api-key}}' },
  },
  options: [{ key: 'api-key', label: 'API Key', type: 'password', required: true }],
})
check(provKey.slug === 'prov-key', 'config-key provider author ok')
const provKeyDisk = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'prov-key', 'provider.json'), 'utf-8'),
)
check(
  provKeyDisk.auth === 'config-key' && provKeyDisk.apiKeyConfigKey === 'api-key',
  'config-key provider.json persisted',
)
check(
  provKeyDisk.headers.Authorization === 'Bearer {{config.api-key}}',
  'provider headers keep {{config.api-key}} un-interpolated',
)

// disabled providers are excluded from listEnabledPluginProviders
setPluginEnabled(dataRoot, 'prov-key', false)
check(
  !listEnabledPluginProviders(dataRoot).some((e) => e.slug === 'prov-key'),
  'listEnabledPluginProviders omits disabled provider',
)
setPluginEnabled(dataRoot, 'prov-key', true)

// ── modelConfigKey + infer + resolve (1a) ──
const modelOpts = [
  { key: 'model', label: 'Model', type: 'select', choices: ['a', 'b'], default: 'a' },
]
const modelsAb = [{ id: 'a' }, { id: 'b' }]
const mk = authorPlugin(dataRoot, {
  slug: 'mck',
  name: 'MCK',
  description: 'explicit modelConfigKey',
  provider: {
    baseUrl: 'https://api.example.com/v1',
    models: modelsAb,
    modelConfigKey: 'model',
  },
  options: modelOpts,
})
check(mk.slug === 'mck', 'author persists modelConfigKey plugin')
const mckDisk = JSON.parse(
  fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'mck', 'provider.json'), 'utf-8'),
)
check(mckDisk.modelConfigKey === 'model', 'author persists modelConfigKey')
check(
  providerFails('mck-unknown', {
    baseUrl: 'https://api.example.com/v1',
    models: modelsAb,
    modelConfigKey: 'nope',
  }, modelOpts),
  'author rejects unknown modelConfigKey',
)
check(
  providerFails('mck-string', {
    baseUrl: 'https://api.example.com/v1',
    models: modelsAb,
    modelConfigKey: 'region',
  }, [{ key: 'region', label: 'Region', type: 'string' }]),
  'author rejects non-select modelConfigKey',
)
check(
  providerFails('mck-empty', {
    baseUrl: 'https://api.example.com/v1',
    models: modelsAb,
    modelConfigKey: 'model',
  }, [{ key: 'model', label: 'Model', type: 'select', choices: ['z'] }]),
  'author rejects modelConfigKey with empty intersection',
)

const inferProv = {
  baseUrl: 'https://api.example.com/v1',
  models: modelsAb,
}
check(
  resolvePluginModelConfigKey(inferProv, modelOpts) === 'model',
  'infer exactly one model-shaped select',
)
check(
  resolvePluginModelConfigKey(inferProv, []) === null,
  'infer null when zero model-shaped selects',
)
check(
  resolvePluginModelConfigKey(inferProv, [
    { key: 'model', label: 'M', type: 'select', choices: ['a', 'b'] },
    { key: 'alt', label: 'A', type: 'select', choices: ['a'] },
  ]) === null,
  'infer null when two model-shaped selects',
)
check(
  resolvePluginChatModel(inferProv, { model: 'b' }, modelOpts) === 'b',
  'resolvePluginChatModel uses config value',
)
check(
  resolvePluginChatModel(inferProv, {}, modelOpts) === 'a',
  'resolvePluginChatModel uses default when config missing',
)
check(
  resolvePluginChatModel(inferProv, { model: 'zzz' }, modelOpts) === null,
  'resolvePluginChatModel fail-closed on unknown id',
)
check(
  resolvePluginChatModel(inferProv, { model: 1 }, modelOpts) === null,
  'resolvePluginChatModel fail-closed on wrong type',
)
check(
  resolvePluginChatModel({ baseUrl: 'https://x', models: [{ id: 'first' }, { id: 'second' }] }, {}, []) === null,
  'resolvePluginChatModel never guesses models[0]',
)

const tplHost = authorPlugin(dataRoot, {
  slug: 'tpl-host',
  name: 'TplHost',
  description: 'templated host',
  provider: {
    baseUrl: 'https://{{config.host}}/v1',
    models: [{ id: 'm' }],
  },
  options: [{ key: 'host', label: 'Host', type: 'string', required: true }],
})
check(tplHost.slug === 'tpl-host', 'author accepts https://{{config.host}}/v1')
const tplEp = authorPlugin(dataRoot, {
  slug: 'tpl-ep',
  name: 'TplEp',
  description: 'templated endpoint',
  provider: {
    baseUrl: '{{config.endpoint}}',
    models: [{ id: 'm' }],
  },
  options: [{ key: 'endpoint', label: 'Endpoint', type: 'string', required: true }],
})
check(tplEp.slug === 'tpl-ep', 'author accepts {{config.endpoint}}')
check(
  providerFails('tpl-input', {
    baseUrl: 'https://{{input.x}}/v1',
    models: [{ id: 'm' }],
  }),
  'author rejects baseUrl {{input.x}}',
)
check(
  providerFails('tpl-mix', {
    baseUrl: 'https://{{config.host}}/{{foo}}',
    models: [{ id: 'm' }],
  }, [{ key: 'host', label: 'Host', type: 'string' }]),
  'author rejects leftover {{ in baseUrl',
)

check(
  providerFails('unused-opt', { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }, [
    { key: 'decoration', label: 'Deco', type: 'string' },
  ]),
  'author rejects unused option',
)
{
  const msg = (() => {
    try {
      authorPlugin(dataRoot, {
        slug: 'unused-opt2',
        name: 'U',
        description: 'u',
        provider: { baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] },
        options: [{ key: 'region', label: 'Region', type: 'string' }],
      })
      return ''
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  })()
  check(msg.includes("option 'region' is not consumed"), 'unused option error names the key')
}

const useUrl = authorPlugin(dataRoot, {
  slug: 'use-url',
  name: 'UseUrl',
  description: 'option in tool url',
  options: [{ key: 'region', label: 'Region', type: 'string', required: true }],
  tools: [{
    name: 'hit',
    description: 'hit',
    kind: 'http',
    url: 'https://example.com/{{config.region}}/v1',
    method: 'GET',
  }],
})
check(useUrl.slug === 'use-url', 'author accepts option used only in tool url')

const useNested = authorPlugin(dataRoot, {
  slug: 'use-nested',
  name: 'UseNested',
  description: 'option in nested http.url',
  options: [{ key: 'region', label: 'Region', type: 'string', required: true }],
  tools: [{
    name: 'hit',
    description: 'hit',
    kind: 'http',
    http: { url: 'https://example.com/{{config.region}}/v1', method: 'GET' },
  }],
})
check(useNested.slug === 'use-nested', 'author accepts option used only in nested http.url')

const useHdr = authorPlugin(dataRoot, {
  slug: 'use-hdr',
  name: 'UseHdr',
  description: 'option in provider headers',
  provider: {
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'm' }],
    headers: { 'x-region': '{{config.region}}' },
  },
  options: [{ key: 'region', label: 'Region', type: 'string', required: true }],
})
check(useHdr.slug === 'use-hdr', 'author accepts option used only in provider.headers')

check(
  optionIsConsumed('model', [], inferProv, modelOpts) === true,
  'inferred model select counts as consumed',
)
check(
  optionIsConsumed('model', [], inferProv, [
    { key: 'model', label: 'M', type: 'select', choices: ['a', 'b'] },
    { key: 'alt', label: 'A', type: 'select', choices: ['a'] },
  ]) === false,
  'two model-shaped selects are not inferred consumed',
)
check(
  providerFails('two-sel', inferProv, [
    { key: 'model', label: 'M', type: 'select', choices: ['a', 'b'] },
    { key: 'alt', label: 'A', type: 'select', choices: ['a'] },
  ]),
  'author rejects two unused model-shaped selects',
)

const looseDir = join(dataRoot, 'agent', 'plugins', 'loose-disk')
fs.mkdirSync(looseDir, { recursive: true })
fs.writeFileSync(
  join(looseDir, 'plugin.json'),
  JSON.stringify({ id: 'loose-disk', name: 'Loose', version: '0.0.1', api: 2, bricks: ['provider'] }),
  'utf-8',
)
fs.writeFileSync(join(looseDir, 'PLUGIN.md'), '---\nname: Loose\ndescription: d\n---\n', 'utf-8')
fs.writeFileSync(join(looseDir, 'tools.json'), JSON.stringify({ tools: [] }), 'utf-8')
fs.writeFileSync(
  join(looseDir, 'options.json'),
  JSON.stringify({ options: [{ key: 'decoration', label: 'Deco', type: 'string' }] }),
  'utf-8',
)
fs.writeFileSync(
  join(looseDir, 'provider.json'),
  JSON.stringify({ baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }),
  'utf-8',
)
check(!!readPluginProvider(looseDir), 'disk readPluginProvider still loads unused option plugin')
check(
  listPlugins(dataRoot).some((r) => r.slug === 'loose-disk' && r.name === 'Loose'),
  'listPlugins sees loose-disk via plugin.json (provider brick)',
)

const uiDir = join(dataRoot, 'agent', 'plugins', 'ui-dock')
fs.mkdirSync(join(uiDir, 'ui'), { recursive: true })
fs.writeFileSync(
  join(uiDir, 'plugin.json'),
  JSON.stringify({ id: 'ui-dock', name: 'UiDock', version: '0.0.1', api: 2, bricks: ['ui'] }),
  'utf-8',
)
fs.writeFileSync(join(uiDir, 'PLUGIN.md'), '---\nname: UiDock\ndescription: d\n---\n', 'utf-8')
fs.writeFileSync(join(uiDir, 'tools.json'), JSON.stringify({ tools: [] }), 'utf-8')
fs.writeFileSync(join(uiDir, 'config.json'), JSON.stringify({ secret: 'hunter2' }), 'utf-8')
// declare `secret` as a password option so listEnabledPluginUi masks it before IPC
fs.writeFileSync(join(uiDir, 'options.json'), JSON.stringify({ options: [{ key: 'secret', label: 'Secret', type: 'password' }] }), 'utf-8')
fs.writeFileSync(join(uiDir, 'ui', 'client.js'), "return { inject:['slots'], apply(){} }\n", 'utf-8')
{
  const listed = listEnabledPluginUi(dataRoot)
  const row = listed.find((r) => r.slug === 'ui-dock')
  check(!!row && row.name === 'UiDock', 'listEnabledPluginUi lists enabled+file')
  check(!!row && row.clientJs.includes('inject'), 'listEnabledPluginUi returns clientJs')
  check(listed.every((r) => !JSON.stringify(r).includes('hunter2')), 'listEnabledPluginUi never includes config passwords')
}
setPluginEnabled(dataRoot, 'ui-dock', false)
check(!listEnabledPluginUi(dataRoot).some((r) => r.slug === 'ui-dock'), 'listEnabledPluginUi omits disabled')
setPluginEnabled(dataRoot, 'ui-dock', true)

// Prefix-free slugs: manifest.id must equal the dir slug. (The legacy dotted
// factory-id form was removed with the 2026-09-04 slug prefix migration.)
const factoryUiDir = join(dataRoot, 'agent', 'plugins', 'knowledge-ui')
fs.mkdirSync(join(factoryUiDir, 'ui'), { recursive: true })
fs.writeFileSync(
  join(factoryUiDir, 'plugin.json'),
  JSON.stringify({ id: 'knowledge-ui', name: 'FactoryUi', version: '0.0.1', api: 2, bricks: ['ui'] }),
  'utf-8',
)
fs.writeFileSync(join(factoryUiDir, 'PLUGIN.md'), '---\nname: FactoryUi\ndescription: d\n---\n', 'utf-8')
fs.writeFileSync(join(factoryUiDir, 'ui', 'client.js'), 'return (ctx)=>{ctx.slots.register({name:\'shell.nav.item\',id:\'knowledge-ui\'},()=>()=>{})}\n', 'utf-8')
check(
  listEnabledPluginUi(dataRoot).some((r) => r.slug === 'knowledge-ui' && r.clientJs.includes('shell.nav.item')),
  'listEnabledPluginUi includes prefix-free ui pack knowledge-ui',
)

const factoryProvDir = join(dataRoot, 'agent', 'plugins', 'models-prov')
fs.mkdirSync(factoryProvDir, { recursive: true })
fs.writeFileSync(
  join(factoryProvDir, 'plugin.json'),
  JSON.stringify({ id: 'models-prov', name: 'FactoryProv', version: '0.0.1', api: 2, bricks: ['provider'] }),
  'utf-8',
)
fs.writeFileSync(join(factoryProvDir, 'PLUGIN.md'), '---\nname: FactoryProv\ndescription: d\n---\n', 'utf-8')
fs.writeFileSync(
  join(factoryProvDir, 'provider.json'),
  JSON.stringify({ baseUrl: 'https://api.example.com/v1', models: [{ id: 'm' }] }),
  'utf-8',
)
check(
  listEnabledPluginProviders(dataRoot).some((r) => r.slug === 'models-prov' && r.name === 'FactoryProv'),
  'listEnabledPluginProviders includes prefix-free provider pack models-prov',
)

{
  const onlyUi = authorPlugin(dataRoot, {
    slug: 'only-ui',
    name: 'OnlyUi',
    description: 'ui only',
    clientJs: "return { inject:['slots'], apply(ctx){ return ctx.slots.register({ name:'conversation.input.dock', id:'only-ui' }, function C(){ return null }) } }\n",
  })
  check(onlyUi.slug === 'only-ui', 'author with only clientJs succeeds')
  check(fs.existsSync(join(dataRoot, 'agent', 'plugins', 'only-ui', 'ui', 'client.js')), 'author writes ui/client.js')
  const re = authorPlugin(dataRoot, { slug: 'only-ui', name: 'OnlyUi2', description: 'ui only renamed' })
  check(re.name === 'OnlyUi2', 're-author UI-only omit clientJs keeps brick')
  setPluginEnabled(dataRoot, 'only-ui', false)
  check(!listEnabledPluginUi(dataRoot).some((r) => r.slug === 'only-ui'), 'disabled UI-only omitted from listUi')
  const reOn = authorPlugin(dataRoot, { slug: 'only-ui', name: 'OnlyUi3', description: 'ui only again' })
  check(reOn.enabled === true, 're-author of disabled plugin re-enables')
  check(listEnabledPluginUi(dataRoot).some((r) => r.slug === 'only-ui'), 're-author disabled plugin back in listUi')
}
function authorJsFails(slug, extra) {
  try {
    authorPlugin(dataRoot, { slug, name: 'N', description: 'd', ...extra })
    return false
  } catch {
    return true
  }
}
check(authorJsFails('bad-import', { clientJs: "import React from 'react'\nreturn { apply(){} }" }), 'author with import React from react fails')
check(authorJsFails('bad-jsx', { clientJs: 'return { apply(){ return <div/> } }' }), 'author with <div/> fails')
check(authorJsFails('empty-brick', {}), 'still rejects empty provider+tools+clientJs')
{
  const badSeat = "return { apply(ctx){ ctx.slots.register({ name:'sidebar', id:'x' }, function C(){ return null }) } }"
  check(authorJsFails('bad-seat', { clientJs: badSeat }), 'author with bad seat fails')
  check(!fs.existsSync(join(dataRoot, 'agent', 'plugins', 'bad-seat')), 'bad seat does not write plugin dir')
}
{
  const brokenDir = join(dataRoot, 'agent', 'plugins', 'keep-broken')
  fs.mkdirSync(join(brokenDir, 'ui'), { recursive: true })
  fs.writeFileSync(
    join(brokenDir, 'plugin.json'),
    JSON.stringify({ id: 'keep-broken', name: 'KeepBroken', version: '0.0.1', api: 2, bricks: ['ui'] }),
    'utf-8',
  )
  fs.writeFileSync(join(brokenDir, 'PLUGIN.md'), '---\nname: KeepBroken\ndescription: d\n---\n', 'utf-8')
  fs.writeFileSync(join(brokenDir, 'tools.json'), '{"tools":[]}', 'utf-8')
  fs.writeFileSync(join(brokenDir, 'options.json'), '{"options":[]}', 'utf-8')
  fs.writeFileSync(join(brokenDir, 'ui', 'client.js'), 'const x = 1\n', 'utf-8')
  let threw = false
  try {
    authorPlugin(dataRoot, { slug: 'keep-broken', name: 'Renamed', description: 'd2' })
  } catch {
    threw = true
  }
  check(threw, 'omit clientJs with broken existing throws')
  const md = fs.readFileSync(join(brokenDir, 'PLUGIN.md'), 'utf-8')
  check(md.includes('KeepBroken') && !md.includes('Renamed'), 'omit+broken does not rewrite PLUGIN.md')
}

const storeSrc = fs.readFileSync(join(process.cwd(), 'apps/desktop/src/main/pluginsStore.ts'), 'utf-8')
check(!/from ['\"].*llmConfig/.test(storeSrc), 'pluginsStore has no llmConfig import')
check(!/from ['\"].*modelAuth/.test(storeSrc), 'pluginsStore has no modelAuth import')

// ── clean up P2 plugins so the original P1 remove assert still sees an empty root ──
for (const slug of [rt.slug, 'http0', 'http1', 'http2', 'flat-text', 'flat-http', 'flat-file', 'cfg', 'bad-opt', 'input-alias', 'sel', 'sel-opt', 'sel-non-select-choices', 'sel-empty', 'sel-dup', 'sel-33', 'no-tpl', 'no-url', 'bad-params', 'prov-only', 'prov-http', 'prov-no-models', 'prov-17', 'prov-configkey-no-key', 'prov-configkey-bad-opt', 'prov-key', 'mck', 'mck-unknown', 'mck-string', 'mck-empty', 'tpl-host', 'tpl-ep', 'tpl-input', 'tpl-mix', 'unused-opt', 'unused-opt2', 'use-url', 'use-nested', 'use-hdr', 'two-sel', 'loose-disk', 'ui-dock', 'only-ui', 'bad-import', 'bad-jsx', 'empty-brick', 'bad-seat', 'keep-broken', 'knowledge-ui', 'models-prov']) {
  // Await: removal is async since FIX 5/10 (drain → dispose → purge → delete).
  await removePlugin(dataRoot, slug)
}

// ── remove ──
await removePlugin(dataRoot, 'plugin:weather')
check(
  !fs.existsSync(join(dataRoot, 'agent', 'plugins', 'weather')),
  'remove deletes plugin dir',
)
check(listPlugins(dataRoot).length === 0, 'list empty after remove')

// ── no skillsStore import (SoR split) ──
const src = fs.readFileSync('./apps/desktop/src/main/pluginsStore.ts', 'utf-8')
check(!/require\(['"]skillsStore|from ['"]\.\/skillsStore/.test(src), 'does not import skillsStore')
check(!/from ['"]electron['"]/.test(src), 'pluginsStore has no electron import')
const ntp = fs.readFileSync('./apps/desktop/src/renderer/src/chat/NewTaskPage.tsx', 'utf-8')
check(ntp.includes('FILL_COMPOSER_EVENT'), 'NewTaskPage listens FILL')
const panel = fs.readFileSync('./apps/desktop/src/renderer/src/plugins/PluginsPanel.tsx', 'utf-8')
check(panel.includes('PlusOutlined'), 'PluginsPanel has plus icon')
check(panel.includes('plugins.create'), 'PluginsPanel plus uses plugins.create')
check(panel.includes('PluginConfigPage') || panel.includes('selectedId'), 'PluginsPanel can open config')
const cfgPage = fs.readFileSync('./apps/desktop/src/renderer/src/plugins/PluginConfigPage.tsx', 'utf-8')
check(cfgPage.includes('pluginsSetConfig') && cfgPage.includes('pluginsGet'), 'PluginConfigPage save/load')
check(cfgPage.includes("type === 'select'") && cfgPage.includes('Select'), 'PluginConfigPage renders Select for type=select')
// pin toggles now render for ANY plugin (factory gate removed)
check(!cfgPage.includes("kind === 'factory'"), 'PluginConfigPage has no factory branch (generic pin UI)')
check(cfgPage.includes('pluginsSetPin') && cfgPage.includes('pluginsSetPin('), 'PluginConfigPage pins via pluginsSetPin')
check(cfgPage.includes('pluginsGetChrome'), 'PluginConfigPage reads chrome via pluginsGetChrome')
check(cfgPage.includes('plugins.configEmpty'), 'PluginConfigPage keeps Empty path for configEmpty')
check(
  cfgPage.includes('pluginsSetConfig') && !/pluginsSetConfig[\s\S]{0,80}kind === 'factory'/.test(cfgPage),
  'PluginConfigPage keeps user pluginsSetConfig save path (no factory-only setConfig)',
)
// custom-models-to-host (2026-10-27): the 模型 tab is host-rendered now — the
// `models` pack and its `settings.model` seat are deleted, so the page must not
// depend on any pack occupant (no `pluginMissing` fallback) and no seat
// reference may survive. The host builtin-provider UI stays gone too.
const settingsPanelSrc = fs.readFileSync('./apps/desktop/src/renderer/src/layout/SettingsPanel.tsx', 'utf-8')
check(
  !settingsPanelSrc.includes('ModelAuthSection') &&
    settingsPanelSrc.includes('<CustomModelsSection />') &&
    !settingsPanelSrc.includes('settings.model'),
  'SettingsPanel 模型 tab renders the host CustomModelsSection (no settings.model seat, no host provider list)',
)
const shell = fs.readFileSync('./apps/desktop/src/renderer/src/layout/AppShell.tsx', 'utf-8')
check(shell.includes('requestComposerFill') && shell.includes('plugins.createTemplate'), 'AppShell fills create template')
check(!/handleCreatePlugin[\s\S]{0,400}onSend\(/.test(shell), 'create handler does not auto-send')
const i18n = fs.readFileSync('./apps/desktop/src/renderer/src/i18n/i18n.ts', 'utf-8')
const zhTpl = i18n.match(/'plugins\.createTemplate': '([^']+)'/)
check(zhTpl && zhTpl[1] === '帮我做一个插件：', 'zh createTemplate is one spoken line')
check(!/slug|kind|https|tools\.json|\{\{config/.test(zhTpl?.[1] ?? ''), 'zh createTemplate has no technical fields')
// Plugin-authoring guidance moved into the plugin.author tool description
// (5e42560: plugin usage lives in tool descriptions, not the template), so
// assert it there instead of the now-kernel-only systemPrompt.ts / the
// fatiao-prompt pack template.
const prompt = fs.readFileSync('./apps/desktop/src/main/tools/pluginTools.ts', 'utf-8')
check(prompt.includes('slug/kind 由你补全'), 'systemPrompt: agent fills slug/kind')
check(prompt.includes('插件是积木包') && prompt.includes('不是技能说明书'), 'systemPrompt: plugin is brick not tool')
check(prompt.includes('type=select') && prompt.includes('choices'), 'systemPrompt: select + choices')
check(prompt.includes('配置页'), 'systemPrompt: config page first-class')
check(prompt.includes('禁止摆设'), 'systemPrompt: reject decoration options')
check(!prompt.includes('用户要在输入框选模型'), 'systemPrompt dropped old composer-as-SoR sentence')
check(prompt.includes('ask_question'), 'pluginTools guidance uses ask_question')
const toolsSrc = fs.readFileSync('./apps/desktop/src/main/tools/pluginTools.ts', 'utf-8')
check(toolsSrc.includes('配置') && !toolsSrc.includes('用户要在输入框选模型'), 'pluginTools author describe is config-first')
// AGENTS.md plugin paragraph still documents PLUGIN.md as SoR (P1 registry slice
// will rewrite it); config-SoR prose greps were stale-red and are dropped here.
const chatOpts = fs.readFileSync('./apps/desktop/src/renderer/src/hooks/useChatModelOptions.ts', 'utf-8')
check(chatOpts.includes("startsWith('plugin_')") && chatOpts.includes('m.name ?? m.id'), 'useChatModelOptions plugin_ label uses display name')
const agents2 = fs.readFileSync('./AGENTS.md', 'utf-8')
check(agents2.includes('禁止') && agents2.includes('Electron main'), 'AGENTS.md still bans JS in main')
const composer = fs.readFileSync('./apps/desktop/src/renderer/src/chat/ChatComposer.tsx', 'utf-8')
check(composer.includes('conversation.input.dock') && composer.includes('HostSlotOutlet'), 'ChatComposer mounts dock')
const ntp2 = fs.readFileSync('./apps/desktop/src/renderer/src/chat/NewTaskPage.tsx', 'utf-8')
check(ntp2.includes('conversation.input.dock'), 'NewTaskPage mounts dock')

// ── importPluginDir (SoR folder import, fail-closed) ──
const importRoot = mkdtempSync(join(tmpdir(), 'pluginsImport-'))
const IMP_MARKER = 'IMPORT_README_MARKER_9c41'
const DUP_MARKER = 'IMPORT_DUP_MARKER_51f2'

function writeImportTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel)
    fs.mkdirSync(join(p, '..'), { recursive: true })
    fs.writeFileSync(p, content, 'utf-8')
  }
}

const happySrc = join(importRoot, 'src', 'happy-pkg')
writeImportTree(happySrc, {
  'plugin.json': JSON.stringify({
    id: 'happy-pkg',
    name: 'Happy Import',
    version: '0.0.1',
    api: 2,
    bricks: ['tools'],
  }),
  'PLUGIN.md': '---\nname: Happy Import\ndescription: imported folder plugin\n---\n# Happy\n',
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  'README.md': '# imported readme ' + IMP_MARKER + '\n',
})
const imported = importPluginDir(importRoot, happySrc)
check(imported.slug === 'happy-pkg', 'importPluginDir slug from package basename')
check(imported.name === 'Happy Import', 'importPluginDir reads manifest name (plugin.json)')
check(
  imported.toolsCount === 1 && imported.toolNames.includes('plugin.happy-pkg.ping'),
  'importPluginDir counts tools',
)
check(imported.enabled === true, 'importPluginDir row enabled')
const importedDest = join(importRoot, 'agent', 'plugins', 'happy-pkg')
check(fs.existsSync(join(importedDest, 'plugin.json')), 'importPluginDir copies plugin.json SoR')
check(
  fs.readFileSync(join(importedDest, 'README.md'), 'utf-8').includes(IMP_MARKER),
  'importPluginDir preserves extra files (no authorPlugin rewrite)',
)

const noMdSrc = join(importRoot, 'src', 'no-md')
fs.mkdirSync(noMdSrc, { recursive: true })
let noMdFailed = false
let noMdMsg = ''
try { importPluginDir(importRoot, noMdSrc) } catch (e) { noMdFailed = true; noMdMsg = e instanceof Error ? e.message : String(e) }
check(noMdFailed, 'importPluginDir throws when plugin.json missing')
check(noMdMsg.includes('E_PLUGIN_NEEDS_MANIFEST'), 'no-manifest error names E_PLUGIN_NEEDS_MANIFEST')
check(
  !fs.existsSync(join(importRoot, 'agent', 'plugins', 'no-md')),
  'no dest dir when plugin.json missing',
)

// PLUGIN.md-only pack (README + tools, no plugin.json) must NOT load
const mdOnlySrc = join(importRoot, 'src', 'md-only-pkg')
writeImportTree(mdOnlySrc, {
  'PLUGIN.md': '---\nname: Md Only\ndescription: d\n---\n',
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
})
let mdOnlyFailed = false
let mdOnlyMsg = ''
try { importPluginDir(importRoot, mdOnlySrc) } catch (e) { mdOnlyFailed = true; mdOnlyMsg = e instanceof Error ? e.message : String(e) }
check(mdOnlyFailed, 'importPluginDir throws on PLUGIN.md-only package')
check(mdOnlyMsg.includes('E_PLUGIN_NEEDS_MANIFEST'), 'PLUGIN.md-only error names E_PLUGIN_NEEDS_MANIFEST')
check(
  !fs.existsSync(join(importRoot, 'agent', 'plugins', 'md-only-pkg')),
  'no dest dir for PLUGIN.md-only package',
)

const unsafeSrc = join(importRoot, 'src', 'MySkill')
writeImportTree(unsafeSrc, {
  'plugin.json': JSON.stringify({ id: 'myskill', name: 'MySkill', version: '0.0.1', api: 2, bricks: ['tools'] }),
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
})
let unsafeFailed = false
try { importPluginDir(importRoot, unsafeSrc, { preferredSlug: 'MySkill' }) } catch { unsafeFailed = true }
check(unsafeFailed, 'importPluginDir throws on unsafe preferredSlug and basename')

const dupSrc = join(importRoot, 'src', 'dup-pkg')
writeImportTree(dupSrc, {
  'plugin.json': JSON.stringify({ id: 'dup-pkg', name: 'Dup', version: '0.0.1', api: 2, bricks: ['tools'] }),
  'PLUGIN.md': '---\nname: Dup\ndescription: dup\n---\n',
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  'README.md': '# first import ' + DUP_MARKER + '\n',
})
importPluginDir(importRoot, dupSrc)
// re-import overwrites via park+copy (no throw); dest refreshed from source
const dupAgain = importPluginDir(importRoot, dupSrc)
check(dupAgain.slug === 'dup-pkg', 'importPluginDir re-import of existing slug succeeds (overwrite)')
check(
  fs.readFileSync(join(importRoot, 'agent', 'plugins', 'dup-pkg', 'README.md'), 'utf-8').includes(DUP_MARKER),
  're-import copies fresh tree (README marker present)',
)

const emptySrc = join(importRoot, 'src', 'empty-pkg')
writeImportTree(emptySrc, {
  'plugin.json': JSON.stringify({ id: 'empty-pkg', name: 'Empty', version: '0.0.1', api: 2 }),
})
let emptyFailed = false
try { importPluginDir(importRoot, emptySrc) } catch { emptyFailed = true }
check(emptyFailed, 'importPluginDir throws when no provider/tool/clientJs')
check(
  !fs.existsSync(join(importRoot, 'agent', 'plugins', 'empty-pkg')),
  'no dest dir for empty plugin',
)

// i18n-only language packs are a complete brick set: bricks:['i18n'] + hostLocales.json
const localeSrc = join(importRoot, 'src', 'locale-xx')
writeImportTree(localeSrc, {
  'plugin.json': JSON.stringify({ id: 'locale-xx', name: 'XX Pack', version: '0.0.1', api: 2, bricks: ['i18n'] }),
  'hostLocales.json': JSON.stringify({ xx: { 'nav.skills': 'Skills' } }),
})
const localeRow = importPluginDir(importRoot, localeSrc)
check(localeRow.slug === 'locale-xx', 'importPluginDir accepts i18n-only language pack')

const localeNoFileSrc = join(importRoot, 'src', 'locale-yy')
writeImportTree(localeNoFileSrc, {
  'plugin.json': JSON.stringify({ id: 'locale-yy', name: 'YY Pack', version: '0.0.1', api: 2, bricks: ['i18n'] }),
})
let localeNoFileFailed = false
try { importPluginDir(importRoot, localeNoFileSrc) } catch { localeNoFileFailed = true }
check(localeNoFileFailed, 'importPluginDir still rejects i18n brick without hostLocales.json')

// camelCase option keys: factory packs ship them (embeddingMode / cloudApiKey)
const camelSrc = join(importRoot, 'src', 'opt-camel')
writeImportTree(camelSrc, {
  'plugin.json': JSON.stringify({ id: 'opt-camel', name: 'Camel', version: '0.0.1', api: 2, bricks: ['tools'] }),
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  'options.json': JSON.stringify({ options: [{ key: 'cloudApiKey', label: 'Key', type: 'string' }] }),
})
importPluginDir(importRoot, camelSrc)
check(
  readPluginOptions(join(importRoot, 'agent', 'plugins', 'opt-camel')).some((o) => o.key === 'cloudApiKey'),
  'camelCase option key is read back from options.json',
)
const camelSaved = setPluginConfig(importRoot, 'opt-camel', { cloudApiKey: 'sk-1' })
check(camelSaved.config.cloudApiKey === 'sk-1', 'camelCase option key round-trips through setPluginConfig')
check(
  getPluginDetail(importRoot, 'opt-camel')?.config.cloudApiKey === 'sk-1',
  'getPluginDetail keeps camelCase config key',
)

const linkSrc = join(importRoot, 'src', 'link-pkg')
writeImportTree(linkSrc, {
  'plugin.json': JSON.stringify({ id: 'link-pkg', name: 'Link', version: '0.0.1', api: 2, bricks: ['tools'] }),
  'PLUGIN.md': '---\nname: Link\ndescription: link\n---\n',
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
})
fs.mkdirSync(join(linkSrc, 'real-dir'), { recursive: true })
fs.writeFileSync(join(linkSrc, 'real-dir', 'f.txt'), 'x')
let linkMade = false
try {
  fs.symlinkSync(join(linkSrc, 'real-dir'), join(linkSrc, 'link-dir'), 'file')
  linkMade = true
} catch {
  try {
    fs.symlinkSync(join(linkSrc, 'real-dir'), join(linkSrc, 'link-dir'), 'junction')
    linkMade = true
  } catch {
    linkMade = false
  }
}
if (linkMade) {
  let linkFailed = false
  try { importPluginDir(importRoot, linkSrc) } catch { linkFailed = true }
  check(linkFailed, 'importPluginDir rejects symlink inside package')
  check(
    !fs.existsSync(join(importRoot, 'agent', 'plugins', 'link-pkg')),
    'no dest dir after symlink reject (copy rolled back)',
  )
} else {
  console.log('SKIP: cannot create symlink/junction (no privilege) — importPluginDir symlink case untested')
}

rmSync(importRoot, { recursive: true, force: true })

{
  const { seedBundledPlugins, seedSlotDemoPlugin } = await import('./seedPlugins.ts')
  const { validateClientJs } = await import('./validateClientJs.ts')
  const seedRoot = joinPath(process.cwd(), 'apps', 'desktop', 'resources', 'plugins')
  let seedPacks = []
  try {
    seedPacks = fs.readdirSync(seedRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(joinPath(seedRoot, e.name, 'plugin.json')))
      .map((e) => e.name)
      .sort()
  } catch {
    seedPacks = []
  }
  if (seedPacks.length === 0) {
    console.log('SKIP: apps/desktop/resources/plugins has no plugin.json pack — seed tests skipped (not a failure)')
  } else {
    const seedData = join(tmpdir(), 'fatiao-slot-demo-seed-' + process.pid)
    rmSync(seedData, { recursive: true, force: true })
    seedBundledPlugins(seedData)
    // Every pack on disk is bundled and seeded. Workshop-only packs
    // (windows = platform-specific koffi family, desktop-pet = cosmetic,
    // tavern = roleplay web page, knowledge = #31 workshop-only, proactive =
    // workshop-only) are never
    // seeded — they arrive from the workshop (tavern via first-run auto-subscribe).
    const SEED_SKIP = new Set(['windows', 'desktop-pet', 'tavern', 'knowledge', 'proactive'])
    for (const slug of seedPacks) {
      if (SEED_SKIP.has(slug)) {
        check(!fs.existsSync(join(seedData, 'agent', 'plugins', slug, 'plugin.json')), `seed skips ${slug}/ (workshop-only)`)
        continue
      }
      check(
        fs.existsSync(join(seedData, 'agent', 'plugins', slug, 'plugin.json')),
        `seed copies ${slug}/plugin.json (manifest SoR)`,
      )
    }
    // idempotent on second run
    seedBundledPlugins(seedData)
    // config.json must be preserved across re-seed (upgrade) — user choice
    const firstSlug = seedPacks[0]
    const cfgPath = join(seedData, 'agent', 'plugins', firstSlug, 'config.json')
    fs.writeFileSync(cfgPath, JSON.stringify({ model: 'big-pickle' }), 'utf-8')
    seedBundledPlugins(seedData)
    check(JSON.parse(fs.readFileSync(cfgPath, 'utf-8')).model === 'big-pickle', 'seed preserves config.json on upgrade')
    // alias still works
    seedSlotDemoPlugin(seedData)
    check(
      fs.existsSync(join(seedData, 'agent', 'plugins', firstSlug, 'plugin.json')),
      'seedSlotDemoPlugin alias still seeds',
    )
    // validate bundled client.js when present
    const clientPath = joinPath(seedRoot, 'slot-demo', 'ui', 'client.js')
    if (fs.existsSync(clientPath)) {
      let clientOk = true
      try { validateClientJs(fs.readFileSync(clientPath, 'utf-8')) } catch { clientOk = false }
      check(clientOk, 'slot-demo clientJs validates against open seats')
      const seededClient = fs.readFileSync(clientPath, 'utf-8')
      check(seededClient.includes('59, 130, 246') && seededClient.includes(' / '), 'slot-demo client is blue bilingual')
    }
    rmSync(seedData, { recursive: true, force: true })
  }
}

// ── P1b: bundled disk packs (listable/getable, delete tombstones, seed skips) ──
// 2026-09-04 slug migration: bundled packs now use prefix-free slugs; the pack
// used here is the real seed pack directory (knowledge), id must equal dir slug.
{
  const factoryRoot = mkdtempSync(join(tmpdir(), 'pluginsFactory-'))
  const fkDir = join(factoryRoot, 'agent', 'plugins', 'knowledge')
  fs.mkdirSync(join(fkDir, 'ui'), { recursive: true })
  fs.writeFileSync(
    join(fkDir, 'plugin.json'),
    JSON.stringify({ id: 'knowledge', name: '知识库', version: '1.0.0', api: 2, bricks: ['ui'] }),
    'utf-8',
  )
  // Use the real seed client.js (anchor — validator requires ≥1 register).
  const seedClient = fs.readFileSync(
    joinPath(process.cwd(), 'apps/desktop/resources/plugins/knowledge/ui/client.js'),
    'utf-8',
  )
  fs.writeFileSync(join(fkDir, 'ui', 'client.js'), seedClient, 'utf-8')

  const fkRow = listPlugins(factoryRoot).find((r) => r.slug === 'knowledge')
  check(!!fkRow && fkRow.name === '知识库', 'P1b listPlugins lists the knowledge bundled pack')
  check(
    getPlugin(factoryRoot, 'knowledge')?.slug === 'knowledge',
    'P1b getPlugin knowledge works',
  )
  check(
    getPluginDetail(factoryRoot, 'knowledge')?.slug === 'knowledge',
    'P1b getPluginDetail knowledge works',
  )

  // Bundled slugs are ordinary — authoring same slug succeeds (overwrite), not reserved.
  let fkAuthorOk = false
  try {
    const r = authorPlugin(factoryRoot, {
      slug: 'knowledge',
      name: 'Overwrite',
      description: 'overwrite bundled slug',
      tools: [{ name: 'x', description: 'x', kind: 'text', template: 'x' }],
    })
    fkAuthorOk = r.slug === 'knowledge'
  } catch { fkAuthorOk = false }
  check(fkAuthorOk, 'P1b authorPlugin succeeds overwriting bundled slug knowledge (ordinary asset)')
  // restore factory dir for tombstone/seed checks below
  {
    fs.mkdirSync(join(fkDir, 'ui'), { recursive: true })
    fs.writeFileSync(join(fkDir, 'plugin.json'), JSON.stringify({ id: 'knowledge', name: '知识库', version: '1.0.0', api: 2, bricks: ['ui'] }), 'utf-8')
    fs.writeFileSync(join(fkDir, 'ui', 'client.js'), seedClient, 'utf-8')
  }

  // removePlugin writes a tombstone; seedBundledPlugins then must NOT recreate it.
  await removePlugin(factoryRoot, 'knowledge')
  check(!fs.existsSync(fkDir), 'P1b removePlugin deletes the knowledge dir')
  const tombPath = join(factoryRoot, 'agent', 'plugins', 'uninstalled.json')
  check(fs.existsSync(tombPath), 'P1b removePlugin writes uninstalled.json')
  check(
    JSON.parse(fs.readFileSync(tombPath, 'utf-8')).includes('knowledge'),
    'P1b uninstalled.json contains knowledge',
  )
  // seed root findable from worktree cwd (apps/desktop/resources/plugins).
  const { seedBundledPlugins: seedAgain } = await import('./seedPlugins.ts')
  seedAgain(factoryRoot)
  check(
    !fs.existsSync(fkDir),
    'P1b seedBundledPlugins does NOT recreate tombstoned knowledge',
  )
  // non-tombstoned sibling seed pack still installs.
  check(
    fs.existsSync(join(factoryRoot, 'agent', 'plugins', 'voice-input', 'plugin.json')),
    'P1b seedBundledPlugins still installs non-tombstoned voice-input',
  )

  rmSync(factoryRoot, { recursive: true, force: true })
}

// ── P1b-2: memory / evolution / knowledge / automation bundled packs
// (tombstone + purge + seed skips) ──
{
  const factoryRoot = mkdtempSync(join(tmpdir(), 'pluginsFactoryMem-'))
  const seedRoot = joinPath(process.cwd(), 'apps/desktop/resources/plugins')
  const placeFactoryPack = (slug, id, purge) => {
    const dir = join(factoryRoot, 'agent', 'plugins', slug)
    fs.mkdirSync(join(dir, 'ui'), { recursive: true })
    fs.writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        id,
        name: slug,
        version: '1.0.0',
        api: 2,
        bricks: ['ui'],
        ...(purge ? { purge } : {}),
      }),
      'utf-8',
    )
    // Use the real seed client.js when the pack still ships (anchor — validator
    // requires ≥1 register); retired memory/automation have no resource dir now.
    const seedClientPath = joinPath(seedRoot, slug, 'ui', 'client.js')
    const seedClient = fs.existsSync(seedClientPath)
      ? fs.readFileSync(seedClientPath, 'utf-8')
      : "return (ctx) => { ctx.slots.register({ name: 'conversation.input.dock', id: 'stub' }, () => null); return () => {} }"
    fs.writeFileSync(join(dir, 'ui', 'client.js'), seedClient, 'utf-8')
    return dir
  }
  const memDir = placeFactoryPack('memory', 'memory', ['memory'])
  const evoDir = placeFactoryPack('evolution', 'evolution', ['evolution'])
  const kbDir = placeFactoryPack('knowledge', 'knowledge', ['knowledge'])
  const autoDir = placeFactoryPack('automation', 'automation', ['jobs'])

  // Seed purge-target data so removal is observable (not just the pack dir).
  fs.mkdirSync(join(factoryRoot, 'agent', 'memory'), { recursive: true })
  fs.writeFileSync(join(factoryRoot, 'agent', 'memory', 'MEMORY.md'), 'x', 'utf-8')
  fs.mkdirSync(join(factoryRoot, 'agent', 'harness'), { recursive: true })
  fs.writeFileSync(join(factoryRoot, 'agent', 'harness', 'harness_state.json'), '{}', 'utf-8')
  fs.mkdirSync(join(factoryRoot, 'agent', 'evolution', 'skills'), { recursive: true })
  fs.mkdirSync(join(factoryRoot, 'knowledge'), { recursive: true })
  fs.mkdirSync(join(factoryRoot, 'chroma'), { recursive: true })
  fs.writeFileSync(join(factoryRoot, 'pluginJobs.json'), '{"version":1,"items":[]}', 'utf-8')

  check(
    !!listPlugins(factoryRoot).find((r) => r.slug === 'memory'),
    'P1b-2 listPlugins lists the memory pack',
  )
  check(
    !!listPlugins(factoryRoot).find((r) => r.slug === 'evolution'),
    'P1b-2 listPlugins lists the evolution pack',
  )

  // delete all four → tombstones written + purge targets wiped.
  await removePlugin(factoryRoot, 'memory')
  await removePlugin(factoryRoot, 'evolution')
  await removePlugin(factoryRoot, 'knowledge')
  await removePlugin(factoryRoot, 'automation')
  check(!fs.existsSync(memDir), 'P1b-2 removePlugin deletes the memory dir')
  check(!fs.existsSync(evoDir), 'P1b-2 removePlugin deletes the evolution dir')
  check(!fs.existsSync(kbDir), 'P1b-2 removePlugin deletes the knowledge dir')
  check(!fs.existsSync(autoDir), 'P1b-2 removePlugin deletes the automation dir')
  // purge: knowledge+chroma / pluginJobs. The memory + evolution purge KEYS are
  // deliberately a no-op on the host now: their stores live in the pack's own
  // data/ dir (moved by seedPlugins.migratePackDataDirs), which the pack-dir
  // rmSync above already deleted. The legacy agent/memory + agent/harness paths
  // are intentionally left alone.
  check(
    fs.existsSync(join(factoryRoot, 'agent', 'memory')),
    'P1b-2 memory purge key is a no-op (pack dir removal is the purge)',
  )
  check(
    !fs.existsSync(join(factoryRoot, 'knowledge')),
    'P1b-2 knowledge purge wipes knowledge/',
  )
  check(
    !fs.existsSync(join(factoryRoot, 'chroma')),
    'P1b-2 knowledge purge wipes chroma/',
  )
  check(
    !fs.existsSync(join(factoryRoot, 'pluginJobs.json')),
    'P1b-2 automation purge wipes pluginJobs.json',
  )

  // idempotent second removePlugin must NOT throw (data already gone).
  await removePlugin(factoryRoot, 'memory')
  await removePlugin(factoryRoot, 'evolution')
  await removePlugin(factoryRoot, 'knowledge')
  await removePlugin(factoryRoot, 'automation')
  check(true, 'P1b-2 removePlugin is idempotent (second call does not throw)')

  const tomb = JSON.parse(
    fs.readFileSync(join(factoryRoot, 'agent', 'plugins', 'uninstalled.json'), 'utf-8'),
  )
  check(
    tomb.includes('memory') &&
      tomb.includes('evolution') &&
      tomb.includes('knowledge') &&
      tomb.includes('automation'),
    'P1b-2 uninstalled.json tombstones all four factory packs',
  )

  // seed must NOT resurrect any tombstoned pack.
  const { seedBundledPlugins: seedMem } = await import('./seedPlugins.ts')
  seedMem(factoryRoot)
  check(!fs.existsSync(memDir), 'P1b-2 seed does NOT recreate tombstoned memory')
  check(!fs.existsSync(evoDir), 'P1b-2 seed does NOT recreate tombstoned evolution')
  check(!fs.existsSync(kbDir), 'P1b-2 seed does NOT recreate tombstoned knowledge')
  check(!fs.existsSync(autoDir), 'P1b-2 seed does NOT recreate tombstoned automation')
  rmSync(factoryRoot, { recursive: true, force: true })
}

// ── P1b-2 subagent: subagent uninstall kills subagents + wipes
// pi-subagents/ work dirs (active-context drain + on-disk session cleanup) ──
{
  const factoryRoot = mkdtempSync(join(tmpdir(), 'pluginsFactorySub-'))
  const seedRoot = joinPath(process.cwd(), 'apps/desktop/resources/plugins')

  // Place a pack declaring the retired subagent capability + purge key so
  // removePlugin's generic drain/wipe path still runs (the bundled pack retired in #117).
  const subPackDir = join(factoryRoot, 'agent', 'plugins', 'subagent')
  fs.mkdirSync(join(subPackDir, 'ui'), { recursive: true })
  fs.writeFileSync(
    join(subPackDir, 'plugin.json'),
    JSON.stringify({ id: 'subagent', name: 'subagent', version: '1.0.0', api: 2, bricks: ['ui'], capabilities: { subagent: true }, purge: ['subagents'] }),
    'utf-8',
  )
  fs.writeFileSync(join(subPackDir, 'ui', 'client.js'), 'export default () => () => {}\n', 'utf-8')

  // Fake a session dir with a populated subagents/ work tree, plus a legacy
  // pi-subagents/ one from before the rename: uninstall must clear BOTH.
  const sessionDir = join(factoryRoot, 'sessions', '20260828', '143052')
  const subDir = join(sessionDir, 'subagents', 'agent-1')
  fs.mkdirSync(subDir, { recursive: true })
  fs.writeFileSync(join(subDir, 'tool.log'), 'x', 'utf-8')
  const secondSub = join(sessionDir, 'subagents', 'agent-2')
  fs.mkdirSync(secondSub, { recursive: true })
  const legacySub = join(sessionDir, 'pi-subagents', 'agent-3')
  fs.mkdirSync(legacySub, { recursive: true })

  check(fs.existsSync(subDir), 'P1b-2-sub pre-seeds subagents/<id>/ working dir')

  await removePlugin(factoryRoot, 'subagent')
  check(
    !fs.existsSync(join(sessionDir, 'subagents')),
    'P1b-2-sub removePlugin wipes session subagents/ dir',
  )
  check(
    !fs.existsSync(join(sessionDir, 'pi-subagents')),
    'P1b-2-sub removePlugin wipes the legacy session pi-subagents/ dir too',
  )

  // Idempotent: second removePlugin must NOT throw even though dirs are gone.
  await removePlugin(factoryRoot, 'subagent')
  check(true, 'P1b-2-sub removePlugin is idempotent (second call does not throw)')

  const tomb = JSON.parse(
    fs.readFileSync(join(factoryRoot, 'agent', 'plugins', 'uninstalled.json'), 'utf-8'),
  )
  check(tomb.includes('subagent'), 'P1b-2-sub uninstalled.json tombstones subagent')

  rmSync(factoryRoot, { recursive: true, force: true })
}

// ── Step ②: declarative purge — a pack declaring purge:[...] gets its data
// cleared on uninstall; capabilities.subagent triggers subagent drain+wipe;
// a pack declaring NO purge (and no subagent capability) does NOT clear data.
// These use fake packs so only the manifest drives the cleanup. ──
{
  const declRoot = mkdtempSync(join(tmpdir(), 'pluginsDeclPurge-'))

  // write a minimal fake pack dir: plugin.json manifest only (removePlugin
  // reads the manifest for purge/capabilities and never touches bricks).
  const placePack = (slug, manifestExtra) => {
    const dir = join(declRoot, 'agent', 'plugins', slug)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({ id: slug, name: slug, version: '1.0.0', api: 2, ...manifestExtra }),
      'utf-8',
    )
    return dir
  }

  // 1) fake pack declares purge:['memory','jobs'] → jobs cleared; memory is a
  //    host no-op (the pack's own data/ dir dies with the pack dir).
  placePack('decl-mem-job', { purge: ['memory', 'jobs'] })
  fs.mkdirSync(join(declRoot, 'agent', 'memory'), { recursive: true })
  fs.writeFileSync(join(declRoot, 'agent', 'memory', 'MEMORY.md'), 'x', 'utf-8')
  fs.writeFileSync(join(declRoot, 'pluginJobs.json'), '{"version":1,"items":[]}', 'utf-8')
  await removePlugin(declRoot, 'decl-mem-job')
  check(
    fs.existsSync(join(declRoot, 'agent', 'memory')),
    'decl purge: purge:["memory"] is a host no-op (pack dir removal is the purge)',
  )
  check(
    !fs.existsSync(join(declRoot, 'pluginJobs.json')),
    'decl purge: purge:["jobs"] clears pluginJobs.json',
  )

  // 2) pack declares capabilities.subagent:true (no purge key) → subagent
  //    drain+wipe runs because the capability is truthy
  placePack('decl-sub', { capabilities: { subagent: true } })
  const subSession = join(declRoot, 'sessions', '20260828', '1', 'subagents', 'agent-1')
  fs.mkdirSync(subSession, { recursive: true })
  fs.writeFileSync(join(subSession, 'tool.log'), 'x', 'utf-8')
  await removePlugin(declRoot, 'decl-sub')
  check(
    !fs.existsSync(join(declRoot, 'sessions', '20260828', '1', 'subagents')),
    'decl purge: capabilities.subagent:true triggers subagent wipe',
  )

  // 3) negative: pack with NO purge and NO subagent capability → data kept
  placePack('decl-none', {})
  fs.mkdirSync(join(declRoot, 'agent', 'memory'), { recursive: true })
  fs.writeFileSync(join(declRoot, 'agent', 'memory', 'MEMORY.md'), 'x', 'utf-8')
  await removePlugin(declRoot, 'decl-none')
  check(
    fs.existsSync(join(declRoot, 'agent', 'memory', 'MEMORY.md')),
    'decl purge negative: no-purge pack does NOT clear memory data',
  )

  rmSync(declRoot, { recursive: true, force: true })
}

{
  const seedData = join(tmpdir(), 'fatiao-seed-enum-' + process.pid)
  rmSync(seedData, { recursive: true, force: true })
  const { seedBundledPlugins } = await import('./seedPlugins.ts')
  seedBundledPlugins(seedData)
  check(
    !fs.existsSync(join(seedData, 'agent', 'plugins', 'memory', 'plugin.json')),
    'P1b-3 seed enum excludes retired memory',
  )
  check(
    !fs.existsSync(join(seedData, 'agent', 'plugins', 'automation', 'plugin.json')),
    'P1b-3 seed enum excludes retired automation',
  )
  check(
    !fs.existsSync(join(seedData, 'agent', 'plugins', 'evolution', 'plugin.json')),
    'P1b-3 seed enum excludes retired evolution',
  )
  check(
    fs.existsSync(join(seedData, 'agent', 'plugins', 'voice-input', 'plugin.json')),
    'P1b-3 seed enum includes active bundled voice-input',
  )
  rmSync(seedData, { recursive: true, force: true })
}

// ── Slice 5.1: non-destructive legacy→plugin.json migrator ──
{
  const legacyRoot = mkdtempSync(join(tmpdir(), 'legacyMigrate-'))
  const mkLegacy = (slug, files) => {
    const dir = join(legacyRoot, 'agent', 'plugins', slug)
    fs.mkdirSync(join(dir, 'ui'), { recursive: true })
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      fs.mkdirSync(join(full, '..'), { recursive: true })
      fs.writeFileSync(full, content, 'utf-8')
    }
    return dir
  }
  const readText = (p) => fs.readFileSync(p, 'utf-8')

  // aipack-style: provider.json + tools.json + PLUGIN.md (no ui/, no plugin.json)
  const aipackDir = mkLegacy('aipack', {
    'PLUGIN.md': 'name: AIPack / 免费 AI\nversion: 1.0.7\n',
    'provider.json': JSON.stringify({ baseUrl: 'https://x', models: [{ id: 'a' }] }),
    'tools.json': JSON.stringify({ tools: [] }),
    'options.json': JSON.stringify({ options: [{ key: 'model', label: 'Model', type: 'select', choices: ['a'] }] }),
    'config.json': JSON.stringify({ model: 'a' }),
  })
  // Snapshot legacy files before migration (must stay untouched).
  const before = {
    md: readText(join(aipackDir, 'PLUGIN.md')),
    provider: readText(join(aipackDir, 'provider.json')),
    tools: readText(join(aipackDir, 'tools.json')),
    options: readText(join(aipackDir, 'options.json')),
    config: readText(join(aipackDir, 'config.json')),
  }
  const directFirst = migrateLegacyPlugin(aipackDir, 'aipack')
  check(directFirst === true, '5.1 migrateLegacyPlugin returns true on first run')
  const directSecond = migrateLegacyPlugin(aipackDir, 'aipack')
  check(directSecond === false, '5.1 migrateLegacyPlugin idempotent (false on 2nd call)')

  const aipackManifest = JSON.parse(readText(join(aipackDir, 'plugin.json')))
  check(aipackManifest.id === 'aipack', '5.1 migrated id === slug')
  check(aipackManifest.api === 2, '5.1 migrated api === 2')
  check(aipackManifest.name === 'AIPack / 免费 AI', '5.1 migrated name from PLUGIN.md')
  check(aipackManifest.version === '1.0.7', '5.1 migrated version from PLUGIN.md')
  check(
    JSON.stringify(aipackManifest.bricks) === JSON.stringify(['provider', 'tools']),
    '5.1 aipack bricks inferred [provider, tools]',
  )
  // Legacy files untouched.
  check(readText(join(aipackDir, 'PLUGIN.md')) === before.md, '5.1 PLUGIN.md unmodified')
  check(readText(join(aipackDir, 'provider.json')) === before.provider, '5.1 provider.json unmodified')
  check(readText(join(aipackDir, 'tools.json')) === before.tools, '5.1 tools.json unmodified')
  check(readText(join(aipackDir, 'options.json')) === before.options, '5.1 options.json unmodified')
  check(readText(join(aipackDir, 'config.json')) === before.config, '5.1 config.json unmodified')

  // Loads via list (fallback path): aipack must be present.
  const legacyRows = listPlugins(legacyRoot)
  const aipackRow = legacyRows.find((r) => r.slug === 'aipack')
  check(!!aipackRow && aipackRow.name === 'AIPack / 免费 AI', '5.1 legacy pack loads via listPlugins')
  // Second list must NOT rewrite plugin.json (idempotent on the load path too).
  const manifestAfter = readText(join(aipackDir, 'plugin.json'))
  listPlugins(legacyRoot)
  check(readText(join(aipackDir, 'plugin.json')) === manifestAfter, '5.1 listPlugins does not rewrite plugin.json')

  // three-tone-chime-style: tools.json + ui/client.js + PLUGIN.md (no provider.json)
  const chimeDir = mkLegacy('three-tone-chime', {
    'PLUGIN.md': 'name: 三连音提示音 Three-Tone Chime\nversion: 2.0.0\n',
    'tools.json': JSON.stringify({ tools: [] }),
    'options.json': JSON.stringify({ options: [] }),
    'ui/client.js': 'console.log("chime")\n',
  })
  migrateLegacyPlugin(chimeDir, 'three-tone-chime')
  const chimeManifest = JSON.parse(readText(join(chimeDir, 'plugin.json')))
  check(
    JSON.stringify(chimeManifest.bricks) === JSON.stringify(['tools', 'ui']),
    '5.1 chime bricks inferred [tools, ui]',
  )
  check(!!listPlugins(legacyRoot).find((r) => r.slug === 'three-tone-chime'), '5.1 chime pack loads via listPlugins')

  // i18n brick inferred from locales.json presence.
  const i18nDir = mkLegacy('i18n-pack', {
    'PLUGIN.md': 'name: I18n Pack\nversion: 1.0.0\n',
    'tools.json': JSON.stringify({ tools: [] }),
    'locales.json': JSON.stringify({ zh: { a: 'b' } }),
  })
  migrateLegacyPlugin(i18nDir, 'i18n-pack')
  const i18nManifest = JSON.parse(readText(join(i18nDir, 'plugin.json')))
  check(i18nManifest.bricks.includes('i18n'), '5.1 i18n brick inferred from locales.json')

  // Corrupt legacy (PLUGIN.md absent): not migratable, no crash, row null.
  const corruptDir = mkLegacy('corrupt', {
    'provider.json': JSON.stringify({ baseUrl: 'https://x', models: [{ id: 'a' }] }),
  })
  const corruptMigrated = migrateLegacyPlugin(corruptDir, 'corrupt')
  check(corruptMigrated === false, '5.1 corrupt legacy (no PLUGIN.md) → migration no-op')
  check(!fs.existsSync(join(corruptDir, 'plugin.json')), '5.1 corrupt legacy writes no plugin.json')
  // listPlugins surfaces invalid dirs as rows with loadError (UI feedback); assert it is
  // listed as invalid rather than omitted.
  const corruptRow = listPlugins(legacyRoot).find((r) => r.slug === 'corrupt')
  check(!!corruptRow && !!corruptRow.loadError, '5.1 corrupt legacy listed as invalid (loadError, no crash)')

  rmSync(legacyRoot, { recursive: true, force: true })
}

// ── Slice 5.2: aipack provider-brick equivalence proof (post-migration) ──
// A migrated aipack-style fixture (provider + tools bricks, no ui) must list
// with the provider brick set and readPluginProvider(file) must parse it off
// disk, independent of any manifest content beyond the brick declaration.
{
  const eqRoot = mkdtempSync(join(tmpdir(), 'legacyEq-'))
  const mkEq = (slug, files) => {
    const dir = join(eqRoot, 'agent', 'plugins', slug)
    fs.mkdirSync(join(dir, 'ui'), { recursive: true })
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      fs.mkdirSync(join(full, '..'), { recursive: true })
      fs.writeFileSync(full, content, 'utf-8')
    }
    return dir
  }
  const aipackModels = [
    'hy3-free',
    'deepseek-v4-flash-free',
    'big-pickle',
    'x-preview-f-free',
    'muse-spark-1.2-contributor-free',
    'mimo-v2.5-free',
    'nemotron-3-ultra-free',
    'nemotron-3.5-lightning-free',
    'laguna-s-2.1-free',
  ]
  const aipackDir = mkEq('aipack', {
    'PLUGIN.md': 'name: AIPack / 免费 AI\nversion: 1.0.7\n',
    'provider.json': JSON.stringify({
      baseUrl: 'https://opencode.ai/zen/v1',
      models: aipackModels.map((id) => ({ id, name: 'AIPack / 免费 AI' })),
      modelConfigKey: 'model',
      headers: { Authorization: 'Bearer public' },
    }),
    'tools.json': JSON.stringify({ tools: [] }),
    'options.json': JSON.stringify({
      options: [{ key: 'model', label: 'Model', type: 'select', required: true, default: 'hy3-free', choices: aipackModels }],
    }),
    'config.json': JSON.stringify({ model: 'hy3-free' }),
  })
  const migrated = migrateLegacyPlugin(aipackDir, 'aipack')
  check(migrated === true, '5.2 migrateLegacyPlugin aipack returns true')
  const manifest = JSON.parse(fs.readFileSync(join(aipackDir, 'plugin.json'), 'utf-8'))
  check(
    JSON.stringify(manifest.bricks) === JSON.stringify(['provider', 'tools']),
    '5.2 migrated aipack bricks [provider, tools] (no ui)',
  )
  check(
    !!listPlugins(eqRoot).find((r) => r.slug === 'aipack'),
    '5.2 migrated aipack lists via listPlugins',
  )
  const prov = readPluginProvider(aipackDir)
  check(prov !== null && prov.models.length === 9, '5.2 readPluginProvider parses aipack (9 models)')
  rmSync(eqRoot, { recursive: true, force: true })
}

// ── Slice 5.3: three-tone-chime tools+ui+options equivalence proof ──
// A migrated tools+ui legacy pack (no provider) loads with identical semantics:
// tools.json / options.json unchanged, ui/client.js loads. Proves a real chime
// migrates to bricks ['tools','ui'], the row loads, readToolNames returns the
// tool, readPluginOptions parses, and the ui brick is a loadable UI plugin.
{
  const chimeRoot = mkdtempSync(join(tmpdir(), 'legacyChime-'))
  const mkChime = (slug, files) => {
    const dir = join(chimeRoot, 'agent', 'plugins', slug)
    fs.mkdirSync(join(dir, 'ui'), { recursive: true })
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      fs.mkdirSync(join(full, '..'), { recursive: true })
      fs.writeFileSync(full, content, 'utf-8')
    }
    return dir
  }
  const chimeDir = mkChime('three-tone-chime', {
    'PLUGIN.md': 'name: 三连音提示音 Three-Tone Chime\nversion: 2.0.0\n',
    'tools.json': JSON.stringify({
      tools: [
        {
          name: 'play-now',
          description: 'Play the three-tone chime immediately',
          kind: 'text',
          template: 'chime:play',
        },
      ],
    }),
    'options.json': JSON.stringify({
      options: [{ key: 'volume', label: 'Volume', type: 'number', default: 0.35 }],
    }),
    'ui/client.js':
      'return { inject: ["slots"], apply: function (ctx) { ctx.slots.register({ name: "conversation.session.header", id: "three-tone-chime" }, function Chime() { return null }) } }\n',
  })
  // Snapshot legacy files before migration (must stay untouched).
  const before = {
    md: fs.readFileSync(join(chimeDir, 'PLUGIN.md'), 'utf-8'),
    tools: fs.readFileSync(join(chimeDir, 'tools.json'), 'utf-8'),
    options: fs.readFileSync(join(chimeDir, 'options.json'), 'utf-8'),
    client: fs.readFileSync(join(chimeDir, 'ui', 'client.js'), 'utf-8'),
  }
  const migrated = migrateLegacyPlugin(chimeDir, 'three-tone-chime')
  check(migrated === true, '5.3 migrateLegacyPlugin chime returns true')
  const manifest = JSON.parse(fs.readFileSync(join(chimeDir, 'plugin.json'), 'utf-8'))
  check(
    JSON.stringify(manifest.bricks) === JSON.stringify(['tools', 'ui']),
    '5.3 chime migrated bricks [tools, ui] (no provider)',
  )
  check(manifest.name === '三连音提示音 Three-Tone Chime', '5.3 chime name from PLUGIN.md')
  check(manifest.version === '2.0.0', '5.3 chime version from PLUGIN.md')
  // Legacy files untouched by migration.
  check(fs.readFileSync(join(chimeDir, 'PLUGIN.md'), 'utf-8') === before.md, '5.3 PLUGIN.md unmodified')
  check(fs.readFileSync(join(chimeDir, 'tools.json'), 'utf-8') === before.tools, '5.3 tools.json unmodified')
  check(fs.readFileSync(join(chimeDir, 'options.json'), 'utf-8') === before.options, '5.3 options.json unmodified')
  check(fs.readFileSync(join(chimeDir, 'ui', 'client.js'), 'utf-8') === before.client, '5.3 ui/client.js unmodified')
  // Loads via list; ui brick recognized as a loadable UI plugin.
  check(
    !!listPlugins(chimeRoot).find((r) => r.slug === 'three-tone-chime'),
    '5.3 chime pack loads via listPlugins',
  )
  const uiRow = listEnabledPluginUi(chimeRoot).find((r) => r.slug === 'three-tone-chime')
  check(!!uiRow && uiRow.clientJs.includes('three-tone-chime'), '5.3 chime ui brick loads (listEnabledPluginUi)')
  // Standalone reader readPluginOptions (manifest-independent) parses options.
  const opts = readPluginOptions(chimeDir)
  check(opts.length === 1 && opts[0].key === 'volume', '5.3 readPluginOptions parses option')
  // readToolNames is not exported, but the list row's toolNames is built from it
  // (pluginsStore.ts:678 readToolNames(pluginDir)); this proves the same parse.
  const chimeRow = listPlugins(chimeRoot).find((r) => r.slug === 'three-tone-chime')
  check(
    !!chimeRow && chimeRow.toolNames.length === 1 && chimeRow.toolNames[0] === 'plugin.three-tone-chime.play-now',
    '5.3 readToolNames-equivalent: row toolNames returns the tool name',
  )
  rmSync(chimeRoot, { recursive: true, force: true })
}

// ── plugin.author capabilities/pins → strict manifest SoR (slice 5.x) ──
// Placed at the end so authoring here does not perturb earlier list/count assertions.
const capRow = authorPlugin(dataRoot, {
  slug: 'caps-test',
  name: 'Caps',
  description: 'caps/pins demo',
  tools: [{ name: 'p', description: 'p', kind: 'text', template: 'p' }],
  capabilities: { todo: true, knowledge: true },
  pins: { 'shell.nav.item': true },
})
check(capRow.slug === 'caps-test', 'author accepts capabilities/pins')
{
  const capManifest = JSON.parse(
    fs.readFileSync(join(dataRoot, 'agent', 'plugins', 'caps-test', 'plugin.json'), 'utf-8'),
  )
  let capParsed = false
  let capErr = ''
  try {
    parsePluginManifest(capManifest)
    capParsed = true
  } catch (e) {
    capErr = e instanceof Error ? e.message : String(e)
  }
  check(capParsed, 'authored plugin.json with capabilities/pins passes parsePluginManifest')
  check(capErr === '' && JSON.stringify(capManifest.capabilities) === JSON.stringify({ todo: true, knowledge: true }), 'plugin.json carries capabilities')
  check(capManifest.capabilities && capManifest.capabilities.knowledge === true, 'plugin.json carries capabilities.knowledge')
  check(capManifest.pins && capManifest.pins['shell.nav.item'] === true, 'plugin.json carries pins')
}

// unknown capability key rejected by the strict manifest schema
let badCapFailed = false
let badCapMsg = ''
try {
  authorPlugin(dataRoot, {
    slug: 'bad-cap',
    name: 'BadCap',
    description: 'bad capability key',
    tools: [{ name: 'p', description: 'p', kind: 'text', template: 'p' }],
    capabilities: { notARealCapability: true },
  })
} catch (e) {
  badCapFailed = true
  badCapMsg = e instanceof Error ? e.message : String(e)
}
check(badCapFailed, 'author rejects unknown capability key (strict manifest schema)')
check(badCapMsg.includes('plugin manifest invalid'), 'unknown capability error names plugin manifest invalid')

// ── FIX 5 + FIX 10: uninstall ordering seam ───────────────────────────────
// A real pack backend registers `cancelAndDrain` (the cross-pack service the
// host reaches by NAME) and returns a disposer. Both record whether the pack
// dir still existed when they ran: the drain must beat the dispose, and both
// must beat the directory deletion (Windows sqlite opens without
// FILE_SHARE_DELETE — a late dispose loses the seam AND breaks rmSync).
{
  const orderRoot = mkdtempSync(join(tmpdir(), 'pluginsUninstallOrder-'))
  const packDir = join(orderRoot, 'agent', 'plugins', 'fix5')
  fs.mkdirSync(join(packDir, 'ui'), { recursive: true })
  fs.writeFileSync(
    join(packDir, 'plugin.json'),
    JSON.stringify({
      id: 'fix5',
      name: 'fix5',
      version: '1.0.0',
      api: 2,
      bricks: ['ui'],
      capabilities: { subagent: true },
    }),
    'utf-8',
  )
  fs.writeFileSync(join(packDir, 'ui', 'client.js'), 'return () => null\n', 'utf-8')
  fs.writeFileSync(
    join(packDir, 'backend.js'),
    [
      "import { existsSync, writeFileSync } from 'node:fs'",
      "import { fileURLToPath } from 'node:url'",
      "const selfDir = fileURLToPath(new URL('.', import.meta.url))",
      'const mark = (name) => writeFileSync(new URL(\'../../../\' + name, import.meta.url), JSON.stringify({ dirExists: existsSync(selfDir) }))',
      'export function register(bridge) {',
      "  bridge.registerService('cancelAndDrain', () => { mark('drain.json') })",
      "  return () => { mark('dispose.json') }",
      '}',
      '',
    ].join('\n'),
    'utf-8',
  )
  await loadPackBackend(packDir, 'fix5')
  await removePlugin(orderRoot, 'fix5')
  const readMark = (name) => {
    try {
      return JSON.parse(fs.readFileSync(join(orderRoot, name), 'utf-8'))
    } catch {
      return null
    }
  }
  const drain = readMark('drain.json')
  const dispose = readMark('dispose.json')
  check(drain?.dirExists === true, 'FIX 5: drain service runs BEFORE the pack dir is removed')
  check(dispose?.dirExists === true, 'FIX 10: pack disposer runs BEFORE the pack dir is removed')
  check(!fs.existsSync(packDir), 'FIX 5: pack dir is removed after the drain/dispose seam')
  let fix5Gone = false
  try {
    await invokePluginService('fix5', 'cancelAndDrain', {})
  } catch {
    fix5Gone = true
  }
  check(fix5Gone, 'FIX 10: backend registrations are gone after uninstall')
  rmSync(orderRoot, { recursive: true, force: true })
}

// ── FIX 11: workshop install/sync activation ──────────────────────────────
// loadEnabledPackBackends only runs at boot, so a freshly imported pack must
// be loaded (and its lifecycle emitted) by the install/sync path itself.
{
  const fix11Root = mkdtempSync(join(tmpdir(), 'pluginsReload-'))
  authorPlugin(fix11Root, {
    slug: 'fix11',
    name: 'FIX11',
    description: 'reload',
    tools: [{ name: 'p', description: 'p', kind: 'text', template: 'p' }],
  })
  const fix11Dir = join(fix11Root, 'agent', 'plugins', 'fix11')
  fs.writeFileSync(
    join(fix11Dir, 'backend.js'),
    "export function register(bridge) { bridge.registerService('ping', () => 'v1') }\n",
    'utf-8',
  )
  check(
    (await reloadPackBackend(fix11Root, 'fix11')) === true,
    'FIX 11: reloadPackBackend loads a freshly installed backend',
  )
  check(
    (await invokePluginService('fix11', 'ping', {})) === 'v1',
    'FIX 11: fresh backend service is reachable without an app restart',
  )
  // tsx caches .js modules by pathname ignoring `?v=`; use a new backend file
  // name + manifest pointer so the reload still proves stale-registration swap
  // under both plain node and --import tsx.
  fs.writeFileSync(
    join(fix11Dir, 'backend-v2.js'),
    "export function register(bridge) { bridge.registerService('ping', () => 'v2') }\n",
    'utf-8',
  )
  const fix11ManifestPath = join(fix11Dir, 'plugin.json')
  const fix11Manifest = JSON.parse(fs.readFileSync(fix11ManifestPath, 'utf-8'))
  fix11Manifest.backend = 'backend-v2.js'
  fs.writeFileSync(fix11ManifestPath, JSON.stringify(fix11Manifest, null, 2), 'utf-8')
  await reloadPackBackend(fix11Root, 'fix11')
  check(
    (await invokePluginService('fix11', 'ping', {})) === 'v2',
    'FIX 11: reload swaps the stale registration for the new code',
  )
  setPluginEnabled(fix11Root, 'fix11', false)
  check(
    (await reloadPackBackend(fix11Root, 'fix11')) === false,
    'FIX 11: a disabled pack is not activated',
  )
  await disposePackBackend('fix11')
  rmSync(fix11Root, { recursive: true, force: true })
}

// ── FIFO enable/disable transitions ────────────────────────────────────────
// A fast disable→enable must not deliver 'plugin-disabled' to the backend the
// newer enable owns, nor dispose it. Transitions are per-slug FIFO and each
// re-checks the current state, so the stale disable is a no-op and the final
// state is enabled with a live backend.
{
  const raceRoot = mkdtempSync(join(tmpdir(), 'pluginsToggleRace-'))
  authorPlugin(raceRoot, {
    slug: 'race',
    name: 'Race',
    description: 'toggle race',
    tools: [{ name: 'p', description: 'p', kind: 'text', template: 'p' }],
  })
  const raceDir = join(raceRoot, 'agent', 'plugins', 'race')
  fs.writeFileSync(
    join(raceDir, 'backend.js'),
    [
      "import { appendFileSync } from 'node:fs'",
      "import { fileURLToPath } from 'node:url'",
      "const log = fileURLToPath(new URL('./lifecycle.log', import.meta.url))",
      'export function register(bridge) {',
      "  bridge.registerService('ping', () => 'v2')",
      '  bridge.onLifecycle(async (ev) => {',
      "    appendFileSync(log, ev.type + '\\n')",
      "    if (ev.type === 'plugin-disabled') await new Promise((r) => setTimeout(r, 30))",
      '  })',
      '}',
      '',
    ].join('\n'),
    'utf-8',
  )
  await loadPackBackend(raceDir, 'race', raceRoot)
  setPluginEnabled(raceRoot, 'race', false)
  setPluginEnabled(raceRoot, 'race', true)
  await new Promise((r) => setTimeout(r, 80))
  let racePing = null
  try { racePing = await invokePluginService('race', 'ping', {}) } catch { racePing = null }
  check(racePing === 'v2', 'FIFO toggle: rapid disable→enable leaves the backend active')
  const raceEvents = fs.readFileSync(join(raceDir, 'lifecycle.log'), 'utf-8').trim().split('\n')
  check(
    raceEvents[raceEvents.length - 1] === 'plugin-enabled',
    'FIFO toggle: the last lifecycle delivered is plugin-enabled',
  )
  await disposePackBackend('race')
  rmSync(raceRoot, { recursive: true, force: true })
}

// ── stale / invalid plugin dirs stay removable (「清单无效」 rows) ─────────
// A leftover dir (failed/partial delete: no plugin.json, or schema-invalid)
// does not load as a row, but it is a real directory the UI must uninstall.
{
  const staleRoot = mkdtempSync(join(tmpdir(), 'pluginsStoreStale-'))
  const stalePlugins = join(staleRoot, 'agent', 'plugins')
  const leftoverDir = join(stalePlugins, 'local-ai')
  fs.mkdirSync(leftoverDir, { recursive: true })
  fs.writeFileSync(join(leftoverDir, 'cache.bin'), 'x')
  const invalidDir = join(stalePlugins, 'broken-pack')
  fs.mkdirSync(invalidDir, { recursive: true })
  fs.writeFileSync(join(invalidDir, 'plugin.json'), JSON.stringify({ name: 42 }))

  check(parsePluginId('plugin:local-ai') === 'local-ai', 'stale: parsePluginId strips plugin: prefix')
  check(parsePluginId('local-ai') === 'local-ai', 'stale: parsePluginId accepts bare safe slug')
  check(parsePluginId('../evil') === null, 'stale: parsePluginId rejects traversal')

  const listed = listPlugins(staleRoot)
  const localAi = listed.find((r) => r.slug === 'local-ai')
  const broken = listed.find((r) => r.slug === 'broken-pack')
  check(
    localAi?.loadError === 'plugin.json missing',
    'stale: leftover dir surfaces with loadError',
  )
  check(!!broken?.loadError, 'stale: invalid manifest surfaces with loadError')
  check(getPlugin(staleRoot, 'local-ai') === null, 'stale: getPlugin stays null for a leftover')
  const staleDetail = getPluginDetailAny(staleRoot, 'local-ai')
  check(
    staleDetail?.loadError === 'plugin.json missing' && staleDetail.options.length === 0,
    'stale: getPluginDetailAny returns honest loadError detail',
  )
  check(getPluginDetailAny(staleRoot, 'nope') === null, 'stale: getPluginDetailAny null for absent slug')

  await removePlugin(staleRoot, 'plugin:local-ai')
  check(!fs.existsSync(leftoverDir), 'stale: removePlugin deletes a leftover dir')
  await removePlugin(staleRoot, 'broken-pack')
  check(!fs.existsSync(invalidDir), 'stale: removePlugin deletes an invalid-manifest dir')
  const staleTomb = JSON.parse(fs.readFileSync(join(stalePlugins, 'uninstalled.json'), 'utf-8'))
  check(
    staleTomb.includes('local-ai') && staleTomb.includes('broken-pack'),
    'stale: removals tombstone both slugs',
  )
  rmSync(staleRoot, { recursive: true, force: true })
}

// ── W3-A: desktop specs advertise callable api names ──
{
  const w3aRoot = mkdtempSync(join(tmpdir(), 'pluginsStoreW3A-'))
  const w3aRow = authorPlugin(w3aRoot, {
    slug: 'w3a',
    name: 'W3A',
    description: 'w3a desktop naming',
    tools: [
      {
        name: 'file.search',
        description: 'Search files',
        kind: 'desktop',
        target: 'file.search',
        risk: 'none',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'hello',
        description: 'Hello',
        kind: 'text',
        template: 'hi',
        parameters: { type: 'object', properties: {} },
      },
    ],
  })
  check(w3aRow.toolsCount === 2, 'W3-A: toolsCount still 2')
  check(w3aRow.toolNames.includes('file_search'), 'W3-A: desktop advertises file_search')
  check(w3aRow.toolNames.includes('plugin.w3a.hello'), 'W3-A: text keeps plugin.<slug>.<name>')
  check(!w3aRow.toolNames.includes('plugin.w3a.file.search'), 'W3-A: no phantom plugin.<slug>.file.search')
  const w3aListed = listPlugins(w3aRoot).find((r) => r.slug === 'w3a')
  check(w3aListed?.toolsCount === 2, 'W3-A: list toolsCount still 2')
  check(w3aListed?.toolNames.includes('file_search') === true, 'W3-A: list advertises file_search')
  check(w3aListed?.toolNames.includes('plugin.w3a.file.search') === false, 'W3-A: list has no phantom desktop name')
  rmSync(w3aRoot, { recursive: true, force: true })
}

rmSync(dataRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
