#!/usr/bin/env node
// backend.selfcheck.mjs — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/backend.selfcheck.mjs
//
// Exercises the tavern pack backend against a throwaway data root: the frozen
// service list, the six agent-seat tools (including their {ok:false,message}
// error envelope and the file-path jail), card/world/preset/group/persona/
// binding CRUD, assembly preview, the in-memory log ring and tolerant reads of
// corrupt JSON. Also greps backend.js for the literal registerTool('name'
// strings the host loader and the task both require.

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { exportCard } from './core/card.js'

const HERE = dirname(fileURLToPath(import.meta.url))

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

async function checkAsync(name, fn) {
  checks += 1
  try {
    await fn()
  } catch (e) {
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function assertEq(a, b, msg) {
  if (a !== b) throw new Error(`${msg || 'not equal'}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`)
}

// ── fake host bridge ────────────────────────────────────────────────────────

function makeBridge(slug = 'tavern') {
  const services = new Map()
  const tools = new Map()
  const lifecycle = []
  return {
    slug,
    registerService(name, fn) {
      if (services.has(name)) throw new Error(`duplicate service: ${name}`)
      services.set(name, fn)
    },
    registerTool(name, fn) {
      if (tools.has(name)) throw new Error(`duplicate tool: ${name}`)
      tools.set(name, fn)
    },
    onLifecycle(fn) {
      lifecycle.push(fn)
    },
    services,
    tools,
    lifecycle,
  }
}

const FROZEN_SERVICES = [
  'status', 'listCards', 'getCard', 'saveCard', 'deleteCard',
  'importCardFile', 'importCardData', 'exportCard',
  'importWorld', 'listWorlds', 'getWorld', 'saveWorld', 'deleteWorld',
  'listPresets', 'getPreset', 'savePreset', 'deletePreset',
  'listGroups', 'getGroup', 'saveGroup', 'deleteGroup',
  'listPersonas', 'savePersona',
  'getBindings', 'bind', 'unbind',
  'preview', 'listLogs', 'lastUserText', 'speakNext',
]
const FROZEN_TOOLS = ['status', 'card', 'world', 'group', 'bind', 'import']

// ── fixtures ────────────────────────────────────────────────────────────────

function baseCardData(over = {}) {
  return {
    name: 'Aria',
    description: 'A wandering scholar.',
    personality: 'Curious, dry-witted.',
    scenario: 'A tavern at the edge of the map.',
    first_mes: 'You find me at the last table.',
    mes_example: '{{user}}: hello\n{{char}}: hello yourself.',
    alternate_greetings: ['A second opening.'],
    tags: ['adventure'],
    ...over,
  }
}

const MINI_PNG = exportCard({ spec: 'chara_card_v2', spec_version: '2.0', data: baseCardData({ name: 'Pngron' }) }, {
  format: 'png',
})

// ── run ─────────────────────────────────────────────────────────────────────

const root = mkdtempSync(join(tmpdir(), 'fatiao-tavern-backend-'))
const dataRoot = join(root, 'dataRoot')
const cwd = join(root, 'workspace')
mkdirSync(dataRoot, { recursive: true })
mkdirSync(cwd, { recursive: true })

try {
  const bridge = makeBridge('tavern')
  const { register } = await import('./backend.js')
  register(bridge)

  // setDataRoot is the host's injection point; call it before anything else.
  const setRoot = bridge.services.get('setDataRoot')
  check('registers setDataRoot and every frozen service', () => {
    assert(typeof setRoot === 'function', 'setDataRoot missing')
    for (const name of FROZEN_SERVICES) assert(bridge.services.has(name), `missing service: ${name}`)
  })
  check('registers exactly the six agent tools', () => {
    const names = [...bridge.tools.keys()].sort()
    assert(JSON.stringify(names) === JSON.stringify([...FROZEN_TOOLS].sort()), `tool names: ${names.join(',')}`)
  })
  check('registers a lifecycle handler', () => assert(bridge.lifecycle.length === 1, 'expected one lifecycle hook'))

  setRoot({ root: dataRoot })

  // app-ready creates the directory tree (and re-syncs the root).
  bridge.lifecycle[0]({ type: 'app-ready' })
  const dataDir = join(dataRoot, 'agent', 'plugins', 'tavern', 'data')
  check('app-ready materialises the data tree', () => {
    for (const sub of ['characters', 'worlds', 'presets', 'groups']) {
      assert(existsSync(join(dataDir, sub)), `missing ${sub}/`)
    }
    assert(existsSync(join(dataDir, 'bindings.json')), 'bindings.json missing')
    assert(existsSync(join(dataDir, 'personas.json')), 'personas.json missing')
  })

  const svc = (name, args) => bridge.services.get(name)(args)
  const callTool = (name, args, ctx) => bridge.tools.get(name)(args, ctx)

  // ── card services ─────────────────────────────────────────────────────────

  check('saveCard creates a slug id and listCards reports it', () => {
    const saved = svc('saveCard', { card: { name: 'Aria', description: 'x', first_mes: 'hi' } })
    assert(saved.id === 'aria', `expected id aria, got ${saved.id}`)
    const cards = svc('listCards')
    assert(Array.isArray(cards) && cards.length === 1, 'card not listed')
    assertEq(cards[0].name, 'Aria', 'card name')
    assertEq(cards[0].hasGreeting, true, 'hasGreeting')
  })

  check('getCard round-trips the envelope and unknown fields', () => {
    const rec = svc('getCard', { id: 'aria' })
    assertEq(rec.card.spec, 'chara_card_v2', 'spec')
    assertEq(rec.card.data.description, 'x', 'description')
    assert(Array.isArray(rec.card.data.tags), 'tags normalized to array')
  })

  check('saveCard preserves an avatar as a real PNG', () => {
    const saved = svc('saveCard', { card: baseCardData({ name: 'Avatar' }), avatarPngBase64: MINI_PNG.toString('base64') })
    const avatarPath = join(dataDir, 'characters', saved.id, 'avatar.png')
    assert(existsSync(avatarPath), 'avatar.png not written')
    const rec = svc('getCard', { id: saved.id })
    assertEq(rec.hasAvatar, true, 'hasAvatar')
    assert(typeof rec.avatarBase64 === 'string' && rec.avatarBase64.length > 0, 'avatarBase64 empty')
  })

  check('exportCard json/png/charx produce decodable payloads', () => {
    const json = svc('exportCard', { id: 'avatar', format: 'json', spec: 'v3' })
    const parsed = JSON.parse(Buffer.from(json.base64, 'base64').toString('utf8'))
    assertEq(parsed.spec, 'chara_card_v3', 'v3 spec')
    assert(json.filename.endsWith('.json'), 'json filename')
    const png = svc('exportCard', { id: 'aria', format: 'png' })
    assert(png.filename.endsWith('.png') && Buffer.from(png.base64, 'base64').length > 0, 'png export')
    const charx = svc('exportCard', { id: 'avatar', format: 'charx' })
    assert(charx.filename.endsWith('.charx') && Buffer.from(charx.base64, 'base64').length > 0, 'charx export')
  })

  check('importCardData ingests a PNG card and reports kind/id/name', () => {
    const res = svc('importCardData', { base64: MINI_PNG.toString('base64'), filename: 'pngron.png' })
    assertEq(res.kind, 'card', 'kind')
    assertEq(res.id, 'pngron', 'id')
    assertEq(res.name, 'Pngron', 'name')
  })

  check('deleteCard removes the record', () => {
    svc('deleteCard', { id: 'pngron' })
    assert(svc('listCards').every((c) => c.id !== 'pngron'), 'card survived delete')
  })

  // ── world services ────────────────────────────────────────────────────────

  check('saveWorld normalizes an ST-shaped book and lists the entry count', () => {
    const book = {
      name: 'Lore',
      entries: { 0: { uid: 0, key: ['dragon'], keysecondary: [], comment: 'D', content: 'dragons exist', constant: false } },
    }
    const saved = svc('saveWorld', { book })
    assertEq(saved.id, 'lore', 'world id')
    const worlds = svc('listWorlds')
    assertEq(worlds.length, 1, 'world count')
    assertEq(worlds[0].entryCount, 1, 'entry count')
    const got = svc('getWorld', { id: 'lore' })
    assertEq(got.book.entries[0].key[0], 'dragon', 'entry key')
  })

  check('importWorld accepts an array-shaped (CCv3) book', () => {
    const res = svc('importWorld', { base64: Buffer.from(JSON.stringify({ name: 'Arr', entries: [{ keys: ['a'], content: 'b' }] })).toString('base64'), filename: 'arr.json' })
    assertEq(res.kind, 'world', 'kind')
    assertEq(res.id, 'arr', 'id')
    assertEq(svc('getWorld', { id: 'arr' }).book.entries.length, 1, 'entries')
  })

  // ── preset / group / persona services ─────────────────────────────────────

  check('listPresets always exposes the built-in default', () => {
    const presets = svc('listPresets')
    assert(presets.some((p) => p.id === 'default'), 'default preset missing')
  })

  check('groups require existing members', () => {
    assert(svc('saveGroup', { group: { name: 'Party', members: ['aria'] } }).id === 'party', 'group id')
    assert(svc('listGroups').length === 1, 'group not listed')
    let threw = false
    try {
      svc('saveGroup', { group: { name: 'Bad', members: ['ghost'] } })
    } catch (e) {
      threw = /not found/.test(e.message)
    }
    assert(threw, 'missing member must be rejected')
  })

  check('persona + bindings round-trip through services', () => {
    svc('savePersona', { persona: { name: 'Me', description: 'a tired bard' } })
    assertEq(svc('listPersonas')[0].name, 'Me', 'persona name')
    svc('bind', { sessionId: 'sess-1', cardId: 'aria', presetId: 'default', worldIds: ['lore'] })
    const binding = svc('getBindings')['sess-1']
    assertEq(binding.cardId, 'aria', 'bound card')
    assert(Array.isArray(binding.worldIds) && binding.worldIds[0] === 'lore', 'bound worlds')
    svc('unbind', { sessionId: 'sess-1', clear: 'all' })
    assert(svc('getBindings')['sess-1'] === undefined, 'binding survived clear')
  })

  check('bind rejects card + group together and unknown ids', () => {
    let both = false
    try {
      svc('bind', { sessionId: 's', cardId: 'aria', groupId: 'party' })
    } catch (e) {
      both = /not both/.test(e.message)
    }
    assert(both, 'card+group must be rejected')
    let unknown = false
    try {
      svc('bind', { sessionId: 's', cardId: 'nope' })
    } catch (e) {
      unknown = /not found/.test(e.message)
    }
    assert(unknown, 'unknown card must be rejected')
  })

  // ── preview + logs ────────────────────────────────────────────────────────

  check('preview assembles the bound card into a system prompt', () => {
    svc('bind', { sessionId: 'sess-2', cardId: 'aria' })
    const preview = svc('preview', { sessionId: 'sess-2' })
    assert(typeof preview.system === 'string' && preview.system.length > 0, 'empty system prompt')
    assert(Array.isArray(preview.messages), 'messages must be an array')
    assert(preview.diagnostics && Array.isArray(preview.diagnostics.blocks), 'diagnostics.blocks missing')
  })

  check('listLogs returns recent assembly diagnostics from the ring', () => {
    const logs = svc('listLogs')
    assert(Array.isArray(logs.lines) && logs.lines.length > 0, 'log ring empty')
    assert(logs.lines.some((l) => l.includes('assemble session=sess-2')), 'preview line missing')
  })

  // ── tolerant reads ────────────────────────────────────────────────────────

  check('a corrupt JSON file is tolerated (empty fallback + no throw)', () => {
    writeFileSync(join(dataDir, 'bindings.json'), '{ this is not json', 'utf8')
    const bindings = svc('getBindings')
    assert(bindings && typeof bindings === 'object', 'bindings must degrade to an object')
    assertEq(Object.keys(bindings).length, 0, 'corrupt bindings must read as empty')
  })

  check('writes are 2-space indented JSON with no BOM', () => {
    const raw = readFileSync(join(dataDir, 'characters', 'aria', 'card.json'))
    assert(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), 'card.json has a BOM')
    const text = raw.toString('utf8')
    assert(text.endsWith('\n') === false, 'JSON should not end with a trailing newline')
    const sample = JSON.stringify({ a: 1, b: { c: [1, 2] } }, null, 2)
    assertEq(text.includes('\n  "spec"'), true, 'card.json is not 2-space indented')
    void sample
  })

  // ── agent tools ───────────────────────────────────────────────────────────

  check('tool status requires no args and reports library + binding', () => {
    svc('bind', { sessionId: 'sess-2', cardId: 'aria' })
    const res = callTool('status', {}, { sessionId: 'sess-2' })
    assertEq(res.ok, true, 'status not ok')
    assert(res.value.counts.cards >= 1, 'card count')
    assert(res.value.binding && res.value.binding.cardId === 'aria', 'binding in status')
  })

  check('tool card list/get/create/update/delete round-trip', () => {
    const created = callTool('card', { action: 'create', name: 'Mira' }, { sessionId: 'x' })
    assertEq(created.ok, true, 'create failed')
    const id = created.value.id
    const got = callTool('card', { action: 'get', id }, { sessionId: 'x' })
    assertEq(got.value.name, 'Mira', 'get name')
    const updated = callTool('card', { action: 'update', id, name: 'Mira Two', 'card-json': JSON.stringify({ description: 'changed' }) }, { sessionId: 'x' })
    assertEq(updated.value.name, 'Mira Two', 'update rename')
    const refetched = callTool('card', { action: 'get', id }, { sessionId: 'x' })
    assertEq(refetched.value.card.data.description, 'changed', 'deep-merged description')
    const listed = callTool('card', { action: 'list', query: 'mira' }, { sessionId: 'x' })
    assertEq(listed.value.cards.length, 1, 'query filter')
    const del = callTool('card', { action: 'delete', id }, { sessionId: 'x' })
    assertEq(del.value.deleted, true, 'delete')
  })

  check('tool card returns an error envelope instead of throwing', () => {
    const res = callTool('card', { action: 'get' }, { sessionId: 'x' })
    assertEq(res.ok, false, 'expected failure')
    assert(typeof res.message === 'string' && res.message.length > 0, 'missing message')
    const unknown = callTool('card', { action: 'nope' }, {})
    assertEq(unknown.ok, false, 'unknown action must fail')
  })

  check('tool card export writes inside the session cwd', () => {
    const res = callTool('card', { action: 'export', id: 'aria', format: 'json', 'out-path': 'aria.json' }, { sessionId: 'x', cwd })
    assertEq(res.ok, true, 'export failed')
    assert(existsSync(join(cwd, 'aria.json')), 'export file missing')
    const escape = callTool('card', { action: 'export', id: 'aria', format: 'json', 'out-path': '../escape.json' }, { sessionId: 'x', cwd })
    assertEq(escape.ok, false, 'path escape must be rejected')
  })

  check('tool world create/attach/detach/export', () => {
    const created = callTool('world', { action: 'create', name: 'Sea', 'world-json': JSON.stringify({ entries: [{ keys: ['ocean'], content: 'deep' }] }) }, { sessionId: 'x', cwd })
    assertEq(created.ok, true, 'world create failed')
    const attached = callTool('world', { action: 'attach', id: created.value.id }, { sessionId: 'sess-3', cwd })
    assert(attached.value.worldIds.includes(created.value.id), 'world not attached')
    const detached = callTool('world', { action: 'detach', id: created.value.id }, { sessionId: 'sess-3', cwd })
    assert(!detached.value.worldIds.includes(created.value.id), 'world not detached')
    const exported = callTool('world', { action: 'export', id: created.value.id, 'out-path': 'sea.json' }, { sessionId: 'sess-3', cwd })
    assertEq(exported.ok, true, 'world export failed')
    assert(existsSync(join(cwd, 'sea.json')), 'world export file missing')
  })

  check('tool world attach without a session fails closed', () => {
    const res = callTool('world', { action: 'attach', id: 'lore' }, {})
    assertEq(res.ok, false, 'attach without session must fail')
    assert(/session/i.test(res.message), 'message should mention session')
  })

  check('tool group CRUD validates members', () => {
    const created = callTool('group', { action: 'create', name: 'Crew', 'group-json': JSON.stringify({ members: ['aria'] }) }, {})
    assertEq(created.ok, true, 'group create failed')
    assertEq(created.value.members[0], 'aria', 'member')
    const bad = callTool('group', { action: 'create', name: 'Broken', 'group-json': JSON.stringify({ members: ['ghost'] }) }, {})
    assertEq(bad.ok, false, 'missing member must fail')
    const list = callTool('group', { action: 'list' }, {})
    assert(list.value.groups.some((g) => g.name === 'Crew'), 'group not listed')
  })

  check('tool bind get/bind/unbind and session requirement', () => {
    const bound = callTool('bind', { action: 'bind', 'card-id': 'aria' }, { sessionId: 'sess-4' })
    assertEq(bound.ok, true, 'bind failed')
    assertEq(bound.value.binding.cardId, 'aria', 'bound card')
    const got = callTool('bind', { action: 'get' }, { sessionId: 'sess-4' })
    assertEq(got.value.binding.cardId, 'aria', 'get binding')
    const unbound = callTool('bind', { action: 'unbind', clear: 'all' }, { sessionId: 'sess-4' })
    assertEq(unbound.value.binding, null, 'binding should be gone')
    const noSession = callTool('bind', { action: 'get' }, {})
    assertEq(noSession.ok, false, 'bind without session must fail')
  })

  await checkAsync('tool import reads from the session cwd with a path jail', async () => {
    const cardPath = join(cwd, 'imported.json')
    writeFileSync(cardPath, JSON.stringify(baseCardData({ name: 'Imported' })), 'utf8')
    const inside = await callTool('import', { path: 'imported.json' }, { sessionId: 'x', cwd })
    assertEq(inside.ok, true, 'relative import failed')
    assertEq(inside.value.kind, 'card', 'kind')
    assertEq(inside.value.name, 'Imported', 'name')

    const outsidePath = join(root, 'outside.json')
    writeFileSync(outsidePath, JSON.stringify(baseCardData({ name: 'Outside' })), 'utf8')
    const outside = await callTool('import', { path: outsidePath }, { sessionId: 'x', cwd })
    assertEq(outside.ok, false, 'path outside the jail must be rejected')

    const noArg = await callTool('import', {}, { sessionId: 'x', cwd })
    assertEq(noArg.ok, false, 'import without path/url must fail')
  })

  await checkAsync('preview reads recent history via the session index', async () => {
    // Build a session folder the way the host does: sessions/index.json points
    // at a date-named folder holding pi-sessions/<file>.jsonl. The preview must
    // resolve the id through the index (not by an id-named folder).
    const sessionsRoot = join(dataRoot, 'sessions')
    const sessionDir = join(sessionsRoot, '20260101', '120000')
    mkdirSync(join(sessionDir, 'pi-sessions'), { recursive: true })
    const lines = [
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'where are the dragons' } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'in the mountains' } }),
    ].join('\n')
    writeFileSync(join(sessionDir, 'pi-sessions', 'transcript.jsonl'), lines, 'utf8')
    writeFileSync(
      join(sessionsRoot, 'index.json'),
      JSON.stringify({ version: 1, items: [{ sessionId: 'hist-1', relativeDir: '20260101/120000', createdDate: '2026-01-01', folderName: '120000', createdAt: 1 }], deleted: [] }, null, 2),
      'utf8',
    )
    svc('bind', { sessionId: 'hist-1', cardId: 'aria', worldIds: ['lore'] })
    const preview = svc('preview', { sessionId: 'hist-1' })
    // messages carry text BLOCK arrays now (pi-ai reads assistant content as blocks)
    const plain = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((x) => (x && x.text) || '').join(''))
    const joined = preview.messages.map(plain).join('\n')
    assert(joined.includes('where are the dragons'), 'history user turn missing from messages')
    assert(joined.includes('in the mountains'), 'history assistant turn missing from messages')
  })

  // ── source-level guards ───────────────────────────────────────────────────

  check('backend.js literally registers each tool name', () => {
    const text = readFileSync(join(HERE, 'backend.js'), 'utf8')
    for (const name of FROZEN_TOOLS) {
      assert(text.includes(`registerTool('${name}'`), `missing registerTool('${name}'`)
    }
  })

  check('backend.js registers every frozen service literally', () => {
    const text = readFileSync(join(HERE, 'backend.js'), 'utf8')
    for (const name of FROZEN_SERVICES) {
      assert(text.includes(`registerService('${name}'`), `missing registerService('${name}'`)
    }
  })

  // ── integration with the parallel pi-extension half ───────────────────────
  // pi-extension.js runs inside pi (sandbox worker too) where pack services are
  // unreachable, so it reads dataDir/library.json + a session-keyed
  // bindings.json straight from disk. The backend must project its store into
  // that shape on every write, or the hooks assemble from nothing.
  await checkAsync('library.json mirror is readable by pi-extension.js', async () => {
    const libPath = join(dataDir, 'library.json')
    assert(existsSync(libPath), 'library.json mirror was not written')
    const mirror = JSON.parse(readFileSync(libPath, 'utf8'))
    assert(Array.isArray(mirror.cards) && mirror.cards.some((c) => c.id === 'aria'), 'cards not mirrored')
    assert(mirror.cards.every((c) => c.card && c.card.data), 'cards must carry the envelope')
    assert(Array.isArray(mirror.worlds) && mirror.worlds.every((w) => w.book), 'worlds not mirrored')
    assert(Array.isArray(mirror.presets) && mirror.presets.every((p) => p.preset), 'presets not mirrored')
    assert(Array.isArray(mirror.personas), 'personas not mirrored')
  })

  await checkAsync('pi-extension assembles the backend binding into a system prompt', async () => {
    // Restore a clean binding (the corrupt-JSON check wiped it) and refresh the
    // mirror, then drive the real pi-extension against the same dataDir.
    svc('bind', { sessionId: 'sess-int', cardId: 'avatar', worldIds: ['lore'] })
    const { createPiExtensions } = await import('./pi-extension.js')
    const made = createPiExtensions({
      slug: 'tavern',
      dataDir, dataRoot,
      sessionId: 'sess-int',
      log: () => {},
      hostCall: async () => ({}),
    })
    assert(made && Array.isArray(made.agentHooks) && made.agentHooks.length === 1, 'agentHooks missing')
    const hooks = {}
    const pi = { on: (name, fn) => { hooks[name] = fn } }
    made.agentHooks[0](pi)
    assert(typeof hooks.before_agent_start === 'function', 'before_agent_start not registered')
    const res = await hooks.before_agent_start({ systemPrompt: 'BASE' })
    assert(res && typeof res.systemPrompt === 'string', 'no system prompt returned')
    assert(res.systemPrompt.includes('A wandering scholar'), 'card description missing from the prompt')
  })
  check('same-name imports get unique ids (no silent overwrite)', () => {
    // slug() strips non-ASCII, so two Chinese-named cards both used to land on
    // id `card` and the second import DELETED the first (data loss).
    const a = svc('importCardData', { base64: MINI_PNG.toString('base64'), filename: 'Pngron.png' })
    const b = svc('importCardData', { base64: MINI_PNG.toString('base64'), filename: 'Pngron.png' })
    assert(a.id !== b.id, `ids must differ, got ${a.id} / ${b.id}`)
    const ids = svc('listCards').map((c) => c.id)
    assert(ids.includes(a.id) && ids.includes(b.id), 'both cards must survive: ' + ids.join(','))
    assert(svc('getCard', { id: a.id }).name === svc('getCard', { id: b.id }).name, 'same display name')
  })

  check('speakNext writes a one-shot runtime/next-speaker.json', () => {
    // A group binding is required now: an unknown/foreign id used to burn the
    // one-shot override silently instead of being rejected.
    svc('saveGroup', { id: 'duo', group: { name: 'Duo', members: ['aria'], orderMode: 'natural' } })
    svc('bind', { sessionId: 'sess-int', groupId: 'duo' })
    const res = svc('speakNext', { sessionId: 'sess-int', memberId: 'aria' })
    assert(res && res.ok === true, 'speakNext must answer {ok:true}')
    const file = join(dataDir, 'runtime', 'next-speaker.json')
    assert(existsSync(file), 'runtime/next-speaker.json missing')
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    assert(raw.sessionId === 'sess-int' && raw.memberId === 'aria', 'payload mismatch')
    assert(typeof raw.id === 'string' && raw.id.length > 0, 'one-shot id required')
    assert(typeof raw.ts === 'number' && raw.ts > 0, 'timestamp required')
  })

  check('speakNext rejects a foreign member / a card-bound session', () => {
    const foreign = (() => {
      try {
        svc('speakNext', { sessionId: 'sess-int', memberId: 'nope' })
        return null
      } catch (e) {
        return e.message
      }
    })()
    assert(foreign && foreign.includes('not in this group'), 'foreign member must be rejected: ' + foreign)
    svc('bind', { sessionId: 'solo', cardId: 'aria' })
    const solo = (() => {
      try {
        svc('speakNext', { sessionId: 'solo', memberId: 'aria' })
        return null
      } catch (e) {
        return e.message
      }
    })()
    assert(solo && solo.includes('not bound to a group'), 'card-bound session must be rejected: ' + solo)
  })

  check('speakNext rejects a missing session/member', () => {
    let threw = false
    try {
      svc('speakNext', { sessionId: 'sess-int' })
    } catch {
      threw = true
    }
    assert(threw, 'memberId must be required')
  })

  check('lastUserText reads the newest transcript line for a session', () => {
    const dir = join(dataRoot, 'sessions', '20260928', '120000')
    mkdirSync(join(dir, 'pi-sessions'), { recursive: true })
    writeFileSync(
      join(dir, 'pi-sessions', 'chat.jsonl'),
      [
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'first question' }] } }),
        JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } }),
        JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'second question' }] } }),
      ].join('\n'),
    )
    writeFileSync(
      join(dataRoot, 'sessions', 'index.json'),
      JSON.stringify({ items: [{ sessionId: 'sess-hist', relativeDir: '20260928/120000' }] }),
    )
    const res = svc('lastUserText', { sessionId: 'sess-hist' })
    assertEq(res.text, 'second question', 'last user text')
    assertEq(svc('lastUserText', { sessionId: 'nope' }).text, '', 'unknown session must answer empty')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

// ── report ───────────────────────────────────────────────────────────────────

if (fails.length > 0) {
  for (const f of fails) console.error('FAIL ' + f)
  process.exitCode = 1
  console.error(`${fails.length} failed / ${checks} checks`)
} else {
  console.log(`OK ${checks} checks`)
}
