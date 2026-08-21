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
    if (specifier === 'zod') {
      return {
        url: 'data:text/javascript,' + encodeURIComponent("export const z = { object: () => ({}), enum: () => ({}) }"),
        shortCircuit: true,
      }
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
    if (url.includes('/node_modules/zod/')) {
      return {
        format: 'module',
        source: 'export const z = { object: () => ({}), enum: () => ({}) }',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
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
  setPluginConfig,
  resolvePluginModelConfigKey,
  resolvePluginChatModel,
  optionIsConsumed,
  listEnabledPluginUi,
} = await import('./pluginsStore.ts')

const {
  listEnabledPluginToolDefs,
  getPluginToolDef,
  getPluginToolSchema,
  invokePluginTool,
  isPluginInstanceName,
  validatePluginToolSpec,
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

import { mkdtempSync, rmSync } from 'node:fs'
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
  check(res.ok === false, `P2 http reject at assertSafeUrl (${url})`)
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
check(piToolsSrc.includes('apiName.startsWith("plugin_")') || piToolsSrc.includes("apiName.startsWith('plugin_')"), 'P4 piTools fromApiToolName has plugin_ special case')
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
check(
  (await invokePluginTool(dataRoot, `plugin.${flatHttp.slug}.go`, {})).ok === false,
  'P4 flat http url invokes (rejected at assertSafeUrl)',
)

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
  providerFails('prov-http', { baseUrl: 'http://api.example.com/v1', models: [{ id: 'm' }] }),
  'reject http baseUrl',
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

const uiDir = join(dataRoot, 'agent', 'plugins', 'ui-dock')
fs.mkdirSync(join(uiDir, 'ui'), { recursive: true })
fs.writeFileSync(join(uiDir, 'PLUGIN.md'), '---\nname: UiDock\ndescription: d\n---\n', 'utf-8')
fs.writeFileSync(join(uiDir, 'tools.json'), JSON.stringify({ tools: [] }), 'utf-8')
fs.writeFileSync(join(uiDir, 'config.json'), JSON.stringify({ secret: 'hunter2' }), 'utf-8')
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
for (const slug of [rt.slug, 'http0', 'http1', 'http2', 'flat-text', 'flat-http', 'cfg', 'bad-opt', 'input-alias', 'sel', 'sel-opt', 'sel-non-select-choices', 'sel-empty', 'sel-dup', 'sel-33', 'no-tpl', 'no-url', 'bad-params', 'prov-only', 'prov-http', 'prov-no-models', 'prov-17', 'prov-configkey-no-key', 'prov-configkey-bad-opt', 'prov-key', 'mck', 'mck-unknown', 'mck-string', 'mck-empty', 'tpl-host', 'tpl-ep', 'tpl-input', 'tpl-mix', 'unused-opt', 'unused-opt2', 'use-url', 'use-nested', 'use-hdr', 'two-sel', 'loose-disk', 'ui-dock', 'only-ui', 'bad-import', 'bad-jsx', 'empty-brick', 'bad-seat', 'keep-broken']) {
  removePlugin(dataRoot, slug)
}

// ── remove ──
removePlugin(dataRoot, 'plugin:weather')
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
const modelUi = fs.readFileSync('./apps/desktop/src/renderer/src/layout/ModelAuthSection.tsx', 'utf-8')
check(modelUi.includes("startsWith('plugin_')"), 'ModelAuthSection hides plugin_ from settings lists')
const shell = fs.readFileSync('./apps/desktop/src/renderer/src/layout/AppShell.tsx', 'utf-8')
check(shell.includes('requestComposerFill') && shell.includes('plugins.createTemplate'), 'AppShell fills create template')
check(!/handleCreatePlugin[\s\S]{0,400}onSend\(/.test(shell), 'create handler does not auto-send')
const i18n = fs.readFileSync('./apps/desktop/src/renderer/src/i18n/i18n.ts', 'utf-8')
const zhTpl = i18n.match(/'plugins\.createTemplate': '([^']+)'/)
check(zhTpl && zhTpl[1] === '帮我做一个插件：', 'zh createTemplate is one spoken line')
check(!/slug|kind|https|tools\.json|\{\{config/.test(zhTpl?.[1] ?? ''), 'zh createTemplate has no technical fields')
const prompt = fs.readFileSync('./apps/desktop/src/main/agent/systemPrompt.ts', 'utf-8')
check(prompt.includes('禁止问技术字段') || prompt.includes('禁止让用户填这些技术字段'), 'systemPrompt: agent fills slug/kind')
check(prompt.includes('插件 ≠ 技能 ≠ 工具'), 'systemPrompt: plugin is brick not tool')
check(prompt.includes('type=select') && prompt.includes('choices'), 'systemPrompt: select + choices')
check(prompt.includes('配置页'), 'systemPrompt: config page first-class')
check(prompt.includes('摆设'), 'systemPrompt: reject decoration options')
check(!prompt.includes('用户要在输入框选模型'), 'systemPrompt dropped old composer-as-SoR sentence')
check(prompt.includes('ask_user_question'), 'systemPrompt still has ask_user_question')
const toolsSrc = fs.readFileSync('./apps/desktop/src/main/tools/pluginTools.ts', 'utf-8')
check(toolsSrc.includes('配置') && !toolsSrc.includes('用户要在输入框选模型'), 'pluginTools author describe is config-first')
const agentsMd = fs.readFileSync('./AGENTS.md', 'utf-8')
check(agentsMd.includes('options.json') && (agentsMd.includes('未消费') || agentsMd.includes('consume')), 'AGENTS.md plugins paragraph mentions config SoR + consume')
const chatOpts = fs.readFileSync('./apps/desktop/src/renderer/src/hooks/useChatModelOptions.ts', 'utf-8')
check(chatOpts.includes("startsWith('plugin_')") && chatOpts.includes('m.name ?? m.id'), 'useChatModelOptions plugin_ label uses display name')
const prompt2 = fs.readFileSync('./apps/desktop/src/main/agent/systemPrompt.ts', 'utf-8')
check(prompt2.includes('clientJs') && prompt2.includes('conversation.input.dock'), 'systemPrompt: clientJs dock')
const agents2 = fs.readFileSync('./AGENTS.md', 'utf-8')
check(agents2.includes('ui/client.js') && agents2.includes('仅允许作为插件 client half'), 'AGENTS.md allows renderer client half')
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
  'PLUGIN.md': '---\nname: Happy Import\ndescription: imported folder plugin\n---\n# Happy\n',
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  'README.md': '# imported readme ' + IMP_MARKER + '\n',
})
const imported = importPluginDir(importRoot, happySrc)
check(imported.slug === 'happy-pkg', 'importPluginDir slug from package basename')
check(imported.name === 'Happy Import', 'importPluginDir reads frontmatter name')
check(
  imported.toolsCount === 1 && imported.toolNames.includes('plugin.happy-pkg.ping'),
  'importPluginDir counts tools',
)
check(imported.enabled === true, 'importPluginDir row enabled')
const importedDest = join(importRoot, 'agent', 'plugins', 'happy-pkg')
check(fs.existsSync(join(importedDest, 'PLUGIN.md')), 'importPluginDir copies into agent/plugins/<slug>/')
check(
  fs.readFileSync(join(importedDest, 'README.md'), 'utf-8').includes(IMP_MARKER),
  'importPluginDir preserves extra files (no authorPlugin rewrite)',
)

const noMdSrc = join(importRoot, 'src', 'no-md')
fs.mkdirSync(noMdSrc, { recursive: true })
let noMdFailed = false
try { importPluginDir(importRoot, noMdSrc) } catch { noMdFailed = true }
check(noMdFailed, 'importPluginDir throws when PLUGIN.md missing')
check(
  !fs.existsSync(join(importRoot, 'agent', 'plugins', 'no-md')),
  'no dest dir when PLUGIN.md missing',
)

const unsafeSrc = join(importRoot, 'src', 'MySkill')
writeImportTree(unsafeSrc, { 'PLUGIN.md': '---\nname: MySkill\ndescription: d\n---\n' })
let unsafeFailed = false
try { importPluginDir(importRoot, unsafeSrc, { preferredSlug: 'MySkill' }) } catch { unsafeFailed = true }
check(unsafeFailed, 'importPluginDir throws on unsafe preferredSlug and basename')

const dupSrc = join(importRoot, 'src', 'dup-pkg')
writeImportTree(dupSrc, {
  'PLUGIN.md': '---\nname: Dup\ndescription: dup\n---\n',
  'tools.json': JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  'README.md': '# first import ' + DUP_MARKER + '\n',
})
importPluginDir(importRoot, dupSrc)
let dupFailed = false
try { importPluginDir(importRoot, dupSrc) } catch { dupFailed = true }
check(dupFailed, 'importPluginDir throws when slug already exists')
check(
  fs.readFileSync(join(importRoot, 'agent', 'plugins', 'dup-pkg', 'README.md'), 'utf-8').includes(DUP_MARKER),
  'existing dest untouched on duplicate import',
)

const emptySrc = join(importRoot, 'src', 'empty-pkg')
writeImportTree(emptySrc, { 'PLUGIN.md': '---\nname: Empty\ndescription: d\n---\n' })
let emptyFailed = false
try { importPluginDir(importRoot, emptySrc) } catch { emptyFailed = true }
check(emptyFailed, 'importPluginDir throws when no provider/tool/clientJs')
check(
  !fs.existsSync(join(importRoot, 'agent', 'plugins', 'empty-pkg')),
  'no dest dir for empty plugin',
)

const linkSrc = join(importRoot, 'src', 'link-pkg')
writeImportTree(linkSrc, {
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
  const clientPath = joinPath(seedRoot, 'slot-demo', 'ui', 'client.js')
  check(fs.existsSync(clientPath), 'slot-demo client.js exists in resources')
  let clientOk = true
  try { validateClientJs(fs.readFileSync(clientPath, 'utf-8')) } catch { clientOk = false }
  check(clientOk, 'slot-demo clientJs validates against 12 seats')
  const seedData = join(tmpdir(), 'fatiao-slot-demo-seed-' + process.pid)
  rmSync(seedData, { recursive: true, force: true })
  seedBundledPlugins(seedData)
  check(fs.existsSync(join(seedData, 'agent', 'plugins', 'slot-demo', 'PLUGIN.md')), 'seed copies slot-demo on first run')
  // alias still works
  seedSlotDemoPlugin(seedData)
  check(fs.existsSync(join(seedData, 'agent', 'plugins', 'slot-demo', 'PLUGIN.md')), 'seedSlotDemoPlugin alias still seeds')
  // free-ai is now also a bundled plugin
  check(fs.existsSync(join(seedData, 'agent', 'plugins', 'free-ai', 'PLUGIN.md')), 'seed copies free-ai on first run')
  check(fs.existsSync(join(seedData, 'agent', 'plugins', 'free-ai', 'options.json')), 'free-ai options.json seeded')
  // idempotent on second run — slot-demo mtime-ish
  const firstMtime = fs.statSync(join(seedData, 'agent', 'plugins', 'slot-demo', 'PLUGIN.md')).mtimeMs
  seedBundledPlugins(seedData)
  const secondMtime = fs.statSync(join(seedData, 'agent', 'plugins', 'slot-demo', 'PLUGIN.md')).mtimeMs
  // mtime may be refreshed (upgrade path), only assert file still exists and free-ai still there
  check(fs.existsSync(join(seedData, 'agent', 'plugins', 'slot-demo', 'PLUGIN.md')) && fs.existsSync(join(seedData, 'agent', 'plugins', 'free-ai', 'options.json')), 'seed idempotent keeps both slugs')
  void firstMtime; void secondMtime
  // config.json must be preserved across re-seed (upgrade) — user choice
  const freeAiCfg = join(seedData, 'agent', 'plugins', 'free-ai', 'config.json')
  fs.writeFileSync(freeAiCfg, JSON.stringify({ model: 'big-pickle' }), 'utf-8')
  seedBundledPlugins(seedData)
  check(JSON.parse(fs.readFileSync(freeAiCfg, 'utf-8')).model === 'big-pickle', 'seed preserves free-ai config.json on upgrade')
  // blue bilingual check
  const seededClient = fs.readFileSync(clientPath, 'utf-8')
  check(seededClient.includes('59, 130, 246') && seededClient.includes(' / '), 'slot-demo client is blue bilingual')
  rmSync(seedData, { recursive: true, force: true })
}

rmSync(dataRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
