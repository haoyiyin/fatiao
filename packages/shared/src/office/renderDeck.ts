import type { DeckBlock, DeckModel, DeckPara, DeckRun, DeckSlide } from './model'
import { DECK_SLIDE_STACK, composeStack } from './fontFallback'

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function normHex(v: string, fallback: string): string {
  if (!v || typeof v !== 'string') return fallback
  return v.startsWith('#') ? v : `#${v}`
}

export type RenderOpts = {
  mediaDataUri?: (ref: string) => string | null
  // ponytail: options preserve pre-unify markup differences (wrap + coord handling); remove when callers converge.
  clampCoords?: boolean
  wrapMode?: 'break-word' | 'anywhere'
}

export function clampPct(v: unknown, fallback = 0): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  if (v < 0) return 0
  if (v > 100) return 100
  return v
}

// ponytail: 96dpi unit assumption (points→px 1:1, font-size:18px is fine), upgrade when precise DPI scaling needed.
// ponytail: no real chart rendering (placeholder only), upgrade when chart library wired.
// ponytail: alpha via rgba() only for solid fills where hex→rgb trivially derivable; gradient alpha, lumMod, shadows, 3D ignored. Upgrade when full OOXML effect stack needed.
// ponytail: custom geometry beyond rect/roundRect/ellipse not rendered; upgrade when path geometry engine needed.

function alignCss(a?: string): string {
  if (a === 'l') return 'left'
  if (a === 'ctr') return 'center'
  if (a === 'r') return 'right'
  return 'left'
}

function hexToRgb(hex: string): [number, number, number] | null {
  const h = hex.startsWith('#') ? hex.slice(1) : hex
  if (!/^[0-9A-Fa-f]{6}$/.test(h)) return null
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function dashToBorderStyle(dash?: string): string {
  if (dash === 'dash' || dash === 'sysDash') return 'dashed'
  if (dash === 'dot' || dash === 'sysDot') return 'dotted'
  return 'solid'
}

/** Alpha-aware colour: a translucent stop must stay translucent (rgba), never collapse to opaque. */
function withAlpha(color: string, alpha?: number): string {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha < 0 || alpha >= 1) return color
  const rgb = hexToRgb(color)
  return rgb ? `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})` : color
}

/** CSS gradient for a DeckFill-like value, alpha per stop. */
function cssGradient(f: { color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number }): string | null {
  if (!f.color) return null
  const a2 = typeof f.alpha2 === 'number' ? f.alpha2 : f.alpha
  const c1 = withAlpha(f.color, f.alpha)
  const c2 = withAlpha(f.color2 ?? f.color, a2)
  const angle = typeof f.angle === 'number' && Number.isFinite(f.angle) ? f.angle : 90
  return `linear-gradient(${angle}deg, ${c1}, ${c2})`
}

/** background-clip:text so a gradient headline paints into the glyphs, not into a box. */
function gradientTextCss(fill: { color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number }): string {
  const grad = cssGradient(fill)
  return grad ? `background:${grad};-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-fill-color:transparent` : ''
}

export function renderRun(r: DeckRun): string {
  let inner = esc(String((r as DeckRun)?.text ?? ''))
  const style: string[] = []
  if (r.color) style.push(`color:${esc(r.color)}`)
  // ponytail: 96dpi points→px 1:1 assumption, upgrade when precise scaling needed.
  if (typeof r.size === 'number' && Number.isFinite(r.size)) style.push(`font-size:${r.size}px`)
  // Declared typefaces (a:latin/a:ea/a:cs) are carried by the import; without them the preview
  // silently ignored the font the file asked for. Runs without a declaration emit nothing new.
  const declared = [r.latin, r.ea, r.cs].filter((f): f is string => typeof f === 'string' && f.length > 0)
  if (declared.length) style.push(`font-family:${esc(composeStack(declared))}`)
  const runFill = (r as DeckRun).fill
  if (runFill && runFill.kind === 'gradient') {
    const css = gradientTextCss(runFill)
    if (css) style.push(css)
  }
  if (style.length) inner = `<span style="${style.join(';')}">${inner}</span>`
  if (r.bold) inner = `<strong>${inner}</strong>`
  if (r.italic) inner = `<em>${inner}</em>`
  if (r.underline) inner = `<u>${inner}</u>`
  return inner
}

export function renderPara(p: DeckPara, opts?: { noWrap?: boolean }): string {
  // `noWrap` comes from a block the measurement saw on ONE line: the pptx refuses to re-wrap it
  // (viewer font metrics differ), so the html render must agree or a round trip silently re-wraps.
  const ws = opts?.noWrap ? 'nowrap' : 'pre-wrap'
  const runsHtml = (Array.isArray(p.runs) ? p.runs : []).map(renderRun).join('')
  const align = alignCss(p.align)
  const level = typeof p.level === 'number' && p.level > 0 ? p.level : 0
  if (p.bullet) {
    const padLeft = 20 + level * 16
    const ulStyle = `margin:0 0 4px ${level * 24}px;padding-left:${padLeft}px;text-align:${align};overflow-wrap:break-word;word-break:break-word;white-space:${ws}`
    const liStyle = `list-style-type:disc;overflow-wrap:break-word;word-break:break-word;white-space:${ws}`
    return `<ul style="${ulStyle}"><li style="${liStyle}">${runsHtml}</li></ul>`
  }
  const ml = level * 24
  const pStyle = `margin:0 0 4px 0;text-align:${align};overflow-wrap:break-word;word-break:break-word;white-space:${ws}${ml ? `;margin-left:${ml}px` : ''}`
  return `<p style="${pStyle}">${runsHtml}</p>`
}

export function renderBlockInner(b: DeckBlock, opts?: RenderOpts): string {
  const kind = (b as DeckBlock).kind ?? 'text'
  if (kind === 'table') {
    const cells = (b as DeckBlock).table?.cells
    const rows = typeof (b as DeckBlock).table?.rows === 'number' ? (b as DeckBlock).table!.rows : Array.isArray(cells) ? cells.length : 0
    const cols = typeof (b as DeckBlock).table?.cols === 'number' ? (b as DeckBlock).table!.cols : 0
    let html = `<table style="width:100%;height:100%;border-collapse:collapse;table-layout:fixed"><tbody>`
    if (Array.isArray(cells)) {
      for (let r = 0; r < cells.length; r++) {
        const row = cells[r] ?? []
        html += `<tr>`
        for (let c = 0; c < row.length; c++) {
          const v = row[c]
          const txt = v == null ? '' : esc(String(v))
          html += `<td style="border:1px solid #ccc;padding:4px;overflow-wrap:break-word;word-break:break-word;white-space:pre-wrap">${txt}</td>`
        }
        if (cols > row.length) {
          for (let k = row.length; k < cols; k++) html += `<td style="border:1px solid #ccc;padding:4px"></td>`
        }
        html += `</tr>`
      }
      if (rows > cells.length) {
        for (let k = cells.length; k < rows; k++) {
          html += `<tr>`
          for (let c = 0; c < cols; c++) html += `<td style="border:1px solid #ccc;padding:4px"></td>`
          html += `</tr>`
        }
      }
    } else if (rows > 0 && cols > 0) {
      for (let r = 0; r < rows; r++) {
        html += `<tr>`
        for (let c = 0; c < cols; c++) html += `<td style="border:1px solid #ccc;padding:4px"></td>`
        html += `</tr>`
      }
    }
    html += `</tbody></table>`
    return html
  }
  if (kind === 'chart') {
    const label = (b as DeckBlock).chartLabel ? esc((b as DeckBlock).chartLabel as string) : 'Chart'
    return `<div style="width:100%;height:100%;box-sizing:border-box;border:2px dashed #888;display:flex;align-items:center;justify-content:center;color:#666;font-size:14px;background:#f9f9f9;overflow-wrap:break-word;white-space:pre-wrap">${label}</div>`
  }
  if (kind === 'image') {
    const ref = (b as DeckBlock).mediaRef ?? ''
    const alt = (b as DeckBlock).alt ?? ''
    const uri = opts?.mediaDataUri ? opts.mediaDataUri(ref) : null
    if (uri) {
      return `<img src="${esc(uri)}" alt="${esc(alt)}" style="width:100%;height:100%;object-fit:contain;display:block" />`
    }
    const placeholder = esc(alt || ref || 'image')
    return `<div style="width:100%;height:100%;box-sizing:border-box;border:1px dashed #aaa;display:flex;align-items:center;justify-content:center;color:#666;font-size:12px;background:#f5f5f5;overflow-wrap:break-word;white-space:pre-wrap">${placeholder}</div>`
  }
  // text kind
  if (Array.isArray((b as DeckBlock).paras) && (b as DeckBlock).paras!.length > 0) {
    const noWrapBlock = (b as DeckBlock).noWrap === true
    return ((b as DeckBlock).paras as DeckPara[]).map((p) => renderPara(p, { noWrap: noWrapBlock })).join('')
  }
  // lines fallback: non-array must not blank block
  let lines: string[]
  if (Array.isArray((b as DeckBlock).lines)) lines = (b as DeckBlock).lines as string[]
  else if ((b as DeckBlock).lines != null) lines = [String((b as DeckBlock).lines)]
  else lines = []
  let out = ''
  for (const line of lines) out += `<p style="margin:0 0 4px 0;overflow-wrap:break-word;word-break:break-word;white-space:pre-wrap">${esc(String(line))}</p>`
  return out
}

export function buildSlideHtml(slide: DeckSlide, index: number, w: number, h: number, opts?: RenderOpts): string {
  const bg = normHex(slide.bg, '#FFFFFF')
  const fg = normHex(slide.fg, '#111')
  const bgRef = (slide as DeckSlide).bgMediaRef
  const bgUri = bgRef && opts?.mediaDataUri ? opts.mediaDataUri(bgRef) : null
  const bgStyle = bgUri
    ? `background-image:url("${esc(bgUri)}");background-size:cover;background-position:center;background-color:${esc(bg)}`
    : `background:${esc(bg)}`
  const blocks = Array.isArray(slide.blocks) ? slide.blocks : []
  let html = `<section class="slide" data-bp-slide="${index}" style="position:relative;width:${w}px;height:${h}px;box-sizing:border-box;overflow:hidden;${bgStyle};color:${esc(fg)};font-family:${DECK_SLIDE_STACK}">`
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i] as DeckBlock
    if (!b) continue
    const useClamp = !!opts?.clampCoords
    if (!useClamp) {
      if (typeof (b as DeckBlock).x !== 'number' || !Number.isFinite((b as DeckBlock).x as number) || typeof (b as DeckBlock).y !== 'number' || !Number.isFinite((b as DeckBlock).y as number) || typeof (b as DeckBlock).w !== 'number' || !Number.isFinite((b as DeckBlock).w as number) || typeof (b as DeckBlock).h !== 'number' || !Number.isFinite((b as DeckBlock).h as number)) continue
    }
    const x = useClamp ? clampPct((b as DeckBlock).x, 0) : ((b as DeckBlock).x as number)
    const y = useClamp ? clampPct((b as DeckBlock).y, 0) : ((b as DeckBlock).y as number)
    const bw = useClamp ? clampPct((b as DeckBlock).w, 10) : ((b as DeckBlock).w as number)
    const bh = useClamp ? clampPct((b as DeckBlock).h, 10) : ((b as DeckBlock).h as number)
    // keep hasValidCoords check for parity with editor (no behavior change, used to document clamping)
    if (useClamp) {
      const hasValidCoords = typeof (b as DeckBlock).x === 'number' && Number.isFinite((b as DeckBlock).x as number) && typeof (b as DeckBlock).y === 'number' && Number.isFinite((b as DeckBlock).y as number) && typeof (b as DeckBlock).w === 'number' && Number.isFinite((b as DeckBlock).w as number) && typeof (b as DeckBlock).h === 'number' && Number.isFinite((b as DeckBlock).h as number)
      void hasValidCoords
    }
    const kind = (b as DeckBlock).kind ?? 'text'
    const isText = kind === 'text'
    let blockStyle = `position:absolute;left:${x}%;top:${y}%;width:${bw}%;height:${bh}%;box-sizing:border-box`
    if (isText) {
      if (opts?.wrapMode === 'anywhere') blockStyle += `;overflow:visible;overflow-wrap:anywhere;white-space:pre-wrap;word-break:break-word;min-height:${bh}%`
      else blockStyle += `;overflow:visible;overflow-wrap:break-word;word-break:break-word;white-space:pre-wrap;min-height:${bh}%`
    } else blockStyle += `;overflow:hidden`
    if ((b as DeckBlock).color) blockStyle += `;color:${esc((b as DeckBlock).color as string)}`
    if (typeof (b as DeckBlock).size === 'number' && Number.isFinite((b as DeckBlock).size as number)) blockStyle += `;font-size:${(b as DeckBlock).size}px`
    // Declared typefaces on the block (measured/imported decks) shape its inheriting paragraphs too.
    const blockFonts = [(b as DeckBlock).latin, (b as DeckBlock).ea, (b as DeckBlock).cs].filter((f): f is string => typeof f === 'string' && f.length > 0)
    if (blockFonts.length) blockStyle += `;font-family:${esc(composeStack(blockFonts))}`
    // --- fills ---
    const fill = (b as DeckBlock).fill
    if (fill && typeof fill === 'object') {
      const k = (fill as { kind?: unknown }).kind
      if (k === 'none') {
        // explicitly no background — do not paint default white over slide bg
      } else if (k === 'solid') {
        const col = (fill as { color?: string }).color
        if (col) {
          const alpha = (fill as { alpha?: number }).alpha
          if (typeof alpha === 'number' && Number.isFinite(alpha) && alpha >= 0 && alpha <= 1 && alpha < 1) {
            const rgb = hexToRgb(col)
            if (rgb) blockStyle += `;background:rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`
            else blockStyle += `;background:${esc(col)}` // ponytail: alpha ignored when color not parseable as hex
          } else {
            blockStyle += `;background:${esc(col)}`
          }
        }
        // ponytail: solid alpha via rgba() only when hex→rgb trivially derivable; otherwise ignored
      } else if (k === 'gradient') {
        const css = cssGradient(fill as { color?: string; color2?: string; angle?: number; alpha?: number; alpha2?: number })
        if (css) blockStyle += `;background:${css}`
      } else if (k === 'picture') {
        const ref = (fill as { mediaRef?: string }).mediaRef
        const uri = ref && opts?.mediaDataUri ? opts.mediaDataUri(ref) : null
        if (uri) blockStyle += `;background-image:url("${esc(uri)}");background-size:cover;background-position:center`
        else blockStyle += `;background:#E5E7EB`
      }
    }
    // --- glyph paint (background-clip:text): the deck paints the gradient into the letters ---
    const textFill = (b as DeckBlock).textFill
    if (textFill && textFill.kind === 'gradient') {
      const css = gradientTextCss(textFill)
      if (css) blockStyle += `;${css}`
    }
    // --- outline ---
    const line = (b as DeckBlock).line
    if (line && typeof line === 'object') {
      if ((line as { none?: boolean }).none) {
        // no border
      } else if ((line as { color?: string }).color != null || typeof (line as { width?: number }).width === 'number' || typeof (line as { dash?: string }).dash === 'string') {
        const wd = typeof (line as { width?: number }).width === 'number' && Number.isFinite((line as { width?: number }).width as number) && (line as { width?: number }).width as number >= 0 ? (line as { width?: number }).width as number : 1
        const st = dashToBorderStyle((line as { dash?: string }).dash)
        const rawCol = (line as { color?: string }).color ? esc((line as { color?: string }).color as string) : '#000000'
        const alpha = (line as { alpha?: number }).alpha
        const col = typeof alpha === 'number' && Number.isFinite(alpha) && alpha >= 0 && alpha < 1 ? withAlpha(rawCol, alpha) : rawCol
        blockStyle += `;border:${wd}pt ${st} ${col}`
      }
    }
    // --- geometry ---
    const geom = (b as DeckBlock).geom
    if (typeof geom === 'string' && geom) {
      if (geom === 'roundRect') blockStyle += `;border-radius:12px` // fixed 12px; ponytail: min(w,h)*0.16 upgrade when pixel-accurate radius needed
      else if (geom === 'ellipse' || geom === 'circle') blockStyle += `;border-radius:50%`
      // ponytail: custom geometry (e.g. snip, chevron) not handled — square fallback
    }
    // --- transform ---
    const hasRot = typeof (b as DeckBlock).rot === 'number' && Number.isFinite((b as DeckBlock).rot as number) && (b as DeckBlock).rot !== 0
    const hasFlipH = !!(b as DeckBlock).flipH
    const hasFlipV = !!(b as DeckBlock).flipV
    if (hasRot || hasFlipH || hasFlipV) {
      const parts: string[] = []
      // OOXML order: flip then rotate about center
      if (hasFlipH) parts.push('scaleX(-1)')
      if (hasFlipV) parts.push('scaleY(-1)')
      if (hasRot) parts.push(`rotate(${(b as DeckBlock).rot}deg)`)
      blockStyle += `;transform:${parts.join(' ')};transform-origin:center`
    }
    let inner = renderBlockInner(b as DeckBlock, opts)
    // keep text-less decorated shapes visible: if inner is empty but shape has visual props, inject zero-width placeholder so block not treated as empty nothing
    const hasVisual = !!((fill && (fill as { kind?: string }).kind !== 'none') || (line && !(line as { none?: boolean }).none && ((line as { color?: string }).color != null || typeof (line as { width?: number }).width === 'number' || typeof (line as { dash?: string }).dash === 'string')) || geom || hasRot || hasFlipH || hasFlipV)
    if (!inner && hasVisual) inner = '&#8203;'
    // effects: visible degradation — effect present but not rendered, surface as title so user can compare against PowerPoint
    const eff = (b as DeckBlock & { hasEffects?: boolean; unsupportedEffects?: string[] })
    const effectsTitle = eff.hasEffects ? `Unsupported effects: ${(eff.unsupportedEffects ?? ['effect']).join(', ')}` : undefined
    // ponytail: effects title-only degradation — shadow/softEdge/glow/reflection/3D detected via hasEffects/unsupportedEffects, not rendered visually. Upgrade when effect rendering needed.
    const extra = effectsTitle ? ` title="${esc(effectsTitle)}" data-unsupported-effects="${esc((eff.unsupportedEffects ?? []).join(','))}"` : ''
    html += `<div data-bp-slide="${index}" data-bp-block="${i}"${extra} style="${blockStyle}">${inner}</div>`
  }
  html += `</section>`
  return html
}

export function renderSlide(slide: DeckSlide, index: number, opts?: RenderOpts): string {
  return buildSlideHtml(slide, index, 1280, 720, opts)
}

export function renderDeck(model: DeckModel, opts?: RenderOpts): string {
  try {
    if (!model || !Array.isArray((model as DeckModel).slides) || (model as DeckModel).slides.length === 0) return ''
    const slides = (model as DeckModel).slides
    const w = typeof (model as DeckModel).width === 'number' && Number.isFinite((model as DeckModel).width) && (model as DeckModel).width > 0 ? (model as DeckModel).width : 1280
    const h = typeof (model as DeckModel).height === 'number' && Number.isFinite((model as DeckModel).height) && (model as DeckModel).height > 0 ? (model as DeckModel).height : 720
    let slidesHtml = ''
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i] as DeckSlide
      if (!s || typeof s.bg !== 'string' || typeof s.fg !== 'string') continue
      slidesHtml += buildSlideHtml(s, i, w, h, opts)
    }
    if (!slidesHtml) return ''
    // print stylesheet — single emit per deck; inert in editor iframe, active when wrapped for printToPDF with preferCssPageSize
    const printCss = `<style data-deck-print>@page{size:${w}px ${h}px;margin:0}@media print{.slide{break-after:page;break-inside:avoid;overflow:visible}.slide:last-child{break-after:auto}}</style>`
    return printCss + slidesHtml
  } catch {
    return ''
  }
}
