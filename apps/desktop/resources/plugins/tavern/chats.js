// tavern/chats.js — conversation store for the web tavern. One JSON file per
// conversation under <dataDir>/chats/<id>.json. Pure ESM, node builtins only.
//
// Chat record (frozen contract — server.js and web/app.js both read it):
//   {
//     id, cardId,
//     title,                       // display name (defaults to the card name)
//     worldIds: string[],          // extra world books for this chat
//     presetId: string | null,     // null = built-in default preset
//     createdAt, updatedAt,        // ISO strings
//     messages: [{ role: 'user'|'assistant', content, ts }],
//   }
//
// Mutations rewrite the whole file atomically; a chat is small enough (capped
// at MAX_MESSAGES) that partial updates are not worth the complexity.

import { join } from 'node:path'

import { ensureDirs, readJson, writeJson, removePath, listNames, isSafeId, slug, uniqueId, str, warn, pushLog, stamp } from './store.js'

/** Messages kept per conversation; older ones are dropped from the head. */
export const MAX_MESSAGES = 400
/** Conversations kept in a listing (newest first). */
const MAX_CHATS = 500

function isRole(v) {
  return v === 'user' || v === 'assistant'
}

function normalizeMessage(raw) {
  const m = raw && typeof raw === 'object' ? raw : {}
  const role = isRole(m.role) ? m.role : null
  const content = str(m.content)
  if (!role || !content.trim()) return null
  return { role, content, ts: typeof m.ts === 'string' && m.ts ? m.ts : new Date().toISOString() }
}

function normalizeChat(raw, id) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const messages = (Array.isArray(r.messages) ? r.messages : []).map(normalizeMessage).filter(Boolean)
  return {
    id,
    cardId: str(r.cardId),
    title: str(r.title),
    worldIds: (Array.isArray(r.worldIds) ? r.worldIds : []).filter((x) => isSafeId(x)),
    presetId: typeof r.presetId === 'string' && isSafeId(r.presetId) ? r.presetId : null,
    createdAt: str(r.createdAt, new Date().toISOString()),
    updatedAt: str(r.updatedAt, str(r.createdAt, new Date().toISOString())),
    messages,
  }
}

export function createChatStore({ getDataDir }) {
  const at = (...parts) => join(getDataDir(), ...parts)
  const chatFile = (id) => at('chats', `${id}.json`)

  function ensureStore() {
    ensureDirs(getDataDir())
  }

  function readChat(id) {
    if (!isSafeId(id)) return null
    const r = readJson(chatFile(id), null)
    if (r.bad) warn(`chats/${id}: corrupt JSON ignored`)
    if (!r.value) return null
    return normalizeChat(r.value, id)
  }

  function writeChat(chat) {
    ensureStore()
    chat.updatedAt = new Date().toISOString()
    if (chat.messages.length > MAX_MESSAGES) chat.messages = chat.messages.slice(-MAX_MESSAGES)
    writeJson(chatFile(chat.id), chat)
    return chat
  }

  function listChats() {
    ensureStore()
    return listNames(at('chats'))
      .filter((n) => n.toLowerCase().endsWith('.json'))
      .map((n) => readChat(n.slice(0, -'.json'.length)))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_CHATS)
      .map((c) => ({
        id: c.id,
        cardId: c.cardId,
        title: c.title,
        messageCount: c.messages.length,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }))
  }

  function getChat(id) {
    const chat = readChat(id)
    if (!chat) throw new Error('chat not found')
    return chat
  }

  function uniqueChatId(base) {
    if (!isSafeId(base)) base = 'chat'
    if (!readChat(base)) return base
    for (let i = 2; i < 500; i += 1) {
      const candidate = `${base}-${i}`
      if (!readChat(candidate)) return candidate
    }
    return uniqueId(base)
  }

  function createChat(args = {}) {
    ensureStore()
    const cardId = str(args.cardId)
    const title = str(args.title).trim()
    const id = uniqueChatId(slug(title || cardId || 'chat', 'chat'))
    const now = new Date().toISOString()
    const chat = {
      id,
      cardId,
      title: title || str(args.fallbackTitle) || cardId,
      worldIds: (Array.isArray(args.worldIds) ? args.worldIds : []).filter((x) => isSafeId(x)),
      presetId: typeof args.presetId === 'string' && isSafeId(args.presetId) ? args.presetId : null,
      createdAt: now,
      updatedAt: now,
      messages: [],
    }
    const greeting = str(args.greeting)
    if (greeting.trim()) chat.messages.push({ role: 'assistant', content: greeting, ts: now })
    pushLog(`${stamp()} create chat ${id} card=${cardId || '-'}`)
    return writeChat(chat)
  }

  function appendMessages(id, messages) {
    const chat = getChat(id)
    for (const raw of Array.isArray(messages) ? messages : [messages]) {
      const m = normalizeMessage(raw)
      if (m) chat.messages.push(m)
    }
    return writeChat(chat)
  }

  /**
   * Persist one assistant reply in a SINGLE write, optionally replacing the
   * trailing assistant turn(s) first.
   *
   * This exists so a regenerate never has to write the destructive half before
   * the model has answered: the caller assembles the prompt from an in-memory
   * view (trailing assistant dropped) and only lands here once the reply
   * exists. A failed generation therefore leaves the stored chat untouched —
   * the earlier two-step flow deleted the greeting / the previous reply and
   * then errored (user-simulation H1/H2).
   */
  function commitAssistant(id, text, opts = {}) {
    const chat = getChat(id)
    if (opts.dropTrailingAssistant) {
      while (chat.messages.length > 0 && chat.messages[chat.messages.length - 1].role === 'assistant') {
        chat.messages.pop()
      }
    }
    const m = normalizeMessage({ role: 'assistant', content: text })
    if (m) chat.messages.push(m)
    return writeChat(chat)
  }

  function updateChat(id, patch = {}) {
    const chat = getChat(id)
    if (typeof patch.title === 'string' && patch.title.trim()) chat.title = patch.title.trim()
    if (Array.isArray(patch.worldIds)) chat.worldIds = patch.worldIds.filter((x) => isSafeId(x))
    if (patch.presetId === null || (typeof patch.presetId === 'string' && isSafeId(patch.presetId))) {
      chat.presetId = patch.presetId
    }
    return writeChat(chat)
  }

  function removeChat(id) {
    if (!readChat(id)) throw new Error('chat not found')
    removePath(chatFile(id))
    pushLog(`${stamp()} delete chat ${id}`)
    return { id, deleted: true }
  }

  function removeByCard(cardId) {
    let n = 0
    for (const row of listChats()) {
      if (row.cardId !== cardId) continue
      removePath(chatFile(row.id))
      n += 1
    }
    if (n > 0) pushLog(`${stamp()} delete ${n} chat(s) of card ${cardId}`)
    return n
  }

  function count() {
    return listNames(at('chats')).filter((n) => n.toLowerCase().endsWith('.json')).length
  }

  return {
    ensureStore,
    listChats,
    getChat,
    createChat,
    appendMessages,
    commitAssistant,
    updateChat,
    removeChat,
    removeByCard,
    count,
  }
}
