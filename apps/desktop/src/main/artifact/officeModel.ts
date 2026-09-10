import { z } from 'zod'
import type { DocRun, DocBlock, DocModel, CellValue, SheetCell, SheetTab, SheetModel, DeckRun, DeckPara, DeckBlockKind, DeckTable, DeckBlock, DeckFill, DeckLine, DeckSlide, DeckModel } from '@fatiao/shared'
export type { DocRun, DocBlock, DocModel, CellValue, SheetCell, SheetTab, SheetModel, DeckRun, DeckPara, DeckBlockKind, DeckTable, DeckBlock, DeckFill, DeckLine, DeckSlide, DeckModel } from '@fatiao/shared'
import { normalizeDeck as sharedNormalizeDeck, deckBlockLines as sharedDeckBlockLines } from '@fatiao/shared'

import { CURRENT_PIPELINE_VERSION } from '@fatiao/shared'
export { CURRENT_PIPELINE_VERSION }

export function artifactNeedsRefresh(doc: { pipelineVersion?: number } | null | undefined): boolean {
  if (!doc) return false
  const v = typeof doc.pipelineVersion === 'number' ? doc.pipelineVersion : 0
  return v < CURRENT_PIPELINE_VERSION
}

// ── DocModel ────────────────────────────────────────────────────────────────

const DocRunSchema = z.object({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  color: z.string().optional(),
  size: z.number().optional(),
  fontFamily: z.string().optional(),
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

// (CellValue/SheetCell/SheetTab/SheetModel re-exported from @fatiao/shared above)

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
  formula: z.string().optional(),
})

const SheetTabSchema = z.object({
  name: z.string(),
  cells: z.array(SheetCellSchema),
  maxRow: z.number().int().min(0),
  maxCol: z.number().int().min(0),
  colWidths: z.record(z.coerce.number().int().min(0), z.number().positive().max(255)).optional(),
  rowHeights: z.record(z.coerce.number().int().min(0), z.number().positive().max(409)).optional(),
})

export const SheetModelSchema = z.object({
  version: z.literal(1),
  sheets: z.array(SheetTabSchema),
})

// ── DeckModel ─────────────────────────────────────────────────────────────

// (DeckRun/DeckPara/DeckBlockKind/DeckTable/DeckBlock/DeckSlide/DeckModel re-exported from @fatiao/shared above)

const DeckRunSchema = z.object({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  color: z.string().optional(),
  size: z.number().optional(),
})

const DeckParaSchema = z.object({
  runs: z.array(DeckRunSchema),
  level: z.number().int().min(0).optional(),
  bullet: z.boolean().optional(),
  align: z.enum(['l', 'ctr', 'r']).optional(),
})

// ponytail: DeckTable cells are string|null only (no rich runs); upgrade when cell formatting needed.
const DeckTableSchema = z.object({
  rows: z.number().int().min(0),
  cols: z.number().int().min(0),
  cells: z.array(z.array(z.union([z.string(), z.null()]))),
})

const DeckFillSchema = z.object({
  kind: z.enum(['solid', 'gradient', 'picture', 'none']),
  color: z.string().optional(),
  color2: z.string().optional(),
  angle: z.number().optional(),
  mediaRef: z.string().optional(),
  alpha: z.number().min(0).max(1).optional(),
})
const DeckLineSchema = z.object({
  color: z.string().optional(),
  width: z.number().optional(),
  dash: z.string().optional(),
  none: z.boolean().optional(),
})
const DeckBlockSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  lines: z.array(z.string()),
  color: z.string().optional(),
  size: z.number().optional(),
  kind: z.enum(['text', 'image', 'table', 'chart']).optional(),
  paras: z.array(DeckParaSchema).optional(),
  mediaRef: z.string().optional(),
  alt: z.string().optional(),
  table: DeckTableSchema.optional(),
  chartLabel: z.string().optional(),
  fill: DeckFillSchema.optional(),
  line: DeckLineSchema.optional(),
  geom: z.string().optional(),
  rot: z.number().optional(),
  flipH: z.boolean().optional(),
  flipV: z.boolean().optional(),
})

const DeckSlideSchema = z.object({
  bg: z.string(),
  fg: z.string(),
  blocks: z.array(DeckBlockSchema),
})

export const DeckModelSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  width: z.number().positive().default(1280),
  height: z.number().positive().default(720),
  slides: z.array(DeckSlideSchema),
})

// ── Deck helpers (pure) ─────────────────────────────────────────────────

export function deckBlockLines(block: DeckBlock): string[] {
  return sharedDeckBlockLines(block as unknown as Parameters<typeof sharedDeckBlockLines>[0])
}

// ponytail: ceiling is "normalize to v2 with line/para symmetry + defaults"; upgrade when nested validation/migration needed.
export function normalizeDeck(model: DeckModel | unknown): DeckModel {
  return sharedNormalizeDeck(model) as unknown as DeckModel
}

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
