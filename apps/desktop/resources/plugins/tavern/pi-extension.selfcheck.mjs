// pi-extension.selfcheck.mjs — plain node, no framework.
//
// Run: node apps/desktop/resources/plugins/tavern/pi-extension.selfcheck.mjs
//
// Covers the tavern pi hooks against real temp dataDir fixtures laid out the
// way the pack's store.js writes them, exercising the real core assembly
// (pipeline/worldbook/speaker/card/preset):
//   - createPiExtensions returns { agentHooks:[factory] } and never throws
//   - before_agent_start: bound -> { systemPrompt } with card + persona + WI;
//     unbound / broken JSON -> undefined
//   - context: drops pi system messages, keeps the assistant-toolCall +
//     toolResult protocol run verbatim (drops orphans), injects world depth
//     entries, and caches one assembly per turn
//   - before_provider_request: overrides temperature/maxTokens/topP/topK/stop,
//     flat + nested payloads, maxTokens=0 leaves the payload alone
//   - message_end: group "**name:** " prefix (idempotent) + regex post-process,
//     invalid regex skipped (no throw), unbound -> undefined
//   - mtime cache: a rewritten store is re-read
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPiExtensions } from './pi-extension.js'

const here = dirname(fileURLToPath(import.meta.url))

let checks = 0
let failures = 0
function check(name, fn) {
  checks += 1
  try {
    fn()
  } catch (e) {
    failures += 1
    console.error('FAIL  ' + name + ' — ' + (e && e.message ? e.message : String(e)))
  }
}
function ok(cond, msg) {
  assert.ok(cond, msg)
}

// ── fixtures (the real on-disk layout) ──────────────────────────────────────

function cardData(name, over) {
  return {
    name,
    description: (over && over.description) || name + ' description',
    personality: '',
    scenario: '',
    first_mes: (over && over.first_mes) || 'hi from ' + name,
    mes_example: '',
    creator_notes: '',
    system_prompt: '',
    post_history_instructions: '',
    alternate_greetings: [],
    tags: [],
    creator: '',
    character_version: '',
    group_only_greetings: [],
    extensions: {},
    ...(over || {}),
  }
}
function envelope(name, over) {
  return { spec: 'chara_card_v2', spec_version: '2.0', data: cardData(name, over) }
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}
function writeCard(dir, id, name, over) {
  writeJson(join(dir, 'characters', id, 'card.json'), envelope(name, over))
}

const book = (entries) => ({ name: 'Lore', description: '', entries })
const ent = (over) => ({
  key: [],
  keysecondary: [],
  comment: '',
  content: '',
  constant: false,
  disable: false,
  order: 100,
  position: 0,
  depth: 4,
  role: 0,
  ...over,
})

function makePi() {
  const handlers = {}
  return {
    handlers,
    pi: {
      on(name, fn) {
        ;(handlers[name] ||= []).push(fn)
      },
    },
  }
}
function load(dir, sessionId, logSink) {
  const api = { slug: 'tavern', dataDir: dir, sessionId, log: (m) => (logSink ? logSink.push(String(m)) : undefined) }
  const ext = createPiExtensions(api)
  const { pi, handlers } = makePi()
  ext.agentHooks[0](pi)
  return handlers
}

// ── 1. factory shape ────────────────────────────────────────────────────────

check('createPiExtensions returns an agentHooks factory array', () => {
  const ext = createPiExtensions({ slug: 'tavern', dataDir: here, sessionId: 's', log() {} })
  ok(ext && Array.isArray(ext.agentHooks) && ext.agentHooks.length === 1, 'missing agentHooks')
  ok(typeof ext.agentHooks[0] === 'function', 'factory must be a function')
})

check('a broken api / broken pi never throws', () => {
  const ext = createPiExtensions(null)
  ok(Array.isArray(ext.agentHooks), 'null api must still yield a hook array')
  ext.agentHooks[0](null)
  ext.agentHooks[0]({ on() { throw new Error('boom') } })
})

// ── happy-path fixture dir ──────────────────────────────────────────────────

const root = mkdtempSync(join(tmpdir(), 'tavern-pi-'))
const dir = join(root, 'data')

writeCard(dir, 'card-1', 'Neko', { description: 'a catgirl barista' })
writeCard(dir, 'card-2', 'Rin', { description: 'a fox bard' })
writeJson(join(dir, 'worlds', 'w1.json'), book({
  '0': ent({ key: ['dragon'], content: 'Dragons rule the neon cafe.', comment: 'dragon lore', order: 10 }),
  '1': ent({ constant: true, position: 4, depth: 0, content: 'DEEP-LORE', comment: 'deep', order: 5 }),
  '2': ent({ constant: true, position: 0, content: 'CONST-LORE', comment: 'const', order: 1 }),
}))
writeJson(join(dir, 'groups', 'g1.json'), { id: 'g1', name: 'Duo', members: ['card-1', 'card-2'], orderMode: 'list' })
writeJson(join(dir, 'presets', 'p1.json'), { name: 'P', params: { temperature: 0.42, maxTokens: 1234, topP: 0.9, topK: 40, stop: ['END'] } })
writeJson(join(dir, 'personas.json'), { name: 'Yi', description: 'a sleepy engineer' })
writeJson(join(dir, 'bindings.json'), {
  s1: { cardId: 'card-1', worldIds: ['w1'], presetId: 'p1', overrides: { regex: [{ pattern: 'foo', replacement: 'BAR', flags: 'g' }] } },
  s2: { groupId: 'g1', worldIds: ['w1'], presetId: 'p1', overrides: { regex: [{ pattern: 'cat', replacement: 'hound', flags: 'g' }] } },
  sbad: { cardId: 'card-1', presetId: 'p1', overrides: { regex: [{ pattern: '(', replacement: 'x', flags: 'g' }, { pattern: 'foo', replacement: 'BAR', flags: 'g' }] } },
})

const emptyDir = join(root, 'empty')
writeJson(join(emptyDir, 'bindings.json'), {})

const badDir = join(root, 'bad')
writeJson(join(badDir, 'characters', 'card-1', 'card.json'), '{ this is not json')
writeJson(join(badDir, 'bindings.json'), { s1: { cardId: 'card-1' } })

// ── 2. before_agent_start ───────────────────────────────────────────────────

check('before_agent_start (bound) returns { systemPrompt } with card + persona + world text', () => {
  const h = load(dir, 's1')
  const res = h.before_agent_start[0]({ type: 'before_agent_start', prompt: 'tell me about dragons', systemPrompt: 'BASE' })
  ok(res && typeof res.systemPrompt === 'string', 'expected a systemPrompt result')
  ok(res.systemPrompt.includes('a catgirl barista'), 'card description missing')
  ok(res.systemPrompt.includes('Neko'), 'char name ({{char}}) missing')
  ok(res.systemPrompt.includes('a sleepy engineer'), 'persona description missing')
  ok(res.systemPrompt.includes('CONST-LORE'), 'constant world entry missing')
  ok(res.systemPrompt.includes('Dragons rule the neon cafe.'), 'keyword world entry should fire on the user prompt')
})

check('before_agent_start (unbound / empty library) -> undefined', () => {
  ok(load(dir, 'nobody').before_agent_start[0]({ prompt: 'hi' }) === undefined, 'unbound must be undefined')
  ok(load(emptyDir, 's1').before_agent_start[0]({ prompt: 'hi' }) === undefined, 'empty store must be undefined')
})

check('before_agent_start with broken JSON -> undefined, no throw', () => {
  const sink = []
  const res = load(badDir, 's1', sink).before_agent_start[0]({ prompt: 'hi' })
  ok(res === undefined, 'broken JSON must degrade to undefined')
  ok(sink.length > 0, 'the failure should be logged')
})

// ── 3. context ──────────────────────────────────────────────────────────────

check('context drops pi system messages, keeps the assistant-toolCall + toolResult run', () => {
  const h = load(dir, 's1')
  const event = {
    type: 'context',
    messages: [
      { role: 'system', content: 'BASE' },
      { role: 'user', content: 'hello dragons', id: 'm1', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'let me look' }], id: 'm2', timestamp: 2 },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { cmd: 'ls' } }], id: 'm3', timestamp: 3 },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'tool out' }], isError: false, id: 'm4', timestamp: 4 },
    ],
  }
  const res = h.context[0](event)
  ok(res && Array.isArray(res.messages), 'context must return { messages }')
  ok(!res.messages.some((m) => m.content === 'BASE'), 'pi system messages must be dropped')
  // pi-ai consumes content as blocks (a string assistant message throws in the
  // provider call), so read the text back instead of comparing to a string.
  const txt = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((b) => (b && b.text) || '').join(''))
  ok(res.messages.some((m) => m.role === 'user' && txt(m) === 'hello dragons'), 'user history missing')
  ok(res.messages.some((m) => m.role === 'assistant' && txt(m) === 'let me look'), 'assistant history missing')
  ok(res.messages.some((m) => txt(m) === 'DEEP-LORE'), 'atDepth world entry should inject into messages')
  ok(res.messages.every((m) => m.role === 'toolResult' || m.role === 'system' || Array.isArray(m.content)), 'user/assistant content must be a block array')
  ok(res.messages.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content[0]?.type === 'toolCall'), 'assistant toolCall must be preserved')
  const last = res.messages[res.messages.length - 1]
  ok(last.role === 'toolResult' && last.__block === 'toolResult' && last.toolCallId === 'c1', 'toolResult kept + tagged after its toolCall')
})

check('context drops an orphan toolResult (no preceding toolCall)', () => {
  const h = load(dir, 's1')
  const res = h.context[0]({ messages: [{ role: 'user', content: 'hi', id: 'm1' }, { role: 'toolResult', toolCallId: 'x', toolName: 't', content: [], isError: false, id: 'm2' }] })
  ok(!res.messages.some((m) => m.role === 'toolResult'), 'an orphan toolResult must be dropped')
})

check('context caches one assembly per turn (same reference across calls)', () => {
  const h = load(dir, 's1')
  const ev = { messages: [{ role: 'user', content: 'stable', id: 'm1' }] }
  const a = h.context[0](ev)
  const b = h.context[0](ev)
  ok(a.messages === b.messages, 'expected the cached message array to be reused')
})

// ── 4. before_provider_request ──────────────────────────────────────────────

check('before_provider_request overrides flat params', () => {
  const h = load(dir, 's1')
  const payload = { temperature: 1, max_tokens: 10, top_p: 1, top_k: 0, stop: [] }
  const out = h.before_provider_request[0]({ payload })
  ok(out === payload, 'payload must be mutated in place and returned')
  assert.equal(payload.temperature, 0.42)
  assert.equal(payload.max_tokens, 1234)
  assert.equal(payload.top_p, 0.9)
  assert.equal(payload.top_k, 40)
  assert.deepEqual(payload.stop, ['END'])
})

check('before_provider_request reaches nested payloads', () => {
  const h = load(dir, 's1')
  const payload = { model: 'm', options: { temperature: 1, maxTokens: 1 } }
  h.before_provider_request[0]({ payload })
  assert.equal(payload.options.temperature, 0.42)
  assert.equal(payload.options.maxTokens, 1234)
})

check('before_provider_request maxTokens=0 does not override', () => {
  const zdir = join(root, 'zero')
  writeCard(zdir, 'c', 'Z')
  writeJson(join(zdir, 'presets', 'zp.json'), { params: { maxTokens: 0, temperature: 0.2 } })
  writeJson(join(zdir, 'bindings.json'), { s: { cardId: 'c', presetId: 'zp' } })
  const h = load(zdir, 's')
  const payload = { max_tokens: 777 }
  h.before_provider_request[0]({ payload })
  assert.equal(payload.max_tokens, 777, 'maxTokens 0 must leave max_tokens alone')
  assert.equal(payload.temperature, 0.2, 'other params still apply')
})

check('before_provider_request unbound / non-object returns input unchanged', () => {
  const h = load(dir, 'nobody')
  const payload = { temperature: 1 }
  ok(h.before_provider_request[0]({ payload }) === payload)
  assert.equal(payload.temperature, 1)
  ok(h.before_provider_request[0]({ payload: 'nope' }) === 'nope')
})

// ── 5. message_end ──────────────────────────────────────────────────────────

check('message_end prefixes the group speaker once (idempotent)', () => {
  const h = load(dir, 's2')
  h.before_agent_start[0]({ prompt: 'who is there', systemPrompt: '' })
  const msg = { role: 'assistant', content: [{ type: 'text', text: 'hello there' }], timestamp: 1 }
  const res = h.message_end[0]({ message: msg })
  ok(res && res.message, 'expected a replacement message')
  assert.equal(res.message.content[0].text, '**Neko:** hello there')
  const again = h.message_end[0]({ message: res.message })
  ok(again === undefined, 'an already-prefixed message must not be re-prefixed')
})

check('message_end applies the binding regex list', () => {
  const h = load(dir, 's1')
  const res = h.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: 'foo cat foo' }] } })
  ok(res && res.message, 'regex should have changed the text')
  assert.equal(res.message.content[0].text, 'BAR cat BAR')
})

check('message_end skips an invalid regex (logs, keeps the valid one)', () => {
  const sink = []
  const h = load(dir, 'sbad', sink)
  const res = h.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: 'foo' }] } })
  ok(res && res.message, 'the valid regex should still apply')
  assert.equal(res.message.content[0].text, 'BAR')
  ok(sink.some((m) => /invalid regex/.test(m)), 'invalid regex must be logged')
})

check('message_end on an unbound session / user message -> undefined', () => {
  ok(load(dir, 'nobody').message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } }) === undefined)
  ok(load(dir, 's1').message_end[0]({ message: { role: 'user', content: [{ type: 'text', text: 'x' }] } }) === undefined)
})

check('the aggregate library.json mirror is preferred when present', () => {
  const mdir = join(root, 'mirror')
  // Only the mirror + bindings exist; no characters/ or worlds/ per-entity files.
  writeJson(join(mdir, 'library.json'), {
    cards: [{ id: 'mirror-card', card: envelope('Mira', { description: 'a mirrored sorcerer' }) }],
    worlds: [{ id: 'w', book: book({ '0': ent({ constant: true, content: 'MIRROR-LORE' }) }) }],
    groups: [],
    presets: [],
    personas: [{ id: 'default', name: 'M', description: 'mirror persona' }],
  })
  writeJson(join(mdir, 'bindings.json'), { s: { cardId: 'mirror-card', worldIds: ['w'] } })
  const res = load(mdir, 's').before_agent_start[0]({ prompt: 'hi' })
  ok(res && res.systemPrompt.includes('a mirrored sorcerer'), 'mirror card missing')
  ok(res.systemPrompt.includes('MIRROR-LORE'), 'mirror world missing')
  ok(res.systemPrompt.includes('mirror persona'), 'mirror persona missing')
})

// ── 6. mtime cache ──────────────────────────────────────────────────────────

check('a rewritten store is re-read', () => {
  const cdir = join(root, 'cache')
  writeCard(cdir, 'c', 'First')
  writeJson(join(cdir, 'bindings.json'), { s: { cardId: 'c' } })
  const h = load(cdir, 's')
  const a = h.before_agent_start[0]({ prompt: 'hi' })
  ok(a.systemPrompt.includes('First'), 'first card should render')
  writeCard(cdir, 'c', 'Second', { description: 'second card body text here' })
  const future = new Date(Date.now() + 5000)
  utimesSync(join(cdir, 'characters', 'c', 'card.json'), future, future)
  const b = h.before_agent_start[0]({ prompt: 'hi' })
  ok(b.systemPrompt.includes('second card body text here'), 'rewritten store must be re-read')
})

check('forced speaker (runtime/next-speaker.json) wins once, then burns', () => {
  const fdir = join(root, 'forced')
  writeCard(fdir, 'card-1', 'Neko', { description: 'a catgirl barista' })
  writeCard(fdir, 'card-2', 'Rin', { description: 'a fox bard' })
  writeJson(join(fdir, 'groups', 'g1.json'), { id: 'g1', name: 'Duo', members: ['card-1', 'card-2'], orderMode: 'list' })
  writeJson(join(fdir, 'bindings.json'), { s: { groupId: 'g1' } })
  writeJson(join(fdir, 'runtime', 'next-speaker.json'), {
    sessionId: 's',
    memberId: 'card-2',
    id: 'one-shot-1',
    ts: Date.now(),
  })
  const h = load(fdir, 's')
  const a = h.before_agent_start[0]({ prompt: 'hello', systemPrompt: '' })
  ok(a && a.systemPrompt.includes('a fox bard'), 'the forced member must speak first')
  const b = h.before_agent_start[0]({ prompt: 'hello', systemPrompt: '' })
  ok(b && b.systemPrompt.includes('a catgirl barista'), 'a burned override must not force again')
})

check('a stale or foreign-session speaker override is ignored', () => {
  const sdir = join(root, 'forced-stale')
  writeCard(sdir, 'card-1', 'Neko', { description: 'a catgirl barista' })
  writeCard(sdir, 'card-2', 'Rin', { description: 'a fox bard' })
  writeJson(join(sdir, 'groups', 'g1.json'), { id: 'g1', name: 'Duo', members: ['card-1', 'card-2'], orderMode: 'list' })
  writeJson(join(sdir, 'bindings.json'), { s: { groupId: 'g1' } })
  writeJson(join(sdir, 'runtime', 'next-speaker.json'), {
    sessionId: 's',
    memberId: 'card-2',
    id: 'stale-1',
    ts: Date.now() - 10 * 60 * 1000,
  })
  const a = load(sdir, 's').before_agent_start[0]({ prompt: 'hello', systemPrompt: '' })
  ok(a && a.systemPrompt.includes('a catgirl barista'), 'a stale override must be ignored')
  writeJson(join(sdir, 'runtime', 'next-speaker.json'), {
    sessionId: 'other-session',
    memberId: 'card-2',
    id: 'foreign-1',
    ts: Date.now(),
  })
  const b = load(sdir, 's').before_agent_start[0]({ prompt: 'hello', systemPrompt: '' })
  ok(b && b.systemPrompt.includes('a catgirl barista'), 'an override for another session must be ignored')
})

// ── harness output ──────────────────────────────────────────────────────────

rmSync(root, { recursive: true, force: true })

if (failures > 0) {
  console.error(failures + ' of ' + checks + ' checks failed')
  process.exitCode = 1
} else {
  console.log('OK ' + checks + ' checks')
}
