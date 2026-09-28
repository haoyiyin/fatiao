// Tavern core — macro expansion.
//
// Pure ESM, node builtins only, no top-level await.
//
// Supported macros:
//   {{char}} {{user}} {{persona}} {{original}} {{input}}
//   {{time}} (24h HH:MM) {{date}} (YYYY-MM-DD) {{weekday}} (English full name)
//   {{isotime}} (24h HH:MM:SS, ST-compatible local time)
//   {{newline}} -> '\n'
//   {{trim}} removes the newlines immediately adjacent to the token (spaces kept)
//   {{getvar::name}} (missing -> '') {{setvar::name::value}} (renders '')
//   {{outlet::Name}} (missing -> '')
// Unknown/misspelled macros are preserved verbatim (never blanked).

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const pad2 = (n) => String(n).padStart(2, '0')

const asText = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v))

export function defaultMacroCtx(partial) {
  const p = partial && typeof partial === 'object' ? partial : {}
  let persona = p.persona
  // Tolerate a `{name,description}` persona object (pipeline may pass one).
  if (persona && typeof persona === 'object') {
    persona = persona.description !== undefined ? persona.description : persona.name
  }
  let now = p.now instanceof Date ? p.now : p.now !== undefined && p.now !== null ? new Date(p.now) : new Date()
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) now = new Date()
  return {
    char: asText(p.char),
    user: asText(p.user),
    persona: asText(persona),
    original: asText(p.original),
    input: asText(p.input),
    vars: p.vars && typeof p.vars === 'object' ? { ...p.vars } : {},
    outlets: p.outlets && typeof p.outlets === 'object' ? { ...p.outlets } : {},
    now,
  }
}

function resolveNow(now) {
  let n = now instanceof Date ? now : now !== undefined && now !== null ? new Date(now) : new Date()
  if (!(n instanceof Date) || Number.isNaN(n.getTime())) n = new Date()
  return n
}

export function renderMacros(text, ctx) {
  const source = text === undefined || text === null ? '' : String(text)
  if (source === '') return source

  // Note: unlike defaultMacroCtx (which copies), renderMacros uses the passed
  // context's own `vars`/`outlets` objects so that `{{setvar}}` persists for
  // later blocks / calls that share the same ctx (ST semantics).
  const c = ctx && typeof ctx === 'object' ? ctx : {}
  const now = resolveNow(c.now)
  const char = asText(c.char)
  const user = asText(c.user)
  let personaVal = c.persona
  if (personaVal && typeof personaVal === 'object') {
    personaVal = personaVal.description !== undefined ? personaVal.description : personaVal.name
  }
  const original = asText(c.original)
  const input = asText(c.input)
  const vars = c.vars && typeof c.vars === 'object' ? c.vars : {}
  const outlets = c.outlets && typeof c.outlets === 'object' ? c.outlets : {}

  // `{{trim}}` only eats adjacent newlines; spaces around it survive.
  let out = source.replace(/\n*\{\{trim\}\}\n*/g, '')

  out = out.replace(/\{\{([^{}]*)\}\}/g, (whole, inner) => {
    const token = inner.trim()
    switch (token) {
      case 'char':
        return char
      case 'user':
        return user
      case 'persona':
        return asText(personaVal)
      case 'original':
        return original
      case 'input':
        return input
      case 'time':
        return `${pad2(now.getHours())}:${pad2(now.getMinutes())}`
      case 'date':
        return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
      case 'weekday':
        return WEEKDAYS[now.getDay()]
      case 'isotime':
        return `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`
      case 'newline':
        return '\n'
      case 'trim':
        return '' // already handled by the pre-pass; safe fallback
      default:
        break
    }
    if (token.startsWith('getvar::')) {
      const name = token.slice('getvar::'.length).trim()
      return asText(vars[name])
    }
    if (token.startsWith('setvar::')) {
      const rest = token.slice('setvar::'.length)
      const idx = rest.indexOf('::')
      const name = (idx === -1 ? rest : rest.slice(0, idx)).trim()
      const value = idx === -1 ? '' : rest.slice(idx + 2)
      if (name) vars[name] = value
      return ''
    }
    if (token.startsWith('outlet::')) {
      const name = token.slice('outlet::'.length).trim()
      return asText(outlets[name])
    }
    return whole // unknown macro: keep verbatim
  })

  return out
}
