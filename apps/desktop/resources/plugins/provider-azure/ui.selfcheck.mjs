// provider-azure/ui.selfcheck.mjs — static + render gate for the REFERENCE card.
//
// Why: `ui/client.js` is a dynamic client half — it is evaluated with
// `new Function('React','antd', source)`, so a stray `import`, JSX, a
// destructured symbol that was never declared (runtime ReferenceError inside a
// slot, which blanks the host panel) or a `t()` key missing from locales.json
// all fail at RENDER time on a user's machine, not at build time. This gate is
// dependency-free and checks the four things that have actually broken such
// halves before:
//
//   (a) the file evaluates and registers exactly one slot with a working disposer;
//   (b) every component header is declared exactly once;
//   (c) no identifier is used without a declaration (covers the shorthand
//       `{ somethingUndeclared }` class — checked over comment/string-stripped code);
//   (d) every `T('key')` exists in locales.json (zh AND en) and every locale key
//       is used, in both languages.
//
// Plus a render proof for the two pack shapes the shared card file produces: the
// SAME file must render an API-key card (key field) and an OAuth card (login
// button) from what the backend reports — and, for THIS pack, the endpoint field
// its `{{config.endpoint}}` baseUrl depends on (PluginConfigPage hides the generic
// option form once a pack registers a `plugin.config` seat, so the card is the
// only place that field can live).
//
// Run: node apps/desktop/resources/plugins/provider-azure/ui.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SLUG = 'provider-azure'
const RAW = readFileSync(join(HERE, 'ui', 'client.js'), 'utf8')
const LOCALES = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))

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

// This directory IS the pack this gate describes: the seat id and every
// `plugin.<slug>.*` copy key are derived from `SLUG`, so a copy that kept the
// reference's slug renders the WRONG pack's card.
check('the pack directory is this selfcheck\'s slug', basename(HERE) === SLUG, basename(HERE))

// ── strip comments + string/template literals so structural scans see code ──
function stripNonCode(src) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      i++
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i++
        i++
      }
      i++
      out += quote + quote
      continue
    }
    out += c
    i++
  }
  return out
}

const CODE = stripNonCode(RAW)

// ── declared symbols (bindings in this file's own style) ──
const KEYWORDS = new Set([
  'return', 'if', 'else', 'for', 'of', 'in', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'new', 'delete', 'typeof', 'instanceof', 'void', 'yield',
  'await', 'async', 'function', 'const', 'let', 'var', 'class', 'this', 'true', 'false', 'null',
  'default', 'from', 'as', 'export', 'import', 'static', 'extends', 'super',
])
const GLOBALS = new Set([
  'React', 'antd', 'window', 'document', 'console', 'Promise', 'Object', 'Array', 'String', 'Number',
  'Boolean', 'JSON', 'Math', 'Error', 'Set', 'Map', 'Date', 'Infinity', 'NaN', 'undefined', 'globalThis',
])

function bindingNames(code) {
  const names = new Set()
  const addGroup = (group) => {
    for (const rawItem of group.split(',')) {
      let item = rawItem.trim()
      if (!item) continue
      const colon = item.indexOf(':')
      if (colon >= 0) item = item.slice(colon + 1).trim()
      item = item.split('=')[0].trim()
      if (/^[A-Za-z_$][\w$]*$/.test(item)) names.add(item)
    }
  }
  const patterns = [
    [/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g, (m) => names.add(m[1])],
    [/(?:const|let|var)\s*\{([^{}]*)\}\s*=/g, (m) => addGroup(m[1])],
    [/function\s+([A-Za-z_$][\w$]*)\s*\(([^()]*)\)/g, (m) => {
      names.add(m[1])
      addGroup(m[2])
    }],
    [/\(([^()]*)\)\s*=>/g, (m) => addGroup(m[1])],
    [/catch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g, (m) => names.add(m[1])],
  ]
  for (const [re, apply] of patterns) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(code)) !== null) apply(m)
  }
  return names
}

function undeclaredSymbols(code) {
  const declared = bindingNames(code)
  const bad = new Set()
  // `{ x }`, `{ x, ... }`, `[x, ...]` — a bare identifier in a position where it
  // is a REFERENCE (shorthand property, array element) must be declared.
  const re = /[{,]\s*([A-Za-z_$][\w$]*)\s*[,}]/g
  let m
  while ((m = re.exec(code)) !== null) {
    const name = m[1]
    if (KEYWORDS.has(name) || GLOBALS.has(name) || declared.has(name)) continue
    bad.add(name)
  }
  return [...bad]
}

/**
 * Every component used as an element type (`h(CheckIcon, …)`) must have a
 * declaration in this file — a renamed/dropped header otherwise only surfaces as
 * a ReferenceError inside a mounted slot.
 */
function missingComponentRefs(code) {
  const declared = bindingNames(code)
  const missing = new Set()
  const re = /\b(?:h|React\.createElement)\(\s*([A-Z][A-Za-z0-9$]*)/g
  let m
  while ((m = re.exec(code)) !== null) {
    if (!declared.has(m[1]) && !GLOBALS.has(m[1])) missing.add(m[1])
  }
  return [...missing]
}

function componentDecls(code) {
  const counts = new Map()
  const bump = (n) => counts.set(n, (counts.get(n) || 0) + 1)
  for (const re of [/const\s+([A-Z][A-Za-z0-9$]*)\s*=\s*\(/g, /function\s+([A-Z][A-Za-z0-9$]*)\s*\(/g]) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(code)) !== null) bump(m[1])
  }
  return counts
}

// ── (a) evaluates, registers one slot, disposes ──
const stubs = makeStubs()
const mount = new Function('React', 'antd', `${RAW}\n`)(stubs.React, stubs.antd)
check('client.js evaluates to a mount function', typeof mount === 'function')

// ── (b) component headers declared exactly once ──
const counts = componentDecls(CODE)
const duplicated = [...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name)
check('no component header is declared twice', duplicated.length === 0, duplicated.join(',') || `${counts.size} components`)
check('the card component is declared', counts.has('ProviderCard'))
const missingRefs = missingComponentRefs(CODE)
check('every element type used by the card is declared in this file', missingRefs.length === 0, missingRefs.join(',') || 'none')

// ── (c) no undeclared identifier in a reference position ──
const undeclared = undeclaredSymbols(CODE)
check('no shorthand/array reference to an undeclared symbol', undeclared.length === 0, undeclared.join(',') || 'none')

// ── (d) locale keys, both directions, both languages ──
const usedKeys = [...RAW.matchAll(/\bT\('([^']+)'/g)].map((m) => m[1])
const used = new Set(usedKeys)
const zhKeys = new Set(Object.keys(LOCALES.zh || {}))
const enKeys = new Set(Object.keys(LOCALES.en || {}))
const missingZh = [...used].filter((k) => !zhKeys.has(k))
const missingEn = [...used].filter((k) => !enKeys.has(k))
const unused = [...zhKeys].filter((k) => !used.has(k))
const zhOnly = [...zhKeys].filter((k) => !enKeys.has(k))
const enOnly = [...enKeys].filter((k) => !zhKeys.has(k))
check('every T() key exists in locales.zh', missingZh.length === 0, missingZh.join(',') || `${used.size} keys`)
check('every T() key exists in locales.en', missingEn.length === 0, missingEn.join(',') || `${used.size} keys`)
check('every locales.zh key is used by the card', unused.length === 0, unused.join(',') || 'none unused')
check('locales.zh and locales.en carry the same keys', zhOnly.length === 0 && enOnly.length === 0, [...zhOnly, ...enOnly].join(',') || 'parity')

// ── render proof: ONE file, both pack shapes ──
function makeStubs() {
  const hooks = { states: [], index: 0, effects: [] }
  const React = {
    createElement: (type, props, ...children) => ({
      type: type && type.__tag ? type.__tag : type,
      props: props || {},
      children: children.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false),
    }),
    useState: (initial) => {
      const i = hooks.index++
      if (!(i in hooks.states)) hooks.states[i] = typeof initial === 'function' ? initial() : initial
      const set = (v) => {
        hooks.states[i] = typeof v === 'function' ? v(hooks.states[i]) : v
      }
      return [hooks.states[i], set]
    },
    useEffect: (fn) => {
      hooks.effects.push(fn)
    },
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    Fragment: 'fragment',
  }
  const passthrough = (tag) => {
    const comp = (props) => ({ type: tag, props: props || {}, children: [].concat(props?.children || []) })
    comp.__tag = tag
    return comp
  }
  const Input = passthrough('input')
  Input.Password = passthrough('input-password')
  const antd = {
    App: { useApp: () => ({ message: { success: () => {}, error: () => {}, info: () => {}, warning: () => {} } }) },
    Button: passthrough('button'),
    Input,
    Select: passthrough('select'),
    Modal: passthrough('modal'),
    Popconfirm: passthrough('popconfirm'),
  }
  return { React, antd, hooks }
}

function makeCtx(stub, statusValue) {
  const registrations = []
  const disposed = []
  const calls = []
  const ctx = {
    slots: {
      register: (meta, comp) => {
        registrations.push({ meta, comp })
        return () => disposed.push(meta.name)
      },
    },
    host: {
      call: async (method, args) => {
        calls.push({ method, args })
        if (method === 'status') return { ok: true, value: statusValue }
        return { ok: true, value: {} }
      },
    },
    t: (key, vars) => (vars && vars.code !== undefined ? `${key}(${vars.code})` : key),
    config: {},
    settings: { locale: 'zh' },
  }
  return { ctx, registrations, disposed, calls }
}

function mountCard(stub, ctx) {
  stub.hooks.states.length = 0
  stub.hooks.effects.length = 0
  stub.hooks.index = 0
  const mountFn = new Function('React', 'antd', `${RAW}\n`)(stub.React, stub.antd)
  return mountFn(ctx)
}

const walk = (node, out = []) => {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}
const texts = (node, out = []) => {
  if (typeof node === 'string') {
    out.push(node)
    return out
  }
  if (node && typeof node === 'object') {
    for (const child of node.children || []) texts(child, out)
  }
  return out
}
// Every render restarts the hook cursor: a stub can only replay the same order.
function renderCard(stub, entry) {
  stub.hooks.index = 0
  return entry.comp({})
}
async function runEffects(stub) {
  const fns = stub.hooks.effects.splice(0, stub.hooks.effects.length)
  for (const fn of fns) fn()
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

// API-key pack shape
{
  const stub = makeStubs()
  const bag = makeCtx(stub, { configured: false, hasKey: false, oauth: false, providerId: 'plugin_provider-azure' })
  const dispose = mountCard(stub, bag.ctx)
  renderCard(stub, bag.registrations[0])
  check('mounts one plugin.config seat for its own slug', bag.registrations.length === 1 &&
    bag.registrations[0].meta.name === 'plugin.config' && bag.registrations[0].meta.id === SLUG,
    JSON.stringify(bag.registrations.map((r) => r.meta.name)))
  await runEffects(stub)
  const tree = walk(renderCard(stub, bag.registrations[0]))
  const labels = texts(renderCard(stub, bag.registrations[0]))
  check('API-key shape renders the password field', tree.some((n) => n.type === 'input-password'))
  check('API-key shape renders no login button', !labels.includes(`plugin.${SLUG}.login`))
  check('API-key shape warns when unconfigured', labels.includes(`plugin.${SLUG}.notConfigured`))
  check('the disposer is a function', typeof dispose === 'function')
  dispose()
  check('the disposer releases the seat', bag.disposed.length === 1)
}

// OAuth pack shape (same file, different provider.json data)
{
  const stub = makeStubs()
  const bag = makeCtx(stub, { configured: false, hasKey: false, oauth: true, providerId: 'github-copilot' })
  mountCard(stub, bag.ctx)
  renderCard(stub, bag.registrations[0])
  await runEffects(stub)
  const tree = walk(renderCard(stub, bag.registrations[0]))
  const labels = texts(renderCard(stub, bag.registrations[0]))
  check('OAuth shape renders the login button (no key field)', labels.includes(`plugin.${SLUG}.login`) &&
    !tree.some((n) => n.type === 'input-password'))
  check('OAuth shape never touches the API-key services', !bag.calls.some((c) => c.method === 'saveKey'))
}

// ── negative controls: each structural check goes red on a broken variant ──
{
  const brokenKey = RAW.replace(/T\('configured'\)/, "T('configuredMissing')")
  check('negative control rewrote a T() key', brokenKey !== RAW)
  const brokenKeys = [...brokenKey.matchAll(/\bT\('([^']+)'/g)].map((m) => m[1])
  check('key check is RED for a missing locale key', brokenKeys.some((k) => !zhKeys.has(k)))

  const brokenShorthand = RAW.replace(
    "return h('div', { style: ROOT_STYLE }, ...rows)",
    "return h('div', { style: ROOT_STYLE, undeclaredThing }, ...rows)",
  )
  check('negative control added an undeclared shorthand member', brokenShorthand !== RAW)
  const brokenUndeclared = undeclaredSymbols(stripNonCode(brokenShorthand))
  check(
    'undeclared-symbol check is RED for an undeclared shorthand member',
    brokenUndeclared.includes('undeclaredThing'),
    brokenUndeclared.join(',') || 'none',
  )

  const brokenDecl = RAW.replace('const CheckIcon = (props) =>', 'const CheckIconRenamed = (props) =>')
  check('negative control renamed a declaration', brokenDecl !== RAW)
  const brokenRefs = missingComponentRefs(stripNonCode(brokenDecl))
  check(
    'element-type check is RED for a renamed component header',
    brokenRefs.includes('CheckIcon'),
    brokenRefs.join(',') || 'none',
  )

  const brokenDup = RAW.replace('const AlertIcon = (props) =>', 'const CheckIcon = (props) =>')
  check('negative control duplicated a component header', brokenDup !== RAW)
  const dupCounts = componentDecls(stripNonCode(brokenDup))
  check('single-declaration check is RED for a duplicated header', (dupCounts.get('CheckIcon') || 0) === 2)
}

// ── azure extras: the endpoint field its baseUrl template needs ──
{
  const prevWindow = globalThis.window
  const stored = 'https://res.openai.azure.com/openai/v1'
  const written = []
  globalThis.window = {
    api: {
      pluginsGet: async () => ({ ok: true, value: { config: { endpoint: stored } } }),
      pluginsSetConfig: async (args) => { written.push(args); return { ok: true, value: {} } },
    },
  }
  try {
    const stub = makeStubs()
    const bag = makeCtx(stub, { configured: false, hasKey: false, oauth: false, providerId: 'plugin_provider-azure' })
    mountCard(stub, bag.ctx)
    renderCard(stub, bag.registrations[0])
    await runEffects(stub)
    const tree = walk(renderCard(stub, bag.registrations[0]))
    const labels = texts(renderCard(stub, bag.registrations[0]))
    const inputs = tree.filter((n) => n.type === 'input')
    check('azure card renders the endpoint field next to the key field',
      inputs.length === 1 && tree.some((n) => n.type === 'input-password'), `${inputs.length} text inputs`)
    check('the endpoint field shows the endpoint the pack is configured with',
      inputs[0] && inputs[0].props.value === stored, inputs[0] ? String(inputs[0].props.value) : 'no input')
    check('azure card states the endpoint is required', labels.includes(`plugin.${SLUG}.endpointRequired`))
    check('azure card states the model id IS the deployment name', labels.includes(`plugin.${SLUG}.deploymentName`))

    const saveLabel = `plugin.${SLUG}.save`
    const saveBtn = tree.find((n) => n.type === 'button' && (n.children || []).includes(saveLabel))
    check('the endpoint row has a save button', !!saveBtn)
    if (saveBtn) saveBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 0))
    check('saving the endpoint writes it through plugins:setConfig for THIS pack',
      written.length === 1 && written[0].pluginId === SLUG && written[0].config.endpoint === stored,
      JSON.stringify(written))
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
}

console.log(`\nprovider-azure ui selfcheck: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  - ${f}`)
process.exit(failures.length ? 1 : 0)
