/**
 * In-page measurement script for the host deck engine.
 *
 * Runs inside the offscreen Electron window via `webContents.executeJavaScript` and returns a JSON
 * string. It does the things only a real layout engine can do — resolve computed colours / type,
 * read boxes, walk ancestor backgrounds — and returns RAW values. Every threshold lives in
 * `gates.ts` (pure functions), so the gate rules stay unit-testable without a browser while the
 * computed-style facts come from Chromium exactly like `artifact/deckMeasure.ts`.
 *
 * Constraint: this is a template literal string, so NO backticks and NO `${` inside. The `$` of
 * `style.setProperty` is fine; `$` followed by `{` is not.
 */
export const MEASURE_JS = `(function(){
  var CJK = /[\\u3400-\\u9fff\\uf900-\\ufaff]/;
  var CJK_ADJ = /[\\u3400-\\u9fff\\uf900-\\ufaff][A-Za-z0-9]|[A-Za-z0-9][\\u3400-\\u9fff\\uf900-\\ufaff]/;
  var CJK_FAMILIES = ['noto sans sc','noto serif sc','noto sans cjk sc','noto serif cjk sc','source han sans sc','source han serif sc','source han sans tc','pingfang sc','pingfang tc','hiragino sans gb','hiragino sans tc','microsoft yahei','microsoft jhenghei','simsun','nsimsun','songti sc','heiti sc','stheiti','lihei pro','wenquanyi micro hei','sarasa gothic sc'];
  function clsOf(el){ var c = el.getAttribute('class') || ''; return c.split(/\\s+/).filter(Boolean); }
  function hasCls(el, list){ var toks = clsOf(el); for (var i=0;i<list.length;i++){ if (toks.indexOf(list[i]) >= 0) return true; } return false; }
  // Caption / chrome roles the type + contrast gates do not test (mirrors lint-deck.py's
  // _is_caption: class, tag, data-slot and ancestor tag, all exact tokens).
  var CAP_CLASSES = ['eyebrow','kicker','pill','pill-accent','dim','dim2','mono','img-cap','img-tag','deck-header','deck-footer','slide-number','progress-bar','badge','tag','label','caption','meta','source','unit','axis','legend','tick','footnote','note','small','chip','hint','timestamp','date','author','cite','ref','index','num','step-number','card-label','kbd','code','quote-mark','watermark'];
  var CAP_TAGS = ['small','sub','sup','code','pre','kbd','samp','time','footer','figcaption'];
  var CAP_ANCESTORS = ['figure','table','svg','pre','code','figcaption','blockquote'];
  var CAP_SLOTS = ['source','caption','label','eyebrow','kicker','unit','axis','legend','note','meta','footnote','tick','card-label','support'];
  function isCaptionEl(el, tag){
    var slot = (el.getAttribute('data-slot') || '').toLowerCase();
    if (slot && CAP_SLOTS.indexOf(slot) >= 0) return true;
    if (CAP_TAGS.indexOf(tag) >= 0) return true;
    if (hasCls(el, CAP_CLASSES)) return true;
    var cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement){
      if (CAP_ANCESTORS.indexOf((cur.tagName || '').toLowerCase()) >= 0) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function parseColor(v){
    if (!v) return null;
    if (v === 'transparent') return [0,0,0,0];
    var m = /rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\s\\/]+([\\d.]+))?\\s*\\)/.exec(v);
    if (!m) return null;
    return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), m[4] === undefined ? 1 : parseFloat(m[4])];
  }
  function over(fg, bg){ var a = fg[3]; return [fg[0]*a + bg[0]*(1-a), fg[1]*a + bg[1]*(1-a), fg[2]*a + bg[2]*(1-a), 1]; }
  function lum(c){
    function ch(x){ x = x/255; return x <= 0.03928 ? x/12.92 : Math.pow((x+0.055)/1.055, 2.4); }
    return 0.2126*ch(c[0]) + 0.7152*ch(c[1]) + 0.0722*ch(c[2]);
  }
  function contrastRatio(a, b){ var l1 = lum(a), l2 = lum(b); var hi = Math.max(l1,l2), lo = Math.min(l1,l2); return (hi+0.05)/(lo+0.05); }
  function ownText(el){
    var s = '';
    for (var i=0;i<el.childNodes.length;i++){ var n = el.childNodes[i]; if (n.nodeType === 3) s += n.textContent || ''; }
    return s.replace(/\\s+/g,' ').trim();
  }
  function allText(el){ var t = el.textContent || ''; return t.replace(/\\s+/g,' ').trim(); }
  function px(v){ var n = parseFloat(v); return isFinite(n) ? n : 0; }
  // The box the page is laid out against: the .deck canvas when present, else the slide itself.
  var deck = document.querySelector('.deck');
  var slides = [];
  if (deck) {
    for (var di=0; di<deck.children.length; di++){ var dc = deck.children[di]; if ((dc.tagName === 'SECTION' || dc.tagName === 'DIV') && /\\bslide\\b/.test(dc.className || '')) slides.push(dc); }
  } else {
    var all = document.querySelectorAll('section.slide');
    for (var ai=0; ai<all.length; ai++){ var sEl = all[ai]; var nested = false; for (var pe=sEl.parentElement; pe; pe=pe.parentElement){ if (pe.tagName === 'SECTION' && /\\bslide\\b/.test(pe.className || '')){ nested = true; break; } } if (!nested) slides.push(sEl); }
  }
  var out = { pages: [], deckSlides: slides.length, fontsReady: false, canvas: { w: 0, h: 0 } };
  if (!slides.length) return JSON.stringify(out);
  var firstRect = slides[0].getBoundingClientRect();
  out.canvas = { w: Math.round(firstRect.width), h: Math.round(firstRect.height) };
  if (document.fonts && document.fonts.status) out.fontsReady = document.fonts.status === 'loaded';
  function familyOf(sec){
    var fam = sec.getAttribute('data-family');
    if (fam) return 'family:' + fam.trim();
    var toks = {};
    var scan = [sec].concat([].slice.call(sec.querySelectorAll('*')));
    for (var i=0;i<scan.length;i++){ var cl = clsOf(scan[i]); for (var j=0;j<cl.length;j++) toks[cl[j]] = 1; }
    return 'sig:' + Object.keys(toks).sort().join(',');
  }
  function nearestBg(el, slideBg){
    var cur = el;
    while (cur && cur !== document.documentElement){
      var cs = getComputedStyle(cur);
      if (cs.backgroundImage && cs.backgroundImage !== 'none' && /gradient/.test(cs.backgroundImage)) return { gradient: true };
      var c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0.02) return { color: c[3] < 1 ? over(c, slideBg) : c };
      cur = cur.parentElement;
    }
    return { color: slideBg };
  }
  function firstSlideBg(sec){
    var cs = getComputedStyle(sec);
    var c = parseColor(cs.backgroundColor);
    if (c && c[3] > 0.02) return c[3] < 1 ? over(c, [255,255,255,1]) : c;
    var bodyC = parseColor(getComputedStyle(document.body).backgroundColor);
    if (bodyC && bodyC[3] > 0.02) return bodyC[3] < 1 ? over(bodyC, [255,255,255,1]) : bodyC;
    return [255,255,255,1];
  }
  for (var pi=0; pi<slides.length; pi++){
    var sec = slides[pi];
    var sr = sec.getBoundingClientRect();
    if (!(sr.width > 0 && sr.height > 0)) continue;
    var slideBg = firstSlideBg(sec);
    var elements = [];
    var blocksSel = [];
    var overflowBlocks = [];
    var runs = 0, marks = 0, allEls = 0;
    var bandRects = [];
    var walk = function(el, depth){
      if (depth > 14) return;
      allEls++;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return;
      var tag = (el.tagName || '').toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'head') return;
      var r = el.getBoundingClientRect();
      if (tag === 'svg' || tag === 'img' || tag === 'canvas' || tag === 'figure') marks++;
      if (r.width > 0 && r.height > 0) bandRects.push({ x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height });
      var txt = ownText(el);
      var isTextLeaf = txt.length > 0;
      var anyText = allText(el);
      // A card that carries no words and no media inside is a hollow box.
      if (/\\bcard/.test(' ' + (el.getAttribute('class') || '') + ' ')) {
        if (r.width * r.height > sr.width * sr.height * 0.03 && anyText.length === 0 && el.querySelector('img,svg,canvas,picture,video') === null) {
          elements.push({ sel: 'hollow:' + (el.getAttribute('class') || tag), tag: tag, classes: clsOf(el), text: '', x: Math.round(r.left - sr.left), y: Math.round(r.top - sr.top), w: Math.round(r.width), h: Math.round(r.height), fontSize: px(cs.fontSize), lineHeight: null, letterSpacingEm: null, fontFamily: cs.fontFamily || '', color: null, bg: null, textAutospace: null, isHeading: false, isCaption: false, overflow: false, overflowPx: 0, hollow: true });
        }
      }
      if (isTextLeaf && r.width >= 2 && r.height >= 2) {
        runs++;
        var fs = px(cs.fontSize);
        var lsRaw = cs.letterSpacing;
        var lsPx = (lsRaw && lsRaw !== 'normal') ? px(lsRaw) : 0;
        var lhRaw = cs.lineHeight;
        var lh = null;
        if (lhRaw && lhRaw !== 'normal'){ var lhPx = px(lhRaw); if (lhPx > 0 && fs > 0) lh = Math.round((lhPx/fs)*1000)/1000; }
        var bgInfo = nearestBg(el, slideBg);
        var isCaption = isCaptionEl(el, tag);
        // Heading/display detection MUST mirror the python oracle's _is_heading_text
        // (lint-deck.py:2183-2197): tag OR class OR font-size >= _CJK_BODY_MAX_PX (32px).
        // Without the size arm a 54px CJK pull-quote is judged as body copy and Q5 fires
        // on type the oracle deliberately exempts.
        var isHeading = /^h[1-6]$/.test(tag) || fs >= 32 || hasCls(el, ['h1','h2','h3','h4','h5','h6','title','display','hero','headline','stat','bignum','big-number','bignumber','metric','kpi','quote']);
        var ta = null;
        try { ta = cs.textAutospace || cs.getPropertyValue('text-autospace') || null; } catch(e){}
        var ov = 0;
        if (r.right - sr.right > ov) ov = r.right - sr.right;
        if (r.bottom - sr.bottom > ov) ov = r.bottom - sr.bottom;
        if (sr.left - r.left > ov) ov = sr.left - r.left;
        if (sr.top - r.top > ov) ov = sr.top - r.top;
        var elSel = tag + (el.getAttribute('class') ? '.' + clsOf(el).join('.') : '');
        if (ov > 1) overflowBlocks.push(elSel);
        elements.push({
          sel: elSel, tag: tag, classes: clsOf(el), text: txt,
          x: Math.round(r.left - sr.left), y: Math.round(r.top - sr.top), w: Math.round(r.width), h: Math.round(r.height),
          fontSize: Math.round(fs*100)/100, lineHeight: lh, letterSpacingEm: fs > 0 ? Math.round((lsPx/fs)*10000)/10000 : null,
          fontFamily: cs.fontFamily || '', color: parseColor(cs.color), bg: bgInfo.gradient ? null : (bgInfo.color || null),
          bgGradient: !!bgInfo.gradient, textAutospace: ta,
          isHeading: isHeading, isCaption: isCaption,
          overflow: ov > 1, overflowPx: Math.round(ov),
          textLength: txt.length,
          cjk: CJK.test(txt), cjkAdjacent: CJK_ADJ.test(txt), cjkCount: (txt.match(CJK) || []).length
        });
      }
      for (var ci=0; ci<el.children.length; ci++) walk(el.children[ci], depth + 1);
    };
    walk(sec, 0);
    // Blank vertical bands: gaps between content coverage taller than 18% of the slide height.
    var bands = [];
    var h = sr.height;
    var cover = new Array(Math.max(1, Math.ceil(h/8))).fill(0);
    for (var bi=0; bi<bandRects.length; bi++){ var br = bandRects[bi]; if (br.w < sr.width*0.04) continue; var y0 = Math.max(0, Math.floor(br.y/8)); var y1 = Math.min(cover.length-1, Math.floor((br.y+br.h)/8)); for (var yi=y0; yi<=y1; yi++) cover[yi] = 1; }
    var gapStart = -1;
    for (var gi=0; gi<cover.length; gi++){
      if (cover[gi] === 0 && gapStart < 0) gapStart = gi;
      if (cover[gi] === 1 && gapStart >= 0){ var gh = (gi-gapStart)*8; if (gh > h*0.18) bands.push({ top: Math.round(gapStart*8), bottom: Math.round(gi*8), height: Math.round(gh) }); gapStart = -1; }
    }
    var richness = runs + marks;
    var page = {
      page: pi + 1,
      family: familyOf(sec),
      slideRect: { x: 0, y: 0, w: Math.round(sr.width), h: Math.round(sr.height) },
      elements: elements,
      overflowBlocks: overflowBlocks,
      occupancy: { blankBands: bands, richness: richness },
      density: [allEls, runs],
      fontsReady: out.fontsReady
    };
    out.pages.push(page);
  }
  return JSON.stringify(out);
})()`
