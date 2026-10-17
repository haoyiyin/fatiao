/**
 * workspace/pptxToDeck.ts — convert a `.pptx` into an open-slide workspace page.
 *
 * Output: `<projectRoot>/slides/<slideId>/index.tsx` (+ used media under
 * `<projectRoot>/slides/<slideId>/assets/`). The TSX is a plain React
 * component module — every page is a component whose body is **lowercase DOM
 * elements with inline `style`**, so open-slide's loc-tags plugin can inject
 * `data-slide-loc` and the editor can edit text / crop images in place.
 *
 * Reuse-only: OOXML parsing is `artifact/parseDeck.ts`, media extraction is
 * `artifact/pptxMedia.ts`. This module never re-implements either.
 *
 * Deterministic: no clock, no RNG, stable array order — the same pptx always
 * yields byte-identical TSX.
 */

import { basename, join, extname } from 'path'
import { mkdirSync } from 'fs'
import { writeFileAtomicSync } from '../artifact/writeAtomic'
import type { DeckBlock, DeckFill, DeckLine, DeckModel, DeckPara, DeckRun, DeckSlide } from '@fatiao/shared'

// ── frozen output shape ─────────────────────────────────────────────────────
export type ConvertPptxResult = { slideId: string; written: string[]; warnings: string[] }

/** open-slide default canvas (PLAN / R3 recon). Width is fixed; height follows the source ratio. */
export const CANVAS_WIDTH = 1920
/** 16:9 default canvas — used when the model carries no usable height. */
export const CANVAS_HEIGHT = 1080
/** Fixed createdAt so generated TSX is deterministic (no clock read). */
export const DEFAULT_CREATED_AT = 0

/** open-slide `SLIDE_ID_RE` is `/^[a-z0-9_-]+$/i`; we are stricter (no leading dash, length cap). */
const SLIDE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function isSafeSlideId(id: unknown): id is string {
  if (typeof id !== 'string') return false
  if (!SLIDE_ID_RE.test(id)) return false
  if (id.includes('..') || id.includes('/') || id.includes('\\')) return false
  return id !== '.' && id !== '..'
}

/** Derive a safe slide id from a pptx filename: `Fatiao Intro.pptx` → `fatiao-intro`. */
export function slideIdFromFilename(abs: string): string {
  const base = basename(abs, extname(abs)) || 'slide'
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'slide'
}

// ── small codegen helpers (pure) ────────────────────────────────────────────
/** JS string literal for a JSX expression child / attribute value. */
function j(v: string): string {
  // JSON.stringify is correct for all of `{}`, backtick, quotes, `</script>`, newlines.
  return JSON.stringify(String(v))
}

function num(v: number): string {
  if (!Number.isFinite(v)) return '0'
  return String(Math.round(v * 100) / 100)
}

type StylePart = [string, string | number]

function styleLiteral(parts: StylePart[]): string {
  const body = parts
    .map(([k, val]) => `${k}: ${typeof val === 'number' ? num(val) : j(val)}`)
    .join(', ')
  return `{{ ${body} }}`
}

function fontStack(block: { latin?: string; ea?: string; cs?: string }): string | null {
  const names = [block.latin, block.ea, block.cs].filter((f): f is string => typeof f === 'string' && f.length > 0)
  if (names.length === 0) return null
  return names.map((n) => j(n)).join(', ')
}

function normHex(v: unknown, fallback: string): string {
  if (typeof v !== 'string' || !v) return fallback
  return v.startsWith('#') ? v : `#${v}`
}

function hexToRgb(hex: string): [number, number, number] | null {
  const h = hex.startsWith('#') ? hex.slice(1) : hex
  if (!/^[0-9A-Fa-f]{6}$/.test(h)) return null
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function withAlpha(color: string, alpha?: number): string {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha < 0 || alpha >= 1) return color
  const rgb = hexToRgb(color)
  return rgb ? `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})` : color
}

/** CSS background for a DeckFill. Asset picture fills use the relative asset ref. */
function fillBackground(fill: DeckFill | undefined, assetRefs: Record<string, string>): string | null {
  if (!fill) return null
  if (fill.kind === 'none') return null
  if (fill.kind === 'solid' && fill.color) return withAlpha(normHex(fill.color, '#000000'), fill.alpha)
  if (fill.kind === 'gradient' && fill.color) {
    const a2 = typeof fill.alpha2 === 'number' ? fill.alpha2 : fill.alpha
    const c1 = withAlpha(normHex(fill.color, '#000000'), fill.alpha)
    const c2 = withAlpha(normHex(fill.color2 ?? fill.color, '#000000'), a2)
    const angle = typeof fill.angle === 'number' && Number.isFinite(fill.angle) ? fill.angle : 90
    return `linear-gradient(${angle}deg, ${c1}, ${c2})`
  }
  if (fill.kind === 'picture' && fill.mediaRef) {
    const ref = assetRefs[fill.mediaRef]
    if (ref) return `url(${j(ref)}) center / cover no-repeat`
  }
  return null
}

function dashToBorderStyle(dash?: string): string {
  if (dash === 'dash' || dash === 'sysDash') return 'dashed'
  if (dash === 'dot' || dash === 'sysDot') return 'dotted'
  return 'solid'
}

function borderCss(line: DeckLine | undefined): string | null {
  if (!line || line.none) return null
  const hasAny = line.color != null || typeof line.width === 'number' || typeof line.dash === 'string'
  if (!hasAny) return null
  const w = typeof line.width === 'number' && Number.isFinite(line.width) && line.width >= 0 ? line.width : 1
  const col = withAlpha(normHex(line.color ?? '#000000', '#000000'), line.alpha)
  return `${num(w)}pt ${dashToBorderStyle(line.dash)} ${col}`
}

function blockTransform(b: DeckBlock): string | null {
  const parts: string[] = []
  if (b.flipH) parts.push('scaleX(-1)')
  if (b.flipV) parts.push('scaleY(-1)')
  if (typeof b.rot === 'number' && Number.isFinite(b.rot) && b.rot !== 0) parts.push(`rotate(${num(b.rot)}deg)`)
  return parts.length ? parts.join(' ') : null
}

function alignCss(a?: string): string {
  if (a === 'ctr') return 'center'
  if (a === 'r') return 'right'
  return 'left'
}

// ── text codegen ────────────────────────────────────────────────────────────
function runJsx(run: DeckRun, scale: number): string {
  const parts: StylePart[] = []
  if (run.color) parts.push(['color', normHex(run.color, '#000000')])
  if (typeof run.size === 'number' && Number.isFinite(run.size)) parts.push(['fontSize', run.size * scale])
  const stack = fontStack(run)
  if (stack) parts.push(['fontFamily', stack])
  if (run.bold) parts.push(['fontWeight', 700])
  if (run.italic) parts.push(['fontStyle', 'italic'])
  if (run.underline) parts.push(['textDecoration', 'underline'])
  const text = `{${j(run.text)}}`
  if (parts.length === 0) return text
  return `<span style=${styleLiteral(parts)}>${text}</span>`
}

function paraJsx(p: DeckPara, scale: number): string {
  const parts: StylePart[] = [
    ['margin', '0 0 4px 0'],
    ['textAlign', alignCss(p.align)],
    ['whiteSpace', 'pre-wrap'],
    ['overflowWrap', 'break-word'],
  ]
  const level = typeof p.level === 'number' && p.level > 0 ? p.level : 0
  if (level > 0) parts.push(['marginLeft', level * 24])
  const runs = (Array.isArray(p.runs) ? p.runs : []).map((r) => runJsx(r, scale)).join('')
  const bullet = p.bullet ? `{'\\u2022 '}` : ''
  return `<div style=${styleLiteral(parts)}>${bullet}${runs}</div>`
}

/** Inner content for a text block. Every text node is a real `{...}` child. */
function textInner(b: DeckBlock, scale: number): string {
  if (Array.isArray(b.paras) && b.paras.length > 0) return b.paras.map((p) => paraJsx(p, scale)).join('')
  const lines = Array.isArray(b.lines) ? b.lines : []
  return lines
    .map((line) => `<div style=${styleLiteral([['margin', '0 0 4px 0'], ['whiteSpace', 'pre-wrap']])}>{${j(String(line))}}</div>`)
    .join('')
}

const TD_STYLE = styleLiteral([
  ['border', '1px solid #cccccc'],
  ['padding', 4],
  ['whiteSpace', 'pre-wrap'],
  ['overflowWrap', 'break-word'],
])

function tableJsx(b: DeckBlock): string | null {
  const cells = b.table?.cells
  if (!Array.isArray(cells) || cells.length === 0) return null
  const cols = typeof b.table?.cols === 'number' ? b.table!.cols : 0
  const rows = cells
    .map((row, ri) => {
      const arr = Array.isArray(row) ? row : []
      const tds = arr.map((v, ci) => {
        const txt = v == null ? '' : String(v)
        return `<td key={${ci}} style=${TD_STYLE}>{${j(txt)}}</td>`
      })
      // pad to the declared column count so the grid doesn't collapse
      for (let k = arr.length; k < cols; k++) tds.push(`<td key={${k}} style=${TD_STYLE} />`)
      return `<tr key={${ri}}>${tds.join('')}</tr>`
    })
    .join('')
  return `<table style=${styleLiteral([['width', '100%'], ['height', '100%'], ['borderCollapse', 'collapse'], ['tableLayout', 'fixed']])}><tbody>${rows}</tbody></table>`
}

// ── block codegen ───────────────────────────────────────────────────────────
function blockJsx(b: DeckBlock, scale: number, assetRefs: Record<string, string>): string {
  const kind = b.kind ?? 'text'
  const parts: StylePart[] = [
    ['position', 'absolute'],
    ['left', `${num(b.x)}%`],
    ['top', `${num(b.y)}%`],
    ['width', `${num(b.w)}%`],
    ['height', `${num(b.h)}%`],
    ['boxSizing', 'border-box'],
  ]
  if (kind !== 'text') parts.push(['overflow', 'hidden'])
  else parts.push(['overflow', 'visible'])
  if (b.color) parts.push(['color', normHex(b.color, '#000000')])
  if (typeof b.size === 'number' && Number.isFinite(b.size)) parts.push(['fontSize', b.size * scale])
  const stack = fontStack(b)
  if (stack) parts.push(['fontFamily', stack])
  const bg = fillBackground(b.fill, assetRefs)
  if (bg) parts.push(['background', bg])
  const textFill = b.textFill
  if (textFill && textFill.kind === 'gradient') {
    const grad = fillBackground(textFill, assetRefs)
    if (grad) {
      parts.push(['background', grad])
      parts.push(['WebkitBackgroundClip', 'text'])
      parts.push(['backgroundClip', 'text'])
      parts.push(['color', 'transparent'])
      parts.push(['WebkitTextFillColor', 'transparent'])
    }
  }
  const border = borderCss(b.line)
  if (border) parts.push(['border', border])
  if (b.geom === 'roundRect') parts.push(['borderRadius', 12])
  else if (b.geom === 'ellipse' || b.geom === 'circle') parts.push(['borderRadius', '50%'])
  const transform = blockTransform(b)
  if (transform) {
    parts.push(['transform', transform])
    parts.push(['transformOrigin', 'center'])
  }

  let inner = ''
  if (kind === 'image') {
    const ref = b.mediaRef ? assetRefs[b.mediaRef] : undefined
    if (ref) {
      inner = `<img src={${j(ref)}} alt={${j(b.alt ?? '')}} draggable={false} style=${styleLiteral([['width', '100%'], ['height', '100%'], ['objectFit', 'contain'], ['display', 'block']])} />`
    } else {
      inner = `<div style=${styleLiteral([['width', '100%'], ['height', '100%'], ['fontSize', 14], ['color', '#666666']])}>{${j(b.alt || b.mediaRef || 'image')}}</div>`
    }
  } else if (kind === 'table') {
    inner = tableJsx(b) ?? ''
  } else if (kind === 'chart') {
    inner = `<div style=${styleLiteral([['width', '100%'], ['height', '100%'], ['fontSize', 14], ['color', '#666666']])}>{${j(b.chartLabel ?? 'Chart')}}</div>`
  } else {
    inner = textInner(b, scale)
  }

  return `<div style=${styleLiteral(parts)}>${inner}</div>`
}

function slideBackground(slide: DeckSlide, assetRefs: Record<string, string>): string {
  const bg = normHex(slide.bg, '#FFFFFF')
  if (slide.bgMediaRef && assetRefs[slide.bgMediaRef]) {
    return `url(${j(assetRefs[slide.bgMediaRef])}) center / cover no-repeat, ${bg}`
  }
  return bg
}

/**
 * Render a DeckModel to open-slide TSX source.
 *
 * `assetRefs` maps a model mediaRef (`<sha1>.png`) to the path written into the
 * slide module, e.g. `./assets/<sha1>.png`.
 */
export function deckModelToTsx(
  model: DeckModel,
  opts: { slideId: string; assetRefs: Record<string, string>; notes?: string[]; title?: string; createdAt?: number },
): string {
  const { slideId, assetRefs } = opts
  const slides = Array.isArray(model?.slides) ? model.slides : []
  const width = typeof model?.width === 'number' && model.width > 0 ? model.width : 1280
  const scale = CANVAS_WIDTH / width
  // C4: keep the SOURCE aspect ratio (no crop / letterbox / stretch). 1920 wide, height scaled
  // by the same factor as width, so blocks (percentage of slide) need only one uniform scale.
  // 16:9 → 1920x1080 (unchanged); 4:3 (960x720) → 1920x1440. Missing/garbage height → 16:9 default.
  const canvasHeight =
    typeof model?.height === 'number' && Number.isFinite(model.height) && model.height > 0
      ? Math.round(model.height * scale)
      : CANVAS_HEIGHT

  const notes = Array.isArray(opts.notes) ? opts.notes : []
  const createdAt = typeof opts.createdAt === 'number' && Number.isFinite(opts.createdAt) ? opts.createdAt : DEFAULT_CREATED_AT
  const title = typeof opts.title === 'string' && opts.title ? opts.title : slideId

  const components: string[] = []
  const names: string[] = []
  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i] as DeckSlide
    const blocks = Array.isArray(slide.blocks) ? slide.blocks : []
    const compName = `Slide${i + 1}`
    names.push(compName)
    const containerParts: StylePart[] = [
      ['position', 'relative'],
      ['width', CANVAS_WIDTH],
      ['height', canvasHeight],
      ['overflow', 'hidden'],
      ['background', slideBackground(slide, assetRefs)],
      ['color', normHex(slide.fg, '#111111')],
    ]
    const inner = blocks.map((b) => blockJsx(b, scale, assetRefs)).join('\n      ')
    components.push(
      `function ${compName}() {\n  return (\n    <div style=${styleLiteral(containerParts)}>\n      ${inner}\n    </div>\n  )\n}`,
    )
  }

  const header =
    `// Generated by fatiao from "${slideId}". Edit inline in the editor; this file is the source of truth.\n` +
    `export const notes = [${notes.map((n) => j(String(n ?? ''))).join(', ')}]\n` +
    `export const meta = { title: ${j(title)}, createdAt: ${num(createdAt)} }\n`

  if (components.length === 0) {
    // A deck with zero slides still gets a valid module (open-slide can open it).
    return `${header}\nexport default []\n`
  }

  return `${header}\n${components.join('\n\n')}\n\nexport default [${names.join(', ')}]\n`
}

// ── pptx → workspace ────────────────────────────────────────────────────────
/** Collect every media ref a model actually references (blocks, picture fills, slide backgrounds). */
function usedMediaRefs(model: DeckModel): Set<string> {
  const out = new Set<string>()
  for (const slide of model.slides ?? []) {
    if (slide.bgMediaRef) out.add(slide.bgMediaRef)
    for (const b of slide.blocks ?? []) {
      if (b.mediaRef) out.add(b.mediaRef)
      if (b.fill && b.fill.kind === 'picture' && b.fill.mediaRef) out.add(b.fill.mediaRef)
    }
  }
  return out
}

export async function convertPptxToWorkspace(
  absPptx: string,
  projectRoot: string,
  opts?: { slideId?: string; signal?: AbortSignal },
): Promise<ConvertPptxResult> {
  const warnings: string[] = []
  const slideId = opts?.slideId ?? slideIdFromFilename(absPptx)
  if (!isSafeSlideId(slideId)) throw new Error(`Unsafe slide id: ${JSON.stringify(slideId)}`)

  const { parseDeck } = await import('../artifact/parseDeck')
  const model = await parseDeck(absPptx, opts?.signal)
  // 0 readable slides is not "unreadable file": say what is actually wrong. The old text was the docx
  // converter's (`word/document.xml 缺失`), which sent users looking for a Word part in a pptx.
  if (!model) throw new Error(`pptx 中没有可读幻灯片：${basename(absPptx)}`)

  // A chart frame degrades to its label text (no series/axes modelling, no raster capture here): the
  // slide is visibly poorer than the source, so it must be COUNTED, not silently downgraded. 'engine'
  // is the established kind for "a graphic could not be reproduced, the writer's placeholder took its
  // place" (same class as an uncapturable SVG in exportFormats). No-op outside a collectDegradations scope.
  {
    let charts = 0
    for (const s of model.slides ?? []) for (const b of s.blocks ?? []) if (b.kind === 'chart') charts++
    if (charts > 0) {
      const { recordDegradation } = await import('../artifact/exportFormats')
      recordDegradation('engine', charts)
    }
  }

  // media: load the zip once, extract image entries, write only the used ones
  const { extractPptxMedia } = await import('../artifact/pptxMedia')
  const { readFileSync } = await import('fs')
  const { default: JSZip } = await import('jszip')
  const zip = await (JSZip as unknown as { loadAsync(b: Buffer): Promise<unknown> }).loadAsync(readFileSync(absPptx))
  const entries = await extractPptxMedia(zip as import('jszip'))
  const byRef = new Map(entries.map((e) => [e.ref, e]))

  const slideDir = join(projectRoot, 'slides', slideId)
  const assetsDir = join(slideDir, 'assets')
  const assetRefs: Record<string, string> = {}
  const written: string[] = []

  const wantRefs = [...usedMediaRefs(model)].sort()
  if (wantRefs.length > 0) mkdirSync(assetsDir, { recursive: true })
  for (const ref of wantRefs) {
    const entry = byRef.get(ref)
    if (!entry) {
      warnings.push(`missing media: ${ref}`)
      continue
    }
    if (!/^[0-9a-f]{40}\.[A-Za-z0-9]+$/.test(ref)) {
      warnings.push(`skipped unsafe media ref: ${ref}`)
      continue
    }
    writeFileAtomicSync(join(assetsDir, ref), entry.bytes)
    assetRefs[ref] = `./assets/${ref}`
    written.push(`slides/${slideId}/assets/${ref}`)
  }

  const tsx = deckModelToTsx(model, { slideId, assetRefs, ...(model.notes ? { notes: model.notes } : {}) })
  mkdirSync(slideDir, { recursive: true })
  writeFileAtomicSync(join(slideDir, 'index.tsx'), tsx)
  written.push(`slides/${slideId}/index.tsx`)

  return { slideId, written, warnings }
}
