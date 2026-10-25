// windowState.ts — window geometry persistence (QA-174 §6).
//
// MEASURED PROBLEM this module fixes: `main/index.ts` used to hardcode
// `width: 900, height: 670` in the BrowserWindow options and nothing ever
// persisted a user-dragged size. Every launch opened the same small window, and
// a maximized window had no memory at all.
//
// Contract (spec docs/analysis/qa-174-followup-plan.md §6):
//   * first run       → 1200×800 centred on the primary work area, clamped to
//                       `workArea - WORK_AREA_MARGIN` and never below 800×560;
//   * later runs      → the bounds the user last dragged, returned verbatim when
//                       they are inside the current work area, re-centred when
//                       they are not (vanished display ⇒ never off-screen);
//   * maximized       → remembered SEPARATELY, with the *normal* bounds kept, so
//                       un-maximize returns to the pre-maximize size.
//
// ELECTRON-FREE on purpose: the pure decision (`computeInitialBounds`) and the
// JSON store (`readWindowState`/`writeWindowState`) live here, so
// `windowState.selfcheck.mjs` can prove every rule in plain node. index.ts owns
// the electron side (screen.getPrimaryDisplay().workArea, getNormalBounds()).
//
// Store: `<dataRoot>/window-state.json`, next to settings.json — therefore every
// FATIAO_DATA_ROOT profile gets its own file for free.

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** File name inside the data root (next to settings.json). */
export const WINDOW_STATE_FILE = 'window-state.json'

/** First-run size. */
export const DEFAULT_WINDOW_WIDTH = 1200
export const DEFAULT_WINDOW_HEIGHT = 800

/** Inset kept free on every edge of the work area. */
export const WORK_AREA_MARGIN = 24

/** The window minimum — mirrored in index.ts (`minWidth`/`minHeight`). */
export const MIN_WINDOW_WIDTH = 800
export const MIN_WINDOW_HEIGHT = 560

/** Current on-disk schema version. */
export const WINDOW_STATE_VERSION = 1

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowSize {
  width: number
  height: number
}

export interface WorkArea {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState {
  version: number
  bounds: WindowBounds
  maximized: boolean
}

export interface ComputeInitialBoundsArgs {
  /** Whatever came off disk (or nothing). Anything unusable ⇒ first-run default. */
  saved?: unknown
  /** `screen.getPrimaryDisplay().workArea`. Anything unusable ⇒ synthetic area. */
  workArea?: unknown
  /** Window minimum; defaults to 800×560. */
  min?: unknown
}

export interface InitialWindowState {
  bounds: WindowBounds
  maximized: boolean
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** A rectangle is usable only when all four members are finite numbers. */
function asRect(value: unknown): WindowBounds | null {
  if (value === null || typeof value !== 'object') return null
  const rect = value as Record<string, unknown>
  if (
    !isFiniteNumber(rect['x']) ||
    !isFiniteNumber(rect['y']) ||
    !isFiniteNumber(rect['width']) ||
    !isFiniteNumber(rect['height'])
  ) {
    return null
  }
  return {
    x: rect['x'],
    y: rect['y'],
    width: rect['width'],
    height: rect['height'],
  }
}

function asSize(value: unknown): WindowSize | null {
  if (value === null || typeof value !== 'object') return null
  const size = value as Record<string, unknown>
  if (!isFiniteNumber(size['width']) || !isFiniteNumber(size['height'])) return null
  return { width: size['width'], height: size['height'] }
}

/** Work areas must be usable rectangles with a positive size. */
function asWorkArea(value: unknown): WorkArea | null {
  const rect = asRect(value)
  if (!rect || rect.width <= 0 || rect.height <= 0) return null
  return rect
}

/**
 * Fallback work area used only when the caller hands us garbage (a display query
 * that threw during boot). Sized so the first-run default still fits with its
 * margin: 1200×800 -> 1200×800 at (24, 24).
 */
function fallbackWorkArea(): WorkArea {
  return {
    x: 0,
    y: 0,
    width: DEFAULT_WINDOW_WIDTH + 2 * WORK_AREA_MARGIN,
    height: DEFAULT_WINDOW_HEIGHT + 2 * WORK_AREA_MARGIN,
  }
}

function asMin(value: unknown): WindowSize {
  const size = asSize(value)
  const width = size && size.width > 0 ? size.width : MIN_WINDOW_WIDTH
  const height = size && size.height > 0 ? size.height : MIN_WINDOW_HEIGHT
  return { width, height }
}

/** Parse a persisted state; `null` when the shape is unusable (⇒ first run). */
function asSavedState(value: unknown): { bounds: WindowBounds; maximized: boolean } | null {
  if (value === null || typeof value !== 'object') return null
  const state = value as Record<string, unknown>
  const bounds = asRect(state['bounds'])
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null
  return { bounds, maximized: state['maximized'] === true }
}

function clamp(value: number, low: number, high: number): number {
  if (high < low) return low
  return Math.min(Math.max(value, low), high)
}

/**
 * Largest size we will open at: the work area minus the margin on both sides,
 * but never smaller than the window minimum (a 700px-wide display still gets an
 * 800px window — the minimum is a hard floor per the spec).
 */
function maxFit(workArea: WorkArea, min: WindowSize): WindowSize {
  return {
    width: Math.max(workArea.width - 2 * WORK_AREA_MARGIN, min.width),
    height: Math.max(workArea.height - 2 * WORK_AREA_MARGIN, min.height),
  }
}

function centreIn(workArea: WorkArea, size: WindowSize): WindowBounds {
  return {
    x: Math.round(workArea.x + (workArea.width - size.width) / 2),
    y: Math.round(workArea.y + (workArea.height - size.height) / 2),
    width: size.width,
    height: size.height,
  }
}

function fitsInside(workArea: WorkArea, bounds: WindowBounds): boolean {
  return (
    bounds.x >= workArea.x &&
    bounds.y >= workArea.y &&
    bounds.x + bounds.width <= workArea.x + workArea.width &&
    bounds.y + bounds.height <= workArea.y + workArea.height
  )
}

/**
 * The one decision every launch goes through. TOTAL: any garbage argument
 * (undefined, null, strings, NaN, a partial state, a throwing display query
 * turned into `undefined`) resolves to the first-run default instead of opening
 * a 0×0 window or a window on a display that no longer exists.
 */
export function computeInitialBounds(args?: ComputeInitialBoundsArgs): InitialWindowState {
  const raw = (args ?? {}) as ComputeInitialBoundsArgs
  const workArea = asWorkArea(raw.workArea) ?? fallbackWorkArea()
  const min = asMin(raw.min)
  const saved = asSavedState(raw.saved)
  const limit = maxFit(workArea, min)

  if (!saved) {
    return {
      bounds: centreIn(workArea, {
        width: clamp(DEFAULT_WINDOW_WIDTH, min.width, limit.width),
        height: clamp(DEFAULT_WINDOW_HEIGHT, min.height, limit.height),
      }),
      maximized: false,
    }
  }

  // The user's own size wins — but a size from a bigger display is pulled back
  // into this one, and the 800×560 floor always applies.
  const size: WindowSize = {
    width: Math.round(clamp(saved.bounds.width, min.width, limit.width)),
    height: Math.round(clamp(saved.bounds.height, min.height, limit.height)),
  }
  const candidate: WindowBounds = {
    x: Math.round(saved.bounds.x),
    y: Math.round(saved.bounds.y),
    width: size.width,
    height: size.height,
  }
  // Inside the current work area ⇒ returned unchanged (size AND position).
  const bounds = fitsInside(workArea, candidate) ? candidate : centreIn(workArea, size)
  // Maximized is remembered SEPARATELY: the normal bounds above stay whatever
  // the user dragged, so un-maximize restores the pre-maximize size.
  return { bounds, maximized: saved.maximized }
}

/** `<dataRoot>/window-state.json`. */
export function windowStatePath(dataRoot: string): string {
  return join(dataRoot, WINDOW_STATE_FILE)
}

function usableDataRoot(dataRoot: unknown): string | null {
  if (typeof dataRoot !== 'string') return null
  const trimmed = dataRoot.trim()
  return trimmed ? dataRoot : null
}

function normaliseState(value: unknown): WindowState | null {
  if (value === null || typeof value !== 'object') return null
  const state = value as Record<string, unknown>
  if (state['version'] !== WINDOW_STATE_VERSION) return null
  const bounds = asRect(state['bounds'])
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null
  return {
    version: WINDOW_STATE_VERSION,
    bounds: {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    },
    maximized: state['maximized'] === true,
  }
}

/**
 * Read the persisted geometry. NEVER throws: a missing file, an unreadable file,
 * truncated/hand-edited JSON or an unknown version all return `null`, which
 * `computeInitialBounds` turns into the first-run default. That is deliberate —
 * a corrupt window-state.json must never cost the user their window.
 */
export function readWindowState(dataRoot: unknown): WindowState | null {
  const root = usableDataRoot(dataRoot)
  if (!root) return null
  try {
    const file = windowStatePath(root)
    if (!existsSync(file)) return null
    return normaliseState(JSON.parse(readFileSync(file, 'utf-8')))
  } catch {
    return null
  }
}

/**
 * Persist the geometry. Crash-atomic-ish (unique same-dir temp file + rename) and
 * NEVER throws: window bookkeeping must not break quit/close. Returns whether the
 * write happened.
 */
export function writeWindowState(dataRoot: unknown, state: unknown): boolean {
  const root = usableDataRoot(dataRoot)
  const next = normaliseState(state)
  if (!root || !next) return false
  const file = windowStatePath(root)
  const tmp = `${file}.tmp-${process.pid}`
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf-8')
    renameSync(tmp, file)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      /* best-effort cleanup only */
    }
    return false
  }
}
