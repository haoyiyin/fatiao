import { z } from 'zod'

// ── DocModel ────────────────────────────────────────────────────────────────

export type DocRun = { text: string; bold?: boolean; italic?: boolean }
export type DocBlock =
  | { kind: 'paragraph'; runs: DocRun[] }
  | { kind: 'heading'; level: 1 | 2 | 3; runs: DocRun[] }
  | { kind: 'listItem'; ordered: boolean; level: number; runs: DocRun[] }
  | { kind: 'table'; rows: DocRun[][][] } // rows[row][cell] = runs[]

export type DocModel = { version: 1; blocks: DocBlock[] }

const DocRunSchema = z.object({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
})

const DocBlockSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('paragraph'), runs: z.array(DocRunSchema) }),
  z.object({ kind: z.literal('heading'), level: z.union([z.literal(1), z.literal(2), z.literal(3)]), runs: z.array(DocRunSchema) }),
  z.object({ kind: z.literal('listItem'), ordered: z.boolean(), level: z.number().int().min(0), runs: z.array(DocRunSchema) }),
  z.object({ kind: z.literal('table'), rows: z.array(z.array(z.array(DocRunSchema))) }),
])

export const DocModelSchema = z.object({
  version: z.literal(1),
  blocks: z.array(DocBlockSchema),
})

// ── SheetModel ────────────────────────────────────────────────────────────

export type CellValue =
  | { t: 's'; v: string }
  | { t: 'n'; v: number }
  | { t: 'b'; v: boolean }
  | { t: 'e' }

export type SheetCell = { ref: string; row: number; col: number; value: CellValue }
export type SheetTab = { name: string; cells: SheetCell[]; maxRow: number; maxCol: number }
export type SheetModel = { version: 1; sheets: SheetTab[] }

const CellValueSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('s'), v: z.string() }),
  z.object({ t: z.literal('n'), v: z.number() }),
  z.object({ t: z.literal('b'), v: z.boolean() }),
  z.object({ t: z.literal('e') }),
])

const SheetCellSchema = z.object({
  ref: z.string(),
  row: z.number().int().min(0),
  col: z.number().int().min(0),
  value: CellValueSchema,
})

const SheetTabSchema = z.object({
  name: z.string(),
  cells: z.array(SheetCellSchema),
  maxRow: z.number().int().min(0),
  maxCol: z.number().int().min(0),
})

export const SheetModelSchema = z.object({
  version: z.literal(1),
  sheets: z.array(SheetTabSchema),
})

// ── DeckModel ─────────────────────────────────────────────────────────────

export type DeckBlock = {
  x: number
  y: number
  w: number
  h: number // percent, relative 1280x720
  lines: string[]
  color?: string
  size?: number
}

export type DeckSlide = { bg: string; fg: string; blocks: DeckBlock[] }
export type DeckModel = { version: 1; width: 1280; height: 720; slides: DeckSlide[] }

const DeckBlockSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  lines: z.array(z.string()),
  color: z.string().optional(),
  size: z.number().optional(),
})

const DeckSlideSchema = z.object({
  bg: z.string(),
  fg: z.string(),
  blocks: z.array(DeckBlockSchema),
})

export const DeckModelSchema = z.object({
  version: z.literal(1),
  width: z.literal(1280),
  height: z.literal(720),
  slides: z.array(DeckSlideSchema),
})

// ── pickFg ────────────────────────────────────────────────────────────────

/**
 * Derive foreground color from background hex.
 * Bright bg (luminance >= 128) → #111, dark bg → #fff.
 * Illegal input (non 6-hex) → #111. Accepts with or without leading '#'.
 */
export function pickFg(bg: string): string {
  const hex = bg.startsWith('#') ? bg.slice(1) : bg
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '#111'
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  const lum = 0.299 * r + 0.587 * g + 0.114 * b
  return lum >= 128 ? '#111' : '#fff'
}
