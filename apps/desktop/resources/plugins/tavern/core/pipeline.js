// Tavern core — assembly pipeline.
//
// Pure ESM, node builtins only, no top-level await, no dependencies.
//
// assemble(opts) folds a character card, a group, a persona, a preset, the
// world books and the chat history into the prompt triple used for one
// generation:
//
//   { system: string, messages: {role, content, __block?}[], diagnostics }
//
// assembleSystem / assembleMessages are thin projections of assemble().
//
// Frozen input contract:
//   cards         one or more card envelopes (optionally carrying an `id`);
//                 `activeCardId` selects one, otherwise the first card is used
//   persona       {name, description} | null
//   preset        a preset (see preset.js); defaults to defaultPreset()
//   worlds        [{kind:'chat'|'persona'|'character'|'global', book}] (see worldbook.js)
//   history       [{role:'user'|'assistant', name?, content}]
//   genType       'normal' | 'continue' | ... (filters trigger-scoped blocks)
//   greeting      string — the opening the host chat hides (continue support)
//   vars, rng     optional
//
// Nothing here throws: a malformed option degrades to a best-effort prompt and
// bumps diagnostics.errors.
//
// Block expansion follows blocksInOrder(preset, genType). Where each block's
// text comes from:
//   main                    preset content, replaced by card.system_prompt when
//                           non-empty ({{original}} = the preset content)
//   postHistoryInstructions same, via card.post_history_instructions
//   charDescription         card.description
//   charPersonality         card.personality
//   scenario                card.scenario
//   personaDescription      preset content, else the persona description
//   worldInfoBefore/After   activateWorldInfo()'s before / after buckets
//   chatExamples            card.mes_example, split into user/assistant messages
//   chatHistory             the `history` argument
//   everything else         preset content, run through renderMacros()
//
// The `system` string is every relative, role:'system' block (except the two
// chat blocks) joined by '\n\n'. Relative user/assistant blocks become messages.
// `position:'depth'` blocks and world-book atDepth entries are injected into
// the message list (depth 0 = closest to the end; same depth ordered
// user -> assistant -> system, then ascending numeric `order`).

import { defaultPreset, normalizePreset, blocksInOrder } from './preset.js'
import { defaultMacroCtx, renderMacros } from './macros.js'
import { activateWorldInfo } from './worldbook.js'

const EXAMPLE_BLOCK = 'chatExamples'
const HISTORY_BLOCK = 'chatHistory'
const SCENE_TITLE = 'The scene so far:'
const HOST_TITLE = 'Host context:'

const ROLE_RANK = { user: 0, assistant: 1, system: 2 }

// Internal message provenance tags (stripped from the public output).
const TAG_HISTORY = 'history'
const TAG_EXAMPLE = 'example'
// Blocks / depth injections use `block:<id>`.

function asArray(v) {
  if (Array.isArray(v)) return v
  if (v === undefined || v === null) return []
  return [v]
}

function text(v) {
  return v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v)
}

function nonEmpty(v) {
  return typeof v === 'string' && v.trim() !== ''
}

function num(v, d) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return d
}

function normalizeRole(v) {
  return v === 'user' || v === 'assistant' || v === 'system' ? v : 'system'
}

// ── card / persona extraction ───────────────────────────────────────────────

// Accept a card envelope, a bare CardData, or a wrapper {id, card}. The first
// object that exposes an `id` (or `cardId`) provides the id.
function cardInfo(entry) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const id =
    typeof e.id === 'string' ? e.id : typeof e.cardId === 'string' ? e.cardId : typeof e.uid === 'string' ? e.uid : null
  const inner = e.card && typeof e.card === 'object' ? e.card : e
  const data = inner.data && typeof inner.data === 'object' && !Array.isArray(inner.data) ? inner.data : inner
  return { id, data: data && typeof data === 'object' ? data : {} }
}

function pickCard(cards, activeCardId) {
  const list = asArray(cards)
  if (list.length === 0) return { id: null, data: {} }
  if (activeCardId !== undefined && activeCardId !== null) {
    for (const entry of list) {
      const info = cardInfo(entry)
      if (info.id !== null && info.id === activeCardId) return info
    }
  }
  return cardInfo(list[0])
}

function personaInfo(persona) {
  if (typeof persona === 'string') return { name: '', description: persona }
  const p = persona && typeof persona === 'object' ? persona : {}
  const description = p.description !== undefined ? text(p.description) : text(p.name)
  return { name: text(p.name), description }
}

// ── history ─────────────────────────────────────────────────────────────────

function messageRole(m) {
  if (m && typeof m === 'object' && m.role === 'user') return 'user'
  return 'assistant'
}

function historyMessages(history) {
  return asArray(history).map((m) => {
    if (m && typeof m === 'object') return { role: messageRole(m), content: text(m.content) }
    return { role: 'user', content: text(m) }
  })
}

// The worldbook scans a pre-joined history where each message starts with
// '\x01{name}: ' (see worldbook.js splitHistory).
function historyText(history, charName, userName) {
  const lines = asArray(history).map((m) => {
    const role = messageRole(m)
    const name =
      m && typeof m === 'object' && typeof m.name === 'string' && m.name
        ? m.name
        : role === 'user'
          ? userName || 'User'
          : charName || 'Assistant'
    return '\x01' + name + ': ' + text(m && typeof m === 'object' ? m.content : m)
  })
  return lines.join('\n')
}

// ── per-block content ───────────────────────────────────────────────────────

function substituteOriginal(source, original) {
  return text(source).replace(/\{\{original\}\}/gi, original === undefined || original === null ? '' : String(original))
}

function renderBlockContent(id, block, ctx, wi, cardData, persona) {
  const raw = text(block && block.content)
  switch (id) {
    case 'charDescription':
      return renderMacros(text(cardData.description), ctx)
    case 'charPersonality':
      return renderMacros(text(cardData.personality), ctx)
    case 'scenario':
      return renderMacros(text(cardData.scenario), ctx)
    case 'worldInfoBefore':
      return (wi.before || []).filter(nonEmpty).join('\n')
    case 'worldInfoAfter':
      return (wi.after || []).filter(nonEmpty).join('\n')
    case 'personaDescription': {
      const base = nonEmpty(raw) ? raw : text(persona)
      return renderMacros(base, ctx)
    }
    case 'main': {
      const sp = text(cardData.system_prompt)
      return renderMacros(nonEmpty(sp) ? substituteOriginal(sp, raw) : raw, ctx)
    }
    case 'postHistoryInstructions': {
      const phi = text(cardData.post_history_instructions)
      return renderMacros(nonEmpty(phi) ? substituteOriginal(phi, raw) : raw, ctx)
    }
    default:
      return renderMacros(raw, ctx)
  }
}

// Split a mes_example blob into alternating user/assistant messages. Returns
// null when the blob carries no {{user}}:/{{char}}: markers at all, which the
// caller renders as a plain system section instead.
function parseExamples(source, ctx) {
  const raw = text(source).replace(/<START>/gi, '\n')
  if (raw.trim() === '') return []
  const parts = raw.split(/(\{\{user\}\}:|\{\{char\}\}:)/i)
  const out = []
  let role = null
  let buf = ''
  let sawMarker = false
  const flush = () => {
    const content = renderMacros(buf.replace(/^\s+/, '').replace(/\s+$/, ''), ctx)
    if (role !== null && content !== '') out.push({ role, content })
    buf = ''
  }
  for (const part of parts) {
    if (part === undefined) continue
    if (/^\{\{user\}\}:$/i.test(part)) {
      flush()
      role = 'user'
      sawMarker = true
      continue
    }
    if (/^\{\{char\}\}:$/i.test(part)) {
      flush()
      role = 'assistant'
      sawMarker = true
      continue
    }
    buf += part
  }
  flush()
  if (!sawMarker) return null
  return out
}

// ── depth injection ─────────────────────────────────────────────────────────

// Insert depth injections into `messages`. depth 0 sits closest to the end;
// entries at the same depth are ordered user -> assistant -> system, then by
// ascending numeric `order`. Deeper entries are spliced first so shallower
// indices stay valid.
function applyDepthInjections(messages, injections) {
  const byDepth = new Map()
  for (const inj of injections) {
    if (!nonEmpty(inj.content)) continue
    const d = Math.max(0, Math.trunc(num(inj.depth, 0)))
    if (!byDepth.has(d)) byDepth.set(d, [])
    byDepth.get(d).push(inj)
  }
  const depths = [...byDepth.keys()].sort((a, b) => b - a)
  for (const depth of depths) {
    const group = byDepth.get(depth)
    group.sort((a, b) => {
      const ra = ROLE_RANK[normalizeRole(a.role)] ?? 2
      const rb = ROLE_RANK[normalizeRole(b.role)] ?? 2
      if (ra !== rb) return ra - rb
      return num(a.order, 0) - num(b.order, 0)
    })
    const idx = Math.max(0, messages.length - depth)
    const batch = group.map((inj) => {
      const msg = { role: normalizeRole(inj.role), content: inj.content }
      if (inj.__block) msg.__block = inj.__block
      msg.__tag = inj.__tag || (inj.__block ? 'block:' + inj.__block : 'depth')
      return msg
    })
    messages.splice(idx, 0, ...batch)
  }
}

// ── budget ──────────────────────────────────────────────────────────────────

// ST counts roughly one token per 3.5 characters for this estimate.
function estimatedTokens(chars) {
  return Math.ceil(chars / 3.5)
}

function countChars(system, messages) {
  let n = typeof system === 'string' ? system.length : 0
  for (const m of messages) n += text(m.content).length
  return n
}

function trimToBudget(system, messages, maxTokens, dropped) {
  let chars = countChars(system, messages)
  let est = estimatedTokens(chars)
  if (!(maxTokens > 0) || est <= maxTokens) return { chars, estimatedTokens: est }

  // Drop the example dialogue first (oldest line first), then the oldest turns.
  const dropWhile = (pred) => {
    for (;;) {
      if (est <= maxTokens) return
      const idx = messages.findIndex(pred)
      if (idx === -1) return
      const [m] = messages.splice(idx, 1)
      chars -= text(m.content).length
      dropped.push({ kind: m.__tag === TAG_EXAMPLE ? EXAMPLE_BLOCK : HISTORY_BLOCK, role: m.role, content: m.content })
      est = estimatedTokens(chars)
    }
  }
  dropWhile((m) => m.__tag === TAG_EXAMPLE)
  dropWhile((m) => m.__tag === TAG_HISTORY)
  return { chars, estimatedTokens: est }
}

// ── assemble ────────────────────────────────────────────────────────────────

function emptyDiagnostics() {
  return {
    blocks: [],
    wi: { matched: [] },
    budget: { chars: 0, estimatedTokens: 0, dropped: [] },
    degraded: false,
    errors: 0,
  }
}

function assembleInner(opts, diagnostics) {
  const o = opts && typeof opts === 'object' ? opts : {}

  const preset = normalizePreset(o.preset === undefined || o.preset === null ? defaultPreset() : o.preset)
  const genType = typeof o.genType === 'string' && o.genType ? o.genType : 'normal'

  const active = pickCard(o.cards, o.activeCardId)
  const cardData = active.data
  const charName = text(cardData.name)
  const persona = personaInfo(o.persona)
  const userName = persona.name || 'User'

  const hist = historyMessages(o.history)
  const histText = historyText(o.history, charName, userName)

  // World-book activation (one pass for the whole generation). ST keeps
  // scan_depth / token_budget / recursive_scanning PER BOOK while the engine
  // takes globals, so derive the safe combination: scan the deepest history any
  // book asks for, never exceed the smallest declared budget, and allow two
  // recursion passes as soon as one book opts in.
  const wiBookOpts = (() => {
    let scanDepth = 0
    let budget = 0
    let recurse = false
    for (const w of asArray(o.worlds)) {
      const book = w && typeof w === 'object' && w.book && typeof w.book === 'object' ? w.book : null
      if (!book) continue
      const sd = Number(book.scan_depth ?? book.scanDepth)
      if (Number.isFinite(sd) && sd > scanDepth) scanDepth = sd
      const tb = Number(book.token_budget ?? book.tokenBudget)
      if (Number.isFinite(tb) && tb > 0 && (budget === 0 || tb < budget)) budget = tb
      if (book.recursive_scanning === true || book.recursiveScanning === true) recurse = true
    }
    return { scanDepth: scanDepth || undefined, tokenBudget: budget, maxRecursionSteps: recurse ? 2 : 0 }
  })()
  const wi = { before: [], after: [], atDepth: [], outlets: {}, matched: [] }
  try {
    const result = activateWorldInfo({
      sources: asArray(o.worlds),
      historyText: histText,
      scanDepth: wiBookOpts.scanDepth,
      tokenBudget: wiBookOpts.tokenBudget,
      maxRecursionSteps: wiBookOpts.maxRecursionSteps,
      strategy: typeof o.strategy === 'string' ? o.strategy : 'evenly',
      cardText: [text(cardData.description), text(cardData.personality), text(cardData.scenario)]
        .filter(nonEmpty)
        .join('\n'),
      genType,
      rng: typeof o.rng === 'function' ? o.rng : Math.random,
      vars: { char: charName, user: userName },
      characterName: charName,
      characterTags: asArray(cardData.tags).map(text),
    })
    if (result && typeof result === 'object') {
      wi.before = Array.isArray(result.before) ? result.before : []
      wi.after = Array.isArray(result.after) ? result.after : []
      wi.atDepth = Array.isArray(result.atDepth) ? result.atDepth : []
      wi.outlets = result.outlets && typeof result.outlets === 'object' ? result.outlets : {}
      wi.matched = Array.isArray(result.matched) ? result.matched : []
    }
  } catch {
    diagnostics.errors += 1
  }
  diagnostics.wi = { matched: wi.matched }

  // One macro context, shared so {{setvar}} persists across blocks.
  const ctx = defaultMacroCtx({
    char: charName,
    user: userName,
    persona: persona.description || persona.name,
    original: '',
    input: '',
    vars: o.vars && typeof o.vars === 'object' ? { ...o.vars } : {},
    outlets: wi.outlets,
  })

  // World-book content goes through the same macro pass as card fields: entries
  // are written with {{user}} / {{char}} / {{getvar::…}} like ST does.
  wi.before = wi.before.map((x) => renderMacros(text(x), ctx))
  wi.after = wi.after.map((x) => renderMacros(text(x), ctx))
  wi.atDepth = wi.atDepth.map((x) => Object.assign({}, x, { content: renderMacros(text(x && x.content), ctx) }))
  for (const key of Object.keys(wi.outlets)) wi.outlets[key] = renderMacros(text(wi.outlets[key]), ctx)

  const systemParts = []
  const messages = []
  const depthInjections = []
  const blockChars = new Map()
  let phiIndex = -1

  const blocks = blocksInOrder(preset, genType)

  for (const entry of blocks) {
    const id = entry.id
    const role = normalizeRole(entry.role)

    if (entry.position === 'depth') {
      const content = renderMacros(text(entry.block && entry.block.content), ctx)
      blockChars.set(id, content.length)
      depthInjections.push({ depth: num(entry.depth, 0), role, order: num(entry.order, 0), content, __block: id, __tag: 'block:' + id })
      continue
    }

    if (id === HISTORY_BLOCK) {
      let n = 0
      for (const m of hist) {
        messages.push({ role: m.role, content: m.content, __tag: TAG_HISTORY })
        n += m.content.length
      }
      blockChars.set(id, n)
      continue
    }

    if (id === EXAMPLE_BLOCK) {
      const parsed = parseExamples(text(cardData.mes_example), ctx)
      if (parsed === null) {
        // No markers: keep it as a plain system section appended to the tail.
        const content = renderMacros(text(cardData.mes_example), ctx)
        blockChars.set(id, content.length)
        if (nonEmpty(content)) systemParts.push(content)
      } else {
        let n = 0
        for (const m of parsed) {
          messages.push({ role: m.role, content: m.content, __block: EXAMPLE_BLOCK, __tag: TAG_EXAMPLE })
          n += m.content.length
        }
        blockChars.set(id, n)
      }
      continue
    }

    const content = renderBlockContent(id, entry.block, ctx, wi, cardData, persona.description)
    blockChars.set(id, content.length)
    if (!nonEmpty(content)) {
      if (id === 'postHistoryInstructions') phiIndex = systemParts.length
      continue
    }
    if (role === 'system') {
      if (id === 'postHistoryInstructions') phiIndex = systemParts.length
      systemParts.push(content)
    } else {
      messages.push({ role, content, __block: id, __tag: 'block:' + id })
    }
  }

  // The host chat hides the greeting; when we are asked to continue we re-add it
  // as an explicit scene section (and flag the assembly as degraded).
  let greeting = typeof o.greeting === 'string' ? o.greeting : ''
  // First turn without an explicit greeting: the character card's own opening
  // line (ST injects first_mes / a random alternate on chat start). The host
  // chat cannot show it, so it rides the system prompt and flags `degraded`.
  if (!nonEmpty(greeting) && hist.length === 0) {
    const pool = [text(cardData.first_mes)]
      .concat(asArray(cardData.alternate_greetings).map(text))
      .filter(nonEmpty)
    if (pool.length > 0) {
      const idx = Math.min(pool.length - 1, Math.floor((typeof o.rng === 'function' ? o.rng() : Math.random()) * pool.length))
      greeting = pool[idx] || pool[0]
    }
  }
  if (nonEmpty(greeting)) {
    diagnostics.degraded = true
    const scene = SCENE_TITLE + '\n' + greeting
    if (phiIndex >= 0) systemParts.splice(phiIndex, 0, scene)
    else systemParts.push(scene)
  }

  // The host's own system prompt (prompt pack template + other packs' policy
  // appendices). Off by default: a character card owns the prompt like ST.
  const keepHost = !!(preset && preset.params && preset.params.keepHostPrompt === true)
  if (keepHost && nonEmpty(o.hostSystem)) {
    const hostBlock = HOST_TITLE + '\n' + text(o.hostSystem)
    if (phiIndex >= 0) systemParts.splice(phiIndex, 0, hostBlock)
    else systemParts.push(hostBlock)
  }

  // Depth injections: preset depth blocks + world-book atDepth entries.
  for (const inj of wi.atDepth) {
    depthInjections.push({
      depth: num(inj && inj.depth, 0),
      role: normalizeRole(inj && inj.role),
      order: num(inj && inj.order, 0),
      content: text(inj && inj.content),
      __tag: 'depth',
    })
  }
  applyDepthInjections(messages, depthInjections)

  const system = systemParts.filter(nonEmpty).join('\n\n')

  diagnostics.blocks = preset.order.map((id) => {
    const block = preset.blocks[id]
    return {
      id,
      role: normalizeRole(block && block.role),
      enabled: !!block && block.enabled !== false,
      chars: blockChars.get(id) || 0,
    }
  })

  const maxTokens = num(preset.params && preset.params.maxTokens, 0)
  const budget = trimToBudget(system, messages, maxTokens, diagnostics.budget.dropped)
  diagnostics.budget.chars = budget.chars
  diagnostics.budget.estimatedTokens = budget.estimatedTokens

  // pi-ai consumes the message list directly: `estimateMessageTokens` iterates
  // assistant `content` as an array of blocks and `transformMessages` calls
  // `.flatMap` on it, so a STRING assistant message throws inside the provider
  // call (every bound turn used to die there). Emit the same shape pi's own
  // transcript uses: a text block array. `__block`/`__tag` never leave the pack.
  const blockContent = (m) =>
    m.role === 'user' || m.role === 'assistant'
      ? [{ type: 'text', text: typeof m.content === 'string' ? m.content : text(m.content) }]
      : m.content
  const publicMessages = messages.map((m) => {
    const out = { role: m.role, content: blockContent(m) }
    if (m.__tag === TAG_EXAMPLE) out.__block = EXAMPLE_BLOCK
    else if (typeof m.__tag === 'string' && m.__tag.startsWith('block:')) out.__block = m.__tag.slice('block:'.length)
    return out
  })

  return { system, messages: publicMessages, diagnostics }
}

/**
 * Assemble the prompt for one generation.
 * @param {object} opts see the module header
 * @returns {{system:string, messages:{role:string,content:string|{type:string,text:string}[],__block?:string}[], diagnostics:object}}
 */
export function assemble(opts) {
  const diagnostics = emptyDiagnostics()
  try {
    return assembleInner(opts, diagnostics)
  } catch {
    diagnostics.errors += 1
    return { system: '', messages: [], diagnostics }
  }
}

/**
 * Assemble just the system string.
 * @param {object} opts see the module header
 * @returns {string}
 */
export function assembleSystem(opts) {
  return assemble(opts).system
}

/**
 * Assemble just the message list.
 * @param {object} opts see the module header
 * @returns {{role:string,content:string|{type:string,text:string}[],__block?:string}[]}
 */
export function assembleMessages(opts) {
  return assemble(opts).messages
}
