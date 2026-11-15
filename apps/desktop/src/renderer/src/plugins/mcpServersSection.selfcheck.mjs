#!/usr/bin/env node
/**
 * mcpServersSection.selfcheck.mjs — gate for the MCP section of the Plugins surface.
 *
 * Run from the repo root:
 *   node --import tsx apps/desktop/src/renderer/src/plugins/mcpServersSection.selfcheck.mjs
 * (works under plain `node` too — the helper prong goes through jiti).
 *
 * Why this exists: `agent/mcp.json` is a list of PROGRAMS that run on the user's
 * machine, and this section is the only way to write it. Three ways it could go
 * wrong, all measured against the SHIPPED code:
 *
 *   A) A FAILED LOAD BECOMES AN EMPTY LIST. If `mcpList` fails (E_MCP_CONFIG) and
 *      the section stays editable, the next write sends `servers: []` — or a
 *      partially known list — over the user's file. Requirement: never clear,
 *      never overwrite, show the error verbatim, disable Add/Save.
 *   B) ENABLING A stdio SERVER WITHOUT ASKING. `enabled:true` + `command` = code
 *      execution. Requirement: an explicit confirmation that shows the exact
 *      command/args/cwd as TEXT before the enable is written; Cancel is the
 *      default; a new entry is created disabled.
 *   C) MALFORMED ARGS REACHING MAIN. `args` is a JSON array of strings in main; a
 *      typo must be a field message, not a round-trip.
 *
 * Prongs (all against the real files, nothing re-implemented):
 *   1. HELPER — `./mcpServers.ts`, imported and exercised: envelope narrowing,
 *      arg parsing, URL rules, id derivation, the consent predicate, list edits.
 *   2. MOUNT — the real `<McpServersSection>` mounted under linkedom with
 *      `react-dom/client`, the real antd `App`/`Modal`/`List`/`Input`, the real
 *      `t()` and a MOCKED `window.api` that records every `mcpSave` payload. The
 *      add/save, invalid-args, enable-confirmation, cancel, disable, delete,
 *      refresh-keeps-draft and failed-load legs are driven through real DOM
 *      clicks. Runs in a CHILD process (react-dom/client needs a DOM installed
 *      before it is first imported).
 *   3. COPY — every `plugins.mcp.*` key resolves in zh AND en (a missing key makes
 *      `t()` return the key itself), and all seven shipped `locale-*` packs carry
 *      the same keys with the same `{placeholders}`.
 *
 * Negative controls (each must turn the named check red):
 *   FATIAO_MCP_UI_MUT=clear-on-failed-load → "config error: the alert shows the exact message"
 *   FATIAO_MCP_UI_MUT=save-on-failed-load  → "config error: Add is disabled until the config loads"
 *   FATIAO_MCP_UI_MUT=no-consent           → "stdio enable: nothing is written before the confirm"
 *   FATIAO_MCP_UI_MUT=default-enabled      → "add: the new server is saved DISABLED …"
 *   FATIAO_MCP_UI_MUT=drop-form-on-refused-save → "save refused: the form stays open …"
 * Mutants are applied to a COPY of the component under /tmp (never in place); this
 * file writes nothing inside the repo.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// plugins → src → renderer → src → desktop → apps → <repo root>
const repoRoot = join(here, '..', '..', '..', '..', '..', '..')
const SECTION = join(here, 'McpServersSection.tsx')
const PANEL = join(here, 'PluginsPanel.tsx')
const PACKS_DIR = join(repoRoot, 'apps', 'desktop', 'resources', 'plugins')

const MUT = process.env.FATIAO_MCP_UI_MUT || ''
const tempDirs = []
function tempDir(tag) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-mcp-ui-${tag}-`))
  tempDirs.push(dir)
  return dir
}

let pass = 0
const failures = []
function check(cond, label) {
  if (cond) {
    pass += 1
    console.log('PASS:', label)
  } else {
    failures.push(label)
    console.log('FAIL:', label)
  }
}
function eq(actual, expected, label) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  check(same, `${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// ═══ 1. HELPER ══════════════════════════════════════════════════════════════
const { createJiti } = await import('jiti')
const jiti = createJiti(here)
const m = await jiti.import('./mcpServers.ts')

const STDIO = {
  id: 'files',
  name: 'Files',
  enabled: false,
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'srv'],
  cwd: '/tmp/work',
}
const HTTP = { id: 'web', name: 'Web', enabled: true, transport: 'http', url: 'https://example.com/mcp' }

// — envelope: a malformed reply must never read as "no servers" —
eq(
  m.unwrapMcpResult({ ok: true, value: { servers: [], status: [] } }).ok,
  true,
  'envelope: an empty list from main is a real empty list',
)
eq(
  m.unwrapMcpResult({ ok: false, message: 'boom', fatiaoCode: 'E_MCP_CONFIG' }),
  { ok: false, message: 'boom', fatiaoCode: 'E_MCP_CONFIG' },
  'envelope: an error keeps message + code',
)
for (const [label, raw] of [
  ['null', null],
  ['undefined', undefined],
  ['a string', 'ok'],
  ['ok without value', { ok: true }],
  ['ok with a non-array servers', { ok: true, value: { servers: {}, status: [] } }],
  ['ok with no status', { ok: true, value: { servers: [] } }],
]) {
  const res = m.unwrapMcpResult(raw)
  check(res.ok === false && typeof res.message === 'string', `envelope: ${label} ⇒ an error, never an empty list`)
}
const mixed = m.unwrapMcpResult({
  ok: true,
  value: {
    servers: [STDIO, { junk: 1 }],
    status: [{ id: 'files', state: 'disabled', toolCount: 0 }, { junk: 1 }],
  },
})
check(
  mixed.ok && mixed.value.servers.length === 1 && mixed.value.status.length === 1,
  'envelope: rows that do not match the contract are dropped, not trusted',
)

// — the read-only rule —
eq(m.isEditable({ loaded: false }), false, 'isEditable: not loaded ⇒ no writes offered')
eq(m.isEditable({ loaded: true }), true, 'isEditable: loaded ⇒ writes offered')
eq(m.isEditable({ loaded: true, hasError: true }), false, 'isEditable: a load error blocks writes even after a good load')
eq(m.isEditable({ loaded: true, hasError: false }), true, 'isEditable: no error ⇒ writes offered')
eq(m.isConfigError({ fatiaoCode: 'E_MCP_CONFIG' }), true, 'isConfigError: E_MCP_CONFIG is recognised')
eq(m.isConfigError({ fatiaoCode: 'E_MCP_SAVE' }), false, 'isConfigError: other codes are not config errors')
eq(m.isConfigError(null), false, 'isConfigError: no error ⇒ false')

// — args: JSON array of strings only —
eq(m.parseArgsText(''), { ok: true, args: [] }, 'args: blank means no args')
eq(m.parseArgsText('   '), { ok: true, args: [] }, 'args: whitespace means no args')
eq(m.parseArgsText('["-y","pkg"]'), { ok: true, args: ['-y', 'pkg'] }, 'args: a JSON array of strings parses')
eq(m.parseArgsText('[]'), { ok: true, args: [] }, 'args: an empty JSON array is valid')
for (const [label, text] of [
  ['not JSON', 'npx -y pkg'],
  ['a bare string', '"x"'],
  ['an object', '{"a":1}'],
  ['numbers in the array', '[1,2]'],
  ['null in the array', '[null]'],
  ['a nested array', '[["a"]]'],
  ['a broken array', '["a",'],
  ['trailing prose', '["a"] extra'],
]) {
  eq(m.parseArgsText(text).ok, false, `args: ${label} is rejected`)
}
const tooMany = `[${Array.from({ length: 65 }, () => '"a"').join(',')}]`
eq(m.parseArgsText(tooMany).ok, false, 'args: more than 64 entries is rejected (store bound)')

// — url: http(s), host, no userinfo —
for (const good of ['http://localhost:8931/mcp', 'https://example.com/mcp', 'https://example.com:8443/a?b=c']) {
  eq(m.isValidHttpUrl(good), true, `url: ${good} is accepted`)
}
for (const [label, bad] of [
  ['a userinfo url', 'https://user:pw@example.com/mcp'],
  ['a username only', 'https://user@example.com/mcp'],
  ['ftp', 'ftp://example.com/x'],
  ['a scheme-relative url', '//example.com/mcp'],
  ['a relative url', 'example.com/mcp'],
  ['javascript:', 'javascript:alert(1)'],
  ['empty', ''],
]) {
  eq(m.isValidHttpUrl(bad), false, `url: ${label} is rejected`)
}

// — ids the store will accept, derived from the name —
eq(m.slugFromName('Filesystem Server'), 'filesystem-server', 'id: latin names slugify')
eq(m.slugFromName('  A  b  '), 'a-b', 'id: repeated separators collapse')
eq(m.slugFromName('文件服务器'), 'mcp', 'id: a name with no latin characters still yields a valid slug')
eq(m.slugFromName('Files', ['files']), 'files-2', 'id: a collision gets a counter')
eq(m.slugFromName('Files', ['files', 'files-2']), 'files-3', 'id: the counter keeps counting')
for (const name of ['Filesystem Server', '文件服务器', 'a'.repeat(200), '!!!', `${'x'.repeat(70)} y`]) {
  check(
    m.MCP_ID_PATTERN.test(m.slugFromName(name)),
    `id: "${name.slice(0, 12)}…" derives an id the store accepts`,
  )
}

// — draft → entry —
const D = (over) => ({ id: '', name: 'X', transport: 'stdio', argsText: '', command: 'npx', cwd: '', url: '', ...over })
eq(m.draftToEntry(D({ name: '' }), false).ok, false, 'draft: a blank name is refused')
eq(m.draftToEntry(D({ name: '   ' }), false).ok, false, 'draft: a whitespace name is refused')
eq(m.draftToEntry(D({ command: '' }), false).ok, false, 'draft: a blank command is refused')
eq(m.draftToEntry(D({ argsText: 'oops' }), false).ok, false, 'draft: bad args is refused')
eq(
  m.draftToEntry(D({ transport: 'http', command: '', url: 'nope' }), false).ok,
  false,
  'draft: a bad url is refused',
)
eq(
  m.draftToEntry(D({ name: 'Files' }), false),
  { ok: true, entry: { id: 'files', name: 'Files', enabled: false, transport: 'stdio', command: 'npx' } },
  'draft: a plain stdio entry carries no args key and no cwd key',
)
eq(
  m.draftToEntry(D({ name: 'Files', argsText: '["-y"]', cwd: '  /tmp/x  ' }), false),
  {
    ok: true,
    entry: {
      id: 'files',
      name: 'Files',
      enabled: false,
      transport: 'stdio',
      command: 'npx',
      args: ['-y'],
      cwd: '/tmp/x',
    },
  },
  'draft: args + cwd (trimmed) survive',
)
eq(
  m.draftToEntry(D({ id: 'keep', name: 'Renamed', transport: 'http', command: '', url: 'https://e.com/mcp' }), true),
  { ok: true, entry: { id: 'keep', name: 'Renamed', enabled: true, transport: 'http', url: 'https://e.com/mcp' } },
  'draft: editing keeps the id and the enabled flag it was given',
)
eq(
  m.draftToEntry(D({ name: 'Files' }), false, ['files']).entry.id,
  'files-2',
  'draft: ids stay unique against the list',
)
eq(
  m.draftToEntry(D({ name: 'Files', transport: 'http', command: '', url: 'https://u:p@e.com' }), false).field,
  'url',
  'draft: a credential-bearing url reports the url field',
)
eq(m.draftToEntry(D({ name: 'Files', argsText: 'oops' }), false).code, 'plugins.mcp.argsInvalid', 'draft: bad args reports the args copy key')

// — the consent predicate: the whole point of the modal —
eq(m.needsStdioConsent({ ...STDIO, enabled: true }, []), true, 'consent: enabling a NEW stdio entry asks')
eq(
  m.needsStdioConsent({ ...STDIO, enabled: true }, [{ ...STDIO, enabled: false }]),
  true,
  'consent: flipping an existing disabled stdio entry asks',
)
eq(
  m.needsStdioConsent({ ...STDIO, enabled: true }, [{ ...STDIO, enabled: true }]),
  false,
  'consent: keeping an already-enabled tuple does not ask again',
)
eq(
  m.needsStdioConsent({ ...STDIO, enabled: true, command: 'rm' }, [{ ...STDIO, enabled: true }]),
  true,
  'consent: changing the command of an enabled entry asks again',
)
eq(
  m.needsStdioConsent({ ...STDIO, enabled: true, args: ['-y', 'other'] }, [{ ...STDIO, enabled: true }]),
  true,
  'consent: changing the args of an enabled entry asks again',
)
eq(
  m.needsStdioConsent({ ...STDIO, enabled: true, args: ['-y'] }, [{ ...STDIO, enabled: true }]),
  true,
  'consent: dropping an arg is a different run',
)
eq(
  m.needsStdioConsent({ ...STDIO, enabled: true, cwd: undefined }, [{ ...STDIO, enabled: true }]),
  true,
  'consent: changing the cwd of an enabled entry asks again',
)
eq(m.needsStdioConsent({ ...STDIO, enabled: false }, []), false, 'consent: a disabled stdio entry never asks')
eq(m.needsStdioConsent({ ...HTTP, enabled: true }, []), false, 'consent: an http entry never asks (no local command)')
eq(
  m.entriesNeedingConsent([{ ...STDIO, enabled: true }, HTTP], []).map((e) => e.id),
  ['files'],
  'consent: only the stdio entries are listed',
)
eq(
  m.commandPreview({ command: 'node', args: ['a b', '--c=d'], cwd: '/x' }),
  'node a b --c=d',
  'consent: the preview is the exact argv',
)

// — list edits never mutate —
const base = [STDIO, HTTP]
eq(m.setEntryEnabled(base, 'files', true)[0].enabled, true, 'edit: enable flips the named entry')
eq(base[0].enabled, false, 'edit: the input list is untouched (so a failed save rolls back by itself)')
eq(m.setEntryEnabled(base, 'files', true)[1], HTTP, 'edit: other entries are carried over')
eq(m.removeEntry(base, 'files').map((e) => e.id), ['web'], 'edit: delete removes exactly one id')
eq(m.upsertEntry(base, { ...STDIO, name: 'Renamed' }).length, 2, 'edit: upsert of an existing id replaces')
eq(m.upsertEntry(base, { ...HTTP, id: 'web2' }).length, 3, 'edit: upsert of a new id appends')
eq(base.length, 2, 'edit: upsert never mutates the input')
eq(m.entryToDraft(STDIO).argsText, '["-y","srv"]', 'edit: args round-trip through the JSON field')
eq(m.entryToDraft(STDIO).cwd, '/tmp/work', 'edit: cwd round-trips')
eq(m.entryToDraft(HTTP).url, 'https://example.com/mcp', 'edit: an http entry loads its url')

// ═══ 3. COPY (no DOM needed, so it runs before the mount) ══════════════════
const NEW_KEYS = [
  'plugins.mcp.section', 'plugins.mcp.hint', 'plugins.mcp.add', 'plugins.mcp.edit',
  'plugins.mcp.empty', 'plugins.mcp.tools', 'plugins.mcp.enable', 'plugins.mcp.reload',
  'plugins.mcp.loadFailed', 'plugins.mcp.loadFailedHint', 'plugins.mcp.saved',
  'plugins.mcp.saveError', 'plugins.mcp.name', 'plugins.mcp.transport', 'plugins.mcp.command',
  'plugins.mcp.args', 'plugins.mcp.argsInvalid', 'plugins.mcp.cwd', 'plugins.mcp.url',
  'plugins.mcp.urlInvalid', 'plugins.mcp.nameRequired', 'plugins.mcp.commandRequired',
  'plugins.mcp.consentTitle', 'plugins.mcp.consentBody', 'plugins.mcp.consentOk',
  'plugins.mcp.deleteConfirm',
]
const i18n = await jiti.import('../i18n/i18n.ts')
for (const key of NEW_KEYS) {
  check(i18n.MESSAGE_KEYS.has(key), `copy: ${key} is a real message key`)
  const zh = i18n.t('zh', key)
  const en = i18n.t('en', key)
  // `t()` returns the KEY when a dict has no entry — so "!== key" is the parity
  // assertion, both here and for every pack below.
  check(zh !== key && zh.trim() !== '', `copy: ${key} has zh copy`)
  check(en !== key && en.trim() !== '', `copy: ${key} has en copy`)
  check(!/[\u4e00-\u9fff]/.test(en), `copy: ${key} en copy has no CJK leak`)
}
const placeholders = (s) => (String(s).match(/\{[a-z]+\}/g) || []).sort().join(',')
check(placeholders(i18n.t('zh', 'plugins.mcp.tools')) === '{n}', 'copy: the tool count interpolates {n}')
check(i18n.t('zh', 'plugins.mcp.tools', { n: 3 }).includes('3'), 'copy: {n} really interpolates')
check(placeholders(i18n.t('zh', 'plugins.mcp.deleteConfirm')) === '{name}', 'copy: delete names the entry')
check(
  placeholders(i18n.t('en', 'plugins.mcp.deleteConfirm')) === '{name}',
  'copy: the en delete copy carries the same placeholder',
)
check(i18n.t('zh', 'plugins.mcp.deleteConfirm', { name: 'Files' }).includes('Files'), 'copy: {name} really interpolates')

const packDirs = readdirSync(PACKS_DIR).filter((d) => d.startsWith('locale-')).sort()
eq(packDirs.length, 7, 'copy: all seven shipped locale packs are present')
for (const dir of packDirs) {
  const code = dir.replace(/^locale-/, '')
  const doc = JSON.parse(readFileSync(join(PACKS_DIR, dir, 'hostLocales.json'), 'utf8'))
  const table = doc[code]
  check(table !== undefined, `copy: ${dir} has a "${code}" table`)
  const missing = NEW_KEYS.filter((k) => typeof table[k] !== 'string' || table[k].trim() === '')
  eq(missing, [], `copy: ${dir} carries every new key`)
  for (const key of NEW_KEYS) {
    // A pack value with different placeholders makes `t()` print a literal {n}.
    check(
      placeholders(table[key]) === placeholders(i18n.t('zh', key)),
      `copy: ${dir} ${key} keeps the placeholders of zh`,
    )
  }
  // Not "no CJK": ja legitimately uses kanji. What matters is that every pack
  // carries its own copy instead of echoing the zh source (or a stale string).
  check(
    table['plugins.mcp.hint'] !== i18n.t('zh', 'plugins.mcp.hint') || code === 'zh-hant',
    `copy: ${dir} hint is translated, not an echo of the zh source`,
  )
  check(
    new Set(Object.keys(table)).size === Object.keys(table).length,
    `copy: ${dir} has no duplicate keys`,
  )
}

// ═══ 2. MOUNT (real component, mocked IPC, real DOM) ═══════════════════════
// The component under test is the shipped one, except under a mutation leg, where
// a COPY is patched under /tmp so the repo file is never the thing being edited.
function componentFor(mut) {
  const src = readFileSync(SECTION, 'utf8')
  const patches = {
    'clear-on-failed-load': ['setLoadError(res)', 'setLoadError(res); setServers([]); setStatus([])'],
    'save-on-failed-load': [
      'const editable = isEditable({ loaded, hasError: loadError !== null })',
      'const editable = true',
    ],
    'no-consent': ['if (entriesNeedingConsent(next, servers).length > 0) {', 'if (false) {'],
    'default-enabled': ['const enabled = original?.enabled ?? false', 'const enabled = original?.enabled ?? true'],
    'drop-form-on-refused-save': ["setEditor(outcome === 'failed' ? editor : null)", 'setEditor(null)'],
  }
  if (mut === '') return src
  const patch = patches[mut]
  assert.ok(patch, `unknown mutation ${mut}`)
  assert.ok(src.includes(patch[0]), `mutation ${mut}: anchor not found in the shipped component`)
  return src.replace(patch[0], patch[1])
}

// Mirror the component's import shape instead of rewriting specifiers: the copy
// lives at <tmp>/plugins/McpServersSection.tsx, so './mcpServers' and
// '../i18n/i18n' resolve through symlinks to the REAL modules and no loader hook
// is needed (a resolve hook that answered format:'module' would skip tsx's
// TypeScript transform).
const dir = tempDir('mount')
symlinkSync(join(repoRoot, 'node_modules'), join(dir, 'node_modules'), 'dir')
const pluginsDir = join(dir, 'plugins')
mkdirSync(pluginsDir, { recursive: true })
symlinkSync(join(here, 'mcpServers.ts'), join(pluginsDir, 'mcpServers.ts'), 'file')
symlinkSync(join(here, '..', 'i18n'), join(dir, 'i18n'), 'dir')
const componentPath = join(pluginsDir, 'McpServersSection.tsx')
writeFileSync(componentPath, componentFor(MUT), 'utf8')

const FIXTURE = `
import { parseHTML } from 'linkedom'

const SECTION = ${JSON.stringify(componentPath)}
const LEG = process.argv[2] || 'ok'
const LOCALE = process.argv[3] || 'zh'

const { window, document } = parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>')
// react-dom reads window.location.protocol at import time; give it a file:// one
// (same trick scannedPdfNotice.selfcheck.mjs uses).
window.location = {
  protocol: 'file:',
  href: 'file:///index.html',
  origin: 'null',
  host: '',
  hostname: '',
  port: '',
  pathname: '/index.html',
  search: '',
  hash: '',
  toString() { return this.href },
}
const g = globalThis
g.window = window
g.document = document
g.location = window.location
g.HTMLElement = window.HTMLElement
g.Element = window.Element
g.Node = window.Node
g.Event = window.Event
g.MouseEvent = window.MouseEvent
g.DocumentFragment = window.DocumentFragment
g.SVGElement = window.SVGElement
g.HTMLInputElement = window.HTMLInputElement
g.HTMLCanvasElement = window.HTMLCanvasElement
g.MutationObserver = window.MutationObserver
g.ShadowRoot = class ShadowRoot {}
g.getComputedStyle = window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
g.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
g.cancelAnimationFrame = (id) => clearTimeout(id)
g.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
g.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true })
const store = new Map()
const ls = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size },
}
Object.defineProperty(g, 'localStorage', { value: ls, configurable: true })

// ── the mocked main process ────────────────────────────────────────────────
const SERVERS = [
  { id: 'files', name: 'Files', enabled: false, transport: 'stdio', command: 'npx', args: ['-y', 'srv'], cwd: '/tmp/work' },
  { id: 'web', name: 'Web', enabled: true, transport: 'http', url: 'https://example.com/mcp' },
]
const STATUS = [
  { id: 'files', state: 'disabled', toolCount: 0 },
  { id: 'web', state: 'connected', toolCount: 3 },
]
const CONFIG_MSG = '/home/u/.fatiao/agent/mcp.json: invalid JSON at line 3 (left untouched)'
const calls = { list: 0, refresh: 0, save: [] }
let listReply = { ok: true, value: { servers: SERVERS, status: STATUS } }
let refreshReply = listReply
if (LEG === 'config-error') listReply = { ok: false, message: CONFIG_MSG, fatiaoCode: 'E_MCP_CONFIG' }
// The file becomes unreadable AFTER a good load — the case where "clear the list"
// would silently throw away the last-known-good config.
if (LEG === 'refresh-fails') refreshReply = { ok: false, message: CONFIG_MSG, fatiaoCode: 'E_MCP_CONFIG' }
// A write main REFUSES (store rules the UI does not duplicate, e.g. a duplicate id
// written by another window). Nothing may be lost from the form.
const SAVE_MSG = 'mcp store: duplicate id "files"'
const saveFails = LEG === 'save-fails'
window.api = {
  platform: 'linux',
  themeSet: () => {},
  settingsGet: async () => ({ ok: true, value: { agentSandbox: false, sandboxAvailable: false } }),
  workspace: { setLocale: async () => ({ ok: true }) },
  mcpList: async () => { calls.list += 1; return listReply },
  mcpRefresh: async () => { calls.refresh += 1; return refreshReply },
  mcpSave: async (args) => {
    calls.save.push(JSON.parse(JSON.stringify(args)))
    if (saveFails) return { ok: false, message: SAVE_MSG, fatiaoCode: 'E_MCP_SAVE' }
    return { ok: true, value: { servers: args.servers, status: STATUS } }
  },
}

const React = (await import('react')).default
// The /tmp COPY is outside apps/desktop/tsconfig.web.json, so tsx compiles it with
// the classic transform and resolves JSX to a global React (same reason
// scannedPdfNotice.selfcheck.mjs sets it).
g.React = React
const { createRoot } = await import('react-dom/client')
const { App } = await import('antd')
const { default: McpServersSection } = await import(SECTION)

const root = createRoot(document.getElementById('root'))
root.render(React.createElement(App, null, React.createElement(McpServersSection, { locale: LOCALE })))

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try { if (fn()) return true } catch {}
    await tick(20)
  }
  return false
}

// ── DOM helpers ────────────────────────────────────────────────────────────
const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]
const text = () => document.body.textContent || ''
const row = (id) => document.querySelector('[data-ft-mcp-row="' + id + '"]')
const norm = (s) => String(s || '').split(' ').join('').split(String.fromCharCode(0x3000)).join('')
// antd puts a space between two CJK characters in a button label
// ("保 存"), so compare with whitespace stripped.
function byText(sel, wanted) {
  return $$(sel).find((el) => norm(el.textContent) === norm(wanted))
}
// Typing, without a synthetic input event.
//
// A dispatched input event cannot reach React here: React 18's change plug-in
// resolves the event target back to a fiber host node (getNodeFromInstance), and
// the linkedom node is not that node, so it throws 'Cannot read properties of
// null (reading tag)'. Event plumbing is not what this gate exists to prove, so
// drive the SHIPPED handler the way ChangeEventPlugin would once it had an
// instance: write the node's value through the prototype setter, then call the
// node's own onChange with a native-shaped event. Every CLICK below is still a
// real bubbling DOM event.
// event. Pressing Enter/Space/click still goes through real DOM dispatch below.
function type(el, value) {
  if (!el) return null
  const proto = Object.getPrototypeOf(el)
  const desc = Object.getOwnPropertyDescriptor(proto, 'value')
  if (desc && desc.set) desc.set.call(el, value)
  else el.value = value
  // React keeps host props on the node under __reactProps$<hash>; it does not set
  // node.onChange. Reading it that way drives exactly the prop antd would call.
  const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  const props = propsKey ? el[propsKey] : null
  const handler = props ? props.onChange || props.onInput : null
  if (typeof handler === 'function') {
    handler({
      target: el,
      currentTarget: el,
      type: 'change',
      bubbles: true,
      nativeEvent: { target: el, value },
      preventDefault() {},
      stopPropagation() {},
      isDefaultPrevented() { return false },
      isPropagationStopped() { return false },
      persist() {},
    })
  }
  return el
}
const inputByLabel = (label) => $$('input').find((el) => el.getAttribute('aria-label') === label)
// Type, then VERIFY the field holds the text. antd mounts the modal content through
// rc-motion, which can replace the input nodes while the open transition finishes;
// a write into a node that is about to be swapped is silently lost. Re-typing until
// the DOM agrees makes the gate deterministic instead of timing-dependent.
async function typeInto(label, value) {
  for (let i = 0; i < 4; i += 1) {
    const el = inputByLabel(label)
    if (el) type(el, value)
    await tick(120)
    const now = inputByLabel(label)
    if (now && now.value === value) return true
  }
  return false
}
// Never throws: a missing control becomes a FAILED CHECK with a DOM dump, not a
// stack trace that costs us the whole result object.
function clickText(sel, wanted) {
  const el = byText(sel, wanted)
  if (!el) return null
  el.click()
  return el
}
const modalTitle = () => {
  const titles = $$('.ant-modal-title')
  return titles.length === 0 ? '' : (titles[titles.length - 1].textContent || '').trim()
}

const out = { leg: LEG, locale: LOCALE, calls }
// Swallow-and-record: an exception inside an async onClick handler would
// otherwise vanish (the fixture still prints a result) and the failing check
// would point at the wrong thing.
out.errors = []
process.on('uncaughtException', (e) => out.errors.push('uncaught: ' + String((e && e.stack) || e).split(String.fromCharCode(10)).slice(0, 4).join(' | ')))
process.on('unhandledRejection', (e) => out.errors.push('rejection: ' + String((e && e.stack) || e).split(String.fromCharCode(10)).slice(0, 4).join(' | ')))

// ── wait for the first render ──────────────────────────────────────────────
await waitFor(() => calls.list > 0)
await tick(250)
out.listCallsOnMount = calls.list
out.rows = $$('[data-ft-mcp-row]').map((el) => el.getAttribute('data-ft-mcp-row'))
out.body = text()
out.errorText = $('[data-ft-mcp-error]')?.textContent ?? ''
out.addButton = $$('button').find((b) => /添加服务器|Add server/.test(b.textContent || ''))
out.addDisabled = out.addButton ? !!out.addButton.disabled : null
out.addButton = out.addButton ? true : false
out.toolText = $$('[data-ft-mcp-tools]').map((el) => el.textContent)
out.stateText = $$('[data-ft-mcp-state]').map((el) => el.textContent)
out.toggleText = $$('[data-ft-mcp-toggle]').map((el) => el.textContent)
out.saveCallsAtMount = calls.save.length

if (LEG === 'ok') {
  // ── add: invalid args first, then a good entry ────────────────────────────
  byText('button', LOCALE === 'zh' ? '添加服务器' : 'Add server')?.click()
  await waitFor(() => !!inputByLabel(LOCALE === 'zh' ? '名称' : 'Name'))
  out.editorTitle = modalTitle()
  // setState is batched: type all three, then let React flush before clicking.
  // (Typing and clicking in one tick loses the first two values — the click
  // handler's closure was created from the pre-typing state.)
  const L = (zh, en) => (LOCALE === 'zh' ? zh : en)
  await typeInto(L('名称', 'Name'), 'Filesystem Tools')
  await typeInto(L('命令', 'Command'), 'npx')
  await typeInto(L('命令参数（JSON 数组）', 'Command arguments (JSON array)'), 'npx -y srv')
  await tick(120)
  clickText('button', L('保存', 'Save'))
  await tick(200)
  out.saveAfterBadArgs = calls.save.length
  out.fieldError = $('[data-ft-mcp-field-error]')?.getAttribute('data-ft-mcp-field-error') ?? ''
  out.fieldErrorText = $('[data-ft-mcp-field-error]')?.textContent ?? ''
  out.draftAfterBadArgs = {
    name: inputByLabel(L('名称', 'Name'))?.value ?? null,
    command: inputByLabel(L('命令', 'Command'))?.value ?? null,
  }

  await typeInto(L('命令参数（JSON 数组）', 'Command arguments (JSON array)'), '["-y","srv"]')
  await tick(120)
  clickText('button', L('保存', 'Save'))
  await waitFor(() => calls.save.length > 0)
  await tick(250)
  out.firstSave = calls.save[0] ?? null

  // ── stdio enable must confirm ─────────────────────────────────────────────
  const beforeEnable = calls.save.length
  document.querySelector('[data-ft-mcp-toggle="files"]')?.click()
  await waitFor(() => !!$('[data-ft-mcp-consent-command]'))
  await tick(120)
  out.consentTitle = modalTitle()
  out.consentCommand = $('[data-ft-mcp-consent-command]')?.textContent ?? ''
  out.consentCwd = $('[data-ft-mcp-consent-cwd]')?.textContent ?? ''
  out.saveBeforeConsentOk = calls.save.length - beforeEnable
  out.bodyHasCommandLiteral = text().includes('npx -y srv')
  clickText('button', L('运行并保存', 'Run and save'))
  await waitFor(() => calls.save.length > beforeEnable)
  await tick(250)
  out.enableSave = calls.save[calls.save.length - 1] ?? null

  // ── cancel the consent: nothing is written ────────────────────────────────
  // The row is ENABLED now, so disable it first (that write needs no consent and
  // is what puts us back in the "enabling asks" position).
  await waitFor(() => !$('[data-ft-mcp-consent-command]'))
  const beforeDisable = calls.save.length
  document.querySelector('[data-ft-mcp-toggle="files"]')?.click()
  await waitFor(() => calls.save.length > beforeDisable)
  await tick(250)
  out.disableStdioSaved = calls.save[calls.save.length - 1]?.servers?.find((s) => s.id === 'files')?.enabled
  const beforeCancel = calls.save.length
  document.querySelector('[data-ft-mcp-toggle="files"]')?.click()
  await waitFor(() => !!$('[data-ft-mcp-consent-command]'))
  await tick(120)
  out.cancelModalTitle = modalTitle()
  clickText('button', L('取消', 'Cancel'))
  await tick(300)
  out.saveAfterCancel = calls.save.length - beforeCancel
  out.filesEnabledAfterCancel = document
    .querySelector('[data-ft-mcp-toggle="files"]')
    ?.getAttribute('aria-checked')

  // ── http enable/disable needs no confirmation ─────────────────────────────
  const beforeHttp = calls.save.length
  document.querySelector('[data-ft-mcp-toggle="web"]')?.click()
  await waitFor(() => calls.save.length > beforeHttp)
  await tick(250)
  out.httpSave = calls.save[calls.save.length - 1] ?? null
  out.httpModalShown = !!$('[data-ft-mcp-consent-command]')

  // ── delete ────────────────────────────────────────────────────────────────
  const beforeDelete = calls.save.length
  const delBtn =
    row('web')?.querySelector('button[aria-label*="删除"]') ??
    row('web')?.querySelector('button[aria-label*="Delete"]')
  out.deleteButton = delBtn ? true : false
  delBtn?.click()
  await waitFor(() => /删除|Delete/i.test(modalTitle()))
  await tick(120)
  out.deleteTitle = modalTitle()
  clickText('button', L('删除', 'Delete'))
  await waitFor(() => calls.save.length > beforeDelete)
  await tick(250)
  out.deleteSave = calls.save[calls.save.length - 1] ?? null

  // ── refresh must not eat an open draft ────────────────────────────────────
  byText('button', L('添加服务器', 'Add server'))?.click()
  await waitFor(() => !!inputByLabel(L('名称', 'Name')))
  await typeInto(L('名称', 'Name'), 'Draft Name')
  await tick(150)
  out.draftTyped = inputByLabel(L('名称', 'Name'))?.value ?? ''
  byText('button', L('重新加载', 'Reload'))?.click()
  await waitFor(() => calls.refresh > 0)
  await tick(300)
  out.refreshCalls = calls.refresh
  out.draftKept = inputByLabel(L('名称', 'Name'))?.value ?? ''
  out.editorStillOpen = !!visibleTitleLike()
}

function visibleTitleLike() {
  const titles = $$('.ant-modal-title')
  if (titles.length === 0) return null
  const last = titles[titles.length - 1]
  const wrap = last.closest('.ant-modal-wrap')
  return wrap && wrap.style.display !== 'none' ? last.textContent : null
}

if (LEG === 'save-fails') {
  const L = (zh, en) => (LOCALE === 'zh' ? zh : en)
  byText('button', L('添加服务器', 'Add server'))?.click()
  await waitFor(() => !!inputByLabel(L('名称', 'Name')))
  await typeInto(L('名称', 'Name'), 'Second Files')
  await typeInto(L('命令', 'Command'), 'npx')
  await tick(120)
  clickText('button', L('保存', 'Save'))
  await waitFor(() => calls.save.length > 0)
  await tick(400)
  out.saveAttempts = calls.save.length
  out.formStillOpen = !!inputByLabel(L('名称', 'Name'))
  out.formName = inputByLabel(L('名称', 'Name'))?.value ?? ''
  out.formCommand = inputByLabel(L('命令', 'Command'))?.value ?? ''
  out.body = text()
  out.rows = $$('[data-ft-mcp-row]').map((el) => el.getAttribute('data-ft-mcp-row'))
}

if (LEG === 'refresh-fails') {
  out.rowsBeforeRefresh = $$('[data-ft-mcp-row]').map((el) => el.getAttribute('data-ft-mcp-row'))
  byText('button', LOCALE === 'zh' ? '重新加载' : 'Reload')?.click()
  await waitFor(() => calls.refresh > 0)
  await tick(300)
  out.refreshCalls = calls.refresh
  out.rowsAfterRefresh = $$('[data-ft-mcp-row]').map((el) => el.getAttribute('data-ft-mcp-row'))
  out.errorText = $('[data-ft-mcp-error]')?.textContent ?? ''
  out.emptyShown = !!$('.ant-empty')
  const add = $$('button').find((b) => /添加服务器|Add server/.test(b.textContent || ''))
  out.addDisabled = add ? !!add.disabled : null
  out.saveCount = calls.save.length
}

if (LEG === 'config-error') {
  out.alertShown = !!$('.ant-alert')
  out.alertIsError = !!$('.ant-alert-error')
  out.hasRow = $$('[data-ft-mcp-row]').length
  out.emptyShown = !!$('.ant-empty')
}

// A DOM dump travels with every result, so a FAILED CHECK is diagnosable from the
// gate output alone instead of needing a debugger.
out.debug = {
  buttons: $$('button').map((b) => (b.textContent || '').trim()).filter(Boolean).slice(0, 40),
  modalCount: $$('.ant-modal').length,
  inputLabels: $$('input').map((el) => el.getAttribute('aria-label')).filter(Boolean),
}
process.stdout.write('__RESULT__' + JSON.stringify(out) + '__END__')
`

const fixturePath = join(dir, 'mount.mjs')
writeFileSync(fixturePath, FIXTURE, 'utf8')

function runMount(leg, locale) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', fixturePath, leg, locale], {
    encoding: 'utf8',
    cwd: repoRoot,
    timeout: 120_000,
  })
  const stdout = `${r.stdout || ''}${r.stderr || ''}`
  const at = stdout.indexOf('__RESULT__')
  const end = stdout.lastIndexOf('__END__')
  if (at < 0 || end < 0) {
    console.log('---- mount output ----\n' + stdout.slice(-4000))
    assert.fail(`mount (${leg}/${locale}) produced no result — see output above`)
  }
  const parsed = JSON.parse(stdout.slice(at + '__RESULT__'.length, end))
  console.log(`---- mount ${leg}/${locale} debug ---- ${JSON.stringify(parsed.debug ?? {})}`)
  return parsed
}

try {
  const zh = runMount('ok', 'zh')
  // mount: the contract with main
  eq(zh.listCallsOnMount, 1, 'mount: mcpList is called exactly once (no poll, no timer)')
  eq(zh.rows, ['files', 'web'], 'mount: both configured servers are listed')
  check(zh.body.includes('工具 3 个'), 'mount: the tool COUNT of the connected server is rendered')
  check(zh.body.includes('工具 0 个'), 'mount: a disabled server renders a zero count')
  check(
    zh.stateText.includes('connected') && zh.stateText.includes('disabled'),
    'mount: both states are shown',
  )
  check(
    zh.toggleText.includes('已启用') && zh.toggleText.includes('已禁用'),
    'mount: the toggle reads as text, not just a colour',
  )
  eq(zh.addDisabled, false, 'mount: Add is enabled once the config loaded')

  // add + save
  eq(zh.editorTitle, '添加服务器', 'add: the editor opens on an empty form')
  eq(zh.saveAfterBadArgs, 0, 'add: invalid args send NOTHING to main')
  eq(zh.fieldError, 'plugins.mcp.argsInvalid', 'add: invalid args show the args field error')
  check(!/npx -y srv/.test(zh.fieldErrorText), 'add: the field error is copy, not the offending text')
  eq(zh.draftAfterBadArgs, { name: 'Filesystem Tools', command: 'npx' }, 'add: a refused save keeps the typed fields')
  eq(zh.firstSave?.servers?.length, 3, 'add: the saved list is the COMPLETE list (2 existing + 1 new)')
  const added = zh.firstSave?.servers?.find((s) => s.id === 'filesystem-tools')
  eq(
    added,
    {
      id: 'filesystem-tools',
      name: 'Filesystem Tools',
      enabled: false,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'srv'],
    },
    'add: the new server is saved DISABLED with exactly the typed fields',
  )
  eq(
    zh.firstSave?.servers?.filter((s) => s.id === 'files' || s.id === 'web').map((s) => s.enabled),
    [false, true],
    'add: the existing entries are written back byte-for-byte',
  )

  // stdio consent
  eq(zh.saveBeforeConsentOk, 0, 'stdio enable: nothing is written before the confirm')
  eq(zh.consentTitle, '这会在这台电脑上运行命令', 'stdio enable: the confirmation is a modal, not a toast')
  eq(zh.consentCommand, 'npx -y srv', 'stdio enable: the exact command + args are shown')
  eq(zh.consentCwd, '/tmp/work', 'stdio enable: the exact cwd is shown')
  check(zh.bodyHasCommandLiteral, 'stdio enable: the command is rendered as text')
  eq(
    zh.enableSave?.servers?.find((s) => s.id === 'files')?.enabled,
    true,
    'stdio enable: confirming sets enabled:true',
  )
  eq(zh.disableStdioSaved, false, 'stdio disable: a disabled row is written straight away (no modal)')
  eq(zh.cancelModalTitle, '这会在这台电脑上运行命令', 'stdio enable: the consent modal is the one being cancelled')
  eq(zh.saveAfterCancel, 0, 'stdio enable: cancelling writes nothing')
  eq(zh.filesEnabledAfterCancel, 'false', 'stdio enable: cancelling leaves the row disabled')

  // disable
  eq(zh.httpSave?.servers?.find((s) => s.id === 'web')?.enabled, false, 'disable: an http entry is disabled on click')
  eq(zh.httpModalShown, false, 'disable: an http entry needs no consent modal')

  // delete
  eq(zh.deleteButton, true, 'delete: the row has a delete control')
  check(!!zh.deleteTitle, 'delete: a confirmation is asked for')
  eq(
    zh.deleteSave?.servers?.map((s) => s.id),
    ['files', 'filesystem-tools'],
    'delete: the deleted server is gone from the written list',
  )

  // refresh
  eq(zh.draftTyped, 'Draft Name', 'refresh: the draft field accepts text before the refresh')
  check(zh.refreshCalls >= 1, 'refresh: the button calls mcpRefresh')
  eq(zh.draftKept, 'Draft Name', 'refresh: an unsaved draft survives a refresh')

  const en = runMount('ok', 'en')
  check(
    !/[\u4e00-\u9fff]/.test(en.body.replace(/\bstdio\b|\bhttp\b/g, '')),
    'mount en: no CJK leaks into the en UI',
  )
  check(en.body.includes('Tools: 3'), 'mount en: the tool count is localized')
  check(en.body.includes('Add server'), 'mount en: the actions are localized')

  const refused = runMount('save-fails', 'zh')
  eq(refused.saveAttempts, 1, 'save refused: exactly one write was attempted')
  eq(refused.formStillOpen, true, 'save refused: the form stays open instead of swallowing the work')
  eq(refused.formName, 'Second Files', 'save refused: the typed name survives')
  eq(refused.formCommand, 'npx', 'save refused: the typed command survives')
  check(refused.body.includes('mcp store: duplicate id'), 'save refused: main\'s message is shown to the user')
  eq(refused.rows, ['files', 'web'], 'save refused: the on-screen list is unchanged')

  const lost = runMount('refresh-fails', 'zh')
  eq(lost.rowsBeforeRefresh, ['files', 'web'], 'refresh fails: the loaded list is shown first')
  eq(lost.rowsAfterRefresh, ['files', 'web'], 'refresh fails: the last-known-good list is NOT cleared')
  eq(lost.emptyShown, false, 'refresh fails: no "no servers" empty state replaces the list')
  eq(
    lost.errorText,
    '/home/u/.fatiao/agent/mcp.json: invalid JSON at line 3 (left untouched)',
    'refresh fails: the error is shown verbatim above the still-visible list',
  )
  eq(lost.addDisabled, true, 'refresh fails: writes are blocked while the file cannot be read')
  eq(lost.saveCount, 0, 'refresh fails: nothing was written')

  const failed = runMount('config-error', 'zh')
  eq(failed.listCallsOnMount, 1, 'config error: the load is attempted once')
  eq(failed.hasRow, 0, 'config error: no rows are invented')
  eq(failed.emptyShown, false, 'config error: the "no servers" empty state is NOT shown')
  check(failed.alertShown && failed.alertIsError, 'config error: an error alert is shown')
  eq(
    failed.errorText,
    '/home/u/.fatiao/agent/mcp.json: invalid JSON at line 3 (left untouched)',
    'config error: the alert shows the exact message',
  )
  eq(failed.addDisabled, true, 'config error: Add is disabled until the config loads')
  eq(failed.calls.save.length, 0, 'config error: main was never asked to save')

  // The panel ships the section as a tab of the Plugins surface (not a new page).
  const panel = readFileSync(PANEL, 'utf8')
  check(
    panel.includes("value: 'mcp'") && panel.includes('<McpServersSection locale={locale} />'),
    'panel: the MCP section is a tab of the Plugins surface',
  )
  check(panel.includes("import McpServersSection from './McpServersSection'"), 'panel: the tab renders the real component')
} finally {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

console.log('')
console.log(`mcpServersSection.selfcheck: ${pass} PASS, ${failures.length} FAIL`)
if (failures.length > 0) {
  console.log('FAILED:')
  for (const f of failures) console.log(' -', f)
  process.exit(1)
}
console.log('OK')