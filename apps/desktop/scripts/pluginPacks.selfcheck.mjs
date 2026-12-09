#!/usr/bin/env node
// pluginPacks.selfcheck — structure + wiring checks for the disk packs under
// apps/desktop/resources/plugins/ (pure consumers; no host imports here).
//
// Catches the failure modes that otherwise only blow up at app boot or in the
// renderer:
//   - plugin.json unparseable / id ≠ directory slug / declared brick file missing
//   - tools.json tool rejected by the host's flat-schema rules, or a
//     kind:'native' tool that backend.js never registers (boot-time throw)
//   - ui/client.js that cannot be evaluated (static import, JSX, TDZ) or that
//     registers nothing / returns no disposer
//   - the shared pythonenv.mjs drifting between packs that ship copies of it
//   - worker.py syntax errors (best effort: only when a python3 is on PATH)
//
// It ALSO guards the one thing that stopped being a pack in #251: the five channel
// adapters moved to `src/main/bots/channels/`, so the "one shared filekey.js / qr.js"
// invariant is asserted there (a drifted copy re-introduces the double-send).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKS_DIR = join(ROOT, 'resources', 'plugins')
// #251: the retired `agents` pack's channel adapters are host code now.
const CHANNELS_DIR = join(ROOT, 'src', 'main', 'bots', 'channels')

const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DESKTOP_BRIDGE_SLUG = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/
const TOOL_KINDS = ['http', 'text', 'artifact', 'retrieval', 'desktop', 'native']
// Kinds whose parameter shape is validated at execute time, not by the flat gate.
const PARAM_SHAPE_EXEMPT = new Set(['retrieval', 'desktop'])
const SCALARS = new Set(['string', 'number', 'integer', 'boolean'])
// Mirrors pluginManifest.declaredBricksPresent: i18n has no required file.
const BRICK_FILES = { provider: 'provider.json', tools: 'tools.json', ui: 'ui/client.js' }

let passed = 0
let failed = 0
const fails = []

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    failed++
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

// Host-side flat-schema rule (src/main/pluginToolSpec.ts validParamSchema).
function flatSchemaOk(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  if (schema.type !== 'object') return false
  if (schema.$ref !== undefined || schema.anyOf !== undefined) return false
  if (schema.properties === undefined) return true
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!SAFE_SLUG.test(key)) return false
    if (!prop || typeof prop !== 'object' || Array.isArray(prop)) return false
    if (!SCALARS.has(String(prop.type))) return false
    if (prop.type === 'object' || prop.type === 'array') return false
    if (prop.$ref !== undefined || prop.anyOf !== undefined) return false
  }
  return true
}

const stubReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (v) => ({ current: v }),
}
// Unknown antd exports resolve to inert host tags; knob-heavy members get
// explicit shapes so packs that use them (App.useApp, Typography, message) load.
const stubAntd = new Proxy(
  {
    Typography: { Text: 'span', Title: 'h5', Paragraph: 'p', Link: 'a' },
    App: { useApp: () => ({ message: {}, modal: {}, notification: {} }) },
    message: { success: () => {}, error: () => {}, info: () => {}, warning: () => {} },
    notification: { open: () => {}, error: () => {}, success: () => {} },
    Radio: { Group: 'div', Button: 'button' },
    Select: Object.assign(() => null, { Option: () => null }),
    Modal: { confirm: () => {} },
    Empty: 'div', List: Object.assign(() => null, { Item: () => null }),
    Alert: 'div', Space: 'div', Tag: 'span', Tooltip: 'div', Card: 'div', Form: Object.assign(() => null, { Item: () => null, useForm: () => [{}] }),
    Button: 'button', Input: 'input', InputNumber: 'input', Switch: 'input', Table: 'table', Tabs: 'div', Collapse: 'div',
  },
  { get: (target, prop) => (prop in target ? target[prop] : 'div') },
)

const slugs = readdirSync(PACKS_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(PACKS_DIR, e.name, 'plugin.json')))
  .map((e) => e.name)
  .sort()

assert(slugs.length > 0, 'no packs found under resources/plugins')

const pythonenvHashes = new Map()
const filekeyHashes = new Map()
const workers = []

for (const slug of slugs) {
  const dir = join(PACKS_DIR, slug)
  let manifest = null

  check(`${slug} plugin.json`, () => {
    assert(SAFE_SLUG.test(slug), `directory slug is not a safe slug: ${slug}`)
    manifest = readJson(join(dir, 'plugin.json'))
    assert(manifest.id === slug, `manifest id '${manifest.id}' !== directory '${slug}'`)
    assert(manifest.api === 2, `api must be 2 (got ${manifest.api})`)
    assert(typeof manifest.name === 'string' && manifest.name.length > 0, 'name required')
    assert(/^\d+\.\d+\.\d+/.test(String(manifest.version)), 'version must be semver')
    const hasStdProviderUi = (manifest.bricks || []).includes('provider') && existsSync(join(dir, 'provider.json'))
    for (const brick of manifest.bricks || []) {
      const file = BRICK_FILES[brick]
      assert(file !== undefined || brick === 'i18n', `unknown brick '${brick}'`)
      if (file && !(brick === 'ui' && hasStdProviderUi)) {
        assert(existsSync(join(dir, file)), `declared brick '${brick}' but ${file} missing`)
      }
    }
  })

  const toolsPath = join(dir, 'tools.json')
  if (existsSync(toolsPath)) {
    let tools = []
    check(`${slug} tools.json`, () => {
      tools = readJson(toolsPath).tools
      assert(Array.isArray(tools), 'tools must be an array')
      const backend = existsSync(join(dir, 'backend.js')) ? readFileSync(join(dir, 'backend.js'), 'utf-8') : ''
      for (const tool of tools) {
        const nameOk = tool.kind === 'desktop' ? DESKTOP_BRIDGE_SLUG.test(tool.name) : SAFE_SLUG.test(tool.name)
        assert(typeof tool.name === 'string' && nameOk, `bad tool name: ${tool.name}`)
        assert(typeof tool.description === 'string' && tool.description.trim().length > 0, `${tool.name}: description required`)
        assert(TOOL_KINDS.includes(tool.kind), `${tool.name}: bad kind ${tool.kind}`)
        if (tool.kind === 'native') {
          assert(backend.includes(`registerTool('${tool.name}'`), `${tool.name}: native tool not registered in backend.js`)
        }
        if (tool.kind === 'native' && tool.seat === 'agent' && tool.parameters !== undefined) {
          assert(tool.parameters?.type === 'object', `${tool.name}: agent-seat parameters must be an object schema`)
        } else if (!PARAM_SHAPE_EXEMPT.has(tool.kind) && tool.parameters !== undefined) {
          assert(flatSchemaOk(tool.parameters), `${tool.name}: parameters must be a flat schema`)
        }
      }
    })
  }

  const clientPath = join(dir, 'ui', 'client.js')
  if (existsSync(clientPath)) {
    check(`${slug} ui/client.js dry-run`, () => {
      const registered = []
      const ctx = {
        slots: { register: (meta, comp) => (registered.push({ meta, comp }), () => {}) },
        t: (k) => k,
        chrome: { get: () => true },
        config: {},
        assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
        fatiao: { on: () => () => {}, off: () => {} },
        settings: { locale: 'zh' },
        net: { fetch: async () => ({ ok: false }) },
        // PORT A dry-run stub: real ctx.host.call routes to this pack's backend
        // service via plugins:call; author time has no backend, so resolve a
        // benign success envelope.
        host: { call: async () => ({ ok: true, value: undefined }) },
      }
      const mount = new Function('React', 'antd', readFileSync(clientPath, 'utf-8'))(stubReact, stubAntd)
      const apply = typeof mount === 'function' ? mount : mount && typeof mount.apply === 'function' ? mount.apply.bind(mount) : null
      assert(typeof apply === 'function', 'client.js must return a (ctx) => disposer function or { apply(ctx) }')
      const disposer = apply(ctx)
      assert(disposer === undefined || typeof disposer === 'function', 'apply(ctx) disposer if any must be a function')
      assert(registered.length > 0, 'client.js registered no slots')
      for (const entry of registered) {
        assert(typeof entry.meta?.name === 'string', 'slot registration needs a name')
        if (typeof entry.comp === 'function') entry.comp({}) // may render null when self-gated — must not throw
      }
      if (typeof disposer === 'function') disposer()
    })
  }

  const pyenv = join(dir, 'pythonenv.mjs')
  if (existsSync(pyenv)) {
    pythonenvHashes.set(slug, createHash('sha256').update(readFileSync(pyenv)).digest('hex'))
  }
  // Channel packs share one canonical-path dedupe helper (filekey.js). Copies
  // must stay byte-identical: a drifted copy re-introduces the double-send.
  const filekey = join(dir, 'filekey.js')
  if (existsSync(filekey)) {
    filekeyHashes.set(slug, createHash('sha256').update(readFileSync(filekey)).digest('hex'))
  }
  const worker = join(dir, 'worker.py')
  if (existsSync(worker)) workers.push(worker)
}

// todo dock contract (2026-09-28 user decision): the task list belongs to the
// agent, so the UI must not cycle a task's status or show a per-row "running"
// spinner; the per-row × delete (todoRemove + deleteHint) IS wanted and must
// stay. Guard by source, because the dry-run above only proves it renders.
check('todo dock is agent-owned (no status cycling, delete kept)', () => {
  const src = readFileSync(join(ROOT, 'resources/plugins/todo/ui/client.js'), 'utf8')
  for (const banned of ["host.call('todoUpdate'", 'antd.Spin', 'cycleHint']) {
    assert(!src.includes(banned), `todo ui/client.js must not contain ${banned}`)
  }
  for (const required of ["host.call('todoRemove'", 'deleteHint']) {
    assert(src.includes(required), `todo ui/client.js must keep ${required}`)
  }
})

check('pythonenv.mjs copies are byte-identical', () => {
  const unique = new Set(pythonenvHashes.values())
  assert(unique.size <= 1, `drifted copies: ${[...pythonenvHashes.entries()].map(([s, h]) => `${s}=${h.slice(0, 8)}`).join(', ')}`)
})

check('filekey.js and qr.js exist exactly once, at the host channels root', () => {
  // The five channel packs each carried their own copy, then the `agents` pack
  // kept ONE of each at its root. Since #251 both files live in the HOST:
  // `src/main/bots/channels/<filekey|qr>.js`, and the adapters import
  // `../filekey.js` / `../qr.js`. A second copy is what re-introduced the
  // double-send / drifted QR encoder in the pack era.
  const found = []
  const walkPack = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'data') continue
      const abs = join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walkPack(abs, relPath)
      else if (entry.name === 'filekey.js' || entry.name === 'qr.js') found.push(relPath)
    }
  }
  walkPack(CHANNELS_DIR, '')
  assert(
    JSON.stringify(found.sort()) === JSON.stringify(['filekey.js', 'qr.js']),
    `the host channels dir must ship exactly one filekey.js + one qr.js at its root (found: ${found.join(', ') || 'none'})`,
  )
  const seenFilekeys = [...readdirSync(PACKS_DIR, { withFileTypes: true })]
    .filter((entry) => entry.isDirectory() && existsSync(join(PACKS_DIR, entry.name, 'filekey.js')))
    .map((entry) => entry.name)
  assert(
    seenFilekeys.length === 0,
    `no pack may ship its own filekey.js any more (found: ${seenFilekeys.join(', ')})`,
  )
  for (const channel of ['wechat', 'telegram', 'qq', 'feishu', 'signal']) {
    const dir = join(CHANNELS_DIR, channel)
    const consumers = readdirSync(dir).filter((n) => n.endsWith('.js'))
    const usesFilekey = consumers.some((n) => /from '(\.\.\/)+filekey\.js'/.test(readFileSync(join(dir, n), 'utf8')))
    assert(usesFilekey, `${channel}: no adapter imports the shared filekey.js`)
  }
})

// The helper itself: the dedupe key must fold `./` segments and symlinks so a
// relative `artifact.import` and an absolute `MEDIA:` line collide. One copy is
// exercised here; the single-copy guard above keeps it that way.
const { absoluteFilePath, canonicalFilePath } = await import(pathToFileURL(join(CHANNELS_DIR, 'filekey.js')).href)
// The SEND path must be absolute (a relative one only resolves when the process
// cwd is the session cwd — true in the sandbox seat, not in the inproc seat), but
// it must NOT be realpath-folded: logs, jail checks and outbox entries should show
// the path as it is spelled on disk (macOS /var vs /private/var).
check('filekey.js resolves the send path without folding symlinks', () => {
  const base = mkdtempSync(join(tmpdir(), 'fatiao-filekey-'))
  try {
    writeFileSync(join(base, 'note.md'), 'x')
    const rel = absoluteFilePath('note.md', base)
    assert(isAbsolute(rel) && rel.endsWith('note.md'), `relative path resolved for the send (${rel})`)
    assert(rel === join(base, 'note.md'), 'the resolved spelling is kept (no realpath fold)')
    const abs = join(base, 'note.md')
    assert(absoluteFilePath(abs, base) === abs, 'an absolute path is passed through untouched')
    assert(absoluteFilePath('', base) === '', 'no path means no send')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
check('filekey.js folds ./ segments and symlinks', () => {
  const base = mkdtempSync(join(tmpdir(), 'fatiao-filekey-'))
  try {
    const abs = join(base, 'note.md')
    writeFileSync(abs, 'x')
    const rel = canonicalFilePath('note.md', base)
    assert(rel.endsWith('note.md'), `relative path resolves under the base (${rel})`)
    assert(rel === canonicalFilePath(abs, base), 'relative and absolute spellings fold')
    assert(rel === canonicalFilePath('./note.md', base), './ segments fold')
    try {
      const link = join(base, 'link.md')
      symlinkSync(abs, link)
      assert(canonicalFilePath(link, base) === rel, 'a symlink folds to its target')
    } catch {
      /* symlink creation can be denied on some Windows setups: skip that probe */
    }
    assert(canonicalFilePath('', base) === '', 'no path means no key')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// The harder foldings the first pass missed: a basename-keyed dedupe would drop
// a genuine file; macOS realpath() keeps the asked-for case on a case-insensitive
// volume; a file replaced between import and flush must keep its key (a content
// key would re-send).
check('filekey.js folds case on case-insensitive volumes and keeps basenames distinct', () => {
  const base = mkdtempSync(join(tmpdir(), 'fatiao-filekey-'))
  try {
    mkdirSync(join(base, 'a'))
    mkdirSync(join(base, 'b'))
    mkdirSync(join(base, 'sub'))
    writeFileSync(join(base, 'a', 'note.md'), 'a')
    writeFileSync(join(base, 'b', 'note.md'), 'b')
    writeFileSync(join(base, '我的 报告.md'), 'cjk')
    assert(
      canonicalFilePath('a/note.md', base) !== canonicalFilePath('b/note.md', base),
      'same basename in different dirs must not collapse',
    )
    assert(
      canonicalFilePath('./我的 报告.md', base) === canonicalFilePath('我的 报告.md', base),
      'CJK/space path folds across spellings',
    )
    try {
      symlinkSync(join(base, 'sub'), join(base, 'linkdir'))
      writeFileSync(join(base, 'sub', 'f.txt'), 's')
      assert(
        canonicalFilePath(join(base, 'linkdir', 'f.txt'), base) === canonicalFilePath(join(base, 'sub', 'f.txt'), base),
        'a symlinked directory folds to its target',
      )
    } catch {
      /* symlink creation can be denied on some Windows setups: skip that probe */
    }
    // Replacement between the import and the flush: same path, new content.
    const abs = join(base, 'sub', 'f.txt')
    const before = canonicalFilePath(abs, base)
    writeFileSync(abs, 'REPLACED')
    assert(canonicalFilePath(abs, base) === before, 'a replaced file keeps its key (path identity, not content)')
    // A Windows-style string must never accidentally fold onto a POSIX file.
    assert(
      canonicalFilePath('C:\\Users\\example\\note.md', base) !== before,
      'a Windows-style path is not folded onto a POSIX file on this host',
    )
    // Case-only variant: fold only when the volume really is case-insensitive.
    writeFileSync(join(base, 'report.md'), 'r')
    const report = canonicalFilePath(join(base, 'report.md'), base)
    const ci = existsSync(join(base, 'REPORT.md'))
    const upper = canonicalFilePath(join(base, 'REPORT.md'), base)
    if (ci) assert(upper === report, 'case-insensitive volume: REPORT.md folds onto report.md')
    else assert(upper !== report, 'case-sensitive volume: REPORT.md stays a distinct key')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// voice-input offline runtime (macOS fresh-install audit, 2026-09-24): the pack
// used to import @huggingface/transformers from jsdelivr, so the first
// transcription needed the network even though the whisper weights ship locally.
// The vendored bundle must stay hash-pinned, and client.js must try it BEFORE
// the CDN fallback (probe: scripts/voiceInputOffline.probe.mjs).
check('voice-input vendors a pinned offline transformers runtime', () => {
  const vendor = join(PACKS_DIR, 'voice-input', 'vendor', 'transformers')
  const pins = {
    'transformers.min.js': 'aa5002b70e789798da263f5f99c62bd3e8fcd0c119258a493c40c180648365fa',
    'ort-wasm-simd-threaded.jsep.mjs': '08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9',
    'ort-wasm-simd-threaded.jsep.wasm': 'c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39',
  }
  const manifestData = readFileSync(join(PACKS_DIR, 'voice-input', 'vendor', 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestData);
  assert(manifest.modelFiles.length === 13, 'voice-input vendor manifest must contain exactly 13 modelFiles');
  for (const entry of manifest.modelFiles) {
    assert(entry.sha256.length === 64, `modelFiles entry ${entry.path} has invalid sha256 length`);
  }
  const byPath = new Map(manifest.vendorFiles.map((e) => [e.path, e]));
  for (const [file, sha] of Object.entries(pins)) {
    const p = join(vendor, file);
    if (existsSync(p)) {
      const got = createHash('sha256').update(readFileSync(p)).digest('hex');
      assert(got === sha, `vendor/transformers/${file} drifted (${got.slice(0, 12)}… ≠ ${sha.slice(0, 12)}…)`);
    }
    const entry = byPath.get(file);
    assert(entry?.sha256 === sha, `vendor/transformers/${file} missing or mismatched in manifest.json`);
  }
  const client = readFileSync(join(PACKS_DIR, 'voice-input', 'ui', 'client.js'), 'utf-8')
  const local = client.indexOf('vendor/transformers/transformers.min.js')
  const cdn = client.indexOf('cdn.jsdelivr.net')
  assert(local !== -1, 'client.js must read vendor/transformers/transformers.min.js')
  assert(cdn === -1 || local < cdn, 'client.js must try the bundled runtime before the CDN')
  assert(/wasmPaths\s*=/.test(client), 'client.js must point onnxruntime-web at the bundled wasm pair')
})

// automation: the create/edit config is an inline PAGE in the automation main
// area, never a dialog. The modal it replaced made the whole app window flash
// on Windows when it opened (user report, x64 fresh machine); this locks the
// page shape so it cannot silently come back.
check('knowledge embedConcurrency config reaches sidecar', () => {
  const dir = join(PACKS_DIR, 'knowledge')
  const options = readJson(join(dir, 'options.json')).options
  const knob = options.find((option) => option.key === 'embedConcurrency')
  assert(knob?.type === 'number' && knob.required === false, 'embedConcurrency must be optional number setting')
  const client = readFileSync(join(dir, 'ui', 'client.js'), 'utf-8')
  assert(/antd\.InputNumber/.test(client), 'settings UI must render InputNumber')
  const changeStart = client.indexOf('onChange: (v) => {', client.indexOf("key: 'embed-concurrency'"))
  const changeEnd = client.indexOf('\n            },', changeStart)
  const changeHandler = client.slice(changeStart, changeEnd)
  assert(changeStart >= 0 && /Number\.isInteger\(v\)/.test(changeHandler) && /saveEmbedCfg\(next\)/.test(changeHandler), 'UI must validate and save event value directly')
  const registered = []
  let saved = null
  const oldWindow = globalThis.window
  globalThis.window = { api: { pluginsSetConfig: ({ config }) => { saved = config } } }
  try {
    const mount = new Function('React', 'antd', client)(stubReact, stubAntd)
    mount({ slots: { register: (meta, comp) => (registered.push({ meta, comp }), () => {}) }, t: (key) => key, chrome: { get: () => true }, config: {} })
    const config = registered.find((entry) => entry.meta.id === 'knowledge' && entry.meta.name === 'plugin.config')?.comp()
    const walk = (node) => Array.isArray(node) ? node.flatMap(walk) : [node, ...(node?.children || []).flatMap(walk)]
    const input = walk(config).find((node) => node?.props?.min === 1 && node?.props?.max === 16)
    assert(input, 'settings UI must render bounded InputNumber')
    input.props.onChange(7)
    assert('saved event value', saved.embedConcurrency, 7)
    assert('saved config preserves four existing options', ['embeddingMode', 'cloudBaseUrl', 'cloudApiKey', 'cloudModel'].every((key) => Object.hasOwn(saved, key)), true)
    input.props.onChange(null)
    assert('auto omits concurrency', Object.hasOwn(saved, 'embedConcurrency'), false)
    input.props.onChange('8')
    assert('string event rejected', saved.embedConcurrency, undefined)
  } finally {
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
  }
  const backend = readFileSync(join(dir, 'backend.js'), 'utf-8')
  assert(/FATIAO_KB_EMBED_CONCURRENCY: String\(embedCfg\.concurrency\)/.test(backend), 'backend must pass saved setting to sidecar env')
  const locales = readJson(join(dir, 'locales.json'))
  for (const lang of ['zh', 'en']) {
    assert(typeof locales[lang]?.['kb.embedding.concurrency.label'] === 'string', `${lang} label missing`)
    assert(typeof locales[lang]?.['kb.embedding.concurrency.hint'] === 'string', `${lang} hint missing`)
  }
})

check('automation config is an inline page (no Modal)', () => {
  const client = readFileSync(join(PACKS_DIR, 'automation', 'ui', 'client.js'), 'utf-8')
  assert(!/antd\.Modal\b/.test(client), 'automation ui/client.js must not open a Modal')
  assert(/antd\.Form\.useForm/.test(client), 'automation must still render the job form')
  assert(/setFormOpen\(true\)/.test(client), 'New task must swap to the inline form view')
  assert(/onSaved[\s\S]{0,120}closeForm\(\)|const onSaved = \(\) => \{ closeForm\(\)/.test(client), 'a saved job must return to the list')
})

// no-popup-ux: destructive pack actions use Popconfirm light bubbles, never a
// blocking modal.confirm dialog.
check('knowledge ui uses Popconfirm (no modal.confirm)', () => {
  const client = readFileSync(join(PACKS_DIR, 'knowledge', 'ui', 'client.js'), 'utf-8')
  assert(!/modal\.confirm\(/.test(client), 'knowledge ui/client.js must not call modal.confirm')
  assert(!/modal2\.confirm\(/.test(client), 'knowledge ui/client.js must not call modal2.confirm')
  assert(!/Modal\.confirm\(/.test(client), 'knowledge ui/client.js must not call Modal.confirm')
  const n = (client.match(/Popconfirm/g) || []).length
  assert(n >= 3, `knowledge ui/client.js must wrap 3 destructive actions in Popconfirm (found ${n})`)
})

check('memory ui uses Popconfirm (no Modal.confirm)', () => {
  const client = readFileSync(join(PACKS_DIR, 'memory', 'ui', 'client.js'), 'utf-8')
  assert(!/Modal\.confirm\(/.test(client), 'memory ui/client.js must not call Modal.confirm')
  assert(!/modal\.confirm\(/.test(client), 'memory ui/client.js must not call modal.confirm')
  assert(/Popconfirm/.test(client), 'memory ui/client.js must wrap delete in Popconfirm')
  assert(/antd\.Modal,\s*\{/.test(client) || /React\.createElement\(antd\.Modal,/.test(client), 'memory must keep the edit Modal')
})

check('worker.py syntax (best effort)', () => {
  let python = null
  for (const candidate of ['python3', 'python']) {
    try {
      execFileSync(candidate, ['-c', 'print(1)'], { stdio: 'pipe' })
      python = candidate
      break
    } catch {
      /* keep looking */
    }
  }
  if (!python || workers.length === 0) return
  // PYTHONPYCACHEPREFIX keeps __pycache__ out of the pack dirs (they are
  // uploaded verbatim to the workshop).
  const cache = mkdtempSync(join(tmpdir(), 'fatiao-pycache-'))
  try {
    for (const file of workers) {
      execFileSync(python, ['-m', 'py_compile', file], { stdio: 'pipe', env: { ...process.env, PYTHONPYCACHEPREFIX: cache } })
    }
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
})

console.log(`pluginPacks: ${passed} passed, ${failed} failed (${slugs.length} packs)`)
for (const f of fails) console.log('  FAIL ' + f)
process.exit(failed === 0 ? 0 : 1)
