import { z } from 'zod'
import { DeckModelSchema, DocModelSchema, SheetModelSchema } from './officeModel'

// ── Artifact format enum ──

export const ArtifactFormat = z.enum(['document', 'word', 'spreadsheet', 'app', 'image', 'html', 'pdf', 'file', 'office', 'doc', 'sheet', 'deck'])

export type ArtifactFormatType = z.infer<typeof ArtifactFormat>

// ── Content schemas (discriminated by format) ──

export const ArtifactContentSchema = z.discriminatedUnion('format', [
  z.object({
    format: z.literal('document'),
    markdown: z.string().max(524288),
  }),
  z.object({
    format: z.literal('word'),
    /** Stored as markdown; edited WYSIWYG (contenteditable) in the renderer, exported as .docx. */
    markdown: z.string().max(524288),
  }),
  z.object({
    format: z.literal('spreadsheet'),
    columns: z.array(z.string()).max(64),
    rows: z.array(z.array(z.string())).max(2000),
  }),
  z.object({
    format: z.literal('app'),
    payload: z.unknown(),
  }),
  z.object({
    format: z.literal('image'),
    /** File produced under dataRoot (e.g. bash-rendered PNG in session cwd). Jailed on read. */
    path: z.string().max(2048).optional(),
    /** Inline image (data:image/...). Alternative to path. */
    dataUrl: z.string().max(16 * 1024 * 1024).optional(),
    alt: z.string().max(200).optional(),
  }),
  z.object({
    format: z.literal('html'),
    html: z.string().max(1048576),
  }),
  z.object({
    format: z.literal('pdf'),
    /**
     * The PDF's extracted text layer, filled at import time so the agent can read the file.
     * Empty string means "no text layer (a scan) or extraction skipped (over a cap / unreadable /
     * timeout)" — NOT "the import failed": an extraction failure never fails the import.
     */
    markdown: z.string().max(524288),
    pdfFile: z.string().max(2048).optional(),
    text: z.string().max(2097152).optional(),
    pageCount: z.number().int().positive().optional(),
  }),
  z.object({
    format: z.literal('file'),
    /** Session-cwd-relative path; jailed on create/open/save. */
    path: z.string().max(2048),
    name: z.string().max(255).optional(),
    mime: z.string().max(200).optional(),
    size: z.number().int().nonnegative().optional(),
    /** Office preview html inline (<1MB). ponytail: large preview moved to previewRef file. */
    previewHtml: z.string().max(1048576).optional(),
    /** Ref to on-disk preview html (artifacts/<id>.preview.html). Lazy fetch by renderer. */
    previewRef: z.string().max(2048).optional(),
    /** sha1 of spilled previewHtml (pointer-free content identity); participates in dedup hash. */
    previewHash: z.string().length(40).optional(),
    /**
     * Inline stacked-slides thumbnail (`data:image/png;base64,…`) for a slides-project entry
     * (`<proj>/slides/<id>/index.tsx`). Purely presentational: the card renders it instead of the
     * text/code face. Absent whenever the thumbnail could not be rendered (degrade) and on every
     * non-slides file card. Capped well under the image branch's 16MB. Must be declared or
     * `ArtifactDocument.parse` would strip it on the next read.
     */
    thumbDataUrl: z.string().max(4 * 1024 * 1024).optional(),
  }),
  z.object({
    // legacy on-disk JSON until lazy convert; do not emit
    format: z.literal('office'),
    /** dataRoot-relative path. */
    path: z.string().max(2048),
    name: z.string().max(255).optional(),
    mime: z.string().max(200).optional(),
    size: z.number().int().nonnegative().optional(),
    sub: z.enum(['docx', 'xlsx', 'pptx']),
  }),
  z.object({ format: z.literal('doc'), doc: DocModelSchema }),
  // Full workbook content (every worksheet). Since the "keep all sheets" import change this is
  // the target of `.xlsx/.xls` imports (importRouting target 'sheet'), not only a legacy shape.
  z.object({ format: z.literal('sheet'), sheet: SheetModelSchema }),
  z.object({ format: z.literal('deck'), deck: DeckModelSchema }),
])

export type ArtifactContent = z.infer<typeof ArtifactContentSchema>

// ── ArtifactDocument (SoR) ──

export const ArtifactDocument = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().optional(),
  format: ArtifactFormat,
  title: z.string().min(1).max(200),
  status: z.enum(['draft', 'final']),
  createdAt: z.number(),
  updatedAt: z.number(),
  content: ArtifactContentSchema,
  sourceTool: z.string().optional(),
  sourcePath: z.string().max(2048).optional(),
  /**
   * P1-D1: engine-rendered fidelity PREVIEW of the ORIGINAL imported file, dataRoot-relative
   * (e.g. `artifacts/<id>.fidelity.pdf`) — written by the import bypass, never editable, never the
   * SoR (md/csv/html below stays authoritative). It exists because a card records the fact "this came
   * from somebody else's Office file" through `sourcePath`, and the engine road is the only one that
   * reproduces that file's own layout.
   *
   * Must live in the schema: `loadDoc` parses with `ArtifactDocument.parse`, which STRIPS unknown
   * keys — a field the schema does not know about disappears on the next read.
   */
  fidelityPdfRef: z.string().max(2048).optional(),
  /**
   * Preserved ORIGINAL bytes of an imported Office file, dataRoot-relative
   * (e.g. `artifacts/<id>.orig.docx`), written once at import (2026-10-01 decision: keep the original
   * so "import somebody's .docx, then export PDF" really takes the ENGINE — the source file's own
   * layout — instead of falling back to Chromium re-setting our md/csv/html model).
   *
   * Additive + backward compatible: absent on every card imported before this field existed and on
   * every self-produced artifact; `planPdfExport` still keys off `sourcePath`, so a card without it
   * just has no live copy to render and takes the same fail-open road as before. Optional (not
   * defaulted) so `loadDoc` round-trips old JSON unchanged and `artifactUpdate` literals that do not
   * mention it stay valid.
   */
  originalRef: z.string().max(2048).optional(),
  pipelineVersion: z.number().int().min(0).optional(),
})

export type ArtifactDocumentType = z.infer<typeof ArtifactDocument>

// ── ArtifactMeta (index entry — no content, adds sizeHint) ──

export const ArtifactMeta = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  format: ArtifactFormat,
  title: z.string().min(1).max(200),
  status: z.enum(['draft', 'final']),
  updatedAt: z.number(),
  sizeHint: z.number(),
})

export type ArtifactMetaType = z.infer<typeof ArtifactMeta>
