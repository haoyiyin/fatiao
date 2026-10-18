import { z } from 'zod'
import type { DocRun, DocBlock, DocTableCell, DocModel, CellValue, SheetCell, SheetTab, SheetModel, SheetMerge, DeckRun, DeckPara, DeckBlockKind, DeckTable, DeckBlock, DeckFill, DeckLine, DeckSlide, DeckModel, SheetFont, SheetFill, SheetBorderSide, SheetBorder, SheetAlignment, SheetXf, SheetCellStyle, SheetStyles } from '@fatiao/shared'
export type { DocRun, DocBlock, DocTableCell, DocModel, CellValue, SheetCell, SheetTab, SheetModel, SheetMerge, DeckRun, DeckPara, DeckBlockKind, DeckTable, DeckBlock, DeckFill, DeckLine, DeckSlide, DeckModel } from '@fatiao/shared'
export type { SheetFont, SheetFill, SheetBorderSide, SheetBorder, SheetAlignment, SheetXf, SheetCellStyle, SheetStyles } from '@fatiao/shared'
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
  // 高亮底色（w:highlight → #RRGGBB 大写）。与 color 同规则：漏了会被 zod 在落盘→读回时静默剥掉。
  highlight: z.string().regex(/^#[0-9A-F]{6}$/).optional(),
  // 上下标（w:vertAlign）。漏了同样会在存取间被剥掉。
  vertAlign: z.enum(['sub', 'sup']).optional(),
  size: z.number().optional(),
  fontFamily: z.string().optional(),
  // 声明值（w:eastAsia / w:cs）。同 Deck 的教训：漏了就会被 zod 在落盘→读回时静默剥掉。
  fontFamilyEa: z.string().optional(),
  fontFamilyCs: z.string().optional(),
  // 外部链接目标（w:hyperlink r:id→rels target / markdown [text](url)）。漏了会被 zod 在落盘→读回时静默剥掉。
  link: z.string().optional(),
})

type DocBlockSchemaType = DocBlock
type DocTableCellSchemaType = DocTableCell

// A table cell can hold a nested table (3 levels in the real fixtures), so this schema is recursive:
// z.lazy on both sides is load-bearing — the explicit `z.ZodType` annotations are what keep tsc from
// inferring `any` from the cycle. `blocks` stays absent for text-only cells, so an old model parses
// byte-identically.
const DocTableCellSchema: z.ZodType<DocTableCellSchemaType> = z.lazy(() =>
  z.object({ runs: z.array(DocRunSchema), blocks: z.array(DocBlockSchema).optional() }),
)
const DocBlockSchema: z.ZodType<DocBlockSchemaType> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('paragraph'), runs: z.array(DocRunSchema) }),
    z.object({ kind: z.literal('heading'), level: z.union([z.literal(1), z.literal(2), z.literal(3)]), runs: z.array(DocRunSchema) }),
    z.object({ kind: z.literal('listItem'), ordered: z.boolean(), level: z.number().int().min(0), runs: z.array(DocRunSchema) }),
    z.object({ kind: z.literal('table'), rows: z.array(z.array(DocTableCellSchema)) }),
  ]),
)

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
  z.object({ t: z.literal('e'), v: z.string().optional() }),
])

// ── Sheet styling (mirrors xl/styles.xml; all optional, pre-styling models stay valid) ──────────────

const HexColorSchema = z.string().regex(/^#[0-9A-F]{6}$/)

const SheetFontSchema = z.object({
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  size: z.number().optional(),
  name: z.string().optional(),
  color: HexColorSchema.optional(),
})

const SheetFillSchema = z.object({
  pattern: z.string().optional(),
  fgColor: HexColorSchema.optional(),
  bgColor: HexColorSchema.optional(),
})

const SheetBorderSideSchema = z.object({
  style: z.string().optional(),
  color: HexColorSchema.optional(),
})

const SheetBorderSchema = z.object({
  top: SheetBorderSideSchema.optional(),
  bottom: SheetBorderSideSchema.optional(),
  left: SheetBorderSideSchema.optional(),
  right: SheetBorderSideSchema.optional(),
  diagonal: SheetBorderSideSchema.optional(),
})

const SheetAlignmentSchema = z.object({
  horizontal: z.enum(['general', 'left', 'center', 'right', 'justify', 'fill', 'centerContinuous', 'distributed']).optional(),
  vertical: z.enum(['top', 'middle', 'center', 'bottom', 'justify', 'distributed']).optional(),
  wrapText: z.boolean().optional(),
  textRotation: z.number().optional(),
  indent: z.number().int().optional(),
})

const SheetXfSchema = z.object({
  numFmtId: z.number().int().optional(),
  fontId: z.number().int().min(0).optional(),
  fillId: z.number().int().min(0).optional(),
  borderId: z.number().int().min(0).optional(),
  applyNumberFormat: z.boolean().optional(),
  applyFont: z.boolean().optional(),
  applyFill: z.boolean().optional(),
  applyBorder: z.boolean().optional(),
  applyAlignment: z.boolean().optional(),
  alignment: SheetAlignmentSchema.optional(),
})

const SheetCellStyleSchema = z.object({
  // xf present = raw cellXfs slot this cell came from, reusable only while the style is untouched;
  // absent = the style was edited and the writer must allocate a fresh/deduped slot.
  xf: z.number().int().min(0).optional(),
  numFmtId: z.number().int().optional(),
  fontId: z.number().int().min(0).optional(),
  fillId: z.number().int().min(0).optional(),
  borderId: z.number().int().min(0).optional(),
  numFmt: z.string().optional(),
  font: SheetFontSchema.optional(),
  fill: SheetFillSchema.optional(),
  border: SheetBorderSchema.optional(),
  alignment: SheetAlignmentSchema.optional(),
})

const SheetStylesSchema = z.object({
  numFmts: z.record(z.coerce.number().int(), z.string()).optional(),
  fonts: z.array(SheetFontSchema).optional(),
  fills: z.array(SheetFillSchema).optional(),
  borders: z.array(SheetBorderSchema).optional(),
  cellXfs: z.array(SheetXfSchema).optional(),
})

const SheetCellSchema = z.object({
  ref: z.string(),
  row: z.number().int().min(0),
  col: z.number().int().min(0),
  value: CellValueSchema,
  formula: z.string().optional(),
  style: SheetCellStyleSchema.optional(),
  // 单元格批注（xl/comments*.xml）。author 可选、text 必填。
  comment: z.object({ author: z.string().optional(), text: z.string() }).optional(),
  // 公式命中注入 DENY 名单：写回时输出为惰性文本。只有 true 才存，false 不存。
  dangerous: z.literal(true).optional(),
  // 数组公式 / 共享公式的原始标注（<f t="array|shared" ref=…>）。漏了写回会退化成普通公式。
  formulaType: z.enum(['array', 'shared']).optional(),
  formulaRef: z.string().optional(),
})

const SheetMergeSchema = z.object({
  r1: z.number().int().min(0),
  c1: z.number().int().min(0),
  r2: z.number().int().min(0),
  c2: z.number().int().min(0),
})

const SheetTabSchema = z.object({
  name: z.string(),
  cells: z.array(SheetCellSchema),
  maxRow: z.number().int().min(0),
  maxCol: z.number().int().min(0),
  colWidths: z.record(z.coerce.number().int().min(0), z.number().positive().max(255)).optional(),
  rowHeights: z.record(z.coerce.number().int().min(0), z.number().positive().max(409)).optional(),
  merges: z.array(SheetMergeSchema).optional(),
  // 冻结窗格：漏了这两个字段会让「保存→重开」后冻结位置消失（且不报错）。
  frozenCols: z.number().int().min(0).optional(),
  frozenRows: z.number().int().min(0).optional(),
  // 工作表可见性：hidden=用户在 Excel 里隐藏的表。漏了它会让导入→导出悄悄把隐藏表变可见。
  hidden: z.boolean().optional(),
  // 两级隐藏的准确形态（xl/workbook.xml <sheet state>）；hidden 保留供旧模型兼容，新导入两者并行写入。
  hiddenState: z.enum(['hidden', 'veryHidden']).optional(),
  // 隐藏行列（0-based 索引，升序）。漏了会让导入→导出悄悄把隐藏行列变可见。
  hiddenRows: z.array(z.number().int().min(0)).optional(),
  hiddenCols: z.array(z.number().int().min(0)).optional(),
  // <sheetProtection sheet="1">；漏了会让导入→导出悄悄把受保护表变可编辑。
  protected: z.boolean().optional(),
})

export const SheetModelSchema = z.object({
  version: z.literal(1),
  sheets: z.array(SheetTabSchema),
  styles: SheetStylesSchema.optional(),
})

// ── DeckModel ─────────────────────────────────────────────────────────────

// (DeckRun/DeckPara/DeckBlockKind/DeckTable/DeckBlock/DeckSlide/DeckModel re-exported from @fatiao/shared above)

// DeckFill/DeckLine 前置声明：DeckRun.fill / DeckBlock.fill / textFill 直接引用它们，
// 必须「先声明后引用」，否则 z.object 初始化时踩 const TDZ。
const DeckFillSchema = z.object({
  kind: z.enum(['solid', 'gradient', 'picture', 'none']),
  color: z.string().optional(),
  scheme: z.string().optional(),
  color2: z.string().optional(),
  angle: z.number().optional(),
  mediaRef: z.string().optional(),
  alpha: z.number().min(0).max(1).optional(),
  alpha2: z.number().min(0).max(1).optional(),
})
const DeckLineSchema = z.object({
  color: z.string().optional(),
  scheme: z.string().optional(),
  width: z.number().optional(),
  dash: z.string().optional(),
  none: z.boolean().optional(),
  alpha: z.number().min(0).max(1).optional(),
})

// ⚠️ 这些 schema 决定「落盘再读回来还剩什么」。zod 默认剥掉未知键，所以漏一个字段 = 一次静默数据丢失
// （曾经的漏项：字体 latin/ea/cs、字距 spc、行距 lnSpcPct、noWrap、textFill、fill/line 的 scheme/alpha——
// 重开文档后导出就会丢掉字距/行距/字体，而且不报错）。officeModel.selfcheck 里有一个
// 「全字段夹具 round-trip」用例钉住这条不变量：给 DeckRun/DeckBlock 加字段时必须同步加到这里。
const DeckRunSchema = z.object({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  color: z.string().optional(),
  colorScheme: z.string().optional(),
  size: z.number().optional(),
  latin: z.string().optional(),
  ea: z.string().optional(),
  cs: z.string().optional(),
  spc: z.number().optional(),
  fill: DeckFillSchema.optional(),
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

const DeckEffectKindSchema = z.enum(['shadow', 'softEdge', 'glow', 'reflection', 'scene3d', 'sp3d', 'extrusion', 'bevel3D', 'effectLst', 'effectDag', 'other'])
const DeckBlockSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  lines: z.array(z.string()),
  color: z.string().optional(),
  size: z.number().optional(),
  latin: z.string().optional(),
  ea: z.string().optional(),
  cs: z.string().optional(),
  spc: z.number().optional(),
  lnSpcPct: z.number().optional(),
  noWrap: z.boolean().optional(),
  textFill: DeckFillSchema.optional(),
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
  hasEffects: z.boolean().optional(),
  unsupportedEffects: z.array(DeckEffectKindSchema).optional(),
})

const DeckSlideSchema = z.object({
  bg: z.string(),
  fg: z.string(),
  blocks: z.array(DeckBlockSchema),
  bgMediaRef: z.string().optional(),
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
