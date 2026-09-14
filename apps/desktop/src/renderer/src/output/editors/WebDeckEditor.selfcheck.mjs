import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(resolve(dir, 'WebDeckEditor.tsx'), 'utf8')
function assert(cond, msg){ if(!cond) throw new Error(msg) }
assert(/DESIGN_W\s*=\s*1920\b/.test(src), 'DESIGN_W must be 1920')
assert(/DESIGN_H\s*=\s*1080\b/.test(src), 'DESIGN_H must be 1080')
assert(/THUMB_W\s*=\s*160\b/.test(src) || /THUMB_W\s*=\s*\d+/.test(src), 'THUMB_W present')
assert(src.includes('ft-word-toolbar'), 'ft-word-toolbar present')
assert(!/>插入页</.test(src) && !/>删除页</.test(src), 'no literal 插入页/删除页 button text')
assert(/Math\.min\(/.test(src) && /canvas\.w/.test(src) && /canvas\.h/.test(src) && /clientWidth/.test(src) && /clientHeight/.test(src), 'stageScale uses detected canvas')
assert(/overflow:\s*'hidden'|overflow:\s*"hidden"|overflow.*hidden/.test(src), 'thumb wrapper overflow hidden')
assert(!/zoom:\s*THUMB_SCALE/.test(src), 'thumb does not use CSS zoom on the iframe')
assert(/transform:scale\(/.test(src), 'thumb scales via inner transform')
assert(/width=\{THUMB_W\}/.test(src), 'thumb iframe is THUMB_W wide')
assert(/allow-scripts/.test(src), 'live sandbox includes allow-scripts')
// Opaque origin on purpose: window.parent.api exposes agentRun(permissionMode:'full').
assert(!/allow-same-origin/.test((/const LIVE_SANDBOX = '([^']*)'/.exec(src) || [, ''])[1]), 'live sandbox must NOT include allow-same-origin')
assert(/isLiveDeckHtml/.test(src), 'live vs static detector present')
assert(/function isLiveDeckHtml/.test(src) && /stripScripts\(doc\)/.test(src), 'stripScripts still used on static path')
// LIVE must mean the html-ppt runtime is really present (its own token), not just any <script>.
assert(/initCanvasFit|__hpxReinit|html-ppt :: runtime/.test(src), 'live detector keys on runtime tokens')
// STATIC stage must force the single page visible + canvas-sized, or a deck whose CSS hides
// .slide (opacity:0 until .is-active) renders blank.
assert(/buildStageSrcDocForPage\(curPageHtml, headHtml, canvas\.w, canvas\.h\)/.test(src), 'stage srcDoc receives the canvas')
assert(/opacity:1!important/.test(src) && /position:relative!important/.test(src), 'stage chrome forces page visible and in flow')
// Never leave a stale scale when the panel collapses (measured live: 32px host, scale stayed 1).
assert(/Math\.max\(1, host\.clientWidth - padX\)/.test(src), 'scale guard clamps the available box to >=1px')
// Narrow panels hide the filmstrip instead of squeezing the stage to 32px.
assert(/setNarrow\(el\.clientWidth > 0 && el\.clientWidth < 460\)/.test(src), 'narrow detection present')
assert(/display: narrow \? 'none'/.test(src), 'filmstrip collapses when narrow')
assert(/safeIdx > 0 && selectPage\(safeIdx - 1\)/.test(src) && /safeIdx < n - 1 && selectPage\(safeIdx \+ 1\)/.test(src), 'toolbar has prev/next paging')
// The bridge must move the deck by itself, not only via the runtime hash handler.
assert(/classList\.toggle\('is-active',\s*i\s*===\s*n\s*-\s*1\)/.test(src), 'bridge toggles is-active directly')
assert(/classList\.toggle\('is-prev',\s*i\s*===\s*n\s*-\s*2\)/.test(src), 'bridge also sets is-prev')
// Canvas detection must read the DOM: the inlined runtime.js documents
// `<div class="deck" data-w="1080" data-h="1440">` in a comment, and a text scan turned a 16:9
// deck into a 3:4 canvas (measured live: thumbs 160x213, stage 1080x1440).
{
  const fn = src.slice(src.indexOf('function detectCanvas'), src.indexOf('function notesFromPage'))
  assert(/new DOMParser\(\)\.parseFromString/.test(fn), 'detectCanvas parses the DOM')
  assert(/querySelector\('\.deck'\)/.test(fn), 'detectCanvas reads the real .deck element')
  assert(!/\/data-w=\[/.test(fn), 'detectCanvas must not scan raw text for data-w')
}
// live path: no contentDocument access, sync over the injected postMessage bridge
assert(/injectDeckBridge/.test(src), 'bridge injection exists')
assert(/__fatiaoGoto/.test(src) && /__fatiaoDeck/.test(src), 'bridge carries slide sync both ways')
assert(/__fatiaoPresenter/.test(src), 'bridge forwards the presenter key')
assert(/e\.source !== frame\.contentWindow/.test(src), 'message listener verifies the frame source')
assert(/postMessage\(\{ __fatiaoGoto: i \}/.test(src), 'filmstrip click posts to the deck')
assert(!/win\.location\.hash/.test(src), 'no cross-origin location.hash writes')
assert(!/win\.addEventListener\('hashchange'/.test(src), 'no cross-origin hashchange listener')
assert(src.includes('onLoad={handleStageLoad}') || src.includes('onLoad={ handleStageLoad }'), 'live iframe has onLoad handler')
// thumb CSS specifics
assert(/body\{transform:scale\(/.test(src), 'thumb CSS scales via body-level transform')
assert(!/body>\*\{transform:scale\(/.test(src), 'thumb CSS must NOT contain body>*{transform')
// background:transparent must not be on html/body in thumb CSS
{
  const m = /<style id="ft-webdeck-thumb-style">([\s\S]*?)<\/style>/.exec(src) || /ft-webdeck-thumb-style[\s\S]*?html,body\{[^}]*\}/.exec(src)
  // fallback: just check thumb style block doesn't force transparent
  const thumbBlock = src.slice(src.indexOf('ft-webdeck-thumb-style'), src.indexOf('ft-webdeck-thumb-style')+1200)
  assert(!/background:\s*transparent/.test(thumbBlock), 'thumb CSS must not set background:transparent on html/body')
}
// isLiveDeckHtml must require script tag
assert(/<script/i.test(src) && /isLiveDeckHtml/.test(src), 'isLiveDeckHtml requires script tag')
{
  const fnStart = src.indexOf('function isLiveDeckHtml')
  const fnEnd = src.indexOf('\n}', fnStart) + 2
  const fnBody = src.slice(fnStart, fnEnd)
  assert(/<script/i.test(fnBody), 'isLiveDeckHtml body requires <script check')
  assert(/hasScript|script/i.test(fnBody), 'isLiveDeckHtml gates on script presence')
}
console.log('WebDeckEditor.selfcheck PASS')
