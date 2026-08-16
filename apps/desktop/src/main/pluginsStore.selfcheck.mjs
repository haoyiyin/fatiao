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
  listPlugins,
  listEnabledPluginMetas,
  setPluginEnabled,
  removePlugin,
  getPlugin,
  getPluginDetail,
  setPluginConfig,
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
check(hostSrc.includes('getPluginToolSchema'), 'P4 hostRunner getPluginToolSchema')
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

// ── clean up P2 plugins so the original P1 remove assert still sees an empty root ──
for (const slug of [rt.slug, 'http0', 'http1', 'http2', 'flat-text', 'flat-http', 'cfg', 'bad-opt', 'input-alias', 'no-tpl', 'no-url', 'bad-params']) {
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
const ntp = fs.readFileSync('./apps/desktop/src/renderer/src/chat/NewTaskPage.tsx', 'utf-8')
check(ntp.includes('FILL_COMPOSER_EVENT'), 'NewTaskPage listens FILL')
const panel = fs.readFileSync('./apps/desktop/src/renderer/src/plugins/PluginsPanel.tsx', 'utf-8')
check(panel.includes('PlusOutlined'), 'PluginsPanel has plus icon')
check(panel.includes('plugins.create'), 'PluginsPanel plus uses plugins.create')
check(panel.includes('PluginConfigPage') || panel.includes('selectedId'), 'PluginsPanel can open config')
const cfgPage = fs.readFileSync('./apps/desktop/src/renderer/src/plugins/PluginConfigPage.tsx', 'utf-8')
check(cfgPage.includes('pluginsSetConfig') && cfgPage.includes('pluginsGet'), 'PluginConfigPage save/load')
const shell = fs.readFileSync('./apps/desktop/src/renderer/src/layout/AppShell.tsx', 'utf-8')
check(shell.includes('requestComposerFill') && shell.includes('plugins.createTemplate'), 'AppShell fills create template')
check(!/handleCreatePlugin[\s\S]{0,400}onSend\(/.test(shell), 'create handler does not auto-send')
const i18n = fs.readFileSync('./apps/desktop/src/renderer/src/i18n/i18n.ts', 'utf-8')
const zhTpl = i18n.match(/'plugins\.createTemplate': '([^']+)'/)
check(zhTpl && zhTpl[1] === '帮我做一个插件：', 'zh createTemplate is one spoken line')
check(!/slug|kind|https|tools\.json|\{\{config/.test(zhTpl?.[1] ?? ''), 'zh createTemplate has no technical fields')
const prompt = fs.readFileSync('./apps/desktop/src/main/agent/systemPrompt.ts', 'utf-8')
check(prompt.includes('禁止让用户填这些技术字段'), 'systemPrompt: agent fills slug/kind')
check(prompt.includes('ask_user_question'), 'systemPrompt still has ask_user_question')

rmSync(dataRoot, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
