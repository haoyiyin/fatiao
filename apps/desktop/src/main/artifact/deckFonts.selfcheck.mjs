#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/deckFonts.selfcheck.mjs
// Pure parts only: fetching webfonts needs the network, so the parsers/filters are what we pin here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
  // The Google Fonts URL contains ';' inside its own weight list. Truncating it both fetches the wrong
  // stylesheet (one weight instead of the declared family) and leaves a CSS tail that eats ':root'.
  const inter = urls.find((u) => u.includes('family=Inter'))
  ok(!!inter && inter.includes('wght@400;600') && inter.endsWith('display=swap'), 'a google url keeps the semicolons inside its weight list')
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

  // Removing the @import must not damage the author stylesheet. Measured failure: a deck whose
  // @import carries ';' inside wght@ lost its whole :root token table, so every colour fell back to
  // initial (white background, black text) while the layout survived - the deck "exported white".
  const themed = [
    '<html><head><style>',
    "@import url('https://fonts.googleapis.com/css2?family=Inter:wght@200;300;400;500;600;700;800;900&display=swap');",
    '@import url(https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@200;300;400;700&display=swap);',
    ':root{--bg:#1a1b26;--text-1:#c0caf5;--accent:#7aa2f7}',
    '.deck{background:var(--bg);color:var(--text-1)}',
    '</style></head><body><div class="deck"><section class="slide">x</section></div></body></html>',
  ].join('\n')
  const themedOut = df.inlineWebfonts(themed, assets)
  ok(themedOut.includes(':root{--bg:#1a1b26'), 'inlining keeps the :root token table')
  ok((themedOut.match(/--[a-zA-Z0-9-]+\s*:/g) || []).length === (themed.match(/--[a-zA-Z0-9-]+\s*:/g) || []).length, 'inlining drops no custom property')
  ok(!themedOut.includes('wght@200;300') && themedOut.includes('data-fatiao-webfonts'), 'the whole @import rule goes away, not half of it')
  ok(!/^\s*(?:[0-9]+;|&display)/m.test(themedOut), 'no CSS debris is left behind after the import')
  // Fail-safe: if a strip ever did eat author CSS, the imports stay and only the faces are added.
  const sabotaged = df.inlineWebfonts(
    '<html><head><style>@import url(https://x/y.css);:root{--bg:#000}</style></head><body><section class="slide">x</section></body></html>',
    assets,
  )
  ok(sabotaged.includes(':root{--bg:#000}') && sabotaged.includes('data-fatiao-webfonts'), 'a strip that would damage the sheet keeps the import and adds faces')
}

// 4. CJK subset URL builder / chunking (no network)
{
  const url = df.buildSubsetUrl('Noto Sans SC', '你好')
  ok(url.startsWith('https://fonts.googleapis.com/css2?family=Noto+Sans+SC&text='), 'subset URL shape')
  ok(url === 'https://fonts.googleapis.com/css2?family=Noto+Sans+SC&text=' + encodeURIComponent('你好'), 'subset URL encodes chars')
  ok(df.encodeGoogleFamily('Noto Sans SC') === 'Noto+Sans+SC', 'family encoding uses +')
  ok(df.isCjkFamily('Noto Sans SC') && df.isCjkFamily('Source Han Sans SC') && !df.isCjkFamily('Inter'), 'isCjkFamily hints')
  ok(df.isCjkFamily('Noto Serif SC'), 'noto serif sc is cjk')
  // chunking
  const chars = '你好世界';
  const chunks = df.chunkSubsetChars(chars, 'Noto Sans SC', 1800)
  ok(chunks.join('') === chars, 'chunking lossless for short set')
  ok(chunks.length === 1, 'short set single chunk')
  // force multi-chunk by tiny limit
  const tiny = df.chunkSubsetChars('你好世界', 'Noto Sans SC', 60) // prefix ~62 + budget tiny
  ok(tiny.join('') === '你好世界', 'tiny-limit chunk lossless')
  ok(tiny.length > 1, 'tiny limit splits')
  // family discovery
  const html2 = '<style>@import url(https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400&display=swap);</style><div style="font-family: \'Noto Sans SC\', sans-serif">你好</div>'
  const fams = df.deckCjkFamilies(html2)
  ok(fams.some(f => f.toLowerCase() === 'noto sans sc'), 'deckCjkFamilies finds imported CJK family')
  const htmlNo = '<div style="font-family: Inter, sans-serif">Hello</div>'
  ok(df.deckCjkFamilies(htmlNo).length === 0, 'no CJK family when none mentioned')
  // unique chars
  const uniq = df.deckSubsetChars('<p>你好你好 世界</p>')
  ok(uniq === '你好世界', 'deckSubsetChars deduped in order, no spaces')
  // budget constant
  ok(df.SUBSET_BUDGET_BYTES === 1_500_000, 'subset budget 1.5M')
  ok(df.SUBSET_URL_LIMIT === 1800, 'url limit 1800')
  // URL overflow detection: huge char set -> single URL exceeds limit
  const huge = '你'.repeat(2000)
  const hugeUrl = df.buildSubsetUrl('Noto Sans SC', huge)
  ok(hugeUrl.length > df.SUBSET_URL_LIMIT, 'huge set exceeds URL limit (triggers single-URL fallback)')
}

// 5. transport: font fetching must go through the hidden Chromium window, never through the
// main-process API that hangs on this machine (a pdf export using net.fetch never returned while the
// renderer pulled the same URL in 946ms), and a collection must stay bounded and clean up its window.
{
  const src = readFileSync(new URL('./deckFonts.ts', import.meta.url), 'utf8')
  // strip comments: the rule is about code, and the file documents why net.fetch must not be used
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n')
  // The UA must be a request header (session UA is not honoured by the hidden window in this app),
  // and every transport has to be bounded - an unbounded net.fetch is what once wedged an export.
  ok(/getViaNetFetch/.test(code) && /'User-Agent': ua/.test(code), 'net.fetch carries the UA header (that is what makes Google serve TTF)')
  ok(/Promise\.race/.test(code) && /AbortController/.test(code), 'every fetch is bounded by abort + race')
  ok(/getViaWindow/.test(code) && /getViaFetch/.test(code), 'window and plain-node fallbacks stay in place')
  ok(/getViaWindow/.test(src) && /executeJavaScript/.test(src), 'font fetch runs inside a hidden window')
  ok(/setUserAgent/.test(src), 'the window session carries the UA (old UA = TTF for pptx embedding)')
  ok(/disposeFontWindows/.test(src), 'hidden font windows are destroyed after a collection')
  // The pdf path MUST inline the deck fonts (user requirement: exports keep the editor's fonts), and it
  // must do so through the cached+bounded collector, never with an unbounded fetch.
  {
    const exp = readFileSync(new URL('./export.ts', import.meta.url), 'utf8')
    ok(/withDeckFonts/.test(exp) && /inlineWebfonts\(page, await collectDeckWebfonts\(page\)\)/.test(exp), 'export.ts inlines the deck webfonts for the pdf')
    ok(/deckPrintCss/.test(exp), 'the pdf path still applies the deck print css')
    ok(!/collectDeckWebfontsBounded/.test(src), 'no wrapper reintroduced: the collector owns the budget')
  }
}

console.log(`\nALL PASS (${n} assertions)`)
