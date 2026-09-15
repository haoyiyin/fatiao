#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/pdf/wrapFontGate.selfcheck.mjs
//
// The wrapper's CJK font stack must never override a document that declares its own typography: it
// silently won the cascade (equal specificity, later position), so a deck printed in Segoe UI/YaHei
// even with its webfonts inlined - which is what "fonts lost on export" actually was.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { wrapHtmlDocument } = await jiti.import('./wrapHtml.ts')

let n = 0
function ok(c, l) { assert.ok(c, l); n++; console.log('PASS', l) }

const deck = '<!DOCTYPE html><html><head><style>:root{--font-sans:"Inter","Noto Sans SC",sans-serif}body{margin:0;font-family:var(--font-sans)}</style></head><body><section class="slide">x</section></body></html>'
const wrappedDeck = wrapHtmlDocument(deck, {})
ok(!/body\s*\{[^}]*font-family\s*:\s*-apple-system/.test(wrappedDeck), 'a document that declares fonts does not get the wrapper font stack')
ok(!/data-fatiao-wrap="cjk"/.test(wrappedDeck), 'no CJK style tag for such a document')

const plain = '<!DOCTYPE html><html><head><title>t</title></head><body><p>hello</p></body></html>'
const wrappedPlain = wrapHtmlDocument(plain, {})
ok(/data-fatiao-wrap="cjk"/.test(wrappedPlain), 'a font-less document still gets the CJK stack')
ok(/Noto Sans SC/.test(wrappedPlain) && /Segoe UI Emoji/.test(wrappedPlain), 'the injected stack still carries CJK + emoji fallbacks')
ok(/data-fatiao-wrap="cjk"/.test(wrapHtmlDocument('<html><head><style>body{font-family:Roboto,sans-serif}</style></head><body><p>latin 中文</p></body></html>', {})), 'a Latin-only stack still gets the CJK safety net')
ok((wrapHtmlDocument(wrappedPlain, {}).match(/data-fatiao-wrap="cjk"/g) || []).length === 1, 're-wrapping does not duplicate the style')

console.log(`\nALL PASS (${n} assertions)`)
