#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/deckFonts.selfcheck.mjs
// Pure parts only: fetching webfonts needs the network, so the parsers/filters are what we pin here.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const df = await jiti.import('./deckFonts.ts')

let n = 0
function ok(c, l) { assert.ok(c, l); n++; console.log('PASS', l) }

// 1. remote stylesheet discovery: both @import spellings, google only
{
  const html = [
    '<html><head><style>',
    '@import url(https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap);',
    '@import "https://fonts.googleapis.com/css?family=Playfair+Display:700";',
    "@import url('https://example.com/local.css');",
    '</style></head><body></body></html>',
  ].join('\n')
  const urls = df.deckWebfontUrls(html)
  ok(urls.length === 3, 'finds every https @import (both spellings)')
  ok(urls.every((u) => u.startsWith('https://')), 'only https stylesheets are fetched')
}

// 2. unicode-range filter: a CJK subset must be dropped when the deck never uses those code points
{
  const css = [
    "@font-face{font-family:'Noto Sans SC';font-style:normal;font-weight:400;src:url(https://f.gstatic.com/cjk.woff2) format('woff2');unicode-range:U+4E00-9FFF}",
    "@font-face{font-family:'Inter';font-style:normal;font-weight:400;src:url(https://f.gstatic.com/lat.woff2) format('woff2')}",
  ].join('\n')
  const latinDeck = df.deckUsedCodePoints('<div>Hello world</div>')
  const cjkDeck = df.deckUsedCodePoints('<div>\u4f60\u597d</div>')
  const latinFaces = df.parseFontFaces(css, latinDeck)
  ok(latinFaces.length === 1 && latinFaces[0].family === 'Inter', 'latin-only deck skips the CJK subset')
  const cjkFaces = df.parseFontFaces(css, cjkDeck)
  ok(cjkFaces.length === 2, 'CJK deck keeps the matching subset')
  // no unicode-range at all (plain latin css) is always kept
  const noRange = "@font-face{font-family:'X';src:url(https://f.gstatic.com/x.woff2)}"
  ok(df.parseFontFaces(noRange, latinDeck).length === 1, 'faces without unicode-range are kept')
  ok(df.deckUsedCodePoints('<p>&#x4f60;&#22909;</p>').has(0x4f60), 'entity decoded code points count')
}

// 3. inlining: remote imports replaced, data: urls present, idempotent-ish shape
{
  const assets = { css: "@font-face{font-family:'Inter';src:url(data:font/woff2;base64,AAAA) format('woff2')}", faces: [{ family: 'Inter', style: 'normal', weight: '400', src: 'data:font/woff2;base64,AAAA', bytes: Buffer.alloc(1024), woff2: true }] }
  const html = '<html><head>@import url(https://fonts.googleapis.com/css2?family=Inter&display=swap);</head><body><section class="slide">x</section></body></html>'
  const out = df.inlineWebfonts(html, assets)
  ok(!/googleapis/.test(out), 'inlineWebfonts removes the remote import')
  ok(out.includes('data-fatiao-webfonts') && out.includes('data:font/woff2;base64,AAAA'), 'inlineWebfonts injects the faces')
  ok(out.indexOf('data-fatiao-webfonts') < out.indexOf('</head>'), 'injected style lands inside head')
  ok(df.inlineWebfonts(html, null) === html, 'no assets leaves the html untouched')
  ok(df.embeddedFamilies(assets).has('inter'), 'embedded families are reported lowercased for pickFonts')
}

console.log(`\nALL PASS (${n} assertions)`)
