// deckCss.ts — pure headless CSS var/resolver for fatiao-slides flow layout
// ponytail: no flexbox engine, no shadow parsing, no per-line text wrapping metrics. Ceiling: full CSS cascade.
// ponytail: depth cap 10 on var() recursion; skip combinators/pseudo. Upgrade when full selector engine needed.

export interface CssRule {
  selector: string
  declarations: Record<string, string>
  specificity: number
  order: number
}

export interface DeckStyles {
  vars: Record<string, string>
  rules: CssRule[]
}

function parseDecls(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of body.split(';')) {
    const idx = part.indexOf(':')
    if (idx < 0) continue
    const prop = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (prop) out[prop] = val
  }
  return out
}

function stripAtBlocks(css: string, keywords: string[]): string {
  let out = ''
  let i = 0
  while (i < css.length) {
    let matched = false
    let kwLen = 0
    const lower = css.slice(i).toLowerCase()
    for (const kw of keywords) {
      if (lower.startsWith(kw.toLowerCase())) {
        matched = true
        kwLen = kw.length
        break
      }
    }
    // also catch @-webkit-keyframes etc containing 'keyframes'
    if (!matched && css[i] === '@') {
      const peek = css.slice(i, i + 40).toLowerCase()
      if (peek.includes('keyframes')) {
        matched = true
        kwLen = peek.indexOf('keyframes') + 10
      }
    }
    if (matched) {
      const brace = css.indexOf('{', i)
      if (brace === -1) break
      let depth = 0
      let j = brace
      for (; j < css.length; j++) {
        if (css[j] === '{') depth++
        else if (css[j] === '}') {
          depth--
          if (depth === 0) break
        }
      }
      i = j + 1
    } else {
      out += css[i]
      i++
    }
  }
  return out
}

export function resolveVars(value: string, vars: Record<string, string>): string {
  if (!value || !value.includes('var(')) return value
  let out = value
  const MAX = 10
  for (let d = 0; d < MAX; d++) {
    if (!out.includes('var(')) break
    let changed = false
    out = out.replace(/var\s*\(\s*--([A-Za-z0-9_-]+)\s*(?:,\s*([^)]*))?\)/g, (_m, name: string, fallback: string | undefined) => {
      const key = '--' + name
      if (key in vars && vars[key] !== undefined && vars[key] !== '') {
        changed = true
        return vars[key]
      }
      if (fallback !== undefined) {
        changed = true
        return fallback.trim()
      }
      changed = true
      return ''
    })
    if (!changed) break
  }
  return out
}

function selectorMatches(el: Element, selector: string): boolean {
  const sel = selector.trim()
  if (sel === '*') return true
  if (!sel) return false
  if (/[\s>+~]/.test(sel)) return false
  if (sel.includes(':')) return false
  let tag: string | null = null
  let id: string | null = null
  const classes: string[] = []
  const attrs: Array<{ name: string; value: string | null }> = []
  let rest = sel
  const tagM = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest)
  if (tagM) {
    tag = tagM[1].toLowerCase()
    rest = rest.slice(tagM[0].length)
  } else if (rest.startsWith('*')) {
    rest = rest.slice(1)
  }
  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const m = /^\.([A-Za-z0-9_-]+)/.exec(rest)
      if (!m) return false
      classes.push(m[1])
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('#')) {
      const m = /^#([A-Za-z0-9_-]+)/.exec(rest)
      if (!m) return false
      id = m[1]
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('[')) {
      const end = rest.indexOf(']')
      if (end === -1) return false
      const inside = rest.slice(1, end).trim()
      const eq = inside.indexOf('=')
      if (eq === -1) attrs.push({ name: inside, value: null })
      else {
        const name = inside.slice(0, eq).trim()
        let val = inside.slice(eq + 1).trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
        attrs.push({ name, value: val })
      }
      rest = rest.slice(end + 1)
    } else return false
  }
  if (tag && el.tagName.toLowerCase() !== tag) return false
  if (id && el.id !== id) return false
  for (const c of classes) {
    const cl = el.getAttribute('class') ?? ''
    const list = cl.split(/\s+/).filter(Boolean)
    if (!list.includes(c)) return false
  }
  for (const a of attrs) {
    if (a.value === null) {
      if (!el.hasAttribute(a.name)) return false
    } else if (el.getAttribute(a.name) !== a.value) return false
  }
  return true
}

export function parseDeckStyles(html: string): DeckStyles {
  const varsRaw: Record<string, string> = {}
  const rules: CssRule[] = []
  let order = 0
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parseHTML } = require('linkedom')
    const wrapped = /<html[\s>]|<style[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`
    const { document } = parseHTML(wrapped)
    const styleEls = Array.from(document.querySelectorAll('style')) as unknown as Element[]
    for (const el of styleEls) {
      let css = (el.textContent ?? '') as string
      css = css.replace(/\/\*[\s\S]*?\*\//g, '')
      css = stripAtBlocks(css, ['@media', '@keyframes'])
      // Statement at-rules carry no block. Leave them in and the brace scan glues
      // '@import url(...);' onto the NEXT selector, so ':root' fell into the
      // startsWith('@') skip and the entire theme variable table was lost
      // (measured: 49 rules, 0 vars, deck exported white with default text colours).
      // Quote-aware: the Google Fonts URL itself contains ';' (wght@300;400;500),
      // so a plain [^;]* stops inside the URL and the leftover tail eats ':root'.
      css = css.replace(/@(?:import|charset|namespace|use|layer)\s+(?:[^;"'{}()]|\([^)]*\)|"[^"]*"|'[^']*')*;/gi, '')
      const re = /([^{}]+)\{([^{}]*)\}/g
      let m: RegExpExecArray | null
      while ((m = re.exec(css))) {
        let selectorPart = m[1].trim()
        // Second layer of the same guard: if a statement at-rule still precedes the
        // selector (e.g. a form the strip above does not know), keep only the part
        // after its final ';' instead of discarding the whole block.
        if (selectorPart.startsWith('@')) {
          const semi = selectorPart.lastIndexOf(';')
          selectorPart = semi === -1 ? '' : selectorPart.slice(semi + 1).trim()
        }
        const body = m[2].trim()
        if (!selectorPart || !body) continue
        if (selectorPart.trim().startsWith('@')) continue
        const decls = parseDecls(body)
        const selectors = selectorPart.split(',')
        for (let raw of selectors) {
          const sel = raw.trim()
          if (!sel) continue
          if (sel === ':root') {
            for (const [k, v] of Object.entries(decls)) if (k.startsWith('--')) varsRaw[k] = v
            continue
          }
          if (sel.includes(':')) continue
          if (/[\s>+~]/.test(sel)) continue
          let idCount = (sel.match(/#/g) || []).length
          let classCount = (sel.match(/\./g) || []).length + (sel.match(/\[/g) || []).length
          let tagCount = 0
          if (/^([a-zA-Z][a-zA-Z0-9-]*)/.test(sel)) tagCount = 1
          const specificity = idCount * 100 + classCount * 10 + tagCount
          const copy: Record<string, string> = {}
          for (const [k, v] of Object.entries(decls)) copy[k] = v
          rules.push({ selector: sel, declarations: copy, specificity, order: order++ })
        }
      }
    }
  } catch {}
  const vars: Record<string, string> = {}
  for (const [k, v] of Object.entries(varsRaw)) vars[k] = resolveVars(v, varsRaw)
  return { vars, rules }
}

export function styleFor(el: Element, ctx: DeckStyles): Record<string, string> {
  const out: Record<string, string> = {}
  const matched = ctx.rules.filter(r => selectorMatches(el as unknown as Element, r.selector))
  matched.sort((a, b) => (a.specificity !== b.specificity ? a.specificity - b.specificity : a.order - b.order))
  for (const r of matched) {
    for (const [k, v] of Object.entries(r.declarations)) out[k] = resolveVars(v, ctx.vars)
  }
  const inline = (el as unknown as Element).getAttribute('style')
  if (inline) {
    const decls = parseDecls(inline)
    for (const [k, v] of Object.entries(decls)) out[k.toLowerCase()] = resolveVars(v, ctx.vars)
  }
  return out
}
