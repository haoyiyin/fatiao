/**
 * Raster PDF for decks: one captured image per slide.
 *
 * Why: Chromium printToPDF does not implement `background-clip: text` (a gradient headline prints as a
 * filled rectangle of the gradient with invisible glyphs, which lands in the PDF as a black box covering
 * the title), and it drops box-shadow / backdrop-filter / mix-blend-mode / canvas entirely. A deck that
 * goes through Chromium's own renderer cannot lose any of that.
 *
 * Shape: capture each slide of the FIRST `.deck` container - or, for a wrapper-less deck (renderDeck
 * output / imported pptx-converted html), the top-level `section.slide` elements - at the deck's own
 * canvas size into a PNG, then assemble `<div class="page"><img></div>` per slide and print that with
 * the existing JS-off print window.
 *
 * Stored artifact HTML may contain SEVERAL deck copies (measured on a real artifact: 3 `<div class="deck">`
 * and 14 `.slide` elements for a 7-slide deck), so only the first deck's DIRECT slide children count; a
 * naive document-wide query produced 7 blank pages. If the captured count does not match the intended
 * count, the caller falls back to the vector path.
 */
import { app, BrowserWindow, nativeImage } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withPrivateTempDir } from '../privateTemp'

/** Hard caps: memory is bounded per capture, and a runaway deck must not OOM the main process. */
export const RASTER_MAX_SLIDES = 200
export const RASTER_MAX_TOTAL_PNG_BYTES = 220 * 1024 * 1024

/** A region of one slide to rasterize on its own (vector art the Office XML cannot express). */
export type ElementCaptureJob = {
  ref: string
  slide: number
  /** Canvas coordinates in CSS px. */
  x: number
  y: number
  w: number
  h: number
}

/**
 * Canvas of the deck (`--deck-w`/`--deck-h`, `data-w`/`data-h`, else the html-ppt default 1920x1080).
 * Only the real `.deck` element is consulted - not the matching text inside the deck's own CSS comment.
 * A wrapper-less deck (no `.deck` container) states its canvas on the first `section.slide` inline
 * style, or in the document's own `@page{size:...}` print rule.
 */
export function resolveCanvas(html: string): { w: number; h: number } {
  const source = maskNonMarkup(html)
  const deckTag = /<div\b[^>]*class\s*=\s*["'][^"']*\bdeck\b[^"']*["'][^>]*>/i.exec(source)
  const scope = deckTag ? deckTag[0] : source
  const styleMatch = /--deck-w\s*:\s*(\d+)px[^;]*;\s*--deck-h\s*:\s*(\d+)px/i.exec(scope)
  if (styleMatch) {
    const w = Number(styleMatch[1])
    const h = Number(styleMatch[2])
    if (w > 0 && h > 0) return { w, h }
  }
  const styleMatchRev = /--deck-h\s*:\s*(\d+)px[^;]*;\s*--deck-w\s*:\s*(\d+)px/i.exec(scope)
  if (styleMatchRev) {
    const h = Number(styleMatchRev[1])
    const w = Number(styleMatchRev[2])
    if (w > 0 && h > 0) return { w, h }
  }
  const dataW = /data-w\s*=\s*["'](\d+)["']/i.exec(scope)
  const dataH = /data-h\s*=\s*["'](\d+)["']/i.exec(scope)
  if (dataW && dataH) {
    const w = Number(dataW[1])
    const h = Number(dataH[1])
    // `data-w=".."` in the CSS docs is not a number, so it can never reach here.
    if (w > 0 && h > 0) return { w, h }
  }
  if (!deckTag) {
    // Wrapper-less deck: the slide states its own pixel canvas inline (renderDeck sections do).
    const sectionTag = /<section\b[^>]*class\s*=\s*["'][^"']*\bslide\b[^"']*["'][^>]*>/i.exec(source)
    if (sectionTag) {
      const wM = /(?:^|[;"'\s])width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(sectionTag[0])
      const hM = /(?:^|[;"'\s])height\s*:\s*(\d+(?:\.\d+)?)px/i.exec(sectionTag[0])
      const w = wM ? Math.round(Number(wM[1])) : 0
      const h = hM ? Math.round(Number(hM[1])) : 0
      if (w > 0 && h > 0) return { w, h }
    }
    // ...then the document's own print rule: @page{size:Npx Mpx}. Search the raw html (the size
    // lives inside <style>, which maskNonMarkup blanks out) minus comments/scripts.
    const pageScope = html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
    const page = /@page[^{]*\{[^}]*\bsize\s*:\s*(\d+(?:\.\d+)?)px\s+(\d+(?:\.\d+)?)px/i.exec(pageScope)
    if (page) {
      const w = Math.round(Number(page[1]))
      const h = Math.round(Number(page[2]))
      if (w > 0 && h > 0) return { w, h }
    }
  }
  return { w: 1920, h: 1080 }
}

/**
 * Slides that will actually be captured: the DIRECT `section.slide` children of the FIRST `.deck`
 * element, or - when the html has no deck container - the top-level `section.slide` elements (a
 * `section.slide` nested inside another one does not count twice). Returns null when there is
 * nothing to capture (the caller then keeps the vector path).
 *
 * A dependency-free tag-stack walk: real artifact HTML is not always well-formed enough for a DOM parser
 * to be required here, and the packaged main process should not need an extra module for this.
 */
const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'source', 'track', 'wbr', 'area', 'base', 'col', 'embed'])

/**
 * Blank out <style>/<script>/<!-- --> so markup-looking text inside them cannot be mistaken for the
 * deck. A real artifact's own CSS documentation contains a literal `<div class="deck" data-w="..">`
 * example inside a comment, and matching that first made this function count zero slides.
 */
function maskNonMarkup(html: string): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ')
  return html
    .replace(/<style\b[\s\S]*?<\/style>/gi, blank)
    .replace(/<script\b[\s\S]*?<\/script>/gi, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
}

/**
 * The exact element set the string counter (`firstDeckSlideCount`) counts, as an in-page expression.
 * The counter and the capture MUST select the same elements: when they disagreed (`total !== expected`)
 * the raster path silently returned null and fell back to vector printing (a wrapper-less
 * `<div class="slides"><section class="slide">…` deck counted 2 but the capture found 0).
 * With a `.deck` container: its direct `section`/`div.slide` children. Without one: every top-level
 * `section.slide` (nested slides are not extra pages), so a wrapper div no longer hides the pages.
 */
export const DECK_SLIDE_COLLECTOR_JS =
  '(function(){var d=document.querySelector(".deck");var out=[];if(d){for(var i=0;i<d.children.length;i++){var c=d.children[i];if((c.tagName==="SECTION"||c.tagName==="DIV")&&/\\bslide\\b/.test(c.className||""))out.push(c)}return out}var all=document.querySelectorAll("section.slide");for(var j=0;j<all.length;j++){var s=all[j];var nested=false;for(var p=s.parentElement;p;p=p.parentElement){if(p.tagName==="SECTION"&&/\\bslide\\b/.test(p.className||"")){nested=true;break}}if(!nested)out.push(s)}return out})()'

export function firstDeckSlideCount(html: string): number | null {
  const source = maskNonMarkup(html)
  const tagRe = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  let deckDepth: number | null = null
  let slideDepth: number | null = null
  let depth = 0
  let count = 0
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(source))) {
    const closing = m[1] === '/'
    const tag = m[2].toLowerCase()
    const attrs = m[3] ?? ''
    const selfClosing = attrs.trimEnd().endsWith('/') || VOID_TAGS.has(tag)
    if (!closing) {
      const cls = /class\s*=\s*["']([^"']*)["']/.exec(attrs)?.[1] ?? ''
      const isSlideEl = tag === 'section' && /\bslide\b/.test(cls)
      if (deckDepth === null) {
        if (/\bdeck\b/.test(cls)) {
          deckDepth = depth + 1
          // A deck container takes over: discard anything counted before it so the `.deck` path
          // keeps counting only the first deck's direct children, exactly as it always did.
          count = 0
        } else if (isSlideEl && slideDepth === null) {
          // Wrapper-less deck: only top-level slides count (nested ones are not extra pages).
          count++
        }
      } else if (depth === deckDepth && (tag === 'section' || tag === 'div') && /\bslide\b/.test(cls)) {
        count++
      }
      if (!selfClosing) {
        depth++
        if (deckDepth === null && slideDepth === null && isSlideEl) slideDepth = depth
      }
    } else {
      depth--
      if (slideDepth !== null && depth < slideDepth) slideDepth = null
      if (deckDepth !== null && depth < deckDepth) return count
    }
  }
  if (deckDepth !== null) return count
  return count > 0 ? count : null
}

/** Freeze stylesheet: lay every slide on top of each other at full canvas, animations at their end state. */
function freezeCss(canvas: { w: number; h: number }): string {
  return [
    // Explicit html/body size: for a wrapper-less deck the fit-scale step below transforms `<body>`
    // (no `.deck` to scale), and a transformed body becomes the containing block of the absolutely
    // positioned slides - with an auto height they would collapse to zero and capture black frames.
    `html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important;width:${canvas.w}px!important;height:${canvas.h}px!important}`,
    // Pinned to the viewport origin: deck coordinates and capture coordinates must be the same
    // thing. base.css centres the deck with flex, so in a window narrower than the canvas the deck
    // sat at a NEGATIVE offset and every region capture was shifted (a negative x is clamped by
    // capturePage, which pulled neighbouring content into the picture).
    `.deck{transform:none!important;width:${canvas.w}px!important;height:${canvas.h}px!important;position:absolute!important;top:0!important;left:0!important;margin:0!important}`,
    '.slide{position:absolute!important;inset:0!important;opacity:1!important;visibility:visible!important;transform:none!important;transition:none!important;pointer-events:none!important}',
    '.slide:not(.raster-target){opacity:0!important;visibility:hidden!important}',
    '.progress-bar,.overview,.notes-overlay,.hint-bar,.deck-pager{display:none!important}',
    '[class*="anim-"]{animation:none!important;transition:none!important;opacity:1!important;transform:none!important;filter:none!important;clip-path:none!important}',
    '.anim-stagger-list>*{opacity:1!important;transform:none!important;filter:none!important}',
    '.anim-typewriter{width:auto!important;overflow:visible!important;border-right:none!important}',
  ].join('')
}

// ── pure helpers for geometry + retry (exported for selfcheck, no Electron) ──

/**
 * Fit a canvas into an available content area.
 * If the area is big enough -> identity (scale 1, fitted = canvas).
 * Otherwise scale = min(availW/canvasW, availH/canvasH), fitted = floor(canvas*scale).
 */
export function computeFitScale(
  canvas: { w: number; h: number },
  avail: { w: number; h: number },
): { scale: number; fitted: { w: number; h: number } } {
  if (avail.w >= canvas.w && avail.h >= canvas.h) return { scale: 1, fitted: { w: canvas.w, h: canvas.h } }
  const scale = Math.min(avail.w / canvas.w, avail.h / canvas.h)
  const s = scale > 0 && isFinite(scale) ? scale : 1
  return {
    scale: s,
    fitted: {
      w: Math.max(1, Math.floor(canvas.w * s)),
      h: Math.max(1, Math.floor(canvas.h * s)),
    },
  }
}

/** True when the captured image is not already exactly canvas size and needs an upscale. */
export function needsUpscale(
  captured: { w: number; h: number },
  canvas: { w: number; h: number },
): boolean {
  return captured.w !== canvas.w || captured.h !== canvas.h
}

/**
 * Resolve the final output size after an upscale: always exactly canvas.w x canvas.h.
 * Pure – mirrors the `nativeImage.resize({ width: canvas.w, height: canvas.h })` path.
 */
export function resolveUpscaledSize(
  captured: { w: number; h: number },
  canvas: { w: number; h: number },
): { w: number; h: number } {
  if (!needsUpscale(captured, canvas)) return { w: captured.w, h: captured.h }
  return { w: canvas.w, h: canvas.h }
}

/**
 * First-frame retry helper (pure, no Electron).
 * Given a sequence of sample variances (one per capture attempt), retry while the frame
 * is still uniform (variance <= threshold) and stop on the first non-uniform one.
 * Bounded by maxAttempts.
 * Returns the index that should be used and how many attempts were consumed.
 */
export function pickFirstPaintedFrame(
  variances: number[],
  threshold = 1,
  maxAttempts = 6,
): { index: number; attempts: number; variance: number } {
  const limit = Math.min(variances.length, maxAttempts)
  if (limit === 0) return { index: 0, attempts: 0, variance: 0 }
  for (let i = 0; i < limit; i++) {
    if (variances[i] > threshold) return { index: i, attempts: i + 1, variance: variances[i] }
  }
  const last = limit - 1
  return { index: last, attempts: limit, variance: variances[last] }
}

/** Convenience: true when a variance indicates a still-uniform (blank) frame. */
export function isUniformVariance(v: number, threshold = 1): boolean {
  return v <= threshold
}

/** True when two PNG buffers are byte-identical (stale frame = still showing previous slide). */
export function sameFrame(a: Buffer, b: Buffer): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  return a.equals(b)
}

/** Whether the capture loop should retry this candidate. */
export function shouldRetryCapture(isUniform: boolean, sameAsPrev: boolean): boolean {
  return isUniform || sameAsPrev
}

/**
 * Pure decision helper mirroring the capture loop: given a sequence of attempts
 * (uniform flag + whether candidate equals previous slide's PNG), pick the first
 * acceptable one. Bounded by maxAttempts; never returns null – the last attempt
 * is accepted when every attempt looks stale (two genuinely identical slides).
 */
export function pickStaleAwareIndex(
  attempts: Array<{ isUniform: boolean; sameAsPrev: boolean }>,
  maxAttempts = 6,
): { index: number; attempts: number } {
  const limit = Math.min(attempts.length, maxAttempts)
  if (limit === 0) return { index: 0, attempts: 0 }
  for (let i = 0; i < limit; i++) {
    const { isUniform, sameAsPrev } = attempts[i]
    if (!shouldRetryCapture(isUniform, sameAsPrev)) return { index: i, attempts: i + 1 }
  }
  const last = limit - 1
  return { index: last, attempts: limit }
}

// ── image sampling (uses NativeImage.getBitmap, no extra deps) ──

function imageVariance(img: Electron.NativeImage): number {
  try {
    const sz = img.getSize()
    if (!sz.width || !sz.height) return 0
    const bmp: Buffer = (img as unknown as { getBitmap(): Buffer }).getBitmap()
    // Sample every 4th pixel (16 bytes stride: RGBA per pixel) to stay fast at 1080p
    // Variance of luminance (approx 0.299R+0.587G+0.114B but max-channel is sufficient for blank detection)
    let sum = 0
    let sum2 = 0
    let n = 0
    const stride = 16 // every 4th pixel
    for (let i = 0; i + 3 < bmp.length; i += stride) {
      const r = bmp[i]
      const g = bmp[i + 1]
      const b = bmp[i + 2]
      const lum = 0.299 * r + 0.587 * g + 0.114 * b
      sum += lum
      sum2 += lum * lum
      n++
    }
    if (n === 0) return 0
    const mean = sum / n
    return sum2 / n - mean * mean
  } catch {
    return 0
  }
}

function imageIsUniform(img: Electron.NativeImage, threshold = 1): boolean {
  return isUniformVariance(imageVariance(img), threshold)
}

/**
 * Capture one PNG per slide. Returns null when the deck cannot be captured (the caller then keeps the
 * vector path). Never throws: any failure is a null.
 */
export type DeckCapture = { pngs: Buffer[]; slideCount: number; elements: Map<string, Buffer> }

/**
 * Wrapper: the guards below run BEFORE a dir exists, so a deck that cannot be captured never creates
 * (and has to tear down) a scratch dir. Each real capture gets its own 0700 dir because the page is the
 * deck's whole HTML with webfonts inlined, and a crash used to leave that page readable in the shared tmpdir.
 */
export async function captureDeckPngs(
  html: string,
  canvas: { w: number; h: number },
  opts?: { elementJobs?: ElementCaptureJob[] },
): Promise<DeckCapture | null> {
  const expected = firstDeckSlideCount(html)
  if (expected === null || expected === 0) return null
  if (expected > RASTER_MAX_SLIDES) return null
  return withPrivateTempDir('fatiao-raster-', (dir) => captureDeckPngsIn(dir, html, canvas, expected, opts))
}

async function captureDeckPngsIn(
  dir: string,
  html: string,
  canvas: { w: number; h: number },
  expected: number,
  opts?: { elementJobs?: ElementCaptureJob[] },
): Promise<DeckCapture | null> {
  let win: BrowserWindow | null = null
  try {
    const { collectDeckWebfonts, inlineWebfonts } = await import('../deckFonts')
    let page = html
    try {
      page = inlineWebfonts(html, await collectDeckWebfonts(html, { ttf: false, maxFaceBytes: 1_500_000 }))
    } catch {
      /* capture with system fonts rather than not at all */
    }
    // Create SMALL so the display clamp does not pre-shrink us; we grow AFTER loadFile.
    win = new BrowserWindow({
      show: false,
      width: 800,
      height: 600,
      useContentSize: true,
      webPreferences: {
        // JS must stay ON: capturePage needs a live renderer, and we must reveal one slide at a time.
        // The isolation below is what keeps an artifact's own scripts from reaching node/main.
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: true,
        backgroundThrottling: false,
        partition: 'fatiao-raster:memory',
      },
    })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    const injected = /<\/head>/i.test(page)
      ? page.replace(/<\/head>/i, `<style data-fatiao-raster>${freezeCss(canvas)}</style></head>`)
      : `<style data-fatiao-raster>${freezeCss(canvas)}</style>${page}`
    const tmp = join(dir, 'capture.html')
    writeFileSync(tmp, injected, 'utf-8')
    await win.loadFile(tmp)
    await win.webContents.executeJavaScript('document.fonts.ready.then(function(){return true})', true).catch(() => null)
    // Grow to canvas AFTER load to bypass Windows display-size clamp on BrowserWindow construction
    win.setContentSize(canvas.w, canvas.h)
    await new Promise((r) => setTimeout(r, 350))
    let [contentW, contentH] = win.getContentSize()
    // Re-try once if the OS still reports a smaller size after one tick
    if (contentW < canvas.w || contentH < canvas.h) {
      await new Promise((r) => setTimeout(r, 200))
      ;[contentW, contentH] = win.getContentSize()
    }
    let captureW = canvas.w
    let captureH = canvas.h
    let needsScale = false
    let fitScale = 1
    if (contentW < canvas.w || contentH < canvas.h) {
      const fit = computeFitScale(canvas, { w: contentW, h: contentH })
      if (fit.scale < 1) {
        needsScale = true
        fitScale = fit.scale
        captureW = fit.fitted.w
        captureH = fit.fitted.h
        // Scale the deck down to fit the clamped content area so a cropped corner is not captured
        await win.webContents
          .executeJavaScript(
            `(function(s){var d=document.querySelector(".deck")||document.body;if(!d)return false;` +
              `d.style.setProperty("transform","scale("+s+")","important");` +
              `d.style.setProperty("transform-origin","top left","important");return true})(${fitScale})`,
            true,
          )
          .catch(() => null)
        await new Promise((r) => setTimeout(r, 80))
      }
    }
    await new Promise((r) => setTimeout(r, 120))
    const total = (await win.webContents.executeJavaScript(
      `(function(){return ${DECK_SLIDE_COLLECTOR_JS}.length})()`,
      true,
    )) as number
    if (!total || total !== expected) return null
    const pngs: Buffer[] = []
    const elements = new Map<string, Buffer>()
    let bytes = 0
    const MAX_ATTEMPTS = 6
    const elementJobs = opts?.elementJobs ?? []
    for (let i = 0; i < total; i++) {
      await win.webContents.executeJavaScript(
        `(function(){var s=${DECK_SLIDE_COLLECTOR_JS};for(var j=0;j<s.length;j++){s[j].classList.toggle("raster-target", j===${i})}return true})()`,
        true,
      )
      // Ensure the newly revealed frame has been painted: double rAF before first capture
      await win.webContents
        .executeJavaScript('new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true)})})})', true)
        .catch(() => null)
      let chosen: Buffer | null = null
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 280))
        else await new Promise((r) => setTimeout(r, 40))
        const img = await win.webContents.capturePage({ x: 0, y: 0, width: captureW, height: captureH })
        const uniform = imageIsUniform(img, 1)
        // Build candidate PNG for stale-frame comparison (must be canvas-sized so equality is meaningful)
        let outImg: Electron.NativeImage = img
        if (needsScale) {
          try {
            outImg = img.resize({ width: canvas.w, height: canvas.h })
          } catch {
            // if resize fails, keep raw
          }
        } else {
          const sz = img.getSize()
          if (sz.width !== canvas.w || sz.height !== canvas.h) {
            try {
              outImg = img.resize({ width: canvas.w, height: canvas.h })
            } catch {
              // keep raw
            }
          }
        }
        const png = outImg.toPNG()
        const prevPng: Buffer | null = i > 0 && pngs.length > 0 ? pngs[i - 1] : null
        const sameAsPrev = prevPng ? sameFrame(png, prevPng) : false
        const shouldRetry = shouldRetryCapture(uniform, sameAsPrev)
        if (!shouldRetry || attempt === MAX_ATTEMPTS - 1) {
          chosen = png
          break
        }
      }
      if (!chosen) return null
      bytes += chosen.length
      if (bytes > RASTER_MAX_TOTAL_PNG_BYTES) return null
      pngs.push(chosen)
      // Element jobs ride on the same revealed frame: the slide is already visible and painted, so a
      // region capture is one more capturePage with no extra reveal or wait.
      if (elementJobs.length > 0) {
        const sx = needsScale ? fitScale : 1
        for (const job of elementJobs) {
          if (job.slide !== i) continue
          const rect = {
            x: Math.max(0, Math.round(job.x * sx)),
            y: Math.max(0, Math.round(job.y * sx)),
            width: Math.max(1, Math.round(job.w * sx)),
            height: Math.max(1, Math.round(job.h * sx)),
          }
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await new Promise((r) => setTimeout(r, 200))
            const img = await win.webContents.capturePage(rect)
            // A mostly-empty region is normal for line art, so only retry, never reject
            if (imageIsUniform(img, 1) && attempt < 2) continue
            let outImg: Electron.NativeImage = img
            if (sx !== 1) {
              try {
                outImg = img.resize({ width: Math.max(1, Math.round(job.w)), height: Math.max(1, Math.round(job.h)) })
              } catch {
                /* keep the scaled bitmap rather than dropping the graphic */
              }
            }
            const elPng = outImg.toPNG()
            bytes += elPng.length
            if (bytes > RASTER_MAX_TOTAL_PNG_BYTES) return null
            elements.set(job.ref, elPng)
            break
          }
        }
      }
    }
    // Defensive: ensure every PNG header is exactly canvas size (never return a cropped corner)
    for (let k = 0; k < pngs.length; k++) {
      try {
        const im = nativeImage.createFromBuffer(pngs[k])
        const sz = im.getSize()
        if (sz.width !== canvas.w || sz.height !== canvas.h) {
          const resized = im.resize({ width: canvas.w, height: canvas.h })
          pngs[k] = resized.toPNG()
        }
      } catch {
        // keep as-is; caller will fallback on mismatch if still wrong
      }
    }
    return { pngs, slideCount: total, elements }
  } catch {
    return null
  } finally {
    try { win?.destroy() } catch { /* already gone */ }
  }
}

/** One page per PNG. The page size is the deck canvas so a full-bleed slide fills it exactly. */
/**
 * Rasterize specific regions of specific slides (vector art the Office XML cannot express).
 *
 * Delegates to captureDeckPngs so the window geometry, the slide reveal and the paint-wait exist in
 * exactly one place - that sequence took several attempts to get right (Windows clamps a
 * BrowserWindow to the display size; the first frame after a reveal is often still blank).
 * Never throws: an empty map means "no usable captures", and the caller degrades to alt text.
 */
export async function captureElementPngs(
  html: string,
  canvas: { w: number; h: number },
  jobs: ElementCaptureJob[],
): Promise<Map<string, Buffer>> {
  const none = new Map<string, Buffer>()
  if (jobs.length === 0) return none
  try {
    const captured = await captureDeckPngs(html, canvas, { elementJobs: jobs })
    return captured?.elements ?? none
  } catch {
    return none
  }
}

export function assembleRasterHtml(pngs: Buffer[], canvas: { w: number; h: number }): string {
  const pages = pngs
    .map((b) => `<div class="page"><img src="data:image/png;base64,${b.toString('base64')}"></div>`)
    .join('')
  return [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>',
    `@page{size:${canvas.w}px ${canvas.h}px;margin:0}`,
    `html,body{margin:0;padding:0}`,
    `.page{break-after:page;width:${canvas.w}px;height:${canvas.h}px;overflow:hidden}`,
    `.page:last-child{break-after:auto}`,
    'img{display:block;width:100%;height:auto}',
    '</style></head><body>', pages, '</body></html>',
  ].join('')
}

/** Read a deck file for the raster path (kept here so callers do not re-implement file handling). */
export function readDeckFile(abs: string): string {
  return readFileSync(abs, 'utf-8')
}

/** True when Electron is present, i.e. the raster path can run at all. */
export function rasterAvailable(): boolean {
  return typeof process.versions.electron === 'string' && !!app
}
