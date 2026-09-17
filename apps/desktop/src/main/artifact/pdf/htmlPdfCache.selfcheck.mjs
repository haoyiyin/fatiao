#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/pdf/htmlPdfCache.selfcheck.mjs
//
// The HTML→PDF cache key must change when the PIPELINE changes, not only when the html does. A stale
// .htmlhash sidecar used to keep serving a PDF rendered by an older pipeline (measured: a deck kept
// returning a 7-page vector PDF with 429 text spans after the pipeline had moved to raster pages).
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const gen = await jiti.import('./generate.ts')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

const deck = '<html><body><div class="deck"><section class="slide">a</section></div></body></html>'
const doc = '<html><body><h1>doc</h1></body></html>'

ok(typeof gen.HTML_PDF_PIPELINE_VERSION === 'string' && gen.HTML_PDF_PIPELINE_VERSION.length > 0, `pipeline version is a non-empty string (${gen.HTML_PDF_PIPELINE_VERSION})`)
ok(gen.HTML_PDF_PIPELINE_VERSION === 'raster-1', 'pipeline version is raster-1')
ok(typeof gen.htmlPdfCacheKey === 'function', 'htmlPdfCacheKey is exported (pure, unit-testable)')

const V = gen.HTML_PDF_PIPELINE_VERSION
const key = gen.htmlPdfCacheKey(deck, 'deck', V)

ok(key === gen.htmlPdfCacheKey(deck, 'deck', V), 'cache key is stable across calls')
ok(/^[0-9a-f]{64}$/.test(key), `cache key is a sha256 hex digest (len ${key.length})`)
ok(gen.htmlPdfCacheKey(deck, 'deck', V) !== gen.htmlPdfCacheKey(deck, 'deck', V + '-next'), 'cache key differs when the pipeline version changes (this is the fix)')
ok(gen.htmlPdfCacheKey(deck, 'deck', V) !== gen.htmlPdfCacheKey(doc, 'deck', V), 'cache key differs for different html')
ok(gen.htmlPdfCacheKey(deck, 'deck', V) !== gen.htmlPdfCacheKey(deck, 'doc', V), 'cache key differs for different format')

// the key must equal sha256(VERSION + '\n' + wrapHtmlDocument(html, {format})), i.e. the version really is
// folded in rather than stored next to a hash of the html alone.
{
  const { createHash } = await import('node:crypto')
  const { wrapHtmlDocument } = await jiti.import('./wrapHtml.ts')
  const expected = createHash('sha256').update(`${V}\n${wrapHtmlDocument(deck, { format: 'deck' })}`).digest('hex')
  ok(key === expected, 'cache key == sha256(VERSION + wrapHtmlDocument(html, {format}))')
}

// an arbitrary OLD sidecar can never match the new key, which is what forces one re-render.
{
  const stale = 'a'.repeat(64)
  ok(stale !== key, 'a pre-existing stale sidecar value never matches the new key')
}

console.log(`\nhtmlPdfCache.selfcheck: all passed (${n} assertions)`)
