#!/usr/bin/env node
// deckOpen.probe.mjs — real-Chromium measurement + srcdoc equivalence gate for the deck (slides)
// editor open path.
//
//   node apps/desktop/scripts/deckOpen.probe.mjs
//
// Why: opening a deck used to parse the WHOLE document twice per filmstrip thumbnail (plus a few
// whole-document parses per render), all synchronously before React committed — so a big deck's
// stage stayed blank long enough that the user thought it had never been generated. This probe:
//   1. drives REAL Chrome headless over CDP (jsdom/linkedom have no layout/paint),
//   2. runs BOTH the pre-change ("legacy") and post-change ("prepared") open paths on a
//      >=30-slide deck with a substantial inline <style>, measuring
//        (i)  time from open to the FIRST painted stage frame, and
//        (ii) the longest main-thread task (PerformanceObserver longtask),
//   3. compares legacy vs prepared srcdoc output byte-for-byte for every page of every real
//      multi-slide fixture (the equivalence gate).
// Exit 0 = equivalence held and both numbers were produced; 1 = failed; 3 = SKIP (no Chrome).
//
// The "legacy" helpers below are verbatim transcriptions of the pre-change implementations
// (apps/desktop/src/renderer/src/output/editors/WebDeckEditor.tsx `thumbSrcDocFromPage` /
// `buildStageSrcDocForPage` / `detectCanvas` and htmlPages.ts `splitHtmlPages`). They are the
// baseline; the post-change code is the real source, bundled with esbuild at probe time.

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP = join(HERE, '..')
const EDITORS = join(APP, 'src', 'renderer', 'src', 'output', 'editors')
const SLIDES = join(APP, 'resources', 'skills', 'fatiao-slides')

const CHROME_CANDIDATES =
  process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']

function chromePath() {
  for (const p of CHROME_CANDIDATES) {
    if (p.startsWith('/')) {
      if (existsSync(p)) return p
    } else {
      return p // PATH lookup happens at spawn time
    }
  }
  return null
}

function skip(msg) {
  console.log(`SKIP deckOpen.probe: ${msg}`)
  process.exit(3)
}

const chrome = chromePath()
if (!chrome) skip('no Chrome/Chromium found')

// ── fixtures (single-page blocks — the full-deck library was retired in D13) ──
const SINGLE_DIR = join(SLIDES, 'templates', 'single-page')
const baseCss = readFileSync(join(SLIDES, 'assets', 'base.css'), 'utf8')
const themeCss = readFileSync(join(SLIDES, 'assets', 'themes', 'minimal-white.css'), 'utf8')
const pageCss = `<style>${baseCss}\n${themeCss}</style>`

function sectionOf(html) {
  const m = html.match(/<section\b[^>]*\bclass="[^"]*\bslide\b[^"]*"[^>]*>[\s\S]*?<\/section>/i)
  return m ? m[0] : null
}
function withPage(section, page) {
  return section.replace(/<section\b[^>]*>/, (tag) =>
    tag.replace(/\s*data-page="[^"]*"/, '').replace('<section', `<section data-page="${page}"`))
}
const slidePool = readdirSync(SINGLE_DIR).filter((f) => f.endsWith('.html')).sort()
  .map((f) => sectionOf(readFileSync(join(SINGLE_DIR, f), 'utf8')))
  .filter(Boolean)
if (slidePool.length < 8) skip(`too few single-page blocks found (${slidePool.length})`)
const composeDeck = (sections, tag) =>
  '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>probe deck</title>'
  + pageCss + '</head><body><div class="deck">' + sections.join('\n') + '</div>'
  + `<!--run:${tag}-->` + '</body></html>'

// Equivalence gate fixtures: real single-page blocks composed into multi-slide decks.
const fixtures = {}
for (const [label, count] of [['small', 3], ['medium', 6], ['large', 10]]) {
  const secs = []
  for (let i = 0; i < count; i++) secs.push(withPage(slidePool[(i * 7) % slidePool.length], i + 1))
  fixtures[`single-page/${label}`] = composeDeck(secs, label)
}
if (Object.keys(fixtures).length === 0) skip('no fixtures found')
const slideMatches = slidePool
// Realistic per-slide payload: a KPI card grid + an inline SVG chart (html-slides decks carry
// charts as inline SVG). Inflates the DOM so a whole-document re-parse per thumbnail is as
// expensive as it is on a real multi-hundred-KB deck.
const cardGrid = '<div class="grid g3 mt-l">' + Array.from({ length: 30 }, (_, k) =>
  `<div class="card"><p class="num-tag">KPI ${k}</p><h3 class="h3">Metric ${k}</h3>`
  + `<p class="lede">Supporting copy for metric ${k} that wraps to a line or two on the slide.</p></div>`).join('') + '</div>'
const chartSvg = '<svg viewBox="0 0 400 200" width="400" height="200">' + Array.from({ length: 60 }, (_, k) =>
  `<rect x="${k * 6}" y="${Math.max(0, 190 - k * 3)}" width="4" height="${k * 3}" fill="#4a86e8"/>`).join('') + '</svg>'
function makeBigDeck(runTag) {
  const slides = []
  for (let i = 0; i < 60; i++) {
    const s = withPage(slideMatches[i % slideMatches.length], `p${i + 1}`)
    slides.push(s.replace(/<\/section>/, `${cardGrid}${chartSvg}</section>`))
  }
  return composeDeck(slides, runTag)
}

// ── legacy (pre-change) helpers, served to the page ──
const LEGACY_JS = String.raw`
(function(){
  function safeParse(html){ try { return new DOMParser().parseFromString(html,'text/html') } catch(e){ return null } }
  function stripScripts(root){ var ss=root.querySelectorAll('script'); for (var i=0;i<ss.length;i++) ss[i].remove() }
  var DROP={script:1,noscript:1,iframe:1,object:1,embed:1,applet:1};
  function scrubAttrs(el){ var attrs=Array.prototype.slice.call(el.attributes); for (var i=0;i<attrs.length;i++){ var a=attrs[i]; var name=a.name.toLowerCase(); var val=(a.value||'').trim().toLowerCase(); if(name.indexOf('on')===0){ el.removeAttribute(a.name); continue } if((name==='href'||name==='src'||name==='xlink:href'||name==='action'||name==='formaction')&&(val.indexOf('javascript:')===0||val.indexOf('data:text/html')===0)){ el.removeAttribute(a.name) } } }
  function stripUnsafe(root){ (function walk(node){ var kids=Array.prototype.slice.call(node.childNodes); for (var i=0;i<kids.length;i++){ var child=kids[i]; if(child.nodeType!==1) continue; var el=child; var tag=el.tagName.toLowerCase(); if(DROP[tag]){ el.remove(); continue } if(tag==='meta'&&(el.getAttribute('http-equiv')||'').toLowerCase()==='refresh'){ el.remove(); continue } if(tag==='link'){ var rel=(el.getAttribute('rel')||'').toLowerCase(); if(rel.indexOf('stylesheet')>=0||rel.indexOf('preload')>=0||rel.indexOf('modulepreload')>=0){ el.remove(); continue } } scrubAttrs(el); walk(el) } })(root) }
  function extractHead(html){ var doc=safeParse(html); if(!doc) return ''; var head=doc.head; if(!head) return ''; var clone=head.cloneNode(true); stripScripts(clone); var ms=clone.querySelectorAll('meta'); for(var i=0;i<ms.length;i++){ if((ms[i].getAttribute('http-equiv')||'').toLowerCase()==='refresh') ms[i].remove() } return clone.innerHTML }
  function detectCanvas(html){
    try {
      var doc=new DOMParser().parseFromString(html,'text/html');
      var deck=doc.querySelector('.deck');
      if(deck){ var w=Number(deck.getAttribute('data-w')); var h=Number(deck.getAttribute('data-h')); if(w>0&&h>0) return {w:w,h:h};
        var style=deck.getAttribute('style')||''; var mw=/(?:^|;)\s*width\s*:\s*(\d+)px/.exec(style); var mh=/(?:^|;)\s*height\s*:\s*(\d+)px/.exec(style); if(mw&&mh) return {w:Number(mw[1]),h:Number(mh[1])} }
      var css=Array.prototype.slice.call(doc.querySelectorAll('style')).map(function(s){return s.textContent||''}).join('\n');
      var rule=/(?:^|\})\s*\.deck\s*\{([^}]*)\}/.exec(css);
      if(rule){ var rw=/width\s*:\s*(\d+)px/.exec(rule[1]); var rh=/height\s*:\s*(\d+)px/.exec(rule[1]); if(rw&&rh) return {w:Number(rw[1]),h:Number(rh[1])} }
      if(/width:\s*1280px/i.test(html)&&/height:\s*720px/i.test(html)&&!/width:\s*1920px/i.test(html)) return {w:1280,h:720};
    } catch(e){}
    return {w:1920,h:1080};
  }
  function isPageSection(el){ if(el.tagName.toLowerCase()!=='section') return false; if(el.hasAttribute('data-page')) return true; if(el.classList.contains('page')) return true; if(el.classList.contains('slide')) return true; return false }
  function titleOf(section){ var h=section.querySelector('h1,h2,h3,h4'); if(h&&h.textContent){ var t=h.textContent.trim(); if(t) return t.slice(0,80) } var text=(section.textContent||'').trim().replace(/\s+/g,' '); if(!text) return ''; return text.slice(0,40) }
  function pageIdOf(el,index){ var explicit=el.getAttribute('id'); if(explicit) return explicit; var dp=el.getAttribute('data-page'); if(dp) return 'page-'+dp; return 'page-'+index }
  function extractPageTitle(outerHtml){ var doc=safeParse(outerHtml); if(!doc) return ''; var el=doc.body.firstElementChild; if(!el){ var t=(doc.body.textContent||'').trim().replace(/\s+/g,' '); return t.slice(0,40) } return titleOf(el) }
  function splitPages(html){
    if(!html||!html.trim()) return [{id:'page-0',index:0,outerHtml:'',title:''}];
    var doc=safeParse(html);
    if(!doc) return [{id:'page-0',index:0,outerHtml:html,title:extractPageTitle(html)}];
    var sections=Array.prototype.slice.call(doc.body.querySelectorAll('section')).filter(isPageSection);
    if(sections.length===0){ var bodyInner=doc.body.innerHTML; var outer=bodyInner.trim()?bodyInner:html; return [{id:'page-0',index:0,outerHtml:outer,title:extractPageTitle(outer)}] }
    return sections.map(function(el,i){ return {id:pageIdOf(el,i),index:i,outerHtml:el.outerHTML,title:titleOf(el)} });
  }
  function thumb(pageHtml,headHtml,canvasW,canvasH,thumbW){
    var scale=thumbW/canvasW;
    var thumbChrome='<style id="ft-webdeck-thumb-style">\nhtml,body{margin:0!important;padding:0!important;overflow:hidden!important;width:'+canvasW+'px!important;height:'+canvasH+'px!important}\nbody{transform:scale('+scale+');transform-origin:top left;width:'+canvasW+'px!important;height:'+canvasH+'px!important}\nsection,.slide,.deck{box-sizing:border-box!important;width:'+canvasW+'px!important;height:'+canvasH+'px!important;min-height:'+canvasH+'px!important;margin:0!important;overflow:hidden!important;opacity:1!important;transform:none!important;position:relative!important;inset:auto!important}\n</style>';
    var tmp=new DOMParser().parseFromString(pageHtml,'text/html');
    var d=new DOMParser().parseFromString('<html><head></head><body>'+pageHtml+'</body></html>','text/html');
    stripUnsafe(d.body); stripScripts(d);
    return '<!DOCTYPE html>\n<html><head>'+headHtml+thumbChrome+'</head><body>'+d.body.innerHTML+'</body></html>';
  }
  function stage(pageOuterHtml,headHtml,canvasW,canvasH){
    var d=new DOMParser().parseFromString('<!DOCTYPE html><html><head>'+headHtml+'</head><body>'+pageOuterHtml+'</body></html>','text/html');
    stripUnsafe(d); stripScripts(d);
    if(!d.getElementById('ft-webdeck-stage-style')){ var st=d.createElement('style'); st.id='ft-webdeck-stage-style';
      st.textContent='html,body{margin:0!important;padding:0!important;overflow:hidden!important}'
        + 'section,.slide{box-sizing:border-box!important;width:'+canvasW+'px!important;height:'+canvasH+'px!important;min-height:'+canvasH+'px!important;margin:0!important;overflow:hidden!important;opacity:1!important;transform:none!important;position:relative!important;inset:auto!important;top:auto!important;left:auto!important;pointer-events:auto!important}';
      d.head.appendChild(st) }
    var dt=d.doctype; var doctype='<!DOCTYPE html>'; if(dt){ var pub=dt.publicId?' PUBLIC "'+dt.publicId+'"':''; var sys=dt.systemId?' "'+dt.systemId+'"':''; doctype='<!DOCTYPE '+dt.name+pub+sys+'>' }
    return doctype+'\n'+d.documentElement.outerHTML;
  }
  function presThumb(html,index){
    var doc=safeParse(html); if(!doc) return '';
    var slides=doc.querySelectorAll('section.slide'); if(index<0||index>=slides.length) return '';
    var section=slides[index].cloneNode(true); stripUnsafe(section);
    var headHtml=extractHead(html); var designW=1920; var designH=1080;
    var thumbChrome='<style id="ft-pres-thumb-style">\nhtml,body{margin:0!important;padding:0!important;overflow:hidden!important;background:transparent!important}\nhtml,body{width:'+designW+'px!important;height:'+designH+'px!important}\nsection.slide{\n  box-sizing:border-box!important;\n  width:'+designW+'px!important;height:'+designH+'px!important;\n  max-width:'+designW+'px!important;max-height:'+designH+'px!important;\n  margin:0!important;overflow:hidden!important;\n}\n</style>';
    return '<!DOCTYPE html>\n<html>\n<head>'+headHtml+thumbChrome+'</head>\n<body>'+section.outerHTML+'</body>\n</html>';
  }
  window.__legacy={head:extractHead,split:splitPages,canvas:detectCanvas,thumb:thumb,stage:stage,presThumb:presThumb};
})();
`

// ── page harness (measurement + equivalence) ──
const PAGE_JS = String.raw`
const THUMB_W = 160;
let longest = 0;
function idle(cb){ if (typeof requestIdleCallback === 'function') requestIdleCallback(cb, { timeout: 200 }); else setTimeout(cb, 16) }
function appendThumb(strip, srcdoc, i){
  const f = document.createElement('iframe');
  f.setAttribute('sandbox',''); f.width = THUMB_W; f.height = 90;
  f.style.cssText = 'width:160px;height:90px;border:0;display:block';
  f.srcdoc = srcdoc; strip.appendChild(f);
}
function firstPaintAfter(iframe){
  return new Promise(function(res){
    iframe.addEventListener('load', function(){ requestAnimationFrame(function(){ requestAnimationFrame(function(){ res() }) }) }, { once: true });
  })
}
async function runOpen(kind, html, syncK, batch){
  document.body.innerHTML = '';
  const strip = document.createElement('div'); strip.id = 'strip';
  const host = document.createElement('div'); host.id = 'stagehost';
  document.body.appendChild(strip); document.body.appendChild(host);
  longest = 0;
  const po = new PerformanceObserver(function(l){ const es = l.getEntries(); for (let i=0;i<es.length;i++) longest = Math.max(longest, es[i].duration) });
  po.observe({ entryTypes: ['longtask'] });
  const t0 = performance.now();
  let pages, prepared = null, headHtml, canvas, thumbFn;
  if (kind === 'legacy') {
    headHtml = window.__legacy.head(html);
    pages = window.__legacy.split(html);
    canvas = window.__legacy.canvas(html);
  } else {
    prepared = window.FT.prepareDeck(html);
    pages = window.FT.splitHtmlPages(html);
    headHtml = prepared.headHtml;
    canvas = prepared.canvas;
  }
  const k = Math.min(pages.length, syncK);
  const stageSrc = kind === 'legacy'
    ? window.__legacy.stage(pages[0].outerHtml, headHtml, canvas.w, canvas.h)
    : window.FT.buildStageSrcDocForPage(pages[0].outerHtml, headHtml, canvas.w, canvas.h);
  const syncThumbs = [];
  for (let i = 0; i < k; i++) {
    syncThumbs.push(kind === 'legacy'
      ? window.__legacy.thumb(pages[i].outerHtml, headHtml, canvas.w, canvas.h, THUMB_W)
      : (pages[i].element ? window.FT.thumbSrcDocFromSection(pages[i].element, headHtml, canvas.w, canvas.h, THUMB_W)
                          : window.FT.thumbSrcDocFromPage(pages[i].outerHtml, headHtml, canvas.w, canvas.h, THUMB_W)));
  }
  const syncMs = performance.now() - t0;
  const stage = document.createElement('iframe');
  stage.style.cssText = 'width:1920px;height:1080px;border:0';
  host.appendChild(stage);
  const loaded = firstPaintAfter(stage);
  stage.srcdoc = stageSrc;
  for (let i = 0; i < k; i++) appendThumb(strip, syncThumbs[i], i);
  await loaded;
  const firstPaint = performance.now() - t0;
  let hydrated = 0;
  if (k < pages.length) {
    await new Promise(function(resolve){
      let i = k;
      (function step(){
        if (i >= pages.length) return resolve();
        const end = Math.min(pages.length, i + batch);
        for (; i < end; i++) {
          appendThumb(strip, kind === 'legacy'
            ? window.__legacy.thumb(pages[i].outerHtml, headHtml, canvas.w, canvas.h, THUMB_W)
            : (pages[i].element ? window.FT.thumbSrcDocFromSection(pages[i].element, headHtml, canvas.w, canvas.h, THUMB_W)
                                : window.FT.thumbSrcDocFromPage(pages[i].outerHtml, headHtml, canvas.w, canvas.h, THUMB_W)), i);
          hydrated++;
        }
        idle(step);
      })();
    });
  }
  await new Promise(function(r){ setTimeout(r, 400) });
  try { const recs = po.takeRecords(); for (let i = 0; i < recs.length; i++) longest = Math.max(longest, recs[i].duration) } catch (e) {}
  po.disconnect();
  return { kind: kind, pages: pages.length, syncK: k, hydrated: hydrated, syncMs: syncMs, firstPaint: firstPaint, longest: longest, blocking: Math.max(longest, syncMs) };
}

async function equivalence(fixtures){
  const out = { fixtures: {}, totalPages: 0, mismatches: [] };
  for (const name of Object.keys(fixtures)) {
    const html = fixtures[name];
    const headOld = window.__legacy.head(html);
    const pagesOld = window.__legacy.split(html);
    const prepared = window.FT.prepareDeck(html);
    const pagesNew = window.FT.splitHtmlPages(html);
    const oldCanvas = window.__legacy.canvas(html);
    const rec = { pages: pagesNew.length, head: headOld === prepared.headHtml, canvas: oldCanvas.w === prepared.canvas.w && oldCanvas.h === prepared.canvas.h, stage: true, pageDiffs: 0, thumbDiffs: 0, presDiffs: 0 };
    if (!rec.canvas) out.mismatches.push(name + ': canvas ' + JSON.stringify(oldCanvas) + ' != ' + JSON.stringify(prepared.canvas));
    const stageOld = window.__legacy.stage(pagesOld[0].outerHtml, headOld, oldCanvas.w, oldCanvas.h);
    const stageNew = pagesNew.length ? window.FT.buildStageSrcDocForPage(pagesNew[0].outerHtml, prepared.headHtml, prepared.canvas.w, prepared.canvas.h) : '';
    if (stageOld !== stageNew) { rec.stage = false; out.mismatches.push(name + ': stage srcdoc') }
    if (pagesOld.length !== pagesNew.length) out.mismatches.push(name + ': pageCount ' + pagesOld.length + ' != ' + pagesNew.length);
    const n = Math.min(pagesOld.length, pagesNew.length);
    for (let i = 0; i < n; i++) {
      if (pagesOld[i].outerHtml !== pagesNew[i].outerHtml) { rec.pageDiffs++; out.mismatches.push(name + '#' + i + ': outerHtml') }
      if (pagesOld[i].id !== pagesNew[i].id) { rec.pageDiffs++; out.mismatches.push(name + '#' + i + ': id') }
      if (pagesOld[i].title !== pagesNew[i].title) { rec.pageDiffs++; out.mismatches.push(name + '#' + i + ': title') }
      const a = window.__legacy.thumb(pagesOld[i].outerHtml, headOld, 1920, 1080, THUMB_W);
      const b = pagesNew[i].element
        ? window.FT.thumbSrcDocFromSection(pagesNew[i].element, prepared.headHtml, 1920, 1080, THUMB_W)
        : window.FT.thumbSrcDocFromPage(pagesNew[i].outerHtml, prepared.headHtml, 1920, 1080, THUMB_W);
      if (!out.sample) out.sample = { name: name, page: i, oldLen: a.length, newLen: b.length, equal: a === b, oldHead: a.slice(0, 90), newHead: b.slice(0, 90) };
      if (a !== b) {
        rec.thumbDiffs++;
        out.mismatches.push(name + '#' + i + ': thumb len ' + a.length + ' vs ' + b.length
          + ' | old@0:' + JSON.stringify(a.slice(0, 120)) + ' | new@0:' + JSON.stringify(b.slice(0, 120)));
      }
      const pa = window.__legacy.presThumb(html, i);
      const pb = window.FT.buildSlideThumbSrcDoc(html, i);
      if (pa !== pb) { rec.presDiffs++; out.mismatches.push(name + '#' + i + ': presThumb') }    }
    out.totalPages += n;
    out.fixtures[name] = rec;
  }
  return out;
}

window.__probe = { runOpen: runOpen, equivalence: equivalence };
`

async function bundleEditorHelpers() {
  const result = await build({
    stdin: {
      contents: "export * from './deckHtml.ts'\nexport * from './htmlPages.ts'\n",
      resolveDir: EDITORS,
      sourcefile: 'deckOpenProbe.entry.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    globalName: 'FT',
    platform: 'browser',
    target: 'chrome120',
    write: false,
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

function waitFor(url, ms) {
  const deadline = Date.now() + ms
  return (async () => {
    while (Date.now() < deadline) {
      try {
        const r = await fetch(url)
        if (r.ok) return await r.json()
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error(`timeout waiting for ${url}`)
  })()
}

async function main() {
  const bundleJs = await bundleEditorHelpers()
  const bigDecks = {}
  for (const tag of ['legacy-t0', 'prepared-t0', 'prepared-t1', 'legacy-t1', 'legacy-t2', 'prepared-t2']) {
    bigDecks[tag] = makeBigDeck(tag)
  }
  const dataJs = 'window.__FIXTURES__ = ' + JSON.stringify(fixtures) + ';\n'
    + 'window.__BIGDECKS__ = ' + JSON.stringify(bigDecks) + ';\n'
    + 'window.__BIG__ = function(tag){ return window.__BIGDECKS__[tag] };\n'
  const server = createServer((req, res) => {
    const rel = (req.url || '/').split('?')[0]
    if (rel === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><meta charset="utf-8"><title>deck open probe</title><body><div id="root"></div>'
        + '<script src="/legacy.js"></script><script src="/bundle.js"></script><script src="/data.js"></script><script src="/harness.js"></script></body>')
      return
    }
    const body = rel === '/bundle.js' ? bundleJs
      : rel === '/legacy.js' ? LEGACY_JS
      : rel === '/harness.js' ? PAGE_JS
      : rel === '/data.js' ? dataJs
      : null
    if (body === null) { res.writeHead(404); res.end('nope'); return }
    res.writeHead(200, { 'content-type': rel.endsWith('.json') ? 'application/json' : 'text/javascript; charset=utf-8', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const home = join(process.env.TMPDIR || '/tmp', `fatiao-deckopen-${process.pid}`)
  const debugPort = 9500 + (process.pid % 400)
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--no-sandbox', `--user-data-dir=${home}`, `--remote-debugging-port=${debugPort}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += String(d) })

  let exitCode = 0
  try {
    await waitFor(`http://127.0.0.1:${debugPort}/json/version`, 30_000)
    const targets = await waitFor(`http://127.0.0.1:${debugPort}/json/list`, 15_000)
    const page = targets.find((t) => t.type === 'page')
    if (!page?.webSocketDebuggerUrl) throw new Error('no CDP page target')
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = (e) => reject(new Error(`ws error: ${e?.message || 'unknown'}`))
    })
    let seq = 0
    const pending = new Map()
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    }
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(String(res.exceptionDetails.exception?.description || res.exceptionDetails.text))
      return res.result.value
    }

    await send('Page.enable')
    await send('Runtime.enable')
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
    await new Promise((r) => setTimeout(r, 700))
    await evaluate('new Promise(r => setTimeout(r, 100))')

    // ── equivalence gate (real fixtures, byte-for-byte) ──
    const eq = await evaluate('window.__probe.equivalence(window.__FIXTURES__)')
    console.log(`equivalence: ${eq.totalPages} pages across ${Object.keys(eq.fixtures).length} fixtures, mismatches=${eq.mismatches.length}`)
    if (eq.sample) console.log(`  sample ${eq.sample.name}#${eq.sample.page}: legacy ${eq.sample.oldLen}B vs prepared ${eq.sample.newLen}B, equal=${eq.sample.equal}`)
    for (const m of eq.mismatches.slice(0, 6)) console.log(`  DIFF ${m}`)
    const badFixtures = Object.entries(eq.fixtures).filter(([, r]) => r.pageDiffs || r.thumbDiffs || r.presDiffs || !r.head || !r.canvas || !r.stage)
    const vacuous = !eq.sample || eq.sample.oldLen < 500 || eq.sample.newLen !== eq.sample.oldLen
    if (vacuous) console.log('RESULT: FAILED — equivalence comparison is vacuous (empty/unequal sample)')
    if (eq.mismatches.length || badFixtures.length || vacuous) {
      console.log('RESULT: FAILED — srcdoc equivalence broken')
      exitCode = 1
    } else {
      console.log('equivalence: OK — legacy == prepared for every page (head + pages + webdeck thumbs + pres thumbs)')
    }

    // ── measurement (3 trials each, alternating order) ──
    const trials = { legacy: [], prepared: [] }
    for (let t = 0; t < 3; t++) {
      const order = t % 2 === 0 ? ['legacy', 'prepared'] : ['prepared', 'legacy']
      for (const kind of order) {
        const tag = `${kind}-t${t}`
        const expr = `window.__probe.runOpen(${JSON.stringify(kind)}, window.__BIG__(${JSON.stringify(tag)}), ${kind === 'legacy' ? 400 : 6}, 8)`
        const r = await evaluate(expr)
        trials[kind].push(r)
        console.log(`trial ${tag}: pages=${r.pages} syncK=${r.syncK} hydrated=${r.hydrated} firstPaint=${r.firstPaint.toFixed(1)}ms longestTask=${r.longest.toFixed(1)}ms syncMs=${r.syncMs.toFixed(1)}ms`)
      }
    }
    const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
    const before = { firstPaint: median(trials.legacy.map((r) => r.firstPaint)), longest: median(trials.legacy.map((r) => r.blocking)) }
    const after = { firstPaint: median(trials.prepared.map((r) => r.firstPaint)), longest: median(trials.prepared.map((r) => r.blocking)) }
    console.log('--- BEFORE (legacy, fixture deck) ---')
    console.log(`  first painted stage frame: ${before.firstPaint.toFixed(1)}ms (median of 3)`)
    console.log(`  longest main-thread block: ${before.longest.toFixed(1)}ms (median of 3; longtask observer / sync-phase measure, whichever is larger)`)
    console.log('--- AFTER (prepared, same probe) ---')
    console.log(`  first painted stage frame: ${after.firstPaint.toFixed(1)}ms (median of 3)`)
    console.log(`  longest main-thread block: ${after.longest.toFixed(1)}ms (median of 3; longtask observer / sync-phase measure, whichever is larger)`)
    console.log(`--- speedup: firstPaint ${(before.firstPaint / after.firstPaint).toFixed(2)}x, blocking ${(before.longest / after.longest).toFixed(2)}x ---`)
    if (!exitCode) console.log('RESULT: ok')
    ws.close()
  } catch (e) {
    console.log(`error: ${String(e?.stack || e)}`)
    if (stderr.trim()) console.log(`chrome stderr: ${stderr.split('\n').slice(-4).join(' | ')}`)
    console.log('RESULT: FAILED — probe exception')
    exitCode = 1
  } finally {
    try { child.kill('SIGKILL') } catch { /* gone */ }
    server.close()
    try { rmSync(home, { recursive: true, force: true }) } catch { /* browser may still hold the profile dir */ }
  }
  process.exit(exitCode)
}

await main()
