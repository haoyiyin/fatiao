'use strict'

// Tavern web page — vanilla JS, no build step. Talks to the pack's local
// server (server.js): /api/state, /api/cards*, /api/worlds*, /api/presets*,
// /api/chats*, /api/settings. Chat replies stream as NDJSON frames
// ({t:'delta'|'done'|'error'}) over a fetch ReadableStream.

// Copy policy (user decision 2026-09-28): Chinese for zh browsers, English for
// everyone else (including browsers with no zh/en preference). `?lang=zh|en`
// forces the choice — useful when the browser preference is wrong or for tests.
function detectLang() {
  const forced = new URLSearchParams(location.search).get('lang')
  if (forced === 'zh' || forced === 'en') return forced
  const first = String((navigator.languages && navigator.languages[0]) || navigator.language || '')
  return /^zh/i.test(first) ? 'zh' : 'en'
}
const LANG = detectLang()
const t = (zh, en) => (LANG === 'zh' ? zh : en)

// Static shell copy — index.html carries data-i18n / data-i18n-ph keys and
// applyStaticI18n() fills them at boot (the page's own zh/en table, kept in
// sync with the markup by pack.selfcheck).
const STATIC = {
  zh: {
    title: '酒馆',
    brand: '酒馆',
    'side.cards': '角色',
    'side.chats': '会话',
    'btn.newChat': '新会话',
    'btn.new': '新建',
    'btn.import': '导入',
    'btn.worlds': '世界书',
    'btn.presets': '预设',
    'btn.settings': '设置',
    'btn.continue': '继续',
    'btn.regenerate': '重新生成',
    'btn.chatSettings': '会话设置',
    'btn.delete': '删除',
    'hero.title': '酒馆',
    'hero.text': '从左边挑一个角色开始对话，或导入 SillyTavern 的角色卡（PNG / JSON / charx）。',
    'hero.import': '导入角色卡',
    'hero.new': '新建角色',
    'composer.placeholder': '说点什么…（Enter 发送，Shift+Enter 换行）',
    'btn.send': '发送',
    'btn.stop': '停止',
  },
  en: {
    title: 'Tavern',
    brand: 'Tavern',
    'side.cards': 'Characters',
    'side.chats': 'Chats',
    'btn.newChat': 'New chat',
    'btn.new': 'New',
    'btn.import': 'Import',
    'btn.worlds': 'World books',
    'btn.presets': 'Presets',
    'btn.settings': 'Settings',
    'btn.continue': 'Continue',
    'btn.regenerate': 'Regenerate',
    'btn.chatSettings': 'Chat settings',
    'btn.delete': 'Delete',
    'hero.title': 'Tavern',
    'hero.text': 'Pick a character on the left, or import a SillyTavern character card (PNG / JSON / charx).',
    'hero.import': 'Import character card',
    'hero.new': 'New character',
    'composer.placeholder': 'Say something… (Enter to send, Shift+Enter for a new line)',
    'btn.send': 'Send',
    'btn.stop': 'Stop',
  },
}

function staticText(key) {
  const dict = STATIC[LANG] || STATIC.en
  return dict[key] !== undefined ? dict[key] : STATIC.en[key] !== undefined ? STATIC.en[key] : key
}

function applyStaticI18n() {
  document.title = staticText('title')
  document.documentElement.lang = LANG === 'zh' ? 'zh' : 'en'
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = staticText(el.getAttribute('data-i18n'))
  for (const el of document.querySelectorAll('[data-i18n-ph]')) el.setAttribute('placeholder', staticText(el.getAttribute('data-i18n-ph')))
}

// ── tiny DOM helpers ────────────────────────────────────────────────────────

function append(parent, kids) {
  for (const kid of kids.flat(4)) {
    if (kid === undefined || kid === null || kid === false) continue
    parent.append(kid instanceof Node ? kid : document.createTextNode(String(kid)))
  }
}

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'class') el.className = v
      else if (k === 'text') el.textContent = v
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
      else if (k === 'value') el.value = v
      else if (k === 'checked') el.checked = !!v
      else if (k === 'disabled') el.disabled = !!v
      else el.setAttribute(k, v)
    }
  }
  append(el, kids)
  return el
}

const $ = (id) => document.getElementById(id)

const state = {
  cards: [],
  chats: [],
  worlds: [],
  presets: [],
  settings: null,
  stats: null,
  activeCardId: null,
  activeChatId: null,
  chat: null,
  streaming: false,
  streamText: '',
  streamChatId: null,
  stick: true,
}

// ── API ─────────────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const init = { method }
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  } else if (body !== undefined) {
    init.headers = { 'content-type': 'application/octet-stream' }
    init.body = body
  }
  const res = await fetch(path, init)
  if (res.status === 204) return null
  const ctype = res.headers.get('content-type') || ''
  let payload = null
  if (ctype.includes('application/json')) {
    payload = await res.json().catch(() => null)
  }
  if (!res.ok) {
    const message = (payload && payload.error) || res.statusText || `HTTP ${res.status}`
    const err = new Error(message)
    if (payload && payload.code) err.code = payload.code
    throw err
  }
  return payload
}

/**
 * Localize the errors a user can actually hit. Backend- and library-layer
 * messages are Chinese/env-specific (raw `terminated`, `file too large (N
 * bytes)`, `chat not found`), so known shapes map to the page's language and
 * everything else passes through (user-simulation cards L3 / RB-3 / RB-4).
 */
function errorText(e) {
  const code = e && e.code
  if (code === 'E_IMPORT_WORLD_AS_CARD') {
    return t('这看起来是世界书，不是角色卡——请用「世界书 → 导入 JSON」。', 'That looks like a world book — import it under "World books".')
  }
  if (code === 'E_IMPORT_CARD_AS_WORLD') {
    return t('这看起来是角色卡——请用「导入角色卡」。', 'That looks like a character card — use "Import character card".')
  }
  if (code === 'E_IMPORT_TOO_LARGE') return t('文件太大（单文件上限 32MB）。', 'File too large (32MB per file).')
  const msg = String((e && e.message) || e || '')
  if (/no 'chara' or 'ccv3'/.test(msg)) return t('这不是有效的角色卡 PNG（缺少角色数据）。', 'Not a valid character-card PNG (no card data found).')
  if (/is not valid JSON|not valid JSON/.test(msg)) return t('文件不是合法的 JSON。', 'The file is not valid JSON.')
  if (/file too large/.test(msg)) return t('文件太大（单文件上限 32MB）。', 'File too large (32MB per file).')
  if (/chat not found/.test(msg)) return t('这个会话已被删除。', 'That conversation was deleted.')
  if (/terminated|fetch failed|socket hang up/i.test(msg)) return t('连接中断，请重试。', 'The connection dropped — try again.')
  return msg
}

let toastTimer = 0
function toast(message, isError) {
  const el = $('toast')
  el.textContent = message
  el.className = 'toast' + (isError ? ' error' : '')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3600)
}

/** toast(errorText) — the single call site shape for failures. */
function toastError(e) {
  toast(errorText(e), true)
}

// ── data load ───────────────────────────────────────────────────────────────

async function loadAll() {
  const data = await api('GET', '/api/state')
  state.cards = data.cards || []
  state.chats = data.chats || []
  state.worlds = data.worlds || []
  state.presets = data.presets || []
  state.settings = data.settings
  state.stats = data.stats
  renderSidebar()
}

function cardById(id) {
  return state.cards.find((c) => c.id === id) || null
}

function chatRowsForCard(cardId) {
  return state.chats.filter((c) => c.cardId === cardId)
}

function avatarUrl(cardId) {
  return `/api/cards/${encodeURIComponent(cardId)}/avatar`
}

function setAvatar(el, card, fallbackName) {
  const id = card && card.id ? card.id : null
  if (id && card.hasAvatar) {
    el.style.backgroundImage = `url("${avatarUrl(id)}")`
    el.textContent = ''
  } else {
    // No avatar → show the initial. Requesting /avatar for a card without one
    // 404'd on every render (user-simulation L-AVATAR-404) and still rendered
    // an empty circle because the background was set unconditionally.
    el.style.backgroundImage = ''
    const name = (card && card.name) || fallbackName || '?'
    el.textContent = name.slice(0, 1)
  }
}

// ── sidebar ─────────────────────────────────────────────────────────────────

function renderSidebar() {
  const cardList = $('card-list')
  cardList.replaceChildren()
  if (state.cards.length === 0) {
    cardList.append(h('div', { class: 'empty-note', text: t('还没有角色卡，点“导入”。', 'No characters yet — use Import.') }))
  }
  for (const card of state.cards) {
    const active = card.id === state.activeCardId
    const av = h('div', { class: 'avatar' })
    setAvatar(av, card)
    const row = h(
      'div',
      { class: 'row' + (active ? ' active' : ''), title: card.name, onclick: () => openCard(card.id) },
      av,
      h(
        'div',
        { class: 'name', title: card.name },
        h('div', { class: 'name', text: card.name, title: card.name }),
        h('div', { class: 'sub', text: card.hasGreeting ? t('有开场白', 'has greeting') : '' }),
      ),
      h('button', {
        class: 'side-row-del',
        text: '✎',
        title: t('编辑角色', 'Edit character'),
        onclick: (e) => {
          e.stopPropagation()
          openCardEditor(card.id)
        },
      }),
      h('button', {
        class: 'side-row-del',
        text: '×',
        title: t('删除角色', 'Delete character'),
        onclick: (e) => {
          e.stopPropagation()
          void deleteCard(card.id)
        },
      }),
    )
    cardList.append(row)
  }

  const chatList = $('chat-list')
  chatList.replaceChildren()
  if (state.chats.length === 0) {
    chatList.append(h('div', { class: 'empty-note', text: t('还没有会话。', 'No conversations yet.') }))
  }
  for (const chat of state.chats) {
    const card = cardById(chat.cardId)
    const av = h('div', { class: 'avatar' })
    setAvatar(av, card, chat.title)
    const row = h(
      'div',
      { class: 'row' + (chat.id === state.activeChatId ? ' active' : ''), title: chat.title || chat.id, onclick: () => openChat(chat.id) },
      av,
      h(
        'div',
        { class: 'name', title: chat.title || chat.id },
        h('div', { class: 'name', text: chat.title || chat.id, title: chat.title || chat.id }),
        h('div', { class: 'sub', text: `${card ? card.name : chat.cardId} · ${chat.messageCount}` }),
      ),
    )
    chatList.append(row)
  }

  $('brand-meta').textContent = state.stats ? `${state.stats.cards} / ${state.stats.chats}` : ''
}

// ── main pane ───────────────────────────────────────────────────────────────

function renderMain() {
  const chat = state.chat
  const hasChat = !!chat
  $('hero').classList.toggle('hidden', hasChat)
  $('main-header').classList.toggle('hidden', !hasChat)
  $('messages').classList.toggle('hidden', !hasChat)
  $('composer').classList.toggle('hidden', !hasChat)
  if (!hasChat) {
    renderSidebar()
    return
  }
  const card = cardById(chat.cardId)
  $('chat-card-name').textContent = card ? card.name : chat.cardId
  $('chat-card-name').title = card ? card.name : chat.cardId
  $('chat-title').textContent = chat.title || ''
  setAvatar($('chat-avatar'), card, card ? card.name : '')
  renderMessages(true)
  renderSidebar()
}

function messageEl(msg, pending) {
  const isUser = msg.role === 'user'
  const card = state.chat ? cardById(state.chat.cardId) : null
  const av = h('div', { class: 'avatar' })
  if (isUser) {
    const name = (state.settings && state.settings.personaName) || t('你', 'You')
    av.textContent = name.slice(0, 1)
  } else {
    setAvatar(av, card)
  }
  const who = isUser ? (state.settings && state.settings.personaName) || t('你', 'You') : card ? card.name : ''
  const el = h(
    'div',
    { class: 'msg ' + (isUser ? 'user' : 'assistant') + (pending ? ' streaming' : '') },
    av,
    h('div', { class: 'body' }, h('div', { class: 'meta', text: who }), h('div', { class: 'bubble', text: msg.content })),
  )
  return el
}

/**
 * Re-render the message list. `jump` scrolls to the bottom unconditionally
 * (opening a chat / sending); otherwise we only follow the stream while the
 * user is already near the bottom — the old unconditional scroll yanked the
 * view back down when the user scrolled up to read (chat M1).
 */
function renderMessages(jump) {
  const wrap = $('messages')
  wrap.replaceChildren()
  if (!state.chat) return
  for (const msg of state.chat.messages) wrap.append(messageEl(msg, false))
  // The streaming bubble belongs to the chat that started it: switching chats
  // mid-stream must not paint a phantom bubble into the new one (cards M1).
  if (state.streaming && state.streamChatId === state.chat.id) {
    const el = messageEl({ role: 'assistant', content: state.streamText }, true)
    el.id = 'streaming-msg'
    wrap.append(el)
  }
  if (jump || state.stick) scrollBottom()
}

function scrollBottom() {
  const wrap = $('messages')
  wrap.scrollTop = wrap.scrollHeight
}

// ── selection ───────────────────────────────────────────────────────────────

async function openCard(cardId) {
  const rows = chatRowsForCard(cardId)
  if (rows.length > 0) {
    await openChat(rows[0].id)
    return
  }
  startNewChat(cardId)
}

async function openChat(chatId) {
  try {
    const chat = await api('GET', `/api/chats/${encodeURIComponent(chatId)}`)
    state.chat = chat
    state.activeChatId = chat.id
    state.activeCardId = chat.cardId
    state.stick = true
    renderStreamingControls()
    renderMain()
  } catch (err) {
    toastError(err)
    await loadAll().catch(() => undefined)
    if (state.chat && state.chat.id === chatId) state.chat = null
    renderMain()
  }
}

// ── new chat (greeting chooser) ─────────────────────────────────────────────

async function startNewChat(cardId) {
  let card = cardById(cardId)
  if (!card) return
  let data
  try {
    const full = await api('GET', `/api/cards/${encodeURIComponent(cardId)}`)
    data = (full.card && full.card.data) || {}
  } catch (err) {
    toastError(err)
    return
  }
  const pool = [data.first_mes || ''].concat(Array.isArray(data.alternate_greetings) ? data.alternate_greetings : []).filter((g) => String(g || '').trim() !== '')
  const dlg = $('dlg-newchat')
  const select = h('select', {}, ...pool.map((g, i) => h('option', { value: String(i), text: `${i + 1}. ${String(g).replace(/\s+/g, ' ').trim().slice(0, 80)}` })))
  const body = h(
    'div',
    { class: 'dlg-body' },
    pool.length > 0
      ? h('label', { class: 'field' }, h('span', {}, t('选择开场白', 'Opening scene')), select)
      : h('div', { class: 'hint', text: t('这张卡没有开场白，直接开始。', 'This card has no greeting; the chat starts empty.') }),
    h('div', { class: 'hint', text: t('会话开始后可在「会话设置」里换世界书和预设。', 'World books and presets can be changed later in "Chat settings".') }),
  )
  const confirm = h('button', {
    class: 'primary',
    text: t('开始对话', 'Start chat'),
    onclick: async () => {
      dlg.close()
      try {
        const chat = await api('POST', '/api/chats', { cardId, greetingIndex: Number(select.value) || 0 })
        await loadAll()
        await openChat(chat.id)
      } catch (err) {
        toastError(err)
      }
    },
  })
  fillDialog(dlg, card.name, body, [confirm, h('button', { text: t('取消', 'Cancel'), onclick: () => dlg.close() })])
  dlg.showModal()
}

// ── chat send ───────────────────────────────────────────────────────────────

async function send(mode, text) {
  if (!state.chat || state.streaming) return
  const chatId = state.chat.id
  state.streaming = true
  // Who owns this stream: deltas must not paint into another chat's view, and
  // the final refresh must not yank the user back (cards M1).
  state.streamChatId = chatId
  state.streamText = ''
  state.stick = true
  if (mode === 'chat') {
    state.chat.messages.push({ role: 'user', content: text, ts: new Date().toISOString() })
  } else if (mode === 'regenerate') {
    // Local view only: the store still holds the reply, so a failure re-fetches
    // and shows it again (chat H2).
    while (state.chat.messages.length > 0 && state.chat.messages[state.chat.messages.length - 1].role !== 'user') {
      state.chat.messages.pop()
    }
  }
  renderMessages(true)
  $('input').value = ''
  const ac = new AbortController()
  state.sendAbort = ac
  renderStreamingControls()
  let finished = false

  const settle = async (errMessage, warning) => {
    state.streaming = false
    state.streamChatId = null
    state.sendAbort = null
    renderStreamingControls()
    if (state.chat && state.chat.id === chatId) {
      const fresh = await api('GET', `/api/chats/${encodeURIComponent(chatId)}`).catch(() => null)
      state.chat = fresh // null = the chat was deleted elsewhere: drop the ghost
    }
    await loadAll().catch(() => undefined)
    renderMain()
    if (warning) toast(warning, true)
    if (errMessage) toast(errMessage, true)
  }

  try {
    const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, text }),
      signal: ac.signal,
    })
    if (!res.ok || !res.body) {
      const payload = await res.json().catch(() => null)
      const err = new Error((payload && payload.error) || `HTTP ${res.status}`)
      if (payload && payload.code) err.code = payload.code
      throw err
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame.t === 'delta') {
          state.streamText += frame.text || ''
          // Only touch the DOM when the streaming chat is still on screen.
          if (state.chat && state.chat.id === state.streamChatId) {
            const bubble = document.querySelector('#streaming-msg .bubble')
            if (bubble) bubble.textContent = state.streamText
            if (state.stick) scrollBottom()
          }
        } else if (frame.t === 'done') {
          finished = true
          await settle(null, frame.warning || '')
        } else if (frame.t === 'error') {
          finished = true
          await settle(errorText(frame.message || t('生成失败', 'Generation failed')))
        }
      }
    }
    if (!finished && !ac.signal.aborted) await settle(null, '')
  } catch (err) {
    const aborted = ac.signal.aborted
    if (!finished) {
      await settle(aborted ? t('已停止接收（回复可能仍在后台完成）。', 'Stopped listening — the reply may still finish in the background.') : errorText(err))
      if (!aborted && mode === 'chat' && $('input').value === '') $('input').value = text
    }
  }
}

function renderStreamingControls() {
  const send = $('send')
  const stop = $('stop')
  if (send) send.disabled = state.streaming
  if (stop) stop.classList.toggle('hidden', !state.streaming)
}

// ── dialog plumbing ─────────────────────────────────────────────────────────

function fillDialog(dlg, title, body, footerButtons) {
  dlg.replaceChildren()
  dlg.append(
    h('div', { class: 'dlg-head' }, h('div', { class: 'title', text: title }), h('button', { text: '✕', onclick: () => dlg.close() })),
    body,
    h('div', { class: 'dlg-foot' }, ...(footerButtons || [])),
  )
}

function field(label, control) {
  return h('label', { class: 'field' }, h('span', {}, label), control)
}

function textInput(value, attrs) {
  return h('input', { value: value === undefined || value === null ? '' : value, ...(attrs || {}) })
}

function textArea(value, rows) {
  return h('textarea', { rows: rows || 3 }, value === undefined || value === null ? '' : value)
}

// ── card editor ─────────────────────────────────────────────────────────────

let avatarUpload = null

async function openCardEditor(cardId) {
  const isNew = !cardId
  let envelope = null
  if (!isNew) {
    try {
      const full = await api('GET', `/api/cards/${encodeURIComponent(cardId)}`)
      envelope = full.card
    } catch (err) {
      toastError(err)
      return
    }
  }
  const data = envelope ? envelope.data || {} : {}
  avatarUpload = null
  const inputs = {
    name: textInput(data.name || ''),
    description: textArea(data.description, 4),
    personality: textArea(data.personality, 3),
    scenario: textArea(data.scenario, 3),
    first_mes: textArea(data.first_mes, 3),
    alternate_greetings: textArea((data.alternate_greetings || []).join('\n'), 3),
    mes_example: textArea(data.mes_example, 3),
    system_prompt: textArea(data.system_prompt, 2),
    post_history_instructions: textArea(data.post_history_instructions, 2),
    tags: textInput((data.tags || []).join(', ')),
    creator: textInput(data.creator || ''),
    creator_notes: textArea(data.creator_notes, 2),
  }
  const avatarPreview = h('div', { class: 'avatar big' })
  setAvatar(avatarPreview, isNew ? null : cardById(cardId), inputs.name.value)
  const pickAvatar = h('button', {
    text: t('选择 PNG 头像', 'Pick PNG avatar'),
    onclick: () => {
      $('file-avatar').click()
    },
  })
  $('file-avatar').onchange = () => {
    const file = $('file-avatar').files && $('file-avatar').files[0]
    if (!file) return
    avatarUpload = file
    const url = URL.createObjectURL(file)
    avatarPreview.style.backgroundImage = `url("${url}")`
    avatarPreview.textContent = ''
  }
  inputs.name.addEventListener('input', () => {
    if (!avatarPreview.style.backgroundImage) avatarPreview.textContent = (inputs.name.value || '?').slice(0, 1)
  })

  const body = h(
    'div',
    { class: 'dlg-body' },
    h(
      'div',
      { class: 'inline', style: 'margin-bottom:12px' },
      avatarPreview,
      h('div', { class: 'inline wrap' }, pickAvatar),
      h('div', { class: 'hint', style: 'margin:0', text: t('头像会存进卡里（导出 PNG/charx 时带上）。', 'The avatar is stored in the card (kept on PNG/charx export).') }),
    ),
    h(
      'div',
      { class: 'grid-2' },
      field(t('名字', 'Name'), inputs.name),
      field(t('标签（逗号分隔）', 'Tags (comma separated)'), inputs.tags),
      field(t('作者', 'Creator'), inputs.creator),
    ),
    field(t('简介 / 人设描述', 'Description'), inputs.description),
    field(t('性格', 'Personality'), inputs.personality),
    field(t('场景', 'Scenario'), inputs.scenario),
    h('div', { class: 'grid-2' }, field(t('开场白', 'First message'), inputs.first_mes), field(t('备选开场白（每行一条）', 'Alternate greetings (one per line)'), inputs.alternate_greetings)),
    field(t('示例对话', 'Example dialogue'), inputs.mes_example),
    h('div', { class: 'grid-2' }, field(t('系统提示（覆盖主提示）', 'System prompt (overrides main)'), inputs.system_prompt), field(t('历史后指令', 'Post-history instructions'), inputs.post_history_instructions)),
    field(t('作者备注', 'Creator notes'), inputs.creator_notes),
  )

  const save = h('button', {
    class: 'primary',
    text: t('保存', 'Save'),
    onclick: async () => {
      // A second click during the write created a duplicate card (RB-1).
      if (save.disabled) return
      save.disabled = true
      const next = envelope
        ? JSON.parse(JSON.stringify(envelope))
        : { spec: 'chara_card_v3', spec_version: '3.0', data: {} }
      const d = next.data
      d.name = inputs.name.value.trim()
      d.description = inputs.description.value
      d.personality = inputs.personality.value
      d.scenario = inputs.scenario.value
      d.first_mes = inputs.first_mes.value
      d.alternate_greetings = inputs.alternate_greetings.value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
      d.mes_example = inputs.mes_example.value
      d.system_prompt = inputs.system_prompt.value
      d.post_history_instructions = inputs.post_history_instructions.value
      d.tags = inputs.tags.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      d.creator = inputs.creator.value.trim()
      d.creator_notes = inputs.creator_notes.value
      if (!d.name) {
        toast(t('名字不能为空', 'Name is required'), true)
        return
      }
      try {
        const saved = await api('POST', '/api/cards', { id: cardId || undefined, card: next })
        if (avatarUpload) {
          const buf = await avatarUpload.arrayBuffer()
          await api('POST', `/api/cards/${encodeURIComponent(saved.id)}/avatar`, buf)
        }
        $('dlg-card').close()
        await loadAll()
        state.activeCardId = saved.id
        renderMain()
        toast(t('已保存', 'Saved'))
      } catch (err) {
        toastError(err)
      } finally {
        save.disabled = false
      }
    },
  })

  const footer = []
  if (!isNew) {
    footer.push(
      h('button', {
        text: t('删除', 'Delete'),
        class: 'danger',
        onclick: async () => {
          $('dlg-card').close()
          await deleteCard(cardId)
        },
      }),
      h('button', {
        text: t('导出', 'Export'),
        onclick: () => {
          window.location.href = `/api/cards/${encodeURIComponent(cardId)}/export?format=png`
        },
      }),
      h('button', {
        text: t('导出 JSON', 'Export JSON'),
        onclick: () => {
          window.location.href = `/api/cards/${encodeURIComponent(cardId)}/export?format=json`
        },
      }),
      h('button', {
        text: t('导出 charx', 'Export charx'),
        onclick: () => {
          window.location.href = `/api/cards/${encodeURIComponent(cardId)}/export?format=charx`
        },
      }),
    )
  }
  footer.push(h('div', { class: 'spacer' }), save, h('button', { text: t('取消', 'Cancel'), onclick: () => $('dlg-card').close() }))
  fillDialog($('dlg-card'), isNew ? t('新建角色', 'New character') : t('编辑角色', 'Edit character'), body, footer)
  $('dlg-card').showModal()
}

async function deleteCard(cardId) {
  const card = cardById(cardId)
  askConfirm(
    t('删除角色卡', 'Delete character'),
    t(`确定删除「${card ? card.name : cardId}」吗？它名下的会话也会一起删除。`, `Delete "${card ? card.name : cardId}"? Its conversations are removed too.`),
    async () => {
      try {
        await api('DELETE', `/api/cards/${encodeURIComponent(cardId)}`)
        if (state.activeCardId === cardId) {
          state.chat = null
          state.activeChatId = null
          state.activeCardId = null
        }
        await loadAll()
        renderMain()
      } catch (err) {
        toastError(err)
      }
    },
  )
}

function askConfirm(title, text, onOk) {
  const dlg = $('dlg-confirm')
  fillDialog(
    dlg,
    title,
    h('div', { class: 'dlg-body' }, h('div', {}, text)),
    [
      h('button', {
        class: 'danger',
        text: t('删除', 'Delete'),
        onclick: () => {
          dlg.close()
          void onOk()
        },
      }),
      h('button', { text: t('取消', 'Cancel'), onclick: () => dlg.close() }),
    ],
  )
  dlg.showModal()
}

// ── world books ─────────────────────────────────────────────────────────────

const WI_POSITIONS = [
  [0, t('角色前', 'Before char')],
  [1, t('角色后', 'After char')],
  [2, t('AN 前', 'Before AN')],
  [3, t('AN 后', 'After AN')],
  [4, t('按深度注入', 'At depth')],
  [5, t('EM 前', 'Before EM')],
  [6, t('EM 后', 'After EM')],
  [7, t('命名出口', 'Outlet')],
]

function openWorldsDialog() {
  const dlg = $('dlg-worlds')
  const list = h('div', { class: 'list-manage' })
  for (const world of state.worlds) {
    list.append(
      h(
        'div',
        { class: 'manage-row' },
        h('div', { class: 'grow', text: `${world.name} · ${world.entryCount} ${t('条', 'entries')}` }),
        h('button', { text: t('编辑', 'Edit'), onclick: () => openWorldEditor(world.id) }),
        h('button', {
          class: 'danger',
          text: t('删除', 'Delete'),
          onclick: () =>
            askConfirm(t('删除世界书', 'Delete world book'), t(`删除「${world.name}」？`, `Delete "${world.name}"?`), async () => {
              try {
                await api('DELETE', `/api/worlds/${encodeURIComponent(world.id)}`)
                await loadAll()
                openWorldsDialog()
              } catch (err) {
                toastError(err)
              }
            }),
        }),
        h('button', {
          text: t('导出', 'Export'),
          onclick: () => {
            window.location.href = `/api/worlds/${encodeURIComponent(world.id)}/export`
          },
        }),
      ),
    )
  }
  if (state.worlds.length === 0) list.append(h('div', { class: 'empty-note', text: t('还没有世界书。', 'No world books yet.') }))
  const body = h(
    'div',
    { class: 'dlg-body' },
    list,
    h(
      'div',
      { class: 'inline', style: 'margin-top:12px' },
      h('button', { text: t('新建世界书', 'New world book'), onclick: () => openWorldEditor(null, true) }),
      h('button', { text: t('导入 JSON', 'Import JSON'), onclick: () => $('file-world').click() }),
    ),
    h('div', { class: 'hint', text: t('在「会话设置」里勾选世界书后，条目会按关键词触发注入。', 'Select books in "Chat settings"; entries are injected by keyword.') }),
  )
  fillDialog(dlg, t('世界书', 'World books'), body, [h('button', { text: t('关闭', 'Close'), onclick: () => dlg.close() })])
  dlg.showModal()
}

async function openWorldEditor(worldId, fromList) {
  let book = { name: '', description: '', entries: [] }
  if (worldId) {
    try {
      const full = await api('GET', `/api/worlds/${encodeURIComponent(worldId)}`)
      book = full.book
    } catch (err) {
      toastError(err)
      return
    }
  } else if (!fromList) {
    book = { name: '', description: '', entries: [] }
  }
  const nameInput = textInput(book.name || '')
  const descInput = textInput(book.description || '')
  const entriesWrap = h('div', {})
  const entries = JSON.parse(JSON.stringify(book.entries || []))
  /** Max numeric uid + 1 — `entries.length + 1` reused a deleted entry's uid,
   *  and the export keys entries by uid, silently dropping one (H-UID-EXPORT). */
  const nextUid = () => {
    let max = 0
    for (const e of entries) {
      const n = Number(e && e.uid)
      if (Number.isFinite(n) && n > max) max = n
    }
    return Math.max(max + 1, entries.length + 1)
  }
  /** Split a keys field: a lone `/pattern/flags` is one key (commas inside a
   *  regex used to be split into garbage) — otherwise comma-separated. */
  const splitKeys = (value) => {
    const text = String(value || '').trim()
    if (/^\/.*\/[a-z]*$/s.test(text) && !text.includes('\n')) return [text]
    return text
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }

  function renderEntries() {
    entriesWrap.replaceChildren()
    entries.forEach((entry, index) => {
      const keyInput = textInput((entry.key || []).join(', '))
      const key2Input = textInput((entry.keysecondary || []).join(', '))
      const commentInput = textInput(entry.comment || '')
      const contentArea = textArea(entry.content || '', 3)
      const constant = h('input', { type: 'checkbox', checked: !!entry.constant })
      const selective = h('input', { type: 'checkbox', checked: !!entry.selective })
      const disabled = h('input', { type: 'checkbox', checked: !!entry.disable })
      const useProb = h('input', { type: 'checkbox', checked: !!entry.useProbability })
      const probability = h('input', { type: 'number', value: String(entry.probability ?? 100), min: '0', max: '100' })
      const order = h('input', { type: 'number', value: String(entry.order ?? 100) })
      const depth = h('input', { type: 'number', value: String(entry.depth ?? 4), min: '0' })
      const position = h(
        'select',
        {},
        ...WI_POSITIONS.map(([value, label]) => h('option', { value: String(value), text: label, selected: Number(entry.position) === value })),
      )
      const role = h(
        'select',
        {},
        ...[
          [0, t('系统', 'System')],
          [1, t('用户', 'User')],
          [2, t('角色', 'Assistant')],
        ].map(([value, label]) => h('option', { value: String(value), text: label, selected: Number(entry.role) === value })),
      )
      const collect = () => {
        entry.key = splitKeys(keyInput.value)
        entry.keysecondary = splitKeys(key2Input.value)
        entry.comment = commentInput.value
        entry.content = contentArea.value
        entry.constant = constant.checked
        entry.selective = selective.checked
        entry.disable = disabled.checked
        entry.useProbability = useProb.checked
        entry.probability = Number(probability.value) || 0
        entry.order = Number(order.value) || 0
        entry.depth = Number(depth.value) || 0
        entry.position = Number(position.value) || 0
        entry.role = Number(role.value) || 0
      }
      for (const el of [keyInput, key2Input, commentInput, contentArea, probability, order, depth]) el.addEventListener('input', collect)
      for (const el of [constant, selective, disabled, useProb, position, role]) el.addEventListener('change', collect)

      entriesWrap.append(
        h(
          'div',
          { class: 'entry-card' },
          h(
            'div',
            { class: 'entry-head' },
            h('div', { class: 'grow' }, commentInput),
            h('label', { class: 'check' }, constant, t('常驻', 'constant')),
            h('label', { class: 'check' }, selective, t('选择性', 'selective')),
            h('label', { class: 'check' }, disabled, t('停用', 'off')),
            h('button', {
              text: '×',
              onclick: () => {
                collect()
                entries.splice(index, 1)
                renderEntries()
              },
            }),
          ),
          h('div', { class: 'grid-2' }, field(t('关键词（逗号分隔）', 'Keys (comma separated)'), keyInput), field(t('次级关键词', 'Secondary keys'), key2Input)),
          field(t('内容', 'Content'), contentArea),
          h(
            'div',
            { class: 'inline wrap' },
            h('label', { class: 'check' }, position),
            h('label', { class: 'check' }, role),
            h('label', { class: 'check' }, t('顺序', 'order'), order),
            h('label', { class: 'check' }, t('深度', 'depth'), depth),
            h('label', { class: 'check' }, useProb, t('概率', 'probability'), probability),
          ),
        ),
      )
    })
  }
  renderEntries()

  const body = h(
    'div',
    { class: 'dlg-body' },
    h('div', { class: 'grid-2' }, field(t('名称', 'Name'), nameInput), field(t('说明', 'Description'), descInput)),
    entriesWrap,
    h('button', {
      text: t('添加条目', 'Add entry'),
      onclick: () => {
        entries.push({
          uid: nextUid(),
          key: [],
          keysecondary: [],
          comment: '',
          content: '',
          constant: false,
          selective: false,
          disable: false,
          order: 100,
          position: 0,
          depth: 4,
          role: 0,
          probability: 100,
          useProbability: false,
        })
        renderEntries()
      },
    }),
  )
  const dlg = $('dlg-worlds')
  const saveBtn = h('button', {
    class: 'primary',
    text: t('保存', 'Save'),
    onclick: async () => {
      if (saveBtn.disabled) return
      saveBtn.disabled = true
      try {
        const name = nameInput.value.trim() || book.name || t('未命名', 'Untitled')
        await api('POST', '/api/worlds', {
          id: worldId || undefined,
          name,
          // The description input used to be dropped here (model-sim H1).
          book: { ...book, name, description: descInput.value, entries },
        })
        await loadAll()
        toast(t('已保存', 'Saved'))
        openWorldsDialog()
      } catch (err) {
        toastError(err)
      } finally {
        saveBtn.disabled = false
      }
    },
  })
  fillDialog(
    dlg,
    worldId ? t('编辑世界书', 'Edit world book') : t('新建世界书', 'New world book'),
    body,
    [
      h('div', { class: 'spacer' }),
      saveBtn,
      h('button', {
        text: t('返回', 'Back'),
        onclick: () => openWorldsDialog(),
      }),
    ],
  )
  if (!dlg.open) dlg.showModal()
}

// ── presets ─────────────────────────────────────────────────────────────────

const BLOCK_LABELS = {
  main: t('主提示', 'Main prompt'),
  worldInfoBefore: t('世界书（前）', 'World info (before)'),
  charDescription: t('角色描述', 'Char description'),
  charPersonality: t('角色性格', 'Char personality'),
  scenario: t('场景', 'Scenario'),
  personaDescription: t('用户人设', 'Persona description'),
  enhanceDefinitions: t('增强定义', 'Enhance definitions'),
  worldInfoAfter: t('世界书（后）', 'World info (after)'),
  chatExamples: t('示例对话', 'Chat examples'),
  chatHistory: t('聊天历史', 'Chat history'),
  postHistoryInstructions: t('历史后指令', 'Post-history instructions'),
}

function openPresetsDialog() {
  const dlg = $('dlg-presets')
  const list = h('div', { class: 'list-manage' })
  for (const preset of state.presets) {
    list.append(
      h(
        'div',
        { class: 'manage-row' },
        h('div', { class: 'grow', text: `${preset.name} · ${preset.blockCount} ${t('个块', 'blocks')}` }),
        h('button', { text: t('编辑', 'Edit'), onclick: () => openPresetEditor(preset.id) }),
        h('button', {
          class: 'danger',
          text: t('删除', 'Delete'),
          onclick: () =>
            askConfirm(t('删除预设', 'Delete preset'), t(`删除「${preset.name}」？`, `Delete "${preset.name}"?`), async () => {
              try {
                await api('DELETE', `/api/presets/${encodeURIComponent(preset.id)}`)
                await loadAll()
                openPresetsDialog()
              } catch (err) {
                toastError(err)
              }
            }),
        }),
      ),
    )
  }
  if (state.presets.length === 0) list.append(h('div', { class: 'empty-note', text: t('还没有预设。', 'No presets yet.') }))
  const body = h(
    'div',
    { class: 'dlg-body' },
    list,
    h('div', { class: 'inline', style: 'margin-top:12px' }, h('button', { text: t('新建预设', 'New preset'), onclick: () => openPresetEditor(null, true) })),
    h('div', { class: 'hint', text: t('预设决定系统提示的块与生成参数；会话可单独选用。', 'Presets define the prompt blocks and generation parameters; each chat can pick one.') }),
  )
  fillDialog(dlg, t('预设', 'Presets'), body, [h('button', { text: t('关闭', 'Close'), onclick: () => dlg.close() })])
  dlg.showModal()
}

async function openPresetEditor(presetId, isNew) {
  let preset
  if (presetId) {
    try {
      const full = await api('GET', `/api/presets/${encodeURIComponent(presetId)}`)
      preset = full.preset
    } catch (err) {
      toastError(err)
      return
    }
  } else {
    preset = null
  }
  const nameInput = textInput(preset ? preset.name : t('新预设', 'New preset'))
  const params = (preset && preset.params) || {}
  const pTemp = textInput(params.temperature ?? 1)
  const pMax = textInput(params.maxTokens ?? 0)
  const pTopP = textInput(params.topP ?? 1)
  const pTopK = textInput(params.topK ?? 0)
  const pPresence = textInput(params.presencePenalty ?? 0)
  const pFrequency = textInput(params.frequencyPenalty ?? 0)
  const pRepeat = textInput(params.repetitionPenalty ?? 0)
  const stopArea = textArea((params.stop || []).join('\n'), 2)

  const blocksWrap = h('div', {})
  const blocks = preset ? JSON.parse(JSON.stringify(preset.blocks || {})) : null
  const order = preset ? preset.order.slice() : []
  let customSeq = 0

  /** Append a block that is not one of the built-in 11 (preset editor M). */
  function addBlock() {
    if (!blocks) {
      toast(t('先保存预设，再添加自定义块。', 'Save the preset first, then add custom blocks.'), true)
      return
    }
    customSeq += 1
    let id = `custom-${customSeq}`
    while (blocks[id]) {
      customSeq += 1
      id = `custom-${customSeq}`
    }
    blocks[id] = {
      id,
      name: id,
      enabled: true,
      role: 'system',
      content: '',
      position: 'relative',
      depth: 0,
      order: (order.length + 1) * 10,
      triggers: [],
    }
    order.push(id)
    renderBlocks()
  }

  function renderBlocks() {
    blocksWrap.replaceChildren()
    if (!blocks) {
      blocksWrap.append(h('div', { class: 'hint', text: t('新预设会从内置默认预设开始，保存后即可编辑块。', 'A new preset starts from the built-in default; save it to edit blocks.') }))
      return
    }
    for (const id of order) {
      const block = blocks[id]
      if (!block) continue
      const enabled = h('input', { type: 'checkbox', checked: block.enabled !== false })
      const role = h(
        'select',
        {},
        ...[
          ['system', 'system'],
          ['user', 'user'],
          ['assistant', 'assistant'],
        ].map(([value, label]) => h('option', { value, text: label, selected: block.role === value })),
      )
      const position = h(
        'select',
        {},
        ...[
          ['relative', t('普通', 'relative')],
          ['depth', t('按深度', 'depth')],
        ].map(([value, label]) => h('option', { value, text: label, selected: block.position === value })),
      )
      const depth = h('input', { type: 'number', value: String(block.depth ?? 4), min: '0' })
      const content = textArea(block.content || '', 3)
      const collect = () => {
        block.enabled = enabled.checked
        block.role = role.value
        block.position = position.value
        block.depth = Number(depth.value) || 0
        block.content = content.value
      }
      for (const el of [enabled, role, position, depth, content]) {
        el.addEventListener('change', collect)
        el.addEventListener('input', collect)
      }
      blocksWrap.append(
        h(
          'div',
          { class: 'entry-card' },
          h(
            'div',
            { class: 'entry-head' },
            h('label', { class: 'check' }, enabled, BLOCK_LABELS[id] || id),
            h('span', { class: 'muted', text: id }),
            h('div', { class: 'grow' }),
            h('label', { class: 'check' }, role),
            h('label', { class: 'check' }, position),
            h('label', { class: 'check' }, t('深度', 'depth'), depth),
          ),
          content,
        ),
      )
    }
  }
  renderBlocks()

  const body = h(
    'div',
    { class: 'dlg-body' },
    h('div', { class: 'grid-2' }, field(t('名称', 'Name'), nameInput)),
    h(
      'div',
      { class: 'grid-2' },
      field(t('温度', 'Temperature'), pTemp),
      field(t('最大回复长度（0 = 用设置里的默认）', 'Max tokens (0 = use settings default)'), pMax),
      field('top-p', pTopP),
      field('top-k', pTopK),
      field(t('存在惩罚', 'Presence penalty'), pPresence),
      field(t('频率惩罚', 'Frequency penalty'), pFrequency),
      field(t('重复惩罚', 'Repetition penalty'), pRepeat),
      field(t('停止串（每行一条）', 'Stop sequences (one per line)'), stopArea),
    ),
    h('div', { class: 'hint', text: t('块内容：角色描述 / 开场白等由卡片在生成时填充，其余用 {{char}} / {{user}} 宏。', 'Card-backed blocks are filled at generation time; other blocks support {{char}} / {{user}} macros.') }),
    blocks ? h('div', { class: 'inline', style: { margin: '0 0 10px' } }, h('button', { text: t('添加块', 'Add block'), onclick: addBlock })) : null,
    blocksWrap,
  )
  const dlg = $('dlg-presets')
  fillDialog(
    dlg,
    presetId ? t('编辑预设', 'Edit preset') : t('新建预设', 'New preset'),
    body,
    [
      h('div', { class: 'spacer' }),
      (() => {
        const saveBtn = h('button', {
          class: 'primary',
          text: t('保存', 'Save'),
          onclick: async () => {
            if (saveBtn.disabled) return
            saveBtn.disabled = true
            try {
              const next = preset ? JSON.parse(JSON.stringify(preset)) : undefined
              const payload = next || {}
              payload.name = nameInput.value.trim() || t('未命名', 'Untitled')
              payload.params = {
                ...((next && next.params) || {}),
                temperature: Number(pTemp.value) || 0,
                maxTokens: Number(pMax.value) || 0,
                topP: Number(pTopP.value) || 0,
                topK: Number(pTopK.value) || 0,
                presencePenalty: Number(pPresence.value) || 0,
                frequencyPenalty: Number(pFrequency.value) || 0,
                repetitionPenalty: Number(pRepeat.value) || 0,
                stop: stopArea.value.split('\n').map((s) => s.trim()).filter(Boolean),
              }
              if (blocks) {
                payload.blocks = blocks
                payload.order = order
              }
              await api('POST', '/api/presets', { id: presetId || undefined, name: payload.name, preset: payload })
              await loadAll()
              toast(t('已保存', 'Saved'))
              openPresetsDialog()
            } catch (err) {
              toastError(err)
            } finally {
              saveBtn.disabled = false
            }
          },
        })
        return saveBtn
      })(),
      h('button', { text: t('返回', 'Back'), onclick: () => openPresetsDialog() }),
    ],
  )
  if (!dlg.open) dlg.showModal()
}

// ── chat settings ───────────────────────────────────────────────────────────

function openChatSettings() {
  if (!state.chat) return
  const chat = state.chat
  const titleInput = textInput(chat.title || '')
  const worldChecks = state.worlds.map((world) => ({
    world,
    box: h('input', { type: 'checkbox', checked: (chat.worldIds || []).includes(world.id) }),
  }))
  const presetSelect = h(
    'select',
    {},
    h('option', { value: '', text: t('内置默认', 'Built-in default'), selected: !chat.presetId }),
    ...state.presets.map((p) => h('option', { value: p.id, text: p.name, selected: chat.presetId === p.id })),
  )
  const body = h(
    'div',
    { class: 'dlg-body' },
    field(t('会话标题', 'Chat title'), titleInput),
    h('div', { class: 'hint', text: t('世界书（可多选，按关键词触发）', 'World books (multi-select, keyword triggered)') }),
    h(
      'div',
      { class: 'inline wrap' },
      ...worldChecks.map(({ world, box }) => h('label', { class: 'check' }, box, world.name)),
    ),
    h('div', { class: 'hint', text: t('预设', 'Preset') }),
    presetSelect,
  )
  const dlg = $('dlg-chatsettings')
  fillDialog(
    dlg,
    t('会话设置', 'Chat settings'),
    body,
    [
      h('div', { class: 'spacer' }),
      h('button', {
        class: 'primary',
        text: t('保存', 'Save'),
        onclick: async () => {
          try {
            const worldIds = worldChecks.filter(({ box }) => box.checked).map(({ world }) => world.id)
            const updated = await api('PATCH', `/api/chats/${encodeURIComponent(chat.id)}`, {
              title: titleInput.value,
              worldIds,
              presetId: presetSelect.value || null,
            })
            state.chat = updated
            await loadAll()
            renderMain()
            dlg.close()
          } catch (err) {
            toastError(err)
          }
        },
      }),
      h('button', { text: t('取消', 'Cancel'), onclick: () => dlg.close() }),
    ],
  )
  dlg.showModal()
}

// ── settings ────────────────────────────────────────────────────────────────

function openSettings() {
  const s = state.settings || {}
  const source = h(
    'select',
    {},
    h('option', { value: 'fatiao', text: t('跟随发条（当前模型）', "Follow Fatiao's current model"), selected: s.source !== 'custom' }),
    h('option', { value: 'custom', text: t('自配 OpenAI 兼容接口', 'Custom OpenAI-compatible endpoint'), selected: s.source === 'custom' }),
  )
  const baseUrl = textInput(s.baseUrl || '', { placeholder: 'https://api.openai.com/v1' })
  const apiKey = h('input', { type: 'password', value: '', placeholder: s.hasKey ? t('已保存（留空 = 不改）', 'Saved (blank = keep)') : '' })
  const model = textInput(s.model || '', { placeholder: 'gpt-4o-mini' })
  const maxTokens = textInput(s.maxTokens || 0)
  const temperature = textInput(s.temperature === null || s.temperature === undefined ? '' : s.temperature, { placeholder: t('留空 = 跟随预设', 'blank = follow preset') })
  const topP = textInput(s.topP === null || s.topP === undefined ? '' : s.topP, { placeholder: t('留空 = 跟随预设', 'blank = follow preset') })
  const personaName = textInput(s.personaName || '', { placeholder: t('你的名字', 'Your name') })
  const personaDescription = textArea(s.personaDescription || '', 3)
  const customWrap = h(
    'div',
    {},
    field(t('接口地址（到 /v1 为止）', 'Base URL (up to /v1)'), baseUrl),
    field(
      t('API 密钥', 'API key'),
      h(
        'div',
        { class: 'inline' },
        apiKey,
        // Clearing a stored key used to be impossible: the blank field meant
        // "keep" and nothing sent apiKey (model M1).
        s.hasKey
          ? h('button', {
              type: 'button',
              text: t('清除密钥', 'Clear key'),
              onclick: async () => {
                try {
                  const saved = await api('PUT', '/api/settings', { apiKey: '' })
                  state.settings = saved
                  apiKey.placeholder = ''
                  toast(t('密钥已清除', 'Key cleared'))
                } catch (err) {
                  toastError(err)
                }
              },
            })
          : null,
      ),
    ),
    field(t('模型名', 'Model'), model),
  )
  const syncVisibility = () => {
    customWrap.classList.toggle('hidden', source.value !== 'custom')
  }
  source.addEventListener('change', syncVisibility)
  syncVisibility()

  const body = h(
    'div',
    { class: 'dlg-body' },
    field(t('对话模型来源', 'Model source'), source),
    customWrap,
    h('div', { class: 'grid-2' }, field(t('最大回复长度（0 = 1024/预设）', 'Max tokens (0 = preset/1024)'), maxTokens), field(t('温度覆盖', 'Temperature override'), temperature), field(t('top-p 覆盖', 'top-p override'), topP)),
    h('div', { class: 'hint', text: t('「跟随发条」走发条当前模型（非流式）；自配接口可流式输出。密钥只存在本机。', "Fatiao mode runs on Fatiao's current model (no streaming); a custom endpoint streams. Keys stay on this machine.") }),
    h('hr', { style: 'border:none;border-top:1px solid var(--line);margin:14px 0' }),
    h('div', { class: 'grid-2' }, field(t('用户人设名字', 'Persona name'), personaName)),
    field(t('用户人设描述（会作为 {{persona}} 注入）', 'Persona description (injected as {{persona}})'), personaDescription),
  )
  const dlg = $('dlg-settings')
  const saveBtn = h('button', {
    class: 'primary',
    text: t('保存', 'Save'),
    onclick: async () => {
      if (saveBtn.disabled) return
      saveBtn.disabled = true
      try {
        const patch = {
          source: source.value,
          baseUrl: baseUrl.value,
          model: model.value,
          maxTokens: Number(maxTokens.value) || 0,
          temperature: temperature.value.trim() === '' ? null : Number(temperature.value),
          topP: topP.value.trim() === '' ? null : Number(topP.value),
          personaName: personaName.value,
          personaDescription: personaDescription.value,
        }
        if (apiKey.value !== '') patch.apiKey = apiKey.value
        const saved = await api('PUT', '/api/settings', patch)
        state.settings = saved
        renderMain()
        dlg.close()
        toast(t('已保存', 'Saved'))
      } catch (err) {
        toastError(err)
      } finally {
        saveBtn.disabled = false
      }
    },
  })
  fillDialog(
    dlg,
    t('设置', 'Settings'),
    body,
    [
      h('div', { class: 'spacer' }),
      saveBtn,
      h('button', { text: t('取消', 'Cancel'), onclick: () => dlg.close() }),
    ],
  )
  dlg.showModal()
}

// ── wiring ──────────────────────────────────────────────────────────────────

function pickCardFile() {
  $('file-card').click()
}

async function importCardFile(file) {
  try {
    const buf = await file.arrayBuffer()
    const out = await api('POST', `/api/cards/import?filename=${encodeURIComponent(file.name)}`, buf)
    await loadAll()
    toast(t(`已导入：${out.name}`, `Imported: ${out.name}`))
    await openCard(out.id)
  } catch (err) {
    toastError(err)
  }
}

function wire() {
  $('btn-import-card').addEventListener('click', pickCardFile)
  $('hero-import').addEventListener('click', pickCardFile)
  $('btn-new-card').addEventListener('click', () => void openCardEditor(null))
  $('hero-new').addEventListener('click', () => void openCardEditor(null))
  $('file-card').addEventListener('change', () => {
    const file = $('file-card').files && $('file-card').files[0]
    $('file-card').value = ''
    if (file) void importCardFile(file)
  })
  $('file-world').addEventListener('change', async () => {
    const file = $('file-world').files && $('file-world').files[0]
    $('file-world').value = ''
    if (!file) return
    try {
      const buf = await file.arrayBuffer()
      const out = await api('POST', `/api/worlds/import?filename=${encodeURIComponent(file.name)}`, buf)
      await loadAll()
      toast(t(`已导入世界书：${out.name}`, `Imported world book: ${out.name}`))
    } catch (err) {
      toastError(err)
    }
  })
  $('btn-worlds').addEventListener('click', openWorldsDialog)
  $('btn-presets').addEventListener('click', openPresetsDialog)
  $('btn-settings').addEventListener('click', openSettings)
  $('btn-chat-settings').addEventListener('click', openChatSettings)
  $('btn-continue').addEventListener('click', () => void send('continue', ''))
  $('btn-regenerate').addEventListener('click', () => void send('regenerate', ''))
  $('btn-delete-chat').addEventListener('click', () => {
    if (!state.chat) return
    askConfirm(t('删除会话', 'Delete chat'), t(`删除「${state.chat.title}」？`, `Delete "${state.chat.title}"?`), async () => {
      try {
        await api('DELETE', `/api/chats/${encodeURIComponent(state.chat.id)}`)
        state.chat = null
        state.activeChatId = null
        await loadAll()
        renderMain()
      } catch (err) {
        toastError(err)
      }
    })
  })
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault()
    const text = $('input').value.trim()
    if (!text || state.streaming) return
    void send('chat', text)
  })
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      $('composer').dispatchEvent(new Event('submit', { cancelable: true }))
    }
  })
  $('stop').addEventListener('click', () => {
    if (state.sendAbort) state.sendAbort.abort()
  })
  // Follow the stream only while the user is already at the bottom.
  $('messages').addEventListener('scroll', () => {
    const wrap = $('messages')
    state.stick = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 48
  })
  $('btn-new-chat').addEventListener('click', () => {
    const cardId = state.activeCardId || (state.cards[0] && state.cards[0].id)
    if (!cardId) {
      toast(t('先选一个角色，再新建会话。', 'Pick a character first, then start a new chat.'), true)
      return
    }
    void startNewChat(cardId)
  })
}

async function boot() {
  applyStaticI18n()
  wire()
  try {
    await loadAll()
  } catch (err) {
    toast(t(`加载失败：${errorText(err)}`, `Failed to load: ${errorText(err)}`), true)
  }
}

void boot()
