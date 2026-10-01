/* html-ppt :: runtime.js
 * Slides runtime. Zero dependencies.
 *
 *   Canvas fit      scales the fixed canvas (1920x1080 by default) against the viewport,
 *                   never reflowing it, so every render of a slide is the same picture
 *   Slide state     owns `.slide.is-active` / `.is-prev` — one slide visible at a time
 *   URL hash #/N    deep-link and programmatic navigation to slide N (1-based)
 *   Progress bar    auto-managed
 *   Swipe           left/right on touch devices
 *
 * scripts/assemble_deck.py inlines this file, so an assembled slides stays one
 * self-contained HTML document with no external requests.
 */
(function () {
  'use strict';

  function ready(fn){ if(document.readyState!='loading')fn(); else document.addEventListener('DOMContentLoaded',fn);}

  /* ========== Design-canvas fit (issue #20) ==========
   * Slides are authored against a fixed canvas (1920x1080 by default). The
   * canvas is scaled — never reflowed — to fit whatever viewport it lands in,
   * so the browser view, an embedded preview and a headless PNG render are all
   * the same picture.
   *
   * Opt out with <body data-fit="fluid">. Override the canvas per deck with
   * <div class="deck" data-w="1080" data-h="1440"> (e.g. a 3:4 小红书 post).
   */
  /* Resolve the deck canvas the way the DOM states it, per axis: an explicit
   * data-w/data-h attribute wins, then a --deck-w/--deck-h custom property
   * (from a theme or author CSS), then the 1920x1080 default in base.css. */
  function resolveCanvas(deck) {
    const cs = window.getComputedStyle(deck);
    const axis = (attr, prop, fallback) => {
      const fromAttr = parseInt(deck.getAttribute(attr), 10);
      if (fromAttr > 0) return fromAttr;
      const fromCss = parseFloat(cs.getPropertyValue(prop));
      if (fromCss > 0) return fromCss;
      return fallback;
    };
    return [axis('data-w', '--deck-w', 1920), axis('data-h', '--deck-h', 1080)];
  }

  function initCanvasFit(deck) {
    /* Fluid decks track the viewport and have no fixed sheet to print onto:
     * no page size is injected, so @page stays at the base.css default. */
    if (document.body.getAttribute('data-fit') === 'fluid') return;

    const canvas = resolveCanvas(deck);
    const w = canvas[0];
    const h = canvas[1];
    deck.style.setProperty('--deck-w', w + 'px');
    deck.style.setProperty('--deck-h', h + 'px');

    /* Print sheet (issue #7 N2/R21). Chrome --print-to-pdf - the default
     * "Print / Save as PDF" path - falls back to US Letter portrait unless a
     * page size is declared, and @page cannot read var(). State the resolved
     * canvas here; base.css carries the 1920x1080 default for JS-less decks.
     * Appended last, so it wins the cascade over the base.css rule. */
    const page = document.createElement('style');
    page.setAttribute('data-deck-page-size', '');
    page.textContent = '@page{size:' + w + 'px ' + h + 'px;margin:0}';
    document.head.appendChild(page);

    function fit() {
      const scale = Math.min(window.innerWidth / w, window.innerHeight / h);
      deck.style.setProperty('--deck-scale', String(scale));
    }
    fit();
    window.addEventListener('resize', fit);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', fit);
    /* Webfonts can land after first paint; re-fit once they do. */
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit).catch(function(){});
  }

  ready(function () {
    const deck = document.querySelector('.deck');
    if (!deck) return;
    const slides = Array.from(deck.querySelectorAll('.slide'));
    if (!slides.length) return;

    initCanvasFit(deck);

    /* ===== custom logo (issue #11) =====
     * The logo is mirrored onto `--logo-print` / `data-logo-print` so @media
     * print can paint it per page. A hand-authored <img class="deck-logo"> is left
     * exactly where it is — base.css styles both paths identically, so a deck
     * can have a logo with runtime.js absent entirely.
     */
    const logoEl = (function initLogo(){
      const attr = (n) => document.body.getAttribute(n) || document.documentElement.getAttribute(n);
      let el = deck.querySelector(':scope > .deck-logo');
      if (!el) {
        const src = attr('data-logo');
        if (!src) return null;
        el = document.createElement('img');
        el.className = 'deck-logo';
        el.src = src;
        el.alt = attr('data-logo-alt') || '';
        deck.appendChild(el);
      }
      if (!el.hasAttribute('data-pos')) {
        el.setAttribute('data-pos', attr('data-logo-position') || 'top-right');
      }
      /* Custom props go on .deck, not on the element: the element inherits
         them, and the print rules (which paint the logo per page on
         .slide::after) can read them too. An inline --logo-* on a
         hand-authored element wins for the element, so mirror it up. */
      const mirror = (attrName, prop) => {
        const v = (attrName && attr(attrName)) || el.style.getPropertyValue(prop);
        if (v) deck.style.setProperty(prop, v.trim());
      };
      mirror('data-logo-size', '--logo-size');
      mirror('data-logo-opacity', '--logo-opacity');
      mirror(null, '--logo-inset-x');
      mirror(null, '--logo-inset-y');

      /* Print can't use the element itself — see the @media print note in
         base.css. Hand the URL and the corner to the per-page painter.
         Use el.src, not getAttribute('src'): a relative url() inside a custom
         property is resolved against the stylesheet that *uses* the var()
         (assets/base.css), not against the deck, so it must be absolute. */
      const src = el.src;
      if (src) {
        deck.style.setProperty('--logo-print', 'url("' + src.replace(/["\\]/g, '\\$&') + '")');
        deck.setAttribute('data-logo-print', el.getAttribute('data-pos'));
      }
      return el;
    })();

    /* Per-slide opt-out: <section class="slide" data-no-logo> — covers and
       full-bleed image slides usually carry their own branding. */
    function syncLogo(slide){
      if (!logoEl) return;
      logoEl.style.display = (slide && slide.hasAttribute('data-no-logo')) ? 'none' : '';
    }

    let idx = 0;
    const total = slides.length;

    /* ===== progress bar ===== */
    let bar = document.querySelector('.progress-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'progress-bar';
      bar.innerHTML = '<span></span>';
      document.body.appendChild(bar);
    }
    const barFill = bar.querySelector('span');

    /* ===== navigation ===== */
    function go(n){
      n = Math.max(0, Math.min(total-1, n));
      slides.forEach((s,i) => {
        s.classList.toggle('is-active', i===n);
        s.classList.toggle('is-prev', i<n);
      });
      idx = n;
      syncLogo(slides[n]);
      barFill.style.width = ((n+1)/total*100)+'%';
      const numEl = document.querySelector('.slide-number');
      if (numEl) { numEl.setAttribute('data-current', n+1); numEl.setAttribute('data-total', total); }

      // hash
      const hashTarget = '#/'+(n+1);
      if (location.hash !== hashTarget) {
        history.replaceState(null,'', hashTarget);
      }

      // re-trigger entry animations
      slides[n].querySelectorAll('[data-anim]').forEach(el => {
        const a = el.getAttribute('data-anim');
        el.classList.remove('anim-'+a);
        void el.offsetWidth;
        el.classList.add('anim-'+a);
      });

    }

    /* ===== Touch navigation =====
     * Swipe left for next, right for prev.
     *
     * Deliberately passive: we never call preventDefault, so pinch-zoom and
     * any native scrolling keep working and the browser is free to scroll
     * while we are still deciding. A gesture only counts as a swipe if it is
     * single-finger, clearly horizontal, long enough and quick enough —
     * otherwise it falls through untouched.
     */
    (function initTouchNav(){
      /* No capability sniffing on purpose. Touch listeners cost nothing on a
         device that never fires them, and `ontouchstart in window` /
         maxTouchPoints both misreport on touchscreen laptops and some
         tablets — a guard here would silently remove the feature on exactly
         the devices that need it. */
      var SWIPE_MIN_PX = 50;    // shorter than this is a tap or a wobble
      var SWIPE_RATIO  = 1.5;   // must be this much more horizontal than vertical
      var SWIPE_MAX_MS = 800;   // slower than this is a drag, not a swipe

      var x0 = 0, y0 = 0, t0 = 0, tracking = false;

      function interactive(target) {
        if (!target || !target.closest) return false;
        /* Don't steal the gesture from anything the author made scrollable or tappable. */
        return !!target.closest('a, button, input, textarea, select, [data-no-swipe]');
      }

      document.addEventListener('touchstart', function(e){
        if (e.touches.length !== 1 || interactive(e.target)) { tracking = false; return; }
        x0 = e.touches[0].clientX;
        y0 = e.touches[0].clientY;
        t0 = Date.now();
        tracking = true;
      }, { passive: true });

      document.addEventListener('touchmove', function(e){
        /* A second finger means pinch-zoom — abandon the swipe. */
        if (e.touches.length > 1) tracking = false;
      }, { passive: true });

      document.addEventListener('touchend', function(e){
        if (!tracking) return;
        tracking = false;
        var t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        if (Date.now() - t0 > SWIPE_MAX_MS) return;
        var dx = t.clientX - x0, dy = t.clientY - y0;
        if (Math.abs(dx) < SWIPE_MIN_PX) return;
        if (Math.abs(dx) < Math.abs(dy) * SWIPE_RATIO) return;
        go(dx < 0 ? idx + 1 : idx - 1);
      }, { passive: true });

      document.addEventListener('touchcancel', function(){ tracking = false; }, { passive: true });
    })();

    // hash deep-link
    function fromHash(){
      const m = /^#\/(\d+)/.exec(location.hash||'');
      if (m) go(Math.max(0, parseInt(m[1],10)-1));
    }
    window.addEventListener('hashchange', fromHash);
    fromHash();
    go(idx);
  });
})();
