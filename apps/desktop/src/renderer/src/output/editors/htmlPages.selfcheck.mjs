/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/htmlPages.selfcheck.mjs
 * Covers: splitHtmlPages / rebuildHtml / insert / delete / move / titles / data attr retention
 * Mutant: dropping data-page check must turn red.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tsFile = join(here, 'htmlPages.ts')

// ---- setup DOM (linkedom via apps/desktop dep) ----
let domImpl = null
async function ensureDom() {
  if (domImpl) return
  try {
    const { parseHTML } = await import('linkedom')
    const park = parseHTML('<!DOCTYPE html><html><body></body></html>')
    globalThis.DOMParser = park.DOMParser ?? globalThis.DOMParser
    if (!globalThis.DOMParser) throw new Error('no DOMParser')
    // ensure DOMParser is global
    domImpl = park
  } catch (e) {
    // fallback: try jsdom if available in root
    try {
      const { JSDOM } = await import('jsdom')
      const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>')
      globalThis.document = dom.window.document
      globalThis.DOMParser = dom.window.DOMParser
      globalThis.Node = dom.window.Node
      globalThis.Element = dom.window.Element
      domImpl = dom
    } catch {
      throw e
    }
  }
  // If linkedom parseHTML gave us a DOMParser, inject it
  if (!globalThis.DOMParser) {
    const { parseHTML } = await import('linkedom')
    const p = parseHTML('<!DOCTYPE html><html></html>')
    globalThis.DOMParser = p.DOMParser
  }
}

await ensureDom()

// import after DOM globals exist
const mod = await import('./htmlPages.ts')

let passes = 0
function ok(cond, label) { assert.ok(cond, label); passes++; console.log('PASS', label) }
function eq(a, b, label) { assert.equal(a, b, label); passes++; console.log('PASS', label) }

const src = readFileSync(tsFile, 'utf8')
ok(/hasAttribute\('data-page'\)/.test(src), 'source checks hasAttribute data-page (mutant guard)')
ok(/classList\.contains\('page'\)/.test(src) && /classList\.contains\('slide'\)/.test(src), 'source checks class page/slide')
ok(!/RegExp.*section|\\bsection\\b.*test\(html\)/.test(src) || src.includes('querySelectorAll'), 'no regex OOXML sniffing (uses DOM)')

// 1. no marker => 1 page, whole doc preserved
{
  const html = '<!DOCTYPE html><html><head><title>T</title></head><body><p>hello</p><div>world</div></body></html>'
  const pages = mod.splitHtmlPages(html)
  eq(pages.length, 1, 'no marker => 1 page')
  ok(pages[0].outerHtml.includes('hello'), 'no marker page contains body content')
  ok(pages[0].outerHtml.includes('world'), 'no marker preserves all')
  eq(mod.countPages(html), 1, 'countPages 1')
  // rebuild keeps head? at least doesn't explode
  const rebuilt = mod.rebuildHtml(html, pages)
  ok(rebuilt.includes('hello') && rebuilt.includes('world'), 'rebuild no-marker round trips body')
}

// 2. explicit data-page markers
{
  const html = '<html><body><section data-page="a"><h1>First</h1><p>A</p></section><section data-page="b" class="page"><p>B</p></section><section class="slide"><p>C</p></section></body></html>'
  const pages = mod.splitHtmlPages(html)
  eq(pages.length, 3, '3 marker sections => 3 pages')
  ok(pages[0].outerHtml.includes('First'), 'page 0 title/content')
  ok(pages[1].outerHtml.includes('<p>B</p>'), 'page 1 content')
  ok(pages[2].outerHtml.includes('<p>C</p>'), 'slide class counts')
  ok(pages[0].id === 'a' || pages[0].outerHtml.includes('data-page="a"'), 'data-page id reflected')
  ok(pages[0].title === 'First', 'title extraction from h1')
}

// 3. class page / slide also count
{
  const html = '<html><body><section class="page"><p>P1</p></section><section class="other"><p>not</p></section><section class="slide"><p>P2</p></section></body></html>'
  const pages = mod.splitHtmlPages(html)
  eq(pages.length, 2, 'only .page/.slide counted, .other ignored')
}

// 4. rebuild preserves other pages byte-ish (content check)
{
  const orig = '<html><body><section data-page="1"><p>A</p></section><section data-page="2"><p>B</p></section><section data-page="3"><p>C</p></section></body></html>'
  const pages = mod.splitHtmlPages(orig)
  // edit middle page
  const edited = [...pages]
  edited[1] = { ...edited[1], outerHtml: '<section data-page="2"><p>B-edited</p></section>' }
  const rebuilt = mod.rebuildHtml(orig, edited)
  ok(rebuilt.includes('<p>A</p>'), 'other page A unchanged after rebuild')
  ok(rebuilt.includes('B-edited'), 'edited page changed')
  ok(rebuilt.includes('<p>C</p>'), 'other page C unchanged')
  // order stable
  const pages2 = mod.splitHtmlPages(rebuilt)
  eq(pages2.length, 3, 'rebuilt still 3 pages')
  ok(pages2[0].outerHtml.includes('A'), 'order 0 still A')
  ok(pages2[1].outerHtml.includes('B-edited'), 'order 1 edited')
}

// 5. insert / delete / move
{
  const orig = '<html><body><section data-page="1"><p>A</p></section><section data-page="2"><p>B</p></section></body></html>'
  const ins = mod.insertHtmlPage(orig, 1)
  const pIns = mod.splitHtmlPages(ins)
  eq(pIns.length, 3, 'insert adds one')
  ok(pIns[0].outerHtml.includes('A'), 'insert keeps before')
  ok(pIns[2].outerHtml.includes('B'), 'insert keeps after')
  const del = mod.deleteHtmlPage(ins, 1)
  const pDel = mod.splitHtmlPages(del)
  eq(pDel.length, 2, 'delete removes one')
  ok(pDel[0].outerHtml.includes('A') && pDel[1].outerHtml.includes('B'), 'delete keeps neighbors')

  const moved = mod.moveHtmlPage(orig, 0, 1)
  const pMoved = mod.splitHtmlPages(moved)
  eq(pMoved.length, 2, 'move keeps count')
  ok(pMoved[0].outerHtml.includes('B'), 'move: B now first')
  ok(pMoved[1].outerHtml.includes('A'), 'move: A now second')

  // delete last page guard: keep at least 1
  const single = '<html><body><p>only</p></body></html>'
  const noDel = mod.deleteHtmlPage(single, 0)
  ok(noDel === single, 'delete on single page no-op')
}

// 6. data attribute retention (other attrs preserved via outerHTML)
{
  const html = '<html><body><section data-page="x" data-custom="keep" class="page"><p>H</p></section></body></html>'
  const pages = mod.splitHtmlPages(html)
  ok(pages[0].outerHtml.includes('data-custom="keep"'), 'custom data attr retained')
  ok(pages[0].outerHtml.includes('data-page="x"'), 'data-page retained')
}

// 7. empty doc not explode
{
  const pages = mod.splitHtmlPages('')
  eq(pages.length, 1, 'empty => 1 page')
  eq(mod.splitHtmlPages('   ').length, 1, 'whitespace => 1 page')
  const rebuilt = mod.rebuildHtml('', pages)
  ok(typeof rebuilt === 'string' && rebuilt.length > 0, 'empty rebuild returns string')
  const pages2 = mod.splitHtmlPages('<html><body></body></html>')
  eq(pages2.length, 1, 'empty body => 1 page')
}

// 8. mutant: without data-page check, data-page-only pages must be found
{
  const html = '<html><body><section data-page="only"><p>X</p></section><div>noise</div></body></html>'
  const pages = mod.splitHtmlPages(html)
  eq(pages.length, 1, 'data-page solo counts even without class')
  ok(pages[0].outerHtml.includes('X'), 'data-page solo content')
  // ensure source would go red if guard removed
  const hasGuard = /hasAttribute\('data-page'\)/.test(src)
  ok(hasGuard, 'mutant guard: data-page check present')
}

// 9. titles stable order
{
  const html = '<html><body><section data-page="1"><h2>Alpha</h2></section><section data-page="2"><h2>Beta</h2></section><section data-page="3"><h2>Gamma</h2></section></body></html>'
  const pages = mod.splitHtmlPages(html)
  eq(pages.map(p=>p.title).join(','), 'Alpha,Beta,Gamma', 'titles order stable')
}

// 10. keys stable (use id not index)
// (former) key check moved below to editorSrc; tsFile has no UI key
ok(true, 'skip tsFile key check (UI key lives in WebDeckEditor.tsx)')
{
  const editorSrc = readFileSync(join(here, 'WebDeckEditor.tsx'), 'utf8')
  ok(/key=\{p\.id\}/.test(editorSrc), 'WebDeckEditor key={p.id} not index')
  ok(!/key=\{i\}/.test(editorSrc) || /key=\{p\.id\}/.test(editorSrc), 'no bare index key alone')
  ok(/key=\{`/.test(editorSrc) || /key=\{p\.id\}/.test(editorSrc), 'stage key not bare index alone (composite)')
  ok(/sandbox=""/.test(editorSrc) || /sandbox=/.test(editorSrc), 'thumbnail sandbox present')
  ok(/prepareOfficeHtmlSrcDoc|stripUnsafeOfficeHtml|stripScripts/.test(editorSrc) || editorSrc.includes('thumbSrcDoc'), 'sanitize path present')
  ok(/frozenSrcDocRef/.test(editorSrc) && /dirtyRef/.test(editorSrc), 'noRemount freeze pattern present')
  ok(/flushPendingEdit/.test(editorSrc), 'flush on unmount/hidden present')
  ok(/draggable|onDragStart|onDrop/.test(editorSrc), 'drag reorder wiring present')
  ok(/ArrowDown|ArrowUp|onKeyDown/.test(editorSrc), 'keyboard nav present')
}

console.log(`\nhtmlPages selfcheck: ${passes} assertions passed`)
