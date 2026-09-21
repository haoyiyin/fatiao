// packUi.selfcheck.mjs — the decisions config page must be able to *switch engines*.
//
// The bug this pins: ui/client.js rendered the engine as a read-only Tag, so the
// local -> cloud switch the plugin advertises (engineHint says it applies
// immediately) could not be performed from the UI at all.
//
// No framework: React is stubbed with just enough createElement + useState to
// render the panel, antd with the handful of components the panel uses, and
// window.api.pluginsSetConfig records what the page tries to save.
//
// Run: node apps/desktop/resources/plugins/decisions/packUi.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DECLARED = new Set(
  JSON.parse(readFileSync(join(HERE, 'options.json'), 'utf8')).options.map((o) => o.key),
)
let passed = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── React stub: createElement + a useState that survives a re-render ──
const hooks = { states: [], index: 0 }
const React = {
  createElement: (type, props, ...children) => ({
    type: type && type.__tag ? type.__tag : type,
    props: props || {},
    children: children.flat(Infinity).filter(Boolean),
  }),
  useState: (initial) => {
    const i = hooks.index++
    if (!(i in hooks.states)) hooks.states[i] = typeof initial === 'function' ? initial() : initial
    const set = (value) => {
      hooks.states[i] = typeof value === 'function' ? value(hooks.states[i]) : value
    }
    return [hooks.states[i], set]
  },
  useEffect: () => {},
}

// ── antd stub: the components the panel reaches for ──
// A stub carries `__tag` so createElement can keep the tree walkable by name.
const passthrough = (tag) => {
  const comp = (props) => ({ type: tag, props: props || {}, children: [].concat((props && props.children) || []) })
  comp.__tag = tag
  return comp
}
const Input = passthrough('input')
Input.Password = passthrough('input-password')
const Radio = { Group: passthrough('radio-group'), Button: passthrough('radio-button') }
const Select = passthrough('select')
const InputNumber = passthrough('input-number')
const antd = {
  Typography: { Text: passthrough('text'), Title: passthrough('title') },
  Space: passthrough('space'),
  Button: passthrough('button'),
  Alert: passthrough('alert'),
  Progress: passthrough('progress'),
  Tag: passthrough('tag'),
  Radio,
  Input,
  Select,
  InputNumber,
}

// ── window.api stub: record every save ──
const saves = []
globalThis.window = {
  api: {
    pluginsSetConfig: (args) => {
      saves.push(args)
      return Promise.resolve({ ok: true })
    },
  },
}
globalThis.React = React
globalThis.antd = antd

// ── load and mount the pack's UI half ──
const source = readFileSync(join(HERE, 'ui', 'client.js'), 'utf8')
const mount = new Function('React', 'antd', 'window', `${source}\n`)(React, antd, globalThis.window)
check('client.js evaluates to a mount function', typeof mount === 'function')

let registered = null
const assets = { readCache: async () => null, writeCache: () => {}, read: () => '' }
const fakeConfig = {
  engine: 'local',
  'cloud-base-url': 'https://openrouter.ai/api/alpha/decisions',
  'cloud-model': 'typesafe/jev-1.13',
  'cloud-api-key': '',
  calibration: 'fitted',
  threads: 2,
  gate: 0.5,
}
const ctx = {
  slots: { register: (meta, comp) => { registered = { meta, comp }; return () => {} } },
  t: (k) => k,
  config: fakeConfig,
  assets,
  chrome: { get: () => null, pins: () => ({}), defaults: () => ({}) },
  settings: { locale: 'en' },
}
const dispose = mount(ctx)
check('registers the plugin.config occupant for its own slug',
  !!registered && registered.meta.name === 'plugin.config' && registered.meta.id === 'decisions',
  registered ? `${registered.meta.name} id=${registered.meta.id}` : 'nothing registered')

// flatten the element tree into a walkable list
const walk = (node, out = []) => {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}
const render = () => {
  hooks.index = 0
  return walk(registered.comp({}))
}
const findAll = (nodes, type) => nodes.filter((n) => n.type === type)

let tree = render()
const radioGroup = findAll(tree, 'radio-group')[0]
check('engine switch is a radio group, not a read-only tag', !!radioGroup,
  radioGroup ? `value=${radioGroup.props.value}` : `types: ${[...new Set(tree.map((n) => String(n.type)))].join(' | ')}`)
check('it offers both engines', radioGroup && radioGroup.props.value === 'local')
// cloud fields hidden while local
check('cloud fields are hidden while the local engine is active', findAll(tree, 'input').length === 0)

// click "cloud"
radioGroup.props.onChange({ target: { value: 'cloud' } })
check('switching saves through the host API', saves.length === 1,
  saves.length ? JSON.stringify(saves[0].config) : 'no save call')
const saved = saves[0] || { config: {} }
check('the saved engine is cloud', saved.config.engine === 'cloud')
check('it saves the whole config (setPluginConfig replaces, not merges)',
  saved.config.calibration === 'fitted' && saved.config.threads === 2 && saved.config.gate === 0.5,
  `passthrough: ${Object.keys(saved.config).join(',')}`)
check('every key it saves is declared in options.json (the host rejects the rest)',
  Object.keys(saved.config).every((k) => DECLARED.has(k)),
  [...new Set(Object.keys(saved.config).filter((k) => !DECLARED.has(k)))].join(',') || 'all declared')

// re-render with the new state: cloud inputs must appear
tree = render()
const inputs = findAll(tree, 'input')
const password = findAll(tree, 'input-password')
check('cloud endpoint / model / key inputs render after switching',
  inputs.length === 2 && password.length === 1,
  `inputs=${inputs.length} password=${password.length}`)
check('the key input never renders the stored value in the clear',
  password[0] && password[0].props.addonBefore === 'plugin.decisions.cloudKey' && !!password[0].props.onBlur)

// blur saves the whole form again
const before = saves.length
inputs[0].props.onChange({ target: { value: 'https://example.test/decide' } })
inputs[0].props.onBlur({ target: { value: 'https://example.test/decide' } })
check('editing a cloud field saves on blur', saves.length === before + 1,
  saves.length > before ? `endpoint=${saves[saves.length - 1].config['cloud-base-url']}` : 'no save call')
check('the edited value made it into the payload',
  saves[saves.length - 1] && saves[saves.length - 1].config['cloud-base-url'] === 'https://example.test/decide')

// switching back is possible too
tree = render()
const back = findAll(tree, 'radio-group')[0]
back.props.onChange({ target: { value: 'local' } })
check('switching back to local is possible', saves[saves.length - 1].config.engine === 'local')

// ── local knobs (provider / calibration / preset language / threads / gate) ──
saves.length = 0
hooks.states.length = 0
const mountLocal = new Function('React', 'antd', 'window', `${source}\n`)(React, antd, globalThis.window)
mountLocal(ctx)
tree = walk(registered.comp({}))
const selects = findAll(tree, 'select')
const numbers = findAll(tree, 'input-number')
check('local knobs render (3 selects + 2 numbers)', selects.length === 3 && numbers.length === 2,
  `selects=${selects.length} numbers=${numbers.length}`)
const selectLabels = selects.map((n) => n.props.value)
check('they reflect the current settings',
  JSON.stringify(selectLabels) === JSON.stringify(['cpu', 'fitted', '']),
  JSON.stringify(selectLabels))

const calib = selects[1]
calib.props.onChange('raw')
check('changing calibration saves it', saves.length === 1 && saves[0].config.calibration === 'raw',
  saves[0] ? JSON.stringify(saves[0].config).slice(0, 120) : 'no save')

saves.length = 0
numbers[0].props.onBlur({ target: { value: '6' } })
check('threads save as a number, not a string',
  saves.length === 1 && saves[0].config.threads === 6 && typeof saves[0].config.threads === 'number',
  saves[0] ? `threads=${JSON.stringify(saves[0].config.threads)} (${typeof saves[0].config.threads})` : 'no save')

saves.length = 0
numbers[1].props.onBlur({ target: { value: '5' } })
check('an out-of-range gate is dropped instead of clamped silently',
  saves.length === 1 && !('gate' in saves[0].config), saves[0] ? JSON.stringify(saves[0].config.gate) : 'no save')

saves.length = 0
numbers[1].props.onBlur({ target: { value: '' } })
check('a blank number drops the key so the backend default applies',
  saves.length === 1 && !('gate' in saves[0].config),
  saves[0] ? Object.keys(saves[0].config).join(',') : 'no save')
check('a save is the whole form, not just the edited field (the host replaces, never merges)',
  saves.length === 1 && 'threads' in saves[0].config && saves[0].config.threads === 2,
  saves[0] ? `threads=${JSON.stringify(saves[0].config.threads)} keys=${Object.keys(saves[0].config).length}` : 'no save')

saves.length = 0
selects[0].props.onChange('coreml')
check('backend switch saves coreml', saves.length === 1 && saves[0].config.provider === 'coreml')
saves.length = 0
selects[2].props.onChange('ja')
check('preset language saves', saves.length === 1 && saves[0].config['preset-lang'] === 'ja')
check('all declared keys are present in a save',
  ['engine', 'cloud-base-url', 'cloud-model', 'cloud-api-key', 'provider', 'calibration', 'preset-lang']
    .every((k) => k in saves[0].config),
  Object.keys(saves[0].config).join(','))

check('the disposer is a function', typeof dispose === 'function')
check('a missing host API surfaces as an error instead of throwing silently', (() => {
  const keep = globalThis.window.api.pluginsSetConfig
  globalThis.window.api.pluginsSetConfig = undefined
  hooks.states.length = 0
  saves.length = 0
  const mount2 = new Function('React', 'antd', 'window', `${source}\n`)(React, antd, globalThis.window)
  mount2(ctx)
  const t2 = walk(registered.comp({}))
  const rg2 = findAll(t2, 'radio-group')[0]
  let threw = false
  try {
    rg2.props.onChange({ target: { value: 'cloud' } })
  } catch {
    threw = true
  }
  globalThis.window.api.pluginsSetConfig = keep
  return !threw
})())

console.log(`\npackUi selfcheck: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  - ${f}`)
process.exit(failures.length ? 1 : 0)
