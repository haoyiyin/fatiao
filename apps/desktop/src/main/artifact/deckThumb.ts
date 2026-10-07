/**
 * deckThumb.ts — PURE half of the slides-project chat-card thumbnail.
 *
 * The chat card for a slides project entry (`<proj>/slides/<id>/index.tsx`) should read as
 * "a deck of slides", not as a code file. Two things are decided here, both without any
 * Electron/fs side effect at module scope:
 *
 *  1. `isSlidesProjectEntry` / `deckCardTitle` — the RULING R4 project criterion applied to
 *     the entry path shape (`…/slides/<id>/index.tsx` whose grandparent holds BOTH
 *     `open-slide.config.ts` and `slides/`). Anything else keeps the old basename title.
 *  2. `deckThumbLayout` / `buildDeckThumbCompositeHtml` — the "stack of paper" composite:
 *     up to 3 page PNGs (front page full, the rest peeking out behind it) laid out on one
 *     canvas. Pure geometry + a string; the hidden-window screenshot lives in
 *     `deckThumbRender.ts`.
 *
 * Existence/dir checks are injected exactly like `workspace/protocol.findProjectRoot`, so a
 * plain-node selfcheck can drive every branch.
 */
import { basename } from 'node:path'
import { PROJECT_CONFIG_FILE, PROJECT_SLIDES_DIR, type ExistsFn } from '../workspace/protocol'

/** How many pages the stacked thumbnail shows (front + up to two peeking behind). */
export const DECK_THUMB_MAX_PAGES = 3
/** Design width of the composed thumbnail (card surface is ~440px wide, so this stays crisp). */
export const DECK_THUMB_WIDTH = 640
/** Hard cap on the inline PNG we are willing to put on a card (`data:` URL stays well under 16MB). */
export const DECK_THUMB_MAX_BYTES = 3 * 1024 * 1024
/** Bounded thumbnail render, in ms (`FATIAO_DECK_THUMB_TIMEOUT_MS` overrides). */
export const DECK_THUMB_TIMEOUT_MS = 20_000

export type EntryDirTest = (absPath: string) => boolean

/**
 * Is `absPath` the entry file of a real open-slide project?
 *
 * Requires ALL of:
 *  - basename is exactly `index.tsx`,
 *  - its parent is `<…>/slides/<slideId>/` (grandparent basename === `slides`),
 *  - the grandparent (the project root) contains `open-slide.config.ts` AND a `slides/` directory.
 *
 * Returns the project root (forward-slash normalized) or null. Never guesses: a missing config
 * file / a `slides` that is not a directory / any other path shape returns null, and the caller
 * falls back to the old basename behaviour.
 */
export function isSlidesProjectEntry(
  absPath: string,
  exists: ExistsFn,
  isDir: EntryDirTest = () => true,
): string | null {
  const norm = String(absPath ?? '').replace(/\\/g, '/')
  const parts = norm.split('/')
  if (parts.length < 4) return null
  if (parts[parts.length - 1] !== 'index.tsx') return null
  const slideId = parts[parts.length - 2]
  if (!slideId || slideId.startsWith('.')) return null
  if (parts[parts.length - 3] !== PROJECT_SLIDES_DIR) return null
  const root = parts.slice(0, parts.length - 3).join('/')
  if (!root) return null
  const cfg = `${root}/${PROJECT_CONFIG_FILE}`
  const slides = `${root}/${PROJECT_SLIDES_DIR}`
  if (!exists(cfg)) return null
  if (!isDir(slides)) return null
  return root
}

/**
 * Card title: the project folder name for a real slides-project entry, otherwise the full
 * basename (extension included) exactly as before. A non-project `.tsx`, a `.md`, a `.pptx`,
 * … all keep their original title.
 */
export function deckCardTitle(
  absPath: string,
  exists: ExistsFn,
  isDir: EntryDirTest = () => true,
): string {
  const root = isSlidesProjectEntry(absPath, exists, isDir)
  return root ? basename(root) : basename(absPath)
}

export type DeckThumbItem = {
  /** Absolute placement on the composite canvas (CSS px). */
  x: number
  y: number
  w: number
  h: number
  /** Front page has the highest z. */
  z: number
}

export type DeckThumbLayout = {
  width: number
  height: number
  items: DeckThumbItem[]
}

/**
 * Geometry for the stacked thumbnail. `count` is clamped to 1..3 (0 → empty); the first item
 * is the FRONT page (fully visible, bottom-left), each later item peeks out up and to the right.
 * Pure numbers only — the selfcheck asserts the count/positions, not the pixels.
 */
export function deckThumbLayout(count: number, opts: { width?: number } = {}): DeckThumbLayout {
  const n = Math.max(0, Math.min(DECK_THUMB_MAX_PAGES, Number.isFinite(count) ? Math.floor(count) : 0))
  const width = Math.max(240, Math.floor(opts.width ?? DECK_THUMB_WIDTH))
  const scale = width / DECK_THUMB_WIDTH
  const slideW = Math.round(540 * scale)
  const slideH = Math.round(304 * scale)
  const step = Math.round(26 * scale)
  const baseX = Math.round(30 * scale)
  const baseY = Math.round(84 * scale)
  const items: DeckThumbItem[] = []
  for (let i = 0; i < n; i++) {
    const back = i
    items.push({ x: baseX + back * step, y: baseY - back * step, w: slideW, h: slideH, z: 100 - i })
  }
  return { width, height: Math.round(420 * scale), items }
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * The composite document for the hidden-window screenshot: each PNG absolutely positioned, with
 * a white paper border, rounded corners and a soft drop shadow. Body stays transparent so the
 * card's own surface shows around the stack. Returns '' when there is nothing to draw.
 */
export function buildDeckThumbCompositeHtml(dataUrls: string[], layout: DeckThumbLayout): string {
  const urls = (Array.isArray(dataUrls) ? dataUrls : []).filter(
    (u): u is string => typeof u === 'string' && u.startsWith('data:image/'),
  )
  if (urls.length === 0) return ''
  const items = layout.items.slice(0, urls.length)
  const imgs = items
    .map((it, i) => {
      const style =
        `position:absolute;left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;` +
        `z-index:${it.z};border-radius:10px;border:3px solid #fff;background:#fff;` +
        `box-shadow:0 10px 26px rgba(0,0,0,.34);object-fit:cover;display:block`
      return `<img class="deck-thumb-img" alt="" style="${style}" src="${escHtml(urls[i])}">`
    })
    .join('')
  return (
    '<!doctype html><html><head><meta charset="utf-8"><style>' +
    `html,body{margin:0;padding:0;width:${layout.width}px;height:${layout.height}px;overflow:hidden;background:transparent}` +
    '</style></head><body>' +
    imgs +
    '</body></html>'
  )
}

/** Bounded thumbnail deadline; a sibling of `FATIAO_EXPORT_TIMEOUT_MS` (that one bounds full exports). */
export function resolveDeckThumbTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FATIAO_DECK_THUMB_TIMEOUT_MS ?? '').trim()
  if (raw === '') return DECK_THUMB_TIMEOUT_MS
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) return DECK_THUMB_TIMEOUT_MS
  return Math.min(n, 600_000)
}
