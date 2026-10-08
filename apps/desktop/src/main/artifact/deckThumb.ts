/**
 * deckThumb.ts — PURE half of the slides-project chat-card thumbnail.
 *
 * The chat card for a slides project entry (`<proj>/slides/<id>/index.tsx`) should read as
 * "a deck of slides", not as a code file. Two things are decided here, both without any
 * Electron/fs side effect at module scope:
 *
 *  1. `isSlidesProjectEntry` / `deckCardTitle` / `slideDisplayTitle` — RULING R4 project
 *     criterion on the entry path (`…/slides/<id>/index.tsx` whose grandparent holds BOTH
 *     `open-slide.config.ts` and `slides/`). Title = `export const meta` `title` when present,
 *     else the project folder name. Anything else keeps the old basename title.
 *  2. `deckThumbLayout` / `buildDeckThumbCompositeHtml` — the "stack of paper" composite:
 *     up to 3 page PNGs (front page full, the rest peeking out behind it) laid out on one
 *     canvas. Pure geometry + a string; the hidden-window screenshot lives in
 *     `deckThumbRender.ts`.
 *
 * Existence/dir checks are injected exactly like `workspace/protocol.findProjectRoot`, so a
 * plain-node selfcheck can drive every branch.
 */
import { readFileSync } from 'node:fs'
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

/** Injected reader so a plain-node selfcheck can drive every branch. Never throws. */
export type ReadFileFn = (abs: string) => string | null

function defaultReadFile(abs: string): string | null {
  try {
    return readFileSync(abs, 'utf8')
  } catch {
    return null
  }
}

/**
 * Pull `export const meta` `title: '…'` / `"…"` from a slide `index.tsx` without eval.
 * Returns null when the export or title is missing / empty. Unescape only `\\` and `\'`/`\"`.
 */
export function parseSlideMetaTitle(source: string): string | null {
  const m = /export\s+const\s+meta\b[\s\S]{0,400}?\btitle\s*:\s*(['"])((?:\\.|[^\\])*?)\1/.exec(
    String(source ?? ''),
  )
  if (!m) return null
  const raw = m[2].replace(/\\(['"\\])/g, '$1')
  const title = raw.trim()
  return title === '' ? null : title
}

/**
 * Display name for a slides-project entry: `meta.title` when present, else the project folder
 * name. `readFile` is injected (default `fs.readFileSync` utf8, never throws).
 */
export function slideDisplayTitle(
  absPath: string,
  projectRoot: string,
  readFile: ReadFileFn = defaultReadFile,
): string {
  const src = readFile(absPath)
  if (typeof src === 'string') {
    const meta = parseSlideMetaTitle(src)
    if (meta) return meta
  }
  return basename(projectRoot)
}

/**
 * Card title: `meta.title` (else project folder name) for a real slides-project entry,
 * otherwise the full basename (extension included) exactly as before. A non-project `.tsx`,
 * a `.md`, a `.pptx`, … all keep their original title. `tools.ts` `titleFromAbs` already
 * calls this — new imports therefore store the slide name, not `index.tsx`.
 */
export function deckCardTitle(
  absPath: string,
  exists: ExistsFn,
  isDir: EntryDirTest = () => true,
  readFile: ReadFileFn = defaultReadFile,
): string {
  const root = isSlidesProjectEntry(absPath, exists, isDir)
  return root ? slideDisplayTitle(absPath, root, readFile) : basename(absPath)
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

/**
 * Loose bound for the SOURCE wait (A segment: dev-server boot is not render), in ms
 * (`FATIAO_DECK_THUMB_SOURCE_TIMEOUT_MS` overrides; 0 = unbounded, same as
 * `withExportTimeout`, which passes work through when `!(ms > 0)`).
 */
export const DECK_THUMB_SOURCE_TIMEOUT_MS = 120_000

/** Bounded thumbnail retries (`FATIAO_DECK_THUMB_RETRIES` overrides; 0 = single attempt). */
export const DECK_THUMB_MAX_RETRIES = 3

/** Backoff between thumbnail retries, per failed attempt (2s/5s/10s; last step repeats). */
export const DECK_THUMB_RETRY_DELAYS_MS = [2_000, 5_000, 10_000]

export function resolveDeckThumbSourceTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FATIAO_DECK_THUMB_SOURCE_TIMEOUT_MS ?? '').trim()
  if (raw === '') return DECK_THUMB_SOURCE_TIMEOUT_MS
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) return DECK_THUMB_SOURCE_TIMEOUT_MS
  return Math.min(n, 600_000)
}

export function resolveDeckThumbRetries(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.FATIAO_DECK_THUMB_RETRIES ?? '').trim()
  if (raw === '') return DECK_THUMB_MAX_RETRIES
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) return DECK_THUMB_MAX_RETRIES
  return Math.min(n, 10)
}

/** Backoff before thumbnail retry `failedAttempt` (0-based); the last step repeats. Pure. */
export function deckThumbRetryDelayMs(failedAttempt: number): number {
  const i = Number.isInteger(failedAttempt) && failedAttempt > 0 ? failedAttempt : 0
  return DECK_THUMB_RETRY_DELAYS_MS[Math.min(i, DECK_THUMB_RETRY_DELAYS_MS.length - 1)]
}

/**
 * Outcome of ONE thumbnail render round, as the retry policy sees it (issue #107).
 *  - `ok` — a data URL was produced.
 *  - `no-source` — the SOURCE was never reachable (toolchain missing / no live tab / no dist /
 *    no dev server). Waiting cannot conjure one, so this must NOT retry.
 *  - `failed` — a source WAS acquired but measure/render/capture/composite failed or overran the
 *    render budget. Transient by nature (cold dev server still compiling the deck), so retry.
 */
export type ThumbRound =
  | { status: 'ok'; dataUrl: string }
  | { status: 'no-source' }
  | { status: 'failed' }

/** What the retry loop does after one round. */
export type ThumbAfterRound =
  | { action: 'return'; dataUrl: string }
  | { action: 'give-up' }
  | { action: 'retry'; delayMs: number }

/**
 * The thumbnail retry policy, kept PURE and out of `deckThumbRender.ts` (that module imports
 * Electron, so a plain-node selfcheck cannot import it — a decision parked there would be
 * untestable, which is how a retry loop ends up asserting nothing).
 */
export function decideThumbAfterRound(
  round: ThumbRound,
  attempt: number,
  maxRetries: number,
): ThumbAfterRound {
  if (round.status === 'ok') return { action: 'return', dataUrl: round.dataUrl }
  // No source at all → give up at once; retrying a missing toolchain only burns the caller's time.
  if (round.status === 'no-source') return { action: 'give-up' }
  // This was the last allowed round → give up.
  if (attempt >= maxRetries) return { action: 'give-up' }
  return { action: 'retry', delayMs: deckThumbRetryDelayMs(attempt) }
}
