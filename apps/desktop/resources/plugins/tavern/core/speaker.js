// Tavern core — group-chat speaker selection.
//
// Pure ESM, node builtins only, no top-level await, no dependencies.
//
// pickSpeaker() decides which group member speaks next, given who is present,
// who has already spoken since the last user turn, and the user's message. It
// never throws: bad input yields `null` (nobody speaks) rather than an error.
//
// members = [{ id, name, talkativeness: 0..100, muted: boolean }, ...]
//
// orderMode:
//   'manual'  never auto-picks -> null (the user drives selection)
//   'list'    the next non-muted member who has not spoken since the user turn
//             (falling back to the first non-muted member when a full round has
//             been spoken, i.e. a new round begins)
//   'pooled'  a uniform random non-muted member among those who have not spoken
//             since the user turn (falls back to any non-muted member once
//             everyone has spoken)
//   'natural' names whole-word-matched in the user message answer first and are
//             addressed directly with that order (a mention obligates a reply
//             regardless of talkativeness); mentions of the current speaker,
//             lastSpeakerId, are ignored unless allowSelfResponses is on. With
//             no mention, each non-muted member "volunteers" with probability
//             talkativeness/100. If nobody volunteers we fall back to a
//             uniformly random non-muted member, so a group of all-zero
//             talkativeness still produces a speaker.
//
// `rng` is injectable for deterministic tests; it defaults to Math.random.

const clamp = (n, lo, hi) => (n < lo ? lo : n > hi ? hi : n)

function num(v, d) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return d
}

function text(v) {
  return v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v)
}

function normalizeMembers(members) {
  const list = Array.isArray(members) ? members : []
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const id = raw.id !== undefined && raw.id !== null ? text(raw.id) : raw.name !== undefined ? text(raw.name) : null
    if (id === null) continue
    const name = text(raw.name)
    out.push({
      id,
      name,
      talkativeness: clamp(num(raw.talkativeness, 50), 0, 100),
      muted: raw.muted === true,
    })
  }
  return out
}

// `spokenSinceUser` may be ids or names, in an array, Set or single value.
function spokenSet(spokenSinceUser) {
  const out = new Set()
  if (spokenSinceUser === undefined || spokenSinceUser === null) return out
  const add = (v) => {
    if (v === undefined || v === null) return
    if (typeof v === 'object') {
      if (v.id !== undefined) out.add(text(v.id))
      if (v.name !== undefined) out.add(text(v.name))
      return
    }
    out.add(text(v))
  }
  if (spokenSinceUser instanceof Set) for (const v of spokenSinceUser) add(v)
  else if (Array.isArray(spokenSinceUser)) for (const v of spokenSinceUser) add(v)
  else add(spokenSinceUser)
  return out
}

// Whole-word match that also works for CJK names: a "word" boundary is any
// character outside [A-Za-z0-9_], so a CJK run counts as its own token.
function containsWholeWord(haystack, needle) {
  const h = text(haystack)
  const n = text(needle).trim()
  if (n === '' || h === '') return false
  const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp('(^|[^A-Za-z0-9_])' + escaped + '([^A-Za-z0-9_]|$)', 'i')
  return re.test(h)
}

function pickRandom(list, rng) {
  if (list.length === 0) return null
  const r = rng()
  const idx = clamp(Math.floor(r * list.length), 0, list.length - 1)
  return list[idx]
}

/**
 * Pick the next group member to speak.
 *
 * @param {object} opts
 * @param {{id:string,name?:string,talkativeness?:number,muted?:boolean}[]} opts.members
 * @param {object[]} [opts.history]
 * @param {'manual'|'list'|'pooled'|'natural'} [opts.orderMode]
 * @param {string} [opts.userMessage]
 * @param {string} [opts.lastSpeakerId] the member who just spoke
 * @param {string[]|Set} [opts.spokenSinceUser] who has spoken since the user turn
 * @param {boolean} [opts.allowSelfResponses] let a member answer their own name
 * @param {() => number} [opts.rng]
 * @returns {{id:string,name:string,talkativeness:number,muted:boolean}|null}
 */
export function pickSpeaker(opts) {
  try {
    const o = opts && typeof opts === 'object' ? opts : {}
    const mode = typeof o.orderMode === 'string' ? o.orderMode : 'manual'
    const rng = typeof o.rng === 'function' ? o.rng : Math.random

    const members = normalizeMembers(o.members)
    if (members.length === 0) return null

    const active = members.filter((m) => !m.muted)
    if (active.length === 0) return null

    if (mode === 'manual') return null

    const spoken = spokenSet(o.spokenSinceUser)
    const unspoken = active.filter((m) => !spoken.has(m.id) && !spoken.has(m.name))

    if (mode === 'list') {
      const queue = unspoken.length > 0 ? unspoken : active
      return queue[0]
    }

    if (mode === 'pooled') {
      const queue = unspoken.length > 0 ? unspoken : active
      return pickRandom(queue, rng)
    }

    // 'natural' (and any unknown mode) — mention-aware open floor.
    const lastSpeakerId = o.lastSpeakerId === undefined || o.lastSpeakerId === null ? null : text(o.lastSpeakerId)
    const allowSelf = o.allowSelfResponses === true
    const userMessage = text(o.userMessage)

    const mentioned = []
    for (const m of active) {
      const selfMention = lastSpeakerId !== null && m.id === lastSpeakerId
      if (containsWholeWord(userMessage, m.name) && (!selfMention || allowSelf)) mentioned.push(m)
    }

    // Being named obligates a reply, no matter how shy the member is.
    if (mentioned.length > 0) return mentioned[0]

    // Otherwise each non-muted member volunteers with probability
    // talkativeness/100, in member order.
    for (const m of active) {
      const threshold = clamp(m.talkativeness, 0, 100)
      if (threshold >= 100) return m
      if (threshold <= 0) continue
      if (rng() * 100 < threshold) return m
    }

    // Nobody volunteered: uniform random non-muted member.
    return pickRandom(active, rng)
  } catch {
    return null
  }
}
