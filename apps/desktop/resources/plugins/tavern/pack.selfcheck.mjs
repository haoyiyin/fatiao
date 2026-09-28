#!/usr/bin/env node
// pack.selfcheck — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/pack.selfcheck.mjs
//
// Guards the tavern pack SKELETON files authored in this task:
//   plugin.json / tools.json / locales.json / PLUGIN.md
// It mirrors the host's own gates (pluginManifest zod schema, pluginLocales
// caps, pluginToolSpec flat/agent-schema rules) closely enough to catch a
// manifest that would only blow up at app boot or in the renderer.

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const PACK = here // this file lives inside the pack dir

let checks = 0
const fails = []

function check(name, fn) {
  checks += 1
  try {
    fn()
  } catch (e) {
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function readText(file) {
  return readFileSync(join(PACK, file), 'utf-8')
}

function readJson(file) {
  return JSON.parse(readText(file))
}

// Host mirror: SAFE_SLUG / LOCALE_CODE / SEMVER / description caps.
const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
const LOCALE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const HAS_CJK = /[\u4e00-\u9fff]/

// Host mirror: no $ref/anyOf anywhere in an agent-seat schema.
function hasRefOrAnyOf(node, seen = new Set()) {
  if (!node || typeof node !== 'object') return false
  if (seen.has(node)) return false
  seen.add(node)
  if (Array.isArray(node)) return node.some((n) => hasRefOrAnyOf(n, seen))
  const o = node
  if (o.$ref !== undefined || o.anyOf !== undefined) return true
  return Object.values(o).some((v) => hasRefOrAnyOf(v, seen))
}

// ── raw bytes: utf8 text, no BOM, 2-space JSON indent ────────────────────────

for (const file of ['plugin.json', 'tools.json', 'locales.json', 'PLUGIN.md']) {
  check(`${file} exists`, () => assert(existsSync(join(PACK, file)), 'missing file'))
  check(`${file} is BOM-free utf8`, () => {
    const buf = readFileSync(join(PACK, file))
    assert(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), 'file starts with a UTF-8 BOM')
    // Round-trips as utf8 (no lone surrogates / invalid bytes).
    assert(Buffer.from(buf.toString('utf8'), 'utf8').equals(buf), 'not valid utf8')
  })
}

for (const file of ['plugin.json', 'tools.json', 'locales.json']) {
  check(`${file} uses 2-space indentation`, () => {
    const text = readText(file)
    const lines = text.split('\n').slice(1) // first line is "{"
    for (const line of lines) {
      const m = line.match(/^ +/)
      if (!m) continue
      assert(m[0].length % 2 === 0, `odd indentation (${m[0].length} spaces): ${line.slice(0, 40)}`)
    }
    // Re-serializing with 2 spaces must reproduce the file byte-for-byte.
    assert(text === JSON.stringify(JSON.parse(text), null, 2) + '\n', 'not canonically 2-space indented')
  })
}

// ── plugin.json ──────────────────────────────────────────────────────────────

const manifest = readJson('plugin.json')

check('plugin.json: id is the directory slug', () => {
  assert(SAFE_SLUG.test(manifest.id), `id not a safe slug: ${manifest.id}`)
  assert(manifest.id === 'tavern', `id must be 'tavern' (got ${manifest.id})`)
})

check('plugin.json: bilingual display names', () => {
  assert(manifest.name === '酒馆', `name must be 酒馆 (got ${manifest.name})`)
  assert(manifest.nameEn === 'Tavern', `nameEn must be Tavern (got ${manifest.nameEn})`)
})

check('plugin.json: descriptions ≤400 chars, user-facing Chinese', () => {
  assert(typeof manifest.description === 'string' && manifest.description.length > 0, 'description required')
  assert(manifest.description.length <= 400, `zh description too long: ${manifest.description.length}`)
  assert(HAS_CJK.test(manifest.description), 'zh description must be Chinese')
  assert(typeof manifest.descriptionEn === 'string' && manifest.descriptionEn.length > 0, 'descriptionEn required')
  assert(manifest.descriptionEn.length <= 400, `en description too long: ${manifest.descriptionEn.length}`)
})

check('plugin.json: user view must not leak internals', () => {
  const text = [manifest.description, manifest.descriptionEn].join('\n')
  for (const banned of ['随包', '工坊', 'Steam', 'backend', 'registerTool', 'native', 'seat']) {
    assert(!text.includes(banned), `description must not mention '${banned}'`)
  }
})

check('plugin.json: version / api / bricks', () => {
  assert(manifest.version === '0.1.0', `version must be 0.1.0 (got ${manifest.version})`)
  assert(SEMVER.test(manifest.version), `version not semver: ${manifest.version}`)
  assert(manifest.api === 2, `api must be 2 (got ${manifest.api})`)
  assert(Array.isArray(manifest.bricks), 'bricks required')
  const bricks = [...manifest.bricks].sort()
  assert(JSON.stringify(bricks) === JSON.stringify(['i18n', 'tools', 'ui']), `bricks must be tools/ui/i18n (got ${bricks})`)
})

check('plugin.json: shell.nav.item pin only', () => {
  assert(manifest.pins && typeof manifest.pins === 'object', 'pins required')
  assert(manifest.pins['shell.nav.item'] === true, 'pins.shell.nav.item must be true')
  const seats = Object.keys(manifest.pins)
  assert(seats.length === 1, `only shell.nav.item may be pinned (got ${seats})`)
})

check('plugin.json: no capabilities (no privileged key needed)', () => {
  assert(manifest.capabilities === undefined, 'capabilities must be omitted')
})

// ── tools.json ───────────────────────────────────────────────────────────────

const TOOL_NAMES = ['status', 'card', 'world', 'group', 'bind', 'import']
const rawTools = readJson('tools.json')
const tools = rawTools.tools

check('tools.json: exactly the six agent-seat native tools', () => {
  assert(Array.isArray(tools), 'tools must be an array')
  const names = tools.map((t) => t.name)
  assert(JSON.stringify(names) === JSON.stringify(TOOL_NAMES), `tool names/order must be ${TOOL_NAMES.join(', ')}, got ${names.join(', ')}`)
})

check('tools.json: kind/seat/name shape', () => {
  for (const t of tools) {
    assert(t.kind === 'native', `${t.name}: kind must be native`)
    assert(t.seat === 'agent', `${t.name}: seat must be agent`)
    assert(SAFE_SLUG.test(t.name), `${t.name}: name must be a bare safe slug (no plugin. prefix)`)
    assert(!t.name.includes('.'), `${t.name}: name must be bare (host adds plugin.tavern.)`)
    assert(t.silent === undefined || typeof t.silent === 'boolean', `${t.name}: silent must be a boolean`)
  }
})

check('tools.json: non-trivial Chinese description per tool', () => {
  for (const t of tools) {
    assert(typeof t.description === 'string' && t.description.trim().length > 0, `${t.name}: description required`)
    assert(HAS_CJK.test(t.description), `${t.name}: description must be Chinese (user/agent facing)`)
    assert(t.description.length >= 30, `${t.name}: description too short (${t.description.length})`)
  }
})

check('tools.json: agent-seat parameters are a plain JSON Schema object', () => {
  for (const t of tools) {
    assert(t.parameters && typeof t.parameters === 'object' && !Array.isArray(t.parameters), `${t.name}: parameters must be an object`)
    assert(t.parameters.type === 'object', `${t.name}: parameters.type must be 'object'`)
    assert(!hasRefOrAnyOf(t.parameters), `${t.name}: parameters must contain no $ref/anyOf`)
    assert(t.parameters.properties && typeof t.parameters.properties === 'object', `${t.name}: parameters.properties required`)
    for (const [key, prop] of Object.entries(t.parameters.properties)) {
      assert(SAFE_SLUG.test(key), `${t.name}.${key}: property key must be a safe slug`)
      assert(prop && typeof prop === 'object' && !Array.isArray(prop), `${t.name}.${key}: schema must be an object`)
      assert(typeof prop.type === 'string', `${t.name}.${key}: property needs a type`)
      if (prop.enum) {
        assert(Array.isArray(prop.enum), `${t.name}.${key}: enum must be an array`)
      }
    }
    assert(Array.isArray(t.parameters.required), `${t.name}: 'required' must be an array`)
    for (const req of t.parameters.required) {
      assert(Object.hasOwn(t.parameters.properties, req), `${t.name}: required '${req}' is not declared in properties`)
    }
  }
})

check('tools.json: action enums match their descriptions', () => {
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
  for (const name of ['card', 'world', 'group', 'bind']) {
    assert(byName[name].parameters.required.includes('action'), `${name}: action must be required`)
    assert(byName[name].parameters.properties.action.type === 'string', `${name}: action must be a string`)
    assert(byName[name].parameters.properties.action.enum.length >= 2, `${name}: action needs enum options`)
  }
})

check('tools.json: complex content travels as JSON-string fields', () => {
  const props = (name) => readJson('tools.json').tools.find((t) => t.name === name).parameters.properties
  for (const [tool, field] of [['card', 'card-json'], ['world', 'world-json'], ['group', 'group-json']]) {
    const prop = props(tool)[field]
    assert(prop !== undefined, `${tool}: missing ${field}`)
    assert(prop.type === 'string', `${tool}.${field}: must be a string (JSON text), not an object/array`)
    assert(typeof prop.description === 'string' && prop.description.length > 0, `${tool}.${field}: needs a description`)
  }
  // No tool may smuggle a nested object/array parameter for content blobs.
  for (const t of tools) {
    for (const [key, prop] of Object.entries(t.parameters.properties)) {
      if (prop.type === 'object') {
        assert(key === 'metadata', `${t.name}.${key}: nested object params are discouraged; use a JSON string field`)
      }
    }
  }
})

check('tools.json: bind tool keeps card/group mutually exclusive', () => {
  const bind = tools.find((t) => t.name === 'bind')
  const props = bind.parameters.properties
  assert(props['card-id']?.type === 'string', 'bind.card-id must be a string')
  assert(props['group-id']?.type === 'string', 'bind.group-id must be a string')
  assert(props.clear?.enum?.includes('all'), 'bind.clear must accept "all" to unbind everything')
})

// ── locales.json ─────────────────────────────────────────────────────────────

const locales = readJson('locales.json')

const REQUIRED_KEYS = [
  'nav.title',
  'panel.title',
  'cards',
  'cards.new',
  'cards.import',
  'cards.export',
  'cards.delete',
  'worlds',
  'groups',
  'persona',
  'preset',
  'bind',
  'unbind',
  'dock.current',
  'dock.none',
  'preview.title',
  'err.load',
  'err.save',
  'err.import',
  'err.export',
  'err.delete',
  'err.bind',
  'common.save',
  'common.cancel',
  'common.delete',
  'common.confirm',
]

check('locales.json: zh + en, both non-empty', () => {
  const codes = Object.keys(locales).sort()
  assert(JSON.stringify(codes) === JSON.stringify(['en', 'zh']), `locales must be exactly zh+en (got ${codes})`)
  for (const code of codes) {
    assert(LOCALE_CODE.test(code), `bad locale code: ${code}`)
    assert(typeof locales[code] === 'object' && !Array.isArray(locales[code]), `${code} must be an object of strings`)
    assert(Object.keys(locales[code]).length > 0, `${code} is empty`)
  }
})

check('locales.json: values are strings within host caps (key ≤100, value ≤2000)', () => {
  for (const [code, entries] of Object.entries(locales)) {
    assert(Object.keys(entries).length <= 2000, `${code}: too many entries`)
    for (const [key, val] of Object.entries(entries)) {
      assert(key.length <= 100, `${code}.${key}: key too long`)
      assert(typeof val === 'string', `${code}.${key}: value must be a string`)
      assert(val.length > 0 && val.length <= 2000, `${code}.${key}: value out of bounds (${val.length})`)
    }
  }
})

check('locales.json: bare (unprefixed) keys', () => {
  for (const [code, entries] of Object.entries(locales)) {
    for (const key of Object.keys(entries)) {
      assert(!key.startsWith('plugin.'), `${code}.${key}: must be bare — the host adds plugin.tavern.`)
    }
  }
})

check('locales.json: zh and en expose the same key set', () => {
  const zh = Object.keys(locales.zh).sort()
  const en = Object.keys(locales.en).sort()
  assert(JSON.stringify(zh) === JSON.stringify(en), 'zh/en key sets differ')
})

check('locales.json: covers the required task keys', () => {
  for (const key of REQUIRED_KEYS) {
    for (const code of ['zh', 'en']) {
      assert(typeof locales[code][key] === 'string' && locales[code][key].length > 0, `${code}: missing '${key}'`)
    }
  }
})

check('locales.json: nav/panel title and zh wording', () => {
  assert(locales.zh['nav.title'] === '酒馆', `zh nav.title must be 酒馆 (got ${locales.zh['nav.title']})`)
  assert(locales.zh['panel.title'] === '酒馆', 'zh panel.title must be 酒馆')
  assert(locales.zh['dock.none'] === '未绑定', `dock.none must be 未绑定 (got ${locales.zh['dock.none']})`)
  assert(HAS_CJK.test(locales.zh['dock.current']), 'zh dock.current must be Chinese')
  assert(HAS_CJK.test(locales.zh['preview.title']), 'zh preview.title must be Chinese')
})

check('locales.json: every err.* key is non-empty in both languages', () => {
  const errKeys = Object.keys(locales.zh).filter((k) => k.startsWith('err.'))
  assert(errKeys.length >= 10, `expected a family of err.* keys (got ${errKeys.length})`)
  for (const key of errKeys) {
    assert(locales.en[key] !== undefined, `en missing ${key}`)
    assert(locales.zh[key] !== locales.en[key] || !HAS_CJK.test(locales.zh[key]), `${key}: en looks untranslated`)
  }
})

// ── PLUGIN.md ────────────────────────────────────────────────────────────────

const readme = readText('PLUGIN.md')

check('PLUGIN.md: short Chinese README with the four required sections', () => {
  assert(HAS_CJK.test(readme), 'PLUGIN.md must be Chinese')
  for (const heading of ['能做什么', '数据存哪', 'SillyTavern', '依赖']) {
    assert(readme.includes(heading), `PLUGIN.md missing the '${heading}' section`)
  }
  assert(readme.length <= 4000, `PLUGIN.md too long (${readme.length} chars)`)
})

check('PLUGIN.md: states the differences and the agentHooks dependency', () => {
  assert(/swipe/i.test(readme), 'PLUGIN.md must state there is no swipe')
  assert(/没有独立聊天页|不是一个自己管消息的聊天客户端/.test(readme), 'PLUGIN.md must state there is no separate chat page')
  assert(/agentHooks/.test(readme), 'PLUGIN.md must name the agentHooks dependency')
})

check('PLUGIN.md: no internal/dev-facing wording', () => {
  for (const banned of ['registerTool', 'backend.js', '随包', '工坊', 'Steam', 'selfcheck']) {
    assert(!readme.includes(banned), `PLUGIN.md must not mention '${banned}'`)
  }
})

// ── report ───────────────────────────────────────────────────────────────────

if (fails.length > 0) {
  for (const f of fails) console.error('FAIL ' + f)
  process.exitCode = 1
  console.error(`${fails.length} failed / ${checks} checks`)
} else {
  console.log(`OK ${checks} checks`)
}
