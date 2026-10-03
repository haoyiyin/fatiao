import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(resolve(dir, 'WebDeckEditor.tsx'), 'utf8')
const htmlSrc = readFileSync(resolve(dir, 'deckHtml.ts'), 'utf8')
const pagesSrc = readFileSync(resolve(dir, 'htmlPages.ts'), 'utf8')
function assert(cond, msg){ if(!cond) throw new Error(msg) }
assert(/DECK_DESIGN_W\s*=\s*1920\b/.test(htmlSrc), 'DECK_DESIGN_W must be 1920')
assert(/DECK_DESIGN_H\s*=\s*1080\b/.test(htmlSrc), 'DECK_DESIGN_H must be 1080')
assert(/THUMB_W\s*=\s*160\b/.test(src) || /THUMB_W\s*=\s*\d+/.test(src), 'THUMB_W present')
assert(src.includes('ft-word-toolbar'), 'ft-word-toolbar present')
assert(!/>插入页</.test(src) && !/>删除页</.test(src), 'no literal 插入页/删除页 button text')
assert(/Math\.min\(/.test(src) && /canvas\.w/.test(src) && /canvas\.h/.test(src) && /clientWidth/.test(src) && /clientHeight/.test(src), 'stageScale uses detected canvas')
assert(/overflow:\s*'hidden'|overflow:\s*"hidden"|overflow.*hidden/.test(src), 'thumb wrapper overflow hidden')
assert(!/zoom:\s*THUMB_SCALE/.test(src), 'thumb does not use CSS zoom on the iframe')
assert(/transform:scale\(/.test(htmlSrc), 'thumb scales via inner transform')
assert(/width=\{thumbW\}/.test(src) && /height=\{thumbH\}/.test(src), 'thumb iframe is thumbW x thumbH')
assert(/allow-scripts/.test(src), 'live sandbox includes allow-scripts')
// Opaque origin on purpose: window.parent.api exposes agentRun.
assert(!/allow-same-origin/.test((/const LIVE_SANDBOX = '([^']*)'/.exec(src) || [, ''])[1]), 'live sandbox must NOT include allow-same-origin')
assert(/isLiveDeckHtml/.test(src), 'live vs static detector present')
assert(/function isLiveDeckHtml/.test(src) && /stripScripts\(doc\)/.test(src), 'stripScripts still used on static path')
// LIVE must mean the html-ppt runtime is really present (its own token), not just any <script>.
assert(/initCanvasFit|__hpxReinit|html-ppt :: runtime/.test(src), 'live detector keys on runtime tokens')
// STATIC stage must force the single page visible + canvas-sized, or a deck whose CSS hides
// .slide (opacity:0 until .is-active) renders blank.
assert(/buildStageSrcDocForPage\(curPageHtml, headHtml, canvas\.w, canvas\.h\)/.test(src), 'stage srcDoc receives the canvas')
assert(/opacity:1!important/.test(htmlSrc) && /position:relative!important/.test(htmlSrc), 'stage chrome forces page visible and in flow')
// Never leave a stale scale when the panel collapses (measured live: 32px host, scale stayed 1).
assert(/Math\.max\(1, host\.clientWidth - padX\)/.test(src), 'scale guard clamps the available box to >=1px')
// Narrow panels hide the filmstrip instead of squeezing the stage to 32px.
assert(/setNarrow\(el\.clientWidth > 0 && el\.clientWidth < 460\)/.test(src), 'narrow detection present')
// Narrow keeps the filmstrip (paging lives there — the toolbar has no prev/next) but shrinks the thumbs.
assert(/THUMB_W_NARROW\s*=\s*\d+/.test(src), 'narrow thumb width constant present')
assert(/const thumbW = narrow \? THUMB_W_NARROW : THUMB_W/.test(src), 'thumbs shrink when narrow')
assert(!/display: narrow \? 'none'/.test(src), 'filmstrip stays visible when narrow')
assert(!/aria-label="Previous page"/.test(src) && !/aria-label="Next page"/.test(src), 'no paging buttons in the toolbar')
assert(!/Reset zoom/.test(src), 'no reset-zoom button')
// The deck toolbar belongs on the header row (beside export), and each thumbnail can delete its page.
assert(/createPortal/.test(src) && /toolbarHost \? createPortal\(toolbarEl, toolbarHost\)/.test(src), 'toolbar is portalled into the header slot')
assert(/deletePageAt/.test(src) && /delete this page|Delete this page/.test(src), 'per-thumbnail delete present')
// Deleting a page must not rebuild the document (that drops a live deck's runtime + .deck wrapper)
// and must clear the in-flight edit freeze, or the stage keeps showing the removed page.
assert(/removePageInPlace\(liveHtml, idx\)/.test(src) && /movePageInPlace\(liveHtml, from, to\)/.test(src), 'page delete/move are in-place')
assert(/const resetStageEdit = useCallback/.test(src) && /resetStageEdit\(\)/.test(src), 'structural ops reset the stage edit freeze')
assert(!/insertHtmlPage/.test(src), 'insert-page removed')
// Committing a text edit must be in-place too: rebuildHtml() rebuilds the whole body and so
// drops a live deck's `.deck` wrapper + inlined runtime <script>, degrading the deck to the
// static fallback on the first keystroke.
assert(/replacePageInPlace\(liveHtmlRef\.current/.test(src), 'edit commit replaces the page in place')
assert(!/rebuildHtml/.test(src), 'edit commit does not rebuild the whole body')
// Toolbar: text editing only - no quote/link/image/table/insert, no page counter.
assert(!/formatBlock', '<blockquote>'/.test(src), 'quote button removed')
assert(!/'createLink'/.test(src) && !/handleLinkStage/.test(src), 'link button removed')
assert(!/accept = 'image\/\*'/.test(src) && !/handleImageStage/.test(src), 'image button removed')
assert(!/<table><thead>/.test(src), 'table button removed')
assert(!/插入页/.test(src), 'insert-page button removed')
assert(!/第 \$\{safeIdx \+ 1\}/.test(src), 'page counter removed from the toolbar')
assert(/FONT_SIZES/.test(src) && /FONT_FAMILIES/.test(src) && /runStyle/.test(src), 'font family + size controls present')
// Word-style palette, not a raw colour wheel input.
assert(/COLOR_PRESETS/.test(src) && /ColorPicker/.test(src) && /onChangeComplete/.test(src), 'palette colour picker present')
assert(!/type="color"/.test(src), 'no raw colour input')
assert(/styleRuns/.test(src) && /function applyStyle/.test(src), 'bridge applies font size/colour to the selection')
// The filmstrip must fit its own padding + card chrome, else the thumbs bleed right.
assert(/width: thumbW \+ 48/.test(src) && /overflowX: 'hidden'/.test(src), 'filmstrip sized to its content')
// Cards must not stretch (a stretched card left-aligns the thumb: 11px left vs ~28px right).
assert(/alignItems: 'center'/.test(src), 'filmstrip centres its cards')
assert(/boxSizing: 'border-box', width: thumbW \+ 10/.test(src), 'card is exactly thumb + chrome wide')
// Any canvas ratio: the stage letterboxes with min() and the thumb height is derived from the ratio.
assert(/thumbH = Math\.round\(\(thumbW \* canvas\.h\) \/ canvas\.w\)/.test(src), 'thumb height follows the canvas ratio')
assert(/Math\.min\(w \/ canvas\.w, h \/ canvas\.h, 1\)/.test(src), 'stage scale letterboxes any ratio')
// The bridge must move the deck by itself, not only via the runtime hash handler.
assert(/classList\.toggle\('is-active',\s*i\s*===\s*n\s*-\s*1\)/.test(src), 'bridge toggles is-active directly')
assert(/classList\.toggle\('is-prev',\s*i\s*===\s*n\s*-\s*2\)/.test(src), 'bridge also sets is-prev')
// Canvas detection must read the DOM: the inlined runtime.js documents
// `<div class="deck" data-w="1080" data-h="1440">` in a comment, and a text scan turned a 16:9
// deck into a 3:4 canvas (measured live: thumbs 160x213, stage 1080x1440).
{
  const fn = htmlSrc.slice(htmlSrc.indexOf('function detectCanvasIn'), htmlSrc.indexOf('// ── Exports ──'))
  assert(/new DOMParser|doc\.querySelector/.test(fn) || /querySelector\('\.deck'\)/.test(fn), 'canvas detection reads the parsed DOM')
  assert(/querySelector\('\.deck'\)/.test(fn), 'canvas detection reads the real .deck element')
  assert(!/\/data-w=\[/.test(fn), 'canvas detection must not scan raw text for data-w')
}
// live path: no contentDocument access, sync over the injected postMessage bridge
assert(/injectDeckBridge/.test(src), 'bridge injection exists')
assert(/__fatiaoGoto/.test(src) && /__fatiaoDeck/.test(src), 'bridge carries slide sync both ways')
// The deck must not open windows or go fullscreen from inside the editor: S and F are swallowed.
assert(!/__fatiaoPresenter/.test(src), 'no presenter channel left')
assert(/FATIAO_DEAD_KEYS/.test(src) && /'ArrowRight':1/.test(src) && /'Escape':1/.test(src),
  'bridge swallows every deck runtime key (the editor has no shortcuts)')
assert(!/setPresenter|const \[presenter/.test(src), 'presenter overlay removed')
// Live decks keep the formatting toolbar and gain an edit toggle (commands go over the bridge).
assert(!/\{!isLive && tBtn\('/.test(src), 'toolbar is not gated to the static path')
assert(/__fatiaoCmd: cmd/.test(src), 'toolbar commands travel over the bridge')
// No toolbar edit toggle: the deck turns editable on the first click inside it (its runtime's
// overview grid clones the slides, so page toggling must target .deck > .slide only).
assert(!/toggleLiveEdit|liveEditing/.test(src), 'no edit toggle in the toolbar')
assert(/addEventListener\('click', function\(\)\{/.test(src) && /contentEditable = 'true'/.test(src), 'click inside the deck starts editing')
// Focus the editable host in the same breath: contentEditable without focus silently drops every
// keystroke (measured: beforeinput/input never fired, real keys inserted nothing).
assert(/contentEditable = 'true'; document\.body\.focus\(\)/.test(src), 'click-to-edit also focuses the editable host')
// The editing guard must sit on BODY with bubble, not on window/capture: stopping the key event
// before it reaches the editable element kills text insertion (measured: insertText worked,
// real key events did not).
assert(/function guardEditingKeys\(\)\{/.test(src) && /document\.body\.addEventListener\('keydown'/.test(src), 'editing guard listens on body')
// Committing on every keystroke re-rendered the filmstrip (and the shell) per character, which read
// as a flicker while typing. The static edit path must debounce; blur/Escape flush first.
assert(/commitTimerRef\.current = setTimeout\(\(\) => \{ commitTimerRef\.current = null; commit\('text'\) \}, 500\)/.test(src), 'typing commits on a debounce')
assert(!/const onInput = \(\) => \{ dirtyRef\.current = true; commit\('text'\) \}/.test(src), 'static edit no longer commits per keystroke')
assert(/const clearCommitTimer = useCallback/.test(src) && /clearCommitTimer\(\)\s*\n\s*commit\('text'\)/.test(src), 'blur clears the pending commit before saving')
// The bridge snapshots only when it observes editing true → false, so the deck's request to leave
// must be answered by the parent or the edits never reach the artifact.
assert(/__fatiaoEdit === false[\s\S]{0,260}postMessage\(\{ __fatiaoEdit: false \}/.test(src), 'deck Escape request is acknowledged so the snapshot fires')
assert(!/if \(editing\) \{ if \(e\.key === 'Escape'\)/.test(src), 'editing no longer swallows keys at window/capture level')
assert(/function slides\(\)\{/.test(src) && /closest\('\.overview'\)/.test(src), 'bridge toggles real slides, not overview clones')
assert(/function activeEl\(\)/.test(src), 'bridge reads the active slide from the filtered list')
// The injected bridge must PARSE. A stray escape (a template-literal newline inside a JS string
// literal) once shipped a bridge with a syntax error: the element was in the DOM but the script
// never ran, so thumbnail clicks silently did nothing.
{
  const start = src.indexOf('const DECK_BRIDGE_SCRIPT = ')
  const open = src.indexOf('`', start)
  const close = src.indexOf('`', open + 1)
  assert(open > -1 && close > open, 'bridge template is extractable')
  // Evaluate the template literal itself: a raw slice keeps the source's escapes (\\/ etc.)
  // and would report false syntax errors.
  let emitted = ''
  try { emitted = new Function('return `' + src.slice(open + 1, close) + '`')() } catch { emitted = '' }
  assert(emitted.length > 0, 'bridge template evaluates')
  const code = emitted.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '')
  let parseError = ''
  try { new Function(code) } catch (e) { parseError = e.message }
  assert(!parseError, 'bridge parses as JavaScript: ' + parseError)
}
assert(/__fatiaoContent/.test(src) && /function snapshot\(\)/.test(src), 'edit mode returns a snapshot')
assert(/__fatiaoEdit: false/.test(src), 'leaving a page closes the edit session')
assert(/postMessage\(\{ __fatiaoGoto: selectedIndexRef\.current \}/.test(src), 'a reloaded live deck returns to the current page')
assert(/e\.source !== frame\.contentWindow/.test(src), 'message listener verifies the frame source')
assert(/postMessage\(\{ __fatiaoGoto: i \}/.test(src), 'filmstrip click posts to the deck')
assert(!/win\.location\.hash/.test(src), 'no cross-origin location.hash writes')
assert(!/win\.addEventListener\('hashchange'/.test(src), 'no cross-origin hashchange listener')
assert(src.includes('onLoad={handleStageLoad}') || src.includes('onLoad={ handleStageLoad }'), 'live iframe has onLoad handler')
// thumb CSS specifics (now built by deckHtml so the probe can exercise them without React)
assert(/body\{transform:scale\(/.test(htmlSrc), 'thumb CSS scales via body-level transform')
assert(!/body>\*\{transform:scale\(/.test(htmlSrc), 'thumb CSS must NOT contain body>*{transform')
// background:transparent must not be on html/body in thumb CSS
{
  const thumbBlock = htmlSrc.slice(htmlSrc.indexOf('ft-webdeck-thumb-style'), htmlSrc.indexOf('ft-webdeck-thumb-style')+1200)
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
// The stage/thumbnail chrome must not paint over the deck's own page background. An injected
// `html,body{background:var(--bg,#fff)!important}` beat the deck whenever the deck names its tokens
// something else (measured: --ink/--ink2 deck kept its dark page in the PDF and lost it in the
// stage, because the fallback #fff won). The white host canvas behind the iframe is the fallback.
assert(!/st\.textContent = '[^']*background/.test(src), 'the injected stage style sets no background')
assert(/st\.textContent = 'html,body\{margin:0!important;padding:0!important;overflow:hidden!important\}'/.test(src) || /st\.textContent = 'html,body\{margin:0!important;padding:0!important;overflow:hidden!important\}'/.test(htmlSrc),
  'stage chrome still normalises the page box')

// ── Open-path performance (the reported blank stage) ──
// ONE parse per open: the editor derives head/canvas/pages from the prepared deck, and the page
// list is memoized on the html string instead of re-split on every render.
assert(/useMemo\(\(\) => prepareDeck\(liveHtml\), \[liveHtml\]\)/.test(src), 'deck is prepared once per html string')
assert(/useMemo\(\(\) => splitHtmlPages\(liveHtml\), \[liveHtml\]\)/.test(src), 'page split is memoized, not re-run per render')
assert(/const headHtml = prepared\.headHtml\b/.test(src), 'stage head comes from the prepared deck')
assert(/splitHtmlPages\(liveHtml\)/.test(src) && !/const pages: HtmlPage\[\] = splitHtmlPages/.test(src), 'no unmemoized page split in the render body')
// Thumbnails: the first THUMB_SYNC paint synchronously, the rest hydrate on idle.
assert(/const THUMB_SYNC = \d+/.test(src) && /const THUMB_IDLE_BATCH = \d+/.test(src), 'thumbnail budget constants present')
assert(/const \[readyThumbs, setReadyThumbs\] = useState\(THUMB_SYNC\)/.test(src), 'initial thumbnail budget is bounded')
assert(/if \(readyThumbs >= n\) return/.test(src) && /scheduleIdle\(/.test(src), 'remaining thumbnails hydrate on idle')
assert(/i < readyThumbs \?/.test(src), 'thumbnails past the budget render a skeleton')
assert(/className="ft-webdeck-thumb-skeleton"/.test(src), 'thumbnail loading skeleton present')
assert(/className="ft-webdeck-stage-skeleton"/.test(src) && /setStageReady\(true\)/.test(src), 'stage shows a loading skeleton until it loads')
// Thumbnails are built from the already-parsed section — no DOMParser per slide (the O(N^2) parse).
assert(/thumbSrcDocFromSection\(p\.element, headHtml, canvas\.w, canvas\.h, thumbW\)/.test(src), 'thumbnails reuse the parsed section')
assert(/thumbSrcDocFromPage\(p\.outerHtml, headHtml/.test(src), 'whole-body fallback still available')
{
  const fn = htmlSrc.slice(htmlSrc.indexOf('export function thumbSrcDocFromSection'), htmlSrc.indexOf('export function thumbSrcDocFromPage'))
  assert(!/new DOMParser/.test(fn), 'thumbSrcDocFromSection must not re-parse the document')
}
assert(/\bpreparedCache\b/.test(htmlSrc) && /\bgetDeckDoc\b/.test(htmlSrc), 'prepared deck is memoized on the html string')
assert(/element: el,/.test(pagesSrc), 'splitHtmlPages exposes the parsed section for O(1) thumbnails')
console.log('WebDeckEditor.selfcheck PASS')
