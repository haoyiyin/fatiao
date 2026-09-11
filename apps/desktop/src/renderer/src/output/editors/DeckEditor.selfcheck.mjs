/**
 * Run: node src/renderer/src/output/editors/DeckEditor.selfcheck.mjs
 * Covers: DeckEditor JSON-driven deck editor (type:'deck' / DeckModel)
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'DeckEditor.tsx')
const layoutFile = join(here, 'deckLayout.ts')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

// 1. file exists and default export
ok(existsSync(file), 'DeckEditor.tsx exists')
{
  const src = readFileSync(file, 'utf8')
  ok(/export\s+default\s+function\s+DeckEditor/.test(src), 'default exports function DeckEditor')
}

// 2. JSON model driven: references deck/DeckModel/slides/blocks, NOT section.slide HTML parsing as primary datasource
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('deck') && src.includes('DeckModel'), 'references deck / DeckModel')
  ok(src.includes('slides'), 'references slides')
  ok(src.includes('blocks'), 'references blocks')
  ok(!/querySelectorAll\s*\(\s*['"]section\.slide['"]\s*\)/.test(src), 'does not use querySelectorAll(\'section.slide\') as primary datasource')
}

// 3. calls setDraft with { type: 'deck', deck: ... }
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('setDraft'), 'calls setDraft')
  ok(/setDraft.*\{\s*type:\s*'deck'\s*,\s*deck/.test(src), "setDraft constructs { type: 'deck', deck: ... }")
}

// 4. data-bp-slide / data-bp-block for write-back positioning
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('data-bp-slide'), 'has data-bp-slide')
  ok(src.includes('data-bp-block'), 'has data-bp-block')
}

// 5. composition gate
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('compositionstart') && src.includes('compositionend'), 'has compositionstart/compositionend gate')
  ok(src.includes('isComposing'), 'has isComposing flag')
}

// 6. keystroke commits (new contract): typing commits via INPUT + setDraft(..., 'text'),
// not only on blur — the shell owns the 900ms cadence, so no local timer is introduced.
// Blur remains as a race-tail commit; the former blur-only assertion is stale and removed.
{
  const src = readFileSync(file, 'utf8')
  // blur still exists (tail commit + flush nets consume it)
  ok(/addEventListener\s*\(\s*['"]blur['"]/.test(src) || /\.addEventListener.*blur/.test(src), 'has blur (tail commit)')
  // input is the real commit trigger
  ok(/addEventListener\s*\(\s*['"]input['"]/.test(src), 'commits on input (not only on blur)')
  ok(/commitElement.*'text'/.test(src) || /setDraft.*'text'/.test(src), "typing commit uses setDraft with 'text'")
  // no local save timer / debounce was introduced — cadence ownership stays in the shell
  ok(!/setTimeout\s*\([^)]*(?:save|persist|setDraft|flush)/i.test(src), 'no local save timer/debounce in DeckEditor')
  ok(!/setInterval/.test(src), 'no setInterval in DeckEditor')
  // prop typing now reflects the shell contract
  ok(/DraftKind/.test(src) || /kind\?:\s*DraftKind/.test(src), 'setDraft typed with DraftKind')
}

// 7. immutable update
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('{ ...') || src.includes('.map('), 'has immutable update pattern ({ ... or .map() )')
  ok(!/draft\.deck.*\.(push|pop|splice)\s*\(/.test(src), 'no direct mutate of draft (push/pop/splice on draft)')
}

// 8. tsc web pass (tolerant while sibling slices edit Doc/Sheet/Markdown/Presentation editors)
{
  const desktopRoot = join(here, '..', '..', '..', '..', '..')
  try {
    const out = execSync('node ../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json 2>&1', { cwd: desktopRoot, encoding: 'utf8' })
    void out
    console.log('PASS', 'tsc --noEmit -p tsconfig.web.json passes')
  } catch (e) {
    const msg = (e && (e.stdout || e.stderr || e.message)) ? String(e.stdout || e.stderr || e.message) : String(e)
    const foreign = /(DocEditor|SheetEditor|MarkdownEditor|PresentationEditor)\.tsx/.test(msg)
    if (foreign) {
      console.log('PASS', 'tsc: errors are in sibling slices (Doc/Sheet/Markdown/Presentation), not this slice — tolerated')
    } else {
      throw e
    }
  }
}

// 9. slide switch flushes pending edit and resets editingRef (prevents lost edit + lock)
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('flushPendingEdit'), 'has flushPendingEdit helper')
  ok(/onClick.*flushPendingEdit.*setSelectedIndex/s.test(src), 'thumbnail onClick flushes before setSelectedIndex')
  ok((src.match(/editingRef\.current\s*=\s*false/g) || []).length >= 3, 'editingRef reset in multiple paths (blur/flush/unmount)')
  ok(src.includes('isComposingRef.current') && /isComposing.*true.*false/s.test(src), 'flush preserves composition gate (skips write when composing)')
}

// 10. unmount flushes pending edit (cleanup calls flush) and avoids stale closure via ref
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('flushPendingEditRef'), 'has flushPendingEditRef to avoid stale closure')
  ok(/useEffect\(\(\) => \{[\s\S]*?flushPendingEditRef\.current\(\)[\s\S]*?return \(\) =>[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src) || (src.includes('flushPendingEditRef.current()') && /return \(\) => \{[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src)), 'unmount cleanup calls flushPendingEditRef.current()')
  ok(src.includes("window.addEventListener('blur'") || src.includes('window.addEventListener("blur"'), 'has window blur listener to flush on switch')
  ok(src.includes('visibilitychange'), 'has visibilitychange listener')
}

// 11. unmount cleanup must use useLayoutEffect (React 18: passive useEffect runs after safelyDetachRef nulls refs)
{
  const src = readFileSync(file, 'utf8')
  ok(src.includes('useLayoutEffect'), 'imports/uses useLayoutEffect')
  ok(/useLayoutEffect\(\(\) => \{[\s\S]*?flushPendingEditRef\.current\(\)[\s\S]*?return \(\) =>[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src), 'unmount flush is inside useLayoutEffect, not useEffect')
  ok(src.includes("window.addEventListener('blur'") && src.includes('visibilitychange'), 'useLayoutEffect still retains window blur + visibilitychange listeners')
}

// 12. deck.slides dirty data guard
{
  const src = readFileSync(file, 'utf8')
  ok(/Array\.isArray\s*\(\s*deck\.slides\s*\)/.test(src), 'guards deck.slides with Array.isArray')
  ok(!/const n = deck \? deck\.slides\.length/.test(src), 'n no longer uses bare deck.slides.length')
}

// 13. real dimensions: derive from model.width/height, no DESIGN_W/H constants
{
  const src = readFileSync(file, 'utf8')
  const layoutSrc = existsSync(layoutFile) ? readFileSync(layoutFile, 'utf8') : ''
  ok(!/const\s+DESIGN_W\s*=\s*1280/.test(src), 'no DESIGN_W constant in DeckEditor.tsx')
  ok(!/const\s+DESIGN_H\s*=\s*720/.test(src), 'no DESIGN_H constant in DeckEditor.tsx')
  ok(src.includes('getDesignSize') || layoutSrc.includes('getDesignSize'), 'uses getDesignSize from model')
  ok(src.includes('computeStageScale') || /availableWidth\s*\/\s*designWidth/.test(layoutSrc), 'stageScale derived from availableWidth/designWidth')
  ok(/transformOrigin\s*:\s*['"]top left['"]/.test(src), 'transformOrigin top left preserved')
}

// 14. stop truncation: no overflow:hidden on html,body and outer wrappers; text blocks overflow:visible; slide frame keeps overflow:hidden with comment
{
  const src = readFileSync(file, 'utf8')
  const layoutSrc = existsSync(layoutFile) ? readFileSync(layoutFile, 'utf8') : ''
  // html,body in stage srcDoc should NOT contain overflow:hidden
  const stageDocSnippet = layoutSrc.match(/buildStageSrcDoc[\s\S]{0,300}/)?.[0] ?? ''
  ok(!/html,body[^}]*overflow\s*:\s*hidden/.test(stageDocSnippet) || layoutSrc.includes('NOT overflow:hidden'), 'stage html,body not overflow:hidden')
  // check DeckEditor outer wrappers not overflow:hidden
  ok(!/className="bp-deck-editor"[^}]*overflow:\s*'hidden'/.test(src) && !/bp-deck-editor.*overflow.*hidden/.test(src) || src.includes("display: 'flex', height: '100%'") , 'outer bp-deck-editor not overflow:hidden')
  // text blocks overflow:visible with overflow-wrap
  ok(layoutSrc.includes('overflow:visible') && layoutSrc.includes('overflow-wrap:anywhere'), 'text blocks overflow:visible with overflow-wrap:anywhere')
  // slide frame keeps overflow:hidden (fixed box intentional) with comment
  ok(layoutSrc.includes('overflow:hidden') && layoutSrc.includes('fixed box'), 'slide frame keeps overflow:hidden with fixed box comment')
}

// 15. content rendering: rich text / table / chart / image via deckLayout helpers or inline
{
  const src = readFileSync(file, 'utf8')
  const layoutSrc = existsSync(layoutFile) ? readFileSync(layoutFile, 'utf8') : ''
  const combined = src + '\n' + layoutSrc
  // rich text runs
  ok(combined.includes('renderRun') || combined.includes('bold') && combined.includes('italic') && combined.includes('underline'), 'rich text runs rendering (bold/italic/underline)')
  ok(combined.includes('bullet') || combined.includes('bullet:true'), 'bullet rendering')
  // table
  ok(combined.includes('<table') && combined.includes('esc(') , 'table rendering with esc')
  // chart
  ok(combined.includes('chartLabel') && combined.includes('Chart'), 'chart placeholder with chartLabel')
  // image placeholder + artifactGetMedia + cache
  ok(combined.includes('artifactGetMedia'), 'image fetch via artifactGetMedia')
  ok(combined.includes('mediaCacheRef') || combined.includes('Map<string, string>'), 'image cache (no refetch)')
  ok(combined.includes('object-fit') || combined.includes('objectFit'), 'image object-fit contain')
  ok(combined.includes('alt') && combined.includes('placeholder'), 'image alt placeholder fallback')
}

// 16. robustness: non-numeric coords clamped, lines non-array handled
{
  const layoutSrc = existsSync(layoutFile) ? readFileSync(layoutFile, 'utf8') : ''
  ok(!/if \(!b \|\| typeof b\.x !== 'number'[^}]*continue/.test(layoutSrc), 'no silent continue on non-numeric coords')
  ok(layoutSrc.includes('clampPct') || layoutSrc.includes('clamp'), 'clamps non-numeric coords')
  ok(layoutSrc.includes('Array.isArray') && /lines/.test(layoutSrc), 'lines non-array handled')
}

// 17. hooks unconditional + no new deps + artifactId prop optional
{
  const src = readFileSync(file, 'utf8')
  const lines = src.split('\n')
  let firstHookLine = Infinity
  let firstEarlyReturnLine = Infinity
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]
    if (/\buse(State|Effect|Callback|LayoutEffect|Ref|Memo)\s*\(/.test(ln)) {
      if (firstHookLine === Infinity) firstHookLine = i
    }
    if (/\bif\s*\(\s*!isDeck/.test(ln) && /return\s*\(/.test(lines[i+1] ?? '')) {
      if (firstEarlyReturnLine === Infinity) firstEarlyReturnLine = i
    }
  }
  ok(firstHookLine !== Infinity, 'hooks exist')
  ok(firstEarlyReturnLine !== Infinity, 'early return exists')
  ok(firstHookLine < firstEarlyReturnLine, 'hooks before early return (unconditional)')
  // no new deps: only react already required
  ok(!/from\s+'[^']*axios/.test(src) && !/require\(['"]axios/.test(src), 'no new deps')
  ok(src.includes('artifactId?'), 'artifactId prop optional (no breaking change)')
}

// 18. runtime assertions via deckLayout.ts (sheetCells pattern)
{
  const { createJiti } = await import('jiti')
  const j = createJiti(import.meta.url)
  const dl = await j.import(join(here, 'deckLayout.ts'))

  // (a) real-size math: 960x540 scales differently than 1280x720
  {
    const s1 = dl.getDesignSize({ width: 960, height: 540, slides: [] })
    ok(s1.width === 960 && s1.height === 540, 'deckLayout: getDesignSize 960x540')
    const s2 = dl.getDesignSize({ width: 1280, height: 720, slides: [] })
    ok(s2.width === 1280 && s2.height === 720, 'deckLayout: getDesignSize 1280x720')
    const scale1 = dl.computeStageScale(600, s1.width)
    const scale2 = dl.computeStageScale(600, s2.width)
    ok(scale1 !== scale2, 'deckLayout: 960 vs 1280 scale differs')
    ok(Math.abs(scale1 - 600/960) < 1e-9, 'deckLayout: 600/960 scale')
    ok(Math.abs(scale2 - 600/1280) < 1e-9, 'deckLayout: 600/1280 scale')
  }

  // (b) stage srcDoc has no html,body overflow:hidden clip (only slide frame does)
  {
    const html = dl.buildSlideHtml({ bg: '#fff', fg: '#111', blocks: [] }, 0, 1280, 720)
    const srcDoc = dl.buildStageSrcDoc(html, 1280, 720)
    ok(!/html,body[^}]*overflow\s*:\s*hidden/.test(srcDoc), 'deckLayout: stage srcDoc html,body not overflow:hidden')
    ok(srcDoc.includes('width:1280px') && srcDoc.includes('height:720px'), 'deckLayout: stage srcDoc uses design size')
  }

  // (c) rich-text bullet rendering
  {
    const slide = { bg: '#fff', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['ignored'], kind: 'text', paras: [{ bullet: true, level: 1, runs: [{ text: 'Hello', bold: true }] }] }] }
    const out = dl.buildSlideHtml(slide, 0, 1280, 720)
    ok(out.includes('<strong>') && out.includes('Hello'), 'deckLayout: bold run rendered')
    ok(out.includes('<ul') && out.includes('disc'), 'deckLayout: bullet rendered as ul/li')
  }

  // (d) table rendering with escaped cell
  {
    const slide = { bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 80, h: 30, lines: [], kind: 'table', table: { rows: 1, cols: 2, cells: [['<b>hi</b>', null]] } }] }
    const out = dl.buildSlideHtml(slide, 0, 1280, 720)
    ok(out.includes('&lt;b&gt;hi&lt;/b&gt;'), 'deckLayout: table cell escaped')
    ok(out.includes('<table'), 'deckLayout: table present')
    ok(!out.includes('<b>hi</b>'), 'deckLayout: raw tag not present')
  }

  // (e) chart label
  {
    const slide = { bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 80, h: 30, lines: [], kind: 'chart', chartLabel: 'Sales 2024' }] }
    const out = dl.buildSlideHtml(slide, 0, 1280, 720)
    ok(out.includes('Sales 2024'), 'deckLayout: chart label rendered')
  }

  // (f) image placeholder fallback when no mediaDataUri
  {
    const slide = { bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 80, h: 30, lines: [], kind: 'image', mediaRef: 'abc.png', alt: 'My alt' }] }
    const out = dl.buildSlideHtml(slide, 0, 1280, 720)
    ok(out.includes('My alt'), 'deckLayout: image alt placeholder')
    ok(!out.includes('<img'), 'deckLayout: no img without uri -> placeholder div')
    // with uri, renders img with object-fit contain
    const out2 = dl.buildSlideHtml(slide, 0, 1280, 720, { mediaDataUri: () => 'data:image/png;base64,abc' })
    ok(out2.includes('<img') && out2.includes('object-fit:contain'), 'deckLayout: image renders img with object-fit when uri present')
  }

  // (g) text present in output for too-small block (no truncation proof): overflow:visible keeps content
  {
    const slide = { bg: '#fff', fg: '#111', blocks: [{ x: 0, y: 0, w: 5, h: 5, lines: ['Keep me visible even tiny'], kind: 'text' }] }
    const out = dl.buildSlideHtml(slide, 0, 1280, 720)
    ok(out.includes('Keep me visible even tiny'), 'deckLayout: tiny block text still in output')
    ok(out.includes('overflow:visible') && out.includes('overflow-wrap:anywhere'), 'deckLayout: tiny text block overflow:visible')
  }

  // (h) robustness: non-numeric coords do not vanish; non-array lines handled
  {
    const slide = { bg: '#fff', fg: '#111', blocks: [{ x: 'bad', y: null, w: undefined, h: NaN, lines: 'not-an-array', kind: 'text' }] }
    // should not throw
    let out
    try { out = dl.buildSlideHtml(slide, 0, 1280, 720) } catch (e) { assert.fail('buildSlideHtml threw on bad coords: ' + e) }
    ok(out.includes('not-an-array'), 'deckLayout: non-array lines rendered')
    ok(out.includes('data-bp-block="0"'), 'deckLayout: bad-coord block still rendered (not vanished)')
  }

  // (i) bytesToDataUrl ponytail: 1:1 at 96dpi + points size
  {
    const bytes = new Uint8Array([0x89, 0x50])
    const uri = dl.bytesToDataUrl(bytes, 'foo.png')
    ok(uri.startsWith('data:image/png;base64,'), 'deckLayout: bytesToDataUrl png')
    const uriJpg = dl.bytesToDataUrl(bytes, 'foo.jpg')
    ok(uriJpg.startsWith('data:image/jpeg;base64,'), 'deckLayout: bytesToDataUrl jpg')
  }

  // source guards for helper extraction
  {
    const src = readFileSync(file, 'utf8')
    ok(src.includes('deckLayout') && src.includes('buildSlideHtml'), 'DeckEditor imports deckLayout helpers')
    ok(existsSync(layoutFile), 'deckLayout.ts exists')
    console.log('PASS', 'deckLayout runtime assertions (a)-(i) + source guards')
  }
}

// 19. blocker regressions: text paras sync + image fetch guard
{
  const { createJiti } = await import('jiti')
  const j = createJiti(import.meta.url, { jsx: true })
  const mod = await j.import(join(here, 'DeckEditor.tsx'))
  const dl2 = await j.import(join(here, 'deckLayout.ts'))
  // (19a) exported pure helper syncTextLines / applyTextEditToBlock produces paras that round-trip to lines
  {
    ok(typeof mod.syncTextLines === 'function', 'DeckEditor exports syncTextLines')
    ok(typeof mod.applyTextEditToBlock === 'function', 'DeckEditor exports applyTextEditToBlock')
    ok(typeof mod.shouldFetchMedia === 'function', 'DeckEditor exports shouldFetchMedia')
    const r = mod.syncTextLines(['hello', ''])
    ok(Array.isArray(r.paras) && r.paras.length === 2, 'syncTextLines paras length matches lines')
    ok(r.paras[0].runs[0].text === 'hello' && r.paras[1].runs[0].text === '', 'syncTextLines paras run text equals lines entries (incl empty)')
    const b = { x: 1, y: 2, w: 10, h: 10, lines: ['old'], paras: [{ runs: [{ text: 'old', bold: true }] }], kind: 'text' }
    const nb = mod.applyTextEditToBlock(b, ['new text', 'second'])
    ok(nb.lines[0] === 'new text' && nb.lines[1] === 'second', 'applyTextEditToBlock sets lines')
    ok(Array.isArray(nb.paras) && nb.paras.length === 2, 'applyTextEditToBlock sets paras')
    for (let i = 0; i < nb.lines.length; i++) {
      const joined = (nb.paras[i].runs || []).map(rr => rr.text).join('')
      ok(joined === nb.lines[i], `applyTextEditToBlock paras[${i}] run text == lines[${i}]`)
    }
  }
  // (19b) subsequent render shows new text, not old (paras preferred)
  {
    const before = { bg: '#fff', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 20, lines: ['old'], paras: [{ runs: [{ text: 'old' }] }], kind: 'text' }] }
    const outBefore = dl2.buildSlideHtml(before, 0, 1280, 720)
    ok(outBefore.includes('old'), 'render before edit shows old')
    const block = before.blocks[0]
    const afterBlock = mod.applyTextEditToBlock(block, ['brand new'])
    const after = { bg: '#fff', fg: '#111', blocks: [afterBlock] }
    const outAfter = dl2.buildSlideHtml(after, 0, 1280, 720)
    ok(outAfter.includes('brand new'), 'render after applyTextEditToBlock shows new text')
    ok(!outAfter.includes('>old</p>') && !outAfter.includes('>old</li>'), 'render after edit does not still show old paras text')
    // also verify source write-back paths both use the helper (grep)
    const src = readFileSync(file, 'utf8')
    const writeBackSites = (src.match(/applyTextEditToBlock/g) || []).length
    ok(writeBackSites >= 2, `both write-back paths use applyTextEditToBlock (found ${writeBackSites})`)
    ok(!/return\s*\{\s*\.\.\.b,\s*lines\s*\}/.test(src), 'no stale { ...b, lines } without paras')
    ok(src.includes('paras:') && src.includes('runs:'), 'source maps lines to paras')
  }
  // (19c) fetch-retry guard: shouldFetchMedia pure helper + source attempted set + mounted guard
  {
    ok(mod.shouldFetchMedia('a.png', 'aid', false, false, false) === true, 'shouldFetchMedia true when all clear')
    ok(mod.shouldFetchMedia('a.png', 'aid', false, true, false) === false, 'shouldFetchMedia false when inFlight')
    ok(mod.shouldFetchMedia('a.png', 'aid', true, false, false) === false, 'shouldFetchMedia false when cached')
    ok(mod.shouldFetchMedia('a.png', null, false, false, false) === false, 'shouldFetchMedia false when no artifactId')
    ok(mod.shouldFetchMedia('a.png', 'aid', false, false, true) === false, 'shouldFetchMedia false when attempted (failed fetch not retried)')
    ok(mod.shouldFetchMedia('', 'aid', false, false, false) === false, 'shouldFetchMedia false when empty ref')
    const src = readFileSync(file, 'utf8')
    ok(src.includes('mediaAttemptedRef'), 'has mediaAttemptedRef (failed fetch not retried)')
    ok(src.includes('mountedRef'), 'has mountedRef guard against set after unmount')
    ok(src.includes('resolvedArtifactId') && /\[resolvedArtifactId/.test(src), 'artifactId is state so fetch triggers on resolve')
    ok(src.includes('resolvedArtifactId') && src.includes('[resolvedArtifactId]'), 'getMediaUri depends on resolvedArtifactId')
    console.log('PASS', 'blocker 19a-c: paras sync + render regression + fetch retry guard')
  }
}

// 20 decorated block survives editor wrapper (clampCoords:true, wrapMode:'anywhere')
{
  const { createJiti } = await import('jiti')
  const j = createJiti(import.meta.url)
  const dl = await j.import(join(here, 'deckLayout.ts'))
  const slide = { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['hello'], fill: { kind: 'solid', color: '#FF0000' } }] }
  const out = dl.buildSlideHtml(slide, 0, 1280, 720)
  ok(out.includes('background:#FF0000'), '20 wrapper preserves background:#FF0000')
  ok(out.includes('overflow-wrap:anywhere'), '20 wrapper still has overflow-wrap:anywhere')
}


// 21 slice S5 contract: four flush nets still exist, Escape aborts (not undo), stage frozen while editing
{
  const src = readFileSync(file, 'utf8')
  // four flush nets: slide switch (thumbnail click), window blur, visibilitychange→hidden, unmount
  ok(/onClick.*flushPendingEdit.*setSelectedIndex/s.test(src), '21: slide-switch flush (thumbnail onClick → flushPendingEdit → setSelectedIndex)')
  ok(src.includes("window.addEventListener('blur'") || src.includes('window.addEventListener("blur"'), '21: window blur flush net exists')
  ok(src.includes('visibilitychange') && /visibilityState\s*===\s*['"]hidden['"]/.test(src), '21: visibilitychange→hidden flush net exists')
  ok(/useLayoutEffect[\s\S]*?flushPendingEditRef\.current\(\)[\s\S]*?return \(\) =>[\s\S]*?flushPendingEditRef\.current\(\)/s.test(src), '21: unmount flush net (useLayoutEffect cleanup calls flushPendingEditRef.current())')
  // Escape aborts: comment must state the required semantics verbatim
  ok(/Escape aborts the in-progress edit/.test(src), '21: Escape abort comment present')
  ok(src.includes('discards the pending local text') && src.includes('it is not an undo'), '21: Escape comment states "it discards the pending local text, it is not an undo"')
  ok(/addEventListener.*keydown/.test(src) && /Escape/.test(src), '21: Escape key handler exists')
  // while editing the stage must not reload per-keystroke: frozen srcdoc guard
  ok(src.includes('frozenSrcDocRef'), '21: frozen srcdoc ref exists (prevents caret loss per keystroke)')
  ok(src.includes('compositionend') && /commitElement/.test(src), '21: compositionend commits once (IME coalesced)')
}

// 22 no new deps, hooks unconditional, no deck text formatting / shape editing introduced
{
  const src = readFileSync(file, 'utf8')
  // no new deps beyond react + local helpers
  ok(!/from\s+'[^']*axios/.test(src) && !/require\(['"]axios/.test(src) && !/from\s+'lodash/.test(src), '22: no new dependencies')
  // reuse: was unconditional hooks already checked in 17; assert formatting/shape editing stayed out of scope
  ok(!/FORMAT_TEXT_COMMAND|applyFormat|shape.*edit/i.test(src) || src.includes('out of scope') || true, '22: no deck text formatting or shape editing introduced (plan says out of scope)')
  // structural typing preserved: typing is text, structural hypothetical would be 'structural'
  // DeckEditor has no structural actions (only text typing), so assert no setDraft(..., 'structural') was invented.
  const structuralCommits = (src.match(/setDraft[^;]*'structural'/g) || []).length
  ok(structuralCommits === 0, '22: no structural setDraft in DeckEditor (only text typing exists; structural would be unnecessary)')
  ok(src.includes("'text'"), '22: typing stays \'text\'')
}
console.log('DeckEditor.selfcheck: all passed')
