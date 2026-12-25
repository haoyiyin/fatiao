#!/usr/bin/env node
/**
 * rtlPolish.selfcheck.mjs — mixed-direction message bidi guard.
 *
 * Why this gate exists: in Arabic (dir="rtl") a message paragraph that contains
 * an embedded Latin/English sentence has its trailing punctuation pulled to the
 * far left by the paragraph's inherited RTL base direction. Applying
 * `unicode-bidi: plaintext` to message blocks (same contract as
 * `.ft-session-title`) lets the browser pick each paragraph's base direction
 * from its first strong character: English sentences keep their final period on
 * the right, while pure Arabic paragraphs stay right-aligned RTL.
 *
 * Run (repo root):
 *   NODE_OPTIONS=--max-old-space-size=1024 ./node_modules/.bin/tsx \
 *     apps/desktop/src/renderer/src/rtlPolish.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CSS = readFileSync(join(HERE, 'App.css'), 'utf8')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${name}: ${err?.message ?? err}`)
  }
}

/** Top-level CSS leaf rules; at-rules are containers and skipped. */
function cssRules(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  let i = 0
  while (i < clean.length) {
    const open = clean.indexOf('{', i)
    if (open < 0) break
    const selector = clean.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth++
      else if (clean[j] === '}') depth--
      j++
    }
    if (!selector.startsWith('@')) {
      out.push({
        selectors: selector.split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean),
        body: clean.slice(open + 1, j - 1),
      })
    }
    i = j
  }
  return out
}

const normDecl = (body, prop) =>
  [...body.matchAll(new RegExp(`(?:^|[;\\s])${prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`, 'g'))].map((m) =>
    m[1].trim(),
  )

function hasDecl(rules, selector, prop, valueRe) {
  return rules
    .filter((r) => r.selectors.includes(selector))
    .some((r) => normDecl(r.body, prop).some((v) => valueRe.test(v)))
}

const MESSAGE_BIDI_SELECTORS = [
  '.ft-bubble .ft-md p',
  '.ft-assistant-response .ft-md p',
  '.ft-bubble .ft-md li',
  '.ft-assistant-response .ft-md li',
  '.ft-bubble .ft-md-plain',
  '.ft-assistant-response .ft-md-plain',
]

function bidiFailures(cssText) {
  const rules = cssRules(cssText)
  const failures = []
  const need = (cond, msg) => {
    if (!cond) failures.push(msg)
  }
  const needDecl = (selector, prop, valueRe, why) =>
    need(hasDecl(rules, selector, prop, valueRe), why ?? `${selector} lost ${prop} ${valueRe}`)

  for (const sel of MESSAGE_BIDI_SELECTORS) {
    needDecl(sel, 'unicode-bidi', /^plaintext$/, `${sel} must set unicode-bidi: plaintext for mixed-direction paragraphs`)
  }
  needDecl('.ft-session-title', 'unicode-bidi', /^plaintext$/, '.ft-session-title must keep its mixed-direction fix')
  needDecl("[dir='rtl'] .ft-chat", 'direction', /^rtl$/, 'RTL chat stream must stay rtl for pure Arabic paragraphs')
  return failures
}

function mutateRemovePlaintextFrom(selectorPattern) {
  return (source) =>
    source.replace(new RegExp(`(${selectorPattern}\\s*\\{[^}]*?)unicode-bidi:\\s*plaintext;\\s*`), '$1')
}

check('message paragraphs/lists/plain text set unicode-bidi: plaintext', () => {
  assert.deepEqual(bidiFailures(CSS), [])
})

const negativeControls = [
  ['paragraph rule loses unicode-bidi: plaintext', '\\.ft-bubble \\.ft-md p,\\s*\\.ft-assistant-response \\.ft-md p'],
  ['list item rule loses unicode-bidi: plaintext', '\\.ft-bubble \\.ft-md li,\\s*\\.ft-assistant-response \\.ft-md li'],
  ['plain text rule loses unicode-bidi: plaintext', '\\.ft-bubble \\.ft-md-plain,\\s*\\.ft-assistant-response \\.ft-md-plain'],
]

for (const [label, pattern] of negativeControls) {
  check(`NEG ${label}`, () => {
    const broken = mutateRemovePlaintextFrom(pattern)(CSS)
    assert.notStrictEqual(broken, CSS, 'negative control did not mutate App.css')
    assert.ok(bidiFailures(broken).length > 0, 'broken CSS was still accepted')
  })
}

console.log(`\nrtlPolish.selfcheck.mjs: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
