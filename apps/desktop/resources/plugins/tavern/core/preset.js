// Tavern core — preset (prompt-block table) model.
//
// Pure ESM, node builtins only, no top-level await.
//
// Preset shape (frozen contract):
//   {
//     name: string,
//     params: { temperature, maxTokens, topP, topK, minP,
//               presencePenalty, frequencyPenalty, repetitionPenalty, stop:string[] },
//     blocks: Record<string, Block>,
//     order: string[],                       // block id sequence (incl. custom/additional)
//     additional: Block[],                   // custom blocks (mirrors order-derived extras)
//     wrapInQuotes?: boolean, squashSystem?: boolean,
//   }
// Block = { id, name, enabled, role, content, position:'relative'|'depth',
//           depth, order, triggers:string[] }
//
// `order` (the array) is the canonical prompt sequence. The per-block numeric
// `order` field is only meaningful for `position:'depth'` blocks (insertion
// ordering among depth injections); `blocksInOrder` returns depth entries
// sorted by it (see below).

export const DEFAULT_BLOCK_ORDER = [
  'main',
  'worldInfoBefore',
  'charDescription',
  'charPersonality',
  'scenario',
  'personaDescription',
  'enhanceDefinitions',
  'worldInfoAfter',
  'chatExamples',
  'chatHistory',
  'postHistoryInstructions',
]

// ST-flavoured defaults. `content` of the derived blocks is filled at render
// time by the pipeline (card fields / history), so it stays empty here.
const DEFAULT_BLOCK_META = {
  main: {
    name: 'Main Prompt',
    role: 'system',
    enabled: true,
    content: "Write {{char}}'s next reply in a fictional chat between {{char}} and {{user}}.",
  },
  worldInfoBefore: { name: 'World Info (before)', role: 'system', enabled: true, content: '' },
  charDescription: { name: 'Char Description', role: 'system', enabled: true, content: '' },
  charPersonality: { name: 'Char Personality', role: 'system', enabled: true, content: '' },
  scenario: { name: 'Scenario', role: 'system', enabled: true, content: '' },
  personaDescription: { name: 'Persona Description', role: 'system', enabled: true, content: '' },
  // ST ships "Enhance Definitions" unchecked by default.
  enhanceDefinitions: { name: 'Enhance Definitions', role: 'system', enabled: false, content: '' },
  worldInfoAfter: { name: 'World Info (after)', role: 'system', enabled: true, content: '' },
  // Placeholders: pipeline substitutes examples / history here.
  chatExamples: { name: 'Chat Examples', role: 'system', enabled: true, content: '' },
  chatHistory: { name: 'Chat History', role: 'system', enabled: true, content: '' },
  postHistoryInstructions: { name: 'Post-History Instructions', role: 'system', enabled: true, content: '' },
}

const ROLES = new Set(['system', 'user', 'assistant'])

export function defaultParams() {
  return {
    temperature: 1,
    maxTokens: 0,
    topP: 1,
    topK: 0,
    minP: 0,
    presencePenalty: 0,
    frequencyPenalty: 0,
    repetitionPenalty: 0,
    stop: [],
  }
}

function makeBlock(id, meta, order) {
  const m = meta || {}
  return {
    id,
    name: typeof m.name === 'string' ? m.name : id,
    enabled: m.enabled !== false,
    role: ROLES.has(m.role) ? m.role : 'system',
    content: typeof m.content === 'string' ? m.content : '',
    position: m.position === 'depth' ? 'depth' : 'relative',
    depth: num(m.depth, 4),
    order: num(m.order, order),
    triggers: strArr(m.triggers, []),
  }
}

function num(v, d) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return d
}

function bool(v, d) {
  if (typeof v === 'boolean') return v
  if (v === undefined || v === null) return d
  return !!v
}

function str(v, d) {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return d
  return String(v)
}

function strArr(v, d) {
  if (Array.isArray(v)) return v.filter((x) => x !== undefined && x !== null).map((x) => (typeof x === 'string' ? x : String(x)))
  if (typeof v === 'string' && v.length > 0) return [v]
  return d
}

function stopArr(v, d) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string')
  return d
}

export function defaultPreset() {
  const blocks = {}
  DEFAULT_BLOCK_ORDER.forEach((id, i) => {
    blocks[id] = makeBlock(id, DEFAULT_BLOCK_META[id], (i + 1) * 10)
  })
  return {
    name: 'Default',
    params: defaultParams(),
    blocks,
    order: [...DEFAULT_BLOCK_ORDER],
    additional: [],
    wrapInQuotes: false,
    squashSystem: false,
  }
}

function normalizeParams(raw) {
  const d = defaultParams()
  const r = raw && typeof raw === 'object' ? raw : {}
  const out = { ...r } // preserve unknown param keys verbatim
  out.temperature = num(r.temperature, d.temperature)
  out.maxTokens = num(r.maxTokens, d.maxTokens)
  out.topP = num(r.topP, d.topP)
  out.topK = num(r.topK, d.topK)
  out.minP = num(r.minP, d.minP)
  out.presencePenalty = num(r.presencePenalty, d.presencePenalty)
  out.frequencyPenalty = num(r.frequencyPenalty, d.frequencyPenalty)
  out.repetitionPenalty = num(r.repetitionPenalty, d.repetitionPenalty)
  out.stop = stopArr(r.stop, d.stop)
  return out
}

function normalizeBlock(id, raw, base) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const b = base && typeof base === 'object' ? base : {}
  const role = ROLES.has(r.role) ? r.role : ROLES.has(b.role) ? b.role : 'system'
  let position
  if (r.position === 'depth' || r.position === 'relative') position = r.position
  else position = b.position === 'depth' ? 'depth' : 'relative'
  return {
    ...b,
    ...r, // unknown fields on both sides are preserved (raw wins)
    id,
    name: str(r.name, str(b.name, id)),
    enabled: bool(r.enabled, b.enabled !== false),
    role,
    content: str(r.content, str(b.content, '')),
    position,
    depth: num(r.depth, num(b.depth, 4)),
    order: num(r.order, num(b.order, 0)),
    triggers: strArr(r.triggers, strArr(b.triggers, [])),
  }
}

function blocksInput(input) {
  const out = {}
  if (Array.isArray(input)) {
    for (const b of input) {
      if (b && typeof b === 'object' && typeof b.id === 'string' && b.id) out[b.id] = b
    }
    return out
  }
  if (input && typeof input === 'object') return input
  return out
}

export function normalizePreset(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const blocks = {}
  DEFAULT_BLOCK_ORDER.forEach((id, i) => {
    blocks[id] = makeBlock(id, DEFAULT_BLOCK_META[id], (i + 1) * 10)
  })

  const rawBlocks = blocksInput(r.blocks)
  for (const [id, b] of Object.entries(rawBlocks)) {
    if (!id) continue
    blocks[id] = normalizeBlock(id, b, blocks[id])
  }

  const rawAdditional = Array.isArray(r.additional) ? r.additional : []
  for (const b of rawAdditional) {
    if (!b || typeof b !== 'object') continue
    const id = typeof b.id === 'string' && b.id ? b.id : null
    if (!id) continue
    blocks[id] = normalizeBlock(id, b, blocks[id])
  }

  const order = []
  const seen = new Set()
  const push = (id) => {
    if (typeof id !== 'string' || !id || seen.has(id) || !blocks[id]) return
    seen.add(id)
    order.push(id)
  }
  if (Array.isArray(r.order)) r.order.forEach(push)
  // Append any block that was not referenced by the input order (defaults in
  // canonical order, then custom blocks in insertion order).
  for (const id of Object.keys(blocks)) push(id)

  const additional = order.filter((id) => !DEFAULT_BLOCK_ORDER.includes(id)).map((id) => blocks[id])

  return {
    name: typeof r.name === 'string' ? r.name : 'Default',
    params: normalizeParams(r.params),
    blocks,
    order,
    additional,
    wrapInQuotes: bool(r.wrapInQuotes, false),
    squashSystem: bool(r.squashSystem, false),
  }
}

function lookupBlock(preset, id) {
  const fromBlocks = preset.blocks && preset.blocks[id]
  if (fromBlocks) return fromBlocks
  if (Array.isArray(preset.additional)) {
    const hit = preset.additional.find((b) => b && b.id === id)
    if (hit) return hit
  }
  return null
}

// Expand the preset into the active block list for a generation type.
//   - sequence follows `preset.order`
//   - `enabled:false` blocks are dropped
//   - blocks with a non-empty `triggers` list are kept only when `genType` is
//     one of the triggers (empty triggers = always active)
//   - `position:'depth'` entries are returned sorted by their numeric `order`
//     (ascending), occupying the depth slots of `preset.order`; relative
//     entries keep their `preset.order` sequence untouched.
export function blocksInOrder(preset, genType) {
  const p = preset && typeof preset === 'object' ? preset : defaultPreset()
  const order = Array.isArray(p.order) && p.order.length ? p.order : Object.keys(p.blocks || {})
  const slots = []
  for (const id of order) {
    const block = lookupBlock(p, id)
    if (!block) continue
    if (block.enabled === false) continue
    const triggers = Array.isArray(block.triggers) ? block.triggers : []
    if (triggers.length > 0 && !(genType != null && triggers.includes(genType))) continue
    slots.push({
      id,
      block,
      role: ROLES.has(block.role) ? block.role : 'system',
      position: block.position === 'depth' ? 'depth' : 'relative',
      depth: num(block.depth, 0),
      order: num(block.order, 0),
      triggers,
    })
  }
  const depthSorted = slots.filter((e) => e.position === 'depth').sort((a, b) => a.order - b.order)
  let di = 0
  return slots.map((e) => (e.position === 'depth' ? depthSorted[di++] : e))
}
