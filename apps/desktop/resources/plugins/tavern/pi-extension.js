// tavern/pi-extension.js — the Tavern pack's prompt-assembly hooks, running
// inside pi's own process (Electron main / sandboxed worker, both seats).
//
// Imports ONLY node: builtins and its own ./core/*.js siblings — never a host
// module — so the exact same bytes run in both seats. Registers four hooks
// under the generic `agentHooks` capability key:
//   before_agent_start       binding -> assemble() -> { systemPrompt }
//   context                  rebuild event.messages from assembleMessages()
//                            (pi system msgs dropped, toolResult kept+tagged,
//                            depth injections already placed by the pipeline)
//   before_provider_request  apply preset.params in place (temperature /
//                            maxTokens/topP/topK/stop); maxTokens 0 = no-op
//   message_end              group "**<name>:** " prefix (idempotent) + regex
//
// Fail-closed: the tavern must NEVER break the user's run. Every hook body is
// wrapped — an exception is logged through api.log and the hook returns
// undefined (or the untouched payload) = native behaviour, unchanged.
//
// Reads the pack backend's aggregate mirror (frozen contract), under api.dataDir:
//   library.json  { cards:[{id,card}], worlds:[{id,book}], groups:[group],
//                   presets:[{id,preset}], personas:[{id,name,description}] }
//   bindings.json { "<sessionId>": binding }  (backend also projects
//                   personaDescription -> personaText, overrides.genType ->
//                   genType; a per-session sessions/<id>.json is also accepted)
// Per-entity files (characters/<id>/card.json, worlds/<id>.json, …) are the
// fallback when the mirror has not been written yet. Reading is mtime-cached
// (files by size+mtime, dir listings by mtime); broken JSON logs and degrades
// to "no binding". State: one SESSIONS map plus RUN_STATES keyed by
// `sessionId:firstMessageId` (30 s time wheel without ids), so the context hook
// runs once per turn, is reused across a tool loop, and message_end reuses the
// speaker the context hook selected.

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { normalizeCard } from './core/card.js'
import { normalizePreset } from './core/preset.js'
import { assemble, assembleMessages } from './core/pipeline.js'
import { pickSpeaker } from './core/speaker.js'

const DEFAULT_ORDER_MODE = 'natural'
const RUN_STATE_TTL_MS = 30000
const MAX_RUN_STATES = 64
const WHEEL_MS = 30000
const PREFIX_RE = /^\*\*[^*\n]{1,80}:\*\*\s/
const SAFE_ID = /^[A-Za-z0-9._-]+$/

const FILE_CACHE = new Map() // absPath -> { mtimeMs, size, data }
const DIR_CACHE = new Map() // absDir -> { mtimeMs, names }
const SESSIONS = new Map() // sessionId -> { current, at }
const RUN_STATES = new Map() // runKey -> run state

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function str(v) {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)
}
function firstStr(...vals) {
  for (const v of vals) if (typeof v === 'string' && v !== '') return v
  return undefined
}
function num(v, d) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return d
}
function toStrArr(v) {
  if (Array.isArray(v)) return v.filter((x) => x != null).map(str).filter((x) => x !== '')
  return typeof v === 'string' && v !== '' ? [v] : []
}
function errText(e) {
  return e && e.message ? e.message : String(e)
}
function isSafeId(id) {
  return typeof id === 'string' && id !== '' && id !== '.' && id !== '..' && !id.includes('..') && SAFE_ID.test(id)
}
function lastMessageId(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const m = messages[0]
  return isObj(m) ? (firstStr(m.id, m.messageId) ?? null) : null
}
function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => isObj(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}
function hashText(text) {
  let h = 5381
  const s = String(text)
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

// mtime-cached JSON reader (never throws to the caller).
function readJson(file, log) {
  let stat
  try {
    stat = statSync(file)
  } catch {
    return undefined
  }
  const prev = FILE_CACHE.get(file)
  if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) return prev.data
  let data
  try {
    data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (err) {
    data = undefined
    log('tavern: cannot read ' + file + ': ' + errText(err))
  }
  FILE_CACHE.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data })
  return data
}

// mtime-cached directory listing. A new/removed entry bumps the dir mtime; an
// edit inside a file is caught by readJson's own per-file mtime guard.
function listNames(dir, log) {
  let stat
  try {
    stat = statSync(dir)
  } catch {
    return []
  }
  const prev = DIR_CACHE.get(dir)
  if (prev && prev.mtimeMs === stat.mtimeMs) return prev.names
  let names = []
  try {
    names = readdirSync(dir)
  } catch (err) {
    log('tavern: cannot list ' + dir + ': ' + errText(err))
  }
  DIR_CACHE.set(dir, { mtimeMs: stat.mtimeMs, names })
  return names
}
// ── store readers (frozen aggregate: dataDir/library.json + bindings.json) ───
// The pack backend projects its per-entity store into one aggregate file after
// every write (library.json), because this hook runs inside pi (the sandbox
// worker too) where pack services are unreachable. The same readers also fall
// back to the per-entity files when the aggregate has not been written yet.
function listLibrary(dataDir, log) {
  const agg = readJson(join(dataDir, 'library.json'), log)
  return isObj(agg) ? agg : null
}
function jsonFileIds(dataDir, sub, log) {
  return listNames(join(dataDir, sub), log)
    .filter((n) => n.toLowerCase().endsWith('.json'))
    .map((n) => n.slice(0, -'.json'.length))
    .filter(isSafeId)
}
function pickCardInput(entry) {
  const e = isObj(entry) ? entry : {}
  if (e.card !== undefined) return e.card
  return e.envelope !== undefined ? e.envelope : e
}
function coerceEnvelope(raw, log, label) {
  if (raw === undefined || raw === null) return null
  try {
    return normalizeCard(raw)
  } catch (err) {
    log('tavern: ' + label + ' rejected: ' + errText(err))
    return null
  }
}
function listCardEnvelopes(dataDir, log) {
  const agg = listLibrary(dataDir, log)
  const out = []
  if (agg && Array.isArray(agg.cards)) {
    for (const c of agg.cards) {
      if (!isObj(c)) continue
      const env = coerceEnvelope(pickCardInput(c), log, 'card ' + str(c.id))
      if (env) out.push({ id: firstStr(c.id), spec: env.spec, spec_version: env.spec_version, data: env.data })
    }
    return out
  }
  for (const id of listNames(join(dataDir, 'characters'), log).filter(isSafeId)) {
    const env = coerceEnvelope(readJson(join(dataDir, 'characters', id, 'card.json'), log), log, 'card ' + id)
    if (env) out.push({ id, spec: env.spec, spec_version: env.spec_version, data: env.data })
  }
  return out
}
function pickBookInput(entry) {
  const e = isObj(entry) ? entry : {}
  if (isObj(e.book)) return e.book
  if (isObj(e.data) && Array.isArray(e.data.entries)) return e.data
  return e
}
function listWorldBooks(dataDir, log) {
  const agg = listLibrary(dataDir, log)
  const out = []
  if (agg && Array.isArray(agg.worlds)) {
    for (const w of agg.worlds) {
      if (!isObj(w)) continue
      const book = pickBookInput(w)
      if (isObj(book)) out.push({ id: firstStr(w.id, w.uid, w.name), book })
    }
    return out
  }
  for (const id of jsonFileIds(dataDir, 'worlds', log)) {
    const book = readJson(join(dataDir, 'worlds', id + '.json'), log)
    if (isObj(book)) out.push({ id, book })
  }
  return out
}
function readWorldBook(dataDir, log, id) {
  if (!isSafeId(id)) return null
  const hit = listWorldBooks(dataDir, log).find((w) => String(w.id) === String(id))
  if (hit) return hit.book
  const raw = readJson(join(dataDir, 'worlds', id + '.json'), log)
  return isObj(raw) ? raw : null
}
function listPresetValues(dataDir, log) {
  const agg = listLibrary(dataDir, log)
  const out = []
  const push = (id, value) => {
    if (!isSafeId(id) || !isObj(value)) return
    try {
      out.push({ id, preset: normalizePreset(value) })
    } catch (err) {
      log('tavern: preset ' + id + ' rejected: ' + errText(err))
    }
  }
  if (agg && Array.isArray(agg.presets) && agg.presets.length > 0) {
    for (const p of agg.presets) if (isObj(p)) push(firstStr(p.id, p.uid, p.name), isObj(p.preset) ? p.preset : p)
    return out
  }
  for (const id of jsonFileIds(dataDir, 'presets', log)) push(id, readJson(join(dataDir, 'presets', id + '.json'), log))
  return out
}
function readPresetValue(dataDir, log, id) {
  if (!isSafeId(id)) return null
  const hit = listPresetValues(dataDir, log).find((p) => String(p.id) === String(id))
  return hit ? hit.preset : null
}
function listGroupRaw(dataDir, log) {
  const agg = listLibrary(dataDir, log)
  if (agg && Array.isArray(agg.groups)) return agg.groups.filter(isObj)
  const out = []
  for (const id of jsonFileIds(dataDir, 'groups', log)) {
    const raw = readJson(join(dataDir, 'groups', id + '.json'), log)
    if (isObj(raw)) out.push(raw.id !== undefined ? raw : { ...raw, id })
  }
  return out
}
function readGroupRaw(dataDir, log, id) {
  if (!isSafeId(id)) return null
  return listGroupRaw(dataDir, log).find((g) => String(firstStr(g.id)) === String(id)) || null
}
function readPersonaValue(dataDir, log) {
  const agg = listLibrary(dataDir, log)
  if (agg && Array.isArray(agg.personas) && agg.personas.length > 0) {
    const p = agg.personas.find(isObj)
    if (p) return { name: str(p.name), description: str(p.description) }
  }
  const raw = readJson(join(dataDir, 'personas.json'), log)
  return isObj(raw) ? { name: str(raw.name), description: str(raw.description) } : { name: '', description: '' }
}
function normalizeRegexList(raw) {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? [raw] : []
  const out = []
  for (const r of list) {
    if (!isObj(r) || typeof r.pattern !== 'string' || r.pattern === '') continue
    out.push({ pattern: r.pattern, replacement: typeof r.replacement === 'string' ? r.replacement : str(r.replacement), flags: typeof r.flags === 'string' ? r.flags : 'g' })
  }
  return out
}
function normalizeBinding(raw) {
  if (!isObj(raw)) return null
  // The backend projects personaDescription -> personaText and overrides.genType
  // -> genType at the top level, so read both spellings.
  const overrides = isObj(raw.overrides) ? raw.overrides : {}
  const binding = {
    cardId: firstStr(raw.cardId, typeof raw.card === 'string' ? raw.card : undefined),
    groupId: firstStr(raw.groupId, typeof raw.group === 'string' ? raw.group : undefined),
    personaName: firstStr(raw.personaName, raw.personaText, raw.persona_text),
    personaDescription: firstStr(raw.personaDescription, raw.personaDesc, raw.persona_description, raw.personaText) ?? '',
    presetId: firstStr(raw.presetId, typeof raw.preset === 'string' ? raw.preset : undefined),
    worldIds: toStrArr(raw.worldIds ?? raw.worlds ?? raw.worldBookIds),
    overrides,
    genType: firstStr(raw.genType, raw.gen_type, overrides.genType, overrides.gen_type),
  }
  // No card and no group -> nothing to roleplay: stay out of the run entirely.
  if (!binding.cardId && !binding.groupId) return null
  return binding
}
function readBinding(dataDir, sessionId, log) {
  if (!dataDir || !sessionId) return null
  const all = readJson(join(dataDir, 'bindings.json'), log)
  let raw
  if (Array.isArray(all)) raw = all.find((x) => isObj(x) && String(x.sessionId) === sessionId)
  else if (isObj(all)) raw = all[sessionId] ?? (isObj(all.sessions) ? all.sessions[sessionId] : undefined)
  if (raw === undefined) {
    raw = readJson(join(dataDir, 'sessions', sessionId + '.json'), log)
    if (raw === undefined) raw = readJson(join(dataDir, 'binding.' + sessionId + '.json'), log)
  }
  return normalizeBinding(raw)
}
function normalizeGroup(raw, cardsById) {
  const r = isObj(raw) ? raw : {}
  const membersRaw = Array.isArray(r.members) ? r.members : []
  const meta = isObj(r.memberMeta) ? r.memberMeta : {}
  const members = []
  for (const m of membersRaw) {
    let id
    let name
    let talk
    let muted = false
    if (isObj(m)) {
      id = firstStr(m.id, m.cardId, m.uid)
      name = firstStr(m.name)
      talk = m.talkativeness
      muted = m.muted === true
    } else {
      id = str(m)
    }
    if (!id || !isSafeId(id)) continue
    if (name === undefined && cardsById.has(id)) name = str(cardsById.get(id).data.name)
    const mm = meta[id]
    if (isObj(mm)) {
      if (talk === undefined) talk = mm.talkativeness
      if (!muted) muted = mm.muted === true
    }
    members.push({ id, name: name || id, talkativeness: talk, muted })
  }
  return {
    id: firstStr(r.id),
    name: str(r.name),
    members,
    orderMode: firstStr(r.orderMode, r.replyMode),
    allowSelfResponses: r.allowSelfResponses === true,
  }
}
function collectWorldSources(binding, cards, dataDir, log) {
  const sources = []
  const seen = new Set()
  const add = (kind, book, key, cardId) => {
    if (!isObj(book)) return
    const k = kind + ':' + str(key)
    if (seen.has(k)) return
    seen.add(k)
    sources.push(cardId ? { kind, book, cardId } : { kind, book })
  }
  const contentKey = (book) => (isObj(book) && Array.isArray(book.entries) ? String(book.entries.length) + ':' + hashText(JSON.stringify(book.entries)) : '')
  const seenContent = new Set()
  const addOnce = (kind, book, key, cardId) => {
    const h = contentKey(book)
    if (h && seenContent.has(h)) return // the same book bound twice (card + standalone)
    if (h) seenContent.add(h)
    add(kind, book, key, cardId)
  }
  for (const id of binding.worldIds) addOnce('chat', readWorldBook(dataDir, log, id), id)
  for (const card of cards) {
    if (isObj(card.data.character_book)) addOnce('character', card.data.character_book, card.id, card.id)
  }
  for (const w of listWorldBooks(dataDir, log)) {
    if (isObj(w.book) && (w.book.global === true || w.book.scope === 'global')) add('global', w.book, w.id)
  }
  return sources
}

// Resolve the session binding into everything one generation needs. Returns
// null when unbound or no bound card resolves (the caller degrades to native).
function buildTurn(dataDir, sessionId, log) {
  const binding = readBinding(dataDir, sessionId, log)
  if (!binding) return null

  const cardsById = new Map()
  for (const c of listCardEnvelopes(dataDir, log)) if (c.id) cardsById.set(c.id, c)

  const group = binding.groupId ? normalizeGroup(readGroupRaw(dataDir, log, binding.groupId), cardsById) : null
  const cards = []
  if (group && group.members.length > 0) {
    for (const m of group.members) if (cardsById.has(m.id)) cards.push(cardsById.get(m.id))
  } else if (binding.cardId && cardsById.has(binding.cardId)) {
    cards.push(cardsById.get(binding.cardId))
  }
  if (cards.length === 0) return null

  const global = readPersonaValue(dataDir, log)
  const pName = binding.personaName !== undefined ? binding.personaName : global.name
  const pDesc = binding.personaDescription !== '' ? binding.personaDescription : global.description
  const persona = pName || pDesc ? { name: str(pName), description: str(pDesc) } : null

  const preset = binding.presetId ? readPresetValue(dataDir, log, binding.presetId) : null
  const worlds = collectWorldSources(binding, cards, dataDir, log)
  const ov = binding.overrides
  return {
    binding,
    group,
    cards,
    persona,
    preset,
    worlds,
    genType: binding.genType || 'normal',
    greeting: firstStr(ov.greeting) || '',
    vars: isObj(ov.vars) ? ov.vars : {},
    regexes: normalizeRegexList(ov.regex ?? ov.regexes ?? ov.postRegex ?? ov.postProcess),
  }
}
function assembleOpts(turn, activeCardId, history) {
  // Swap mode: in a group only the ACTIVE speaker's embedded card book applies
  // (before, every member's lore leaked into whoever was talking).
  const isGroup = !!(turn.group && turn.group.members.length > 1)
  const worlds = isGroup
    ? turn.worlds.filter((w) => w.kind !== 'character' || !w.cardId || w.cardId === activeCardId)
    : turn.worlds
  return {
    cards: turn.cards,
    activeCardId,
    group: turn.group,
    persona: turn.persona,
    preset: turn.preset,
    worlds,
    history: history || [],
    genType: turn.genType,
    greeting: turn.greeting,
    vars: turn.vars,
    rng: Math.random,
  }
}
// One-shot group-speaker override (runtime/next-speaker.json, written by
// backend.speakNext). The id is burned on first read so a stale file can never
// re-force a member on a later run; a 5-minute TTL covers a crashed request.
const CONSUMED_SPEAKERS = new Set()
function forcedSpeaker(dataDir, log, sessionId) {
  const raw = readJson(join(dataDir, 'runtime', 'next-speaker.json'), log)
  if (!isObj(raw) || raw.sessionId !== sessionId) return null
  const id = firstStr(raw.id)
  if (!id || CONSUMED_SPEAKERS.has(id)) return null
  const ts = num(raw.ts, 0)
  if (!ts || Date.now() - ts > 5 * 60 * 1000) return null
  CONSUMED_SPEAKERS.add(id)
  return firstStr(raw.memberId) || null
}

// Last history pi sent per session (context hook writes it, before_agent_start
// reads it one turn later: the speaker picker and the world-book scan both need
// the real conversation, and the system hook runs before the message hook).
const LAST_HISTORY = new Map()

// ── run state (per turn; reused across a tool loop) ─────────────────────────
function pruneStates() {
  if (RUN_STATES.size <= MAX_RUN_STATES) return
  const now = Date.now()
  for (const [key, st] of RUN_STATES) if (now - (st.at || 0) > RUN_STATE_TTL_MS * 4) RUN_STATES.delete(key)
}
function sessionEntry(sessionId) {
  let st = SESSIONS.get(sessionId)
  if (!st) SESSIONS.set(sessionId, (st = { current: null, at: 0 }))
  return st
}
function stateFor(sessionId, messages, fresh) {
  const entry = sessionEntry(sessionId)
  const now = Date.now()
  if (!fresh && entry.current && now - entry.at < RUN_STATE_TTL_MS) return entry.current
  const id = lastMessageId(messages)
  const key = id ? sessionId + ':' + id : sessionId + ':w' + Math.floor(now / WHEEL_MS)
  let st = RUN_STATES.get(key)
  if (!st) {
    st = { at: now, speakerSet: false, speaker: null, assemblyKey: null, messages: null }
    RUN_STATES.set(key, st)
    pruneStates()
  } else if (fresh) {
    st.assemblyKey = null // a new turn reusing this key must not reuse its cache
    st.messages = null
  }
  st.at = now
  entry.current = st
  entry.at = now
  return st
}
// ── pi message handling ─────────────────────────────────────────────────────
function isAssistantToolCall(m) {
  return isObj(m) && m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => isObj(b) && b.type === 'toolCall')
}
function splitPiMessages(messages) {
  // Keep the trailing tool-protocol run VERBATIM: a toolResult whose toolCall
  // was stripped is an orphan the provider rejects. Scan left from the end
  // while the message is a toolResult or an assistant toolCall; the run only
  // counts as a tail when it BEGINS with the assistant toolCall (otherwise the
  // results are orphaned and we drop them). Everything before it is roleplay
  // history.
  let tailStart = messages.length
  while (tailStart > 0) {
    const m = messages[tailStart - 1]
    if (isObj(m) && (m.role === 'toolResult' || isAssistantToolCall(m))) tailStart -= 1
    else break
  }
  const hasTail = tailStart < messages.length && isAssistantToolCall(messages[tailStart])
  const tail = hasTail ? messages.slice(tailStart).map((m) => (m.role === 'toolResult' ? { ...m, __block: 'toolResult' } : m)) : []
  const history = []
  const end = hasTail ? tailStart : messages.length
  for (let i = 0; i < end; i++) {
    const m = messages[i]
    if (!isObj(m)) continue
    if (m.role === 'user' || m.role === 'assistant') {
      history.push({ role: m.role, content: contentToText(m.content), name: typeof m.name === 'string' && m.name ? m.name : undefined })
    }
  }
  return { history, tail }
}
function resolveSpeaker(group, items, userMessage, forcedId) {
  const members = group.members
  // One-shot override written by the pack backend ("let X speak next").
  if (forcedId) {
    const hit = members.find((m) => m.id === forcedId && !m.muted)
    if (hit) return hit
  }
  const spoken = []
  let lastSpeakerId = null
  for (const m of items) {
    if (m.role !== 'assistant') continue
    const head = m.content.slice(0, 120)
    const hit = members.find((mem) => mem.name && (head.startsWith(mem.name + ':') || head.startsWith('**' + mem.name + ':**')))
    if (hit) {
      spoken.push(hit.id)
      lastSpeakerId = hit.id
    }
  }
  return pickSpeaker({
    members,
    orderMode: group.orderMode || DEFAULT_ORDER_MODE,
    userMessage,
    spokenSinceUser: spoken,
    lastSpeakerId,
    allowSelfResponses: group.allowSelfResponses,
  })
}
// ── provider payload parameter injection ────────────────────────────────────
function setParam(obj, keys, value, depth) {
  if (!isObj(obj) || depth > 3) return false
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      obj[k] = value
      return true
    }
  }
  for (const v of Object.values(obj)) if (isObj(v) && setParam(v, keys, value, depth + 1)) return true
  return false
}
// Override a param: mutate an existing key wherever it lives; if the payload
// carries no such key at all, write the provider-preferred spelling at the top
// level (a provider that reads it honours it, one that doesn't ignores it).
function overrideParam(payload, keys, value) {
  if (!setParam(payload, keys, value, 0)) payload[keys[0]] = value
}
function applyProviderParams(payload, params) {
  const temperature = num(params.temperature, null)
  if (temperature !== null) overrideParam(payload, ['temperature'], temperature)
  const maxTokens = num(params.maxTokens, 0)
  if (maxTokens > 0) overrideParam(payload, ['max_tokens', 'maxTokens', 'max_completion_tokens', 'maxOutputTokens'], maxTokens)
  const topP = num(params.topP, null)
  if (topP !== null) overrideParam(payload, ['top_p', 'topP'], topP)
  const topK = num(params.topK, 0)
  if (topK > 0) overrideParam(payload, ['top_k', 'topK'], topK)
  const stop = Array.isArray(params.stop) ? params.stop.filter((s) => typeof s === 'string') : []
  if (stop.length > 0) overrideParam(payload, ['stop', 'stop_sequences'], stop.slice())
}
// ── hook bodies ─────────────────────────────────────────────────────────────
function beforeAgentStart(runtime, event) {
  try {
    const turn = buildTurn(runtime.dataDir, runtime.sessionId, runtime.log)
    if (!turn) return undefined
    const st = stateFor(runtime.sessionId, null, true)

    const prompt = contentToText(event && event.prompt)
    // Last turn's real history (this hook runs before the context hook, so it is
    // the only place the speaker picker can see who already spoke — passing []
    // made `list` mode pick member #1 forever).
    const prior = LAST_HISTORY.get(runtime.sessionId) || []

    // Pick the group speaker once per turn (prompt mentions + real history), so
    // the system prompt, the messages and the emitted prefix all agree.
    let active = turn.binding.cardId
    if (turn.group && turn.group.members.length > 0) {
      st.speaker = resolveSpeaker(
        turn.group,
        prior,
        prompt,
        forcedSpeaker(runtime.dataDir, runtime.log, runtime.sessionId),
      )
      st.speakerSet = true
      active = st.speaker ? st.speaker.id : turn.group.members[0].id
    }

    // Scan the previous history plus the current prompt: a world-book entry
    // triggered three messages ago must stay injected (ST scans history too),
    // and the prompt-only scan used to drop exactly those entries.
    const scan = prior.concat(prompt.trim() !== '' ? [{ role: 'user', content: prompt }] : []).slice(-40)
    // Regenerate detection: the host's re-run sends the SAME last user message
    // again (`editLastUser`), so `triggers:['regenerate']` entries can fire.
    if (turn.genType === 'normal' && prompt.trim() !== '') {
      const lastUser = [...prior].reverse().find((m) => m.role === 'user')
      if (lastUser && str(lastUser.content).trim() === prompt.trim()) turn.genType = 'regenerate'
    }
    const out = assemble(
      Object.assign(assembleOpts(turn, active, scan), {
        // The host's own system prompt (prompt template + other packs' policy
        // appendices). The pipeline only uses it when the preset opts in.
        hostSystem: contentToText(event && event.systemPrompt),
      }),
    )
    if (!out.system && out.messages.length === 0) return undefined
    return { systemPrompt: out.system }
  } catch (err) {
    runtime.log('tavern: before_agent_start failed: ' + errText(err))
    return undefined
  }
}
function contextHook(runtime, event) {
  try {
    const messages = event && Array.isArray(event.messages) ? event.messages : null
    if (!messages) return undefined
    const turn = buildTurn(runtime.dataDir, runtime.sessionId, runtime.log)
    if (!turn) return undefined
    const { history, tail } = splitPiMessages(messages)
    LAST_HISTORY.set(runtime.sessionId, history)

    const st = stateFor(runtime.sessionId, messages, false)
    if (turn.group && turn.group.members.length > 0 && !st.speakerSet) {
      const lastUser = [...history].reverse().find((m) => m.role === 'user')
      st.speaker = resolveSpeaker(turn.group, history, lastUser ? lastUser.content : '')
      st.speakerSet = true
    }
    let active = turn.binding.cardId
    if (turn.group && turn.group.members.length > 0) active = st.speaker ? st.speaker.id : turn.group.members[0].id

    // One assembly per (message count + last-content hash); a tool loop reuses
    // it (same array reference, so repeated calls are cheap and stable).
    const lastContent = messages.length > 0 ? contentToText(messages[messages.length - 1].content) : ''
    const key = messages.length + ':' + hashText(lastContent)
    if (st.assemblyKey === key && Array.isArray(st.messages)) return { messages: st.messages }

    const assembled = assembleMessages(assembleOpts(turn, active, history))
    const out = assembled.map((m) => ({ role: m.role, content: m.content, ...(m.__block ? { __block: m.__block } : {}) }))
    for (const m of tail) out.push(m)
    st.assemblyKey = key
    st.messages = out
    return { messages: out }
  } catch (err) {
    runtime.log('tavern: context failed: ' + errText(err))
    return undefined
  }
}
function providerHook(runtime, event) {
  const payload = isObj(event) && 'payload' in event ? event.payload : event
  try {
    if (!isObj(payload)) return payload
    const binding = readBinding(runtime.dataDir, runtime.sessionId, runtime.log)
    if (!binding || !binding.presetId) return payload
    const preset = readPresetValue(runtime.dataDir, runtime.log, binding.presetId)
    if (!preset || !isObj(preset.params)) return payload
    applyProviderParams(payload, preset.params)
    return payload
  } catch (err) {
    runtime.log('tavern: before_provider_request failed: ' + errText(err))
    return payload
  }
}
function applyRegex(text, rules, log) {
  let out = text
  for (const rule of rules) {
    try {
      out = out.replace(new RegExp(rule.pattern, rule.flags), rule.replacement)
    } catch (err) {
      log('tavern: invalid regex /' + rule.pattern + '/ skipped: ' + errText(err))
    }
  }
  return out
}
function messageEnd(runtime, event) {
  try {
    const msg = event && event.message
    if (!isObj(msg) || msg.role !== 'assistant') return undefined
    const turn = buildTurn(runtime.dataDir, runtime.sessionId, runtime.log)
    const rules = turn ? turn.regexes : []
    const entry = sessionEntry(runtime.sessionId)
    const st = entry.current
    const speaker = st && st.speakerSet ? st.speaker : null
    const speakerName = speaker && speaker.name ? speaker.name : ''
    if (!speakerName && rules.length === 0) return undefined

    let content = msg.content
    if (!Array.isArray(content)) {
      if (typeof content !== 'string') return undefined
      content = [{ type: 'text', text: content }]
    } else {
      content = content.map((b) => (isObj(b) ? { ...b } : b))
    }

    const prefix = speakerName ? '**' + speakerName + ':** ' : ''
    // Already-labelled output must not be double-prefixed. The model often writes
    // its own label in a different shape (`阿岚: x`, `*阿岚:* x`, `**阿岚**：x`),
    // so match any member name followed by a colon instead of one exact form.
    const members = turn && turn.group ? turn.group.members.map((m) => m.name).filter(Boolean) : []
    const escapeRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const labelled = (text) => {
      if (PREFIX_RE.test(text)) return true
      if (speakerName && text.startsWith(speakerName + ': ')) return true
      for (const n of members) {
        if (new RegExp('^\\*{0,2}\\s*' + escapeRe(n) + '\\s*\\*{0,2}\\s*[:：]', 'i').test(text)) return true
      }
      return false
    }
    let changed = false
    for (let i = 0; i < content.length; i++) {
      const block = content[i]
      if (!isObj(block) || block.type !== 'text' || typeof block.text !== 'string') continue
      let text = block.text
      if (prefix && text.trim() !== '' && !text.startsWith(prefix) && !labelled(text)) {
        text = prefix + text
        changed = true
      }
      if (rules.length > 0) {
        const next = applyRegex(text, rules, runtime.log)
        if (next !== text) {
          text = next
          changed = true
        }
      }
      content[i] = { ...block, text }
    }
    if (!changed) return undefined
    return { message: { ...msg, content } }
  } catch (err) {
    runtime.log('tavern: message_end failed: ' + errText(err))
    return undefined
  }
}
function safeOn(pi, name, handler, log) {
  try {
    pi.on(name, handler)
  } catch (err) {
    log('tavern: cannot register ' + name + ': ' + errText(err))
  }
}
function registerHooks(pi, api, dataDir, log) {
  if (!pi || typeof pi.on !== 'function') return
  const runtime = { api, dataDir: dataDir || null, sessionId: api && api.sessionId != null ? String(api.sessionId) : 'nosession', log }
  safeOn(pi, 'before_agent_start', (event) => beforeAgentStart(runtime, event), log)
  safeOn(pi, 'context', (event) => contextHook(runtime, event), log)
  safeOn(pi, 'before_provider_request', (event) => providerHook(runtime, event), log)
  safeOn(pi, 'message_end', (event) => messageEnd(runtime, event), log)
}

/**
 * Pack entry point. Returns the `agentHooks` factories the host merges into pi.
 * Never throws: a bad api degrades to a no-op factory.
 *
 * @param {object} api pack api (slug, dataDir, sessionId, log, …)
 */
export function createPiExtensions(api) {
  const a = isObj(api) ? api : {}
  const dataDir = typeof a.dataDir === 'string' && a.dataDir ? a.dataDir : null
  const log = (msg, ...rest) => {
    try {
      if (typeof a.log === 'function') a.log(String(msg), ...rest)
    } catch {
      /* logging must never break a run */
    }
  }
  return {
    agentHooks: [
      (pi) => {
        try {
          registerHooks(pi, a, dataDir, log)
        } catch (err) {
          log('tavern: hook registration failed: ' + errText(err))
        }
      },
    ],
  }
}
