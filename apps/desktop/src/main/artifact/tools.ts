import {
  genArtifactId,
  saveArtifact,
  resolveArtifactPathForSession,
  pdfPath,
  tryUnlinkPreviewFile,
} from './store'
import { ArtifactContentSchema, ArtifactDocument, type ArtifactContent, type ArtifactFormatType, type ArtifactDocumentType, type ArtifactMetaType } from './schema'
import { ingestOfficeHtml, OFFICE_SOURCE_EXTS, persistDeckMedia, preserveOriginalFile, type OfficeExt } from './officeIngest'
import {
  parseCsvSheet,
  CSV_SPREADSHEET_MAX_ROWS,
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
} from './officeHtmlSanitize'
import { UPLOAD_WARN_CSV_ROWS, uploadWarning } from '../session/uploadErrorText'
import { getImportRoute, isOfficeExt } from './importRouting'
import { legacyNeedsEngineMessage, WPS_NEEDS_ENGINE_MESSAGE, withNormalizedOoxml } from './legacyConvert'
import { FatiaoErrorCode } from '@fatiao/shared'
import { createHash } from 'crypto'
import { existsSync, readFileSync, statSync, copyFileSync, mkdirSync, writeFileSync, unlinkSync } from 'fs'
import { extname, basename, dirname, resolve, relative, isAbsolute, sep, join } from 'path'

import { resolveSessionCwd } from '../session/store'
import { artifactStoreDir } from './store'
import { findProjectRoot, PROJECT_CONFIG_FILE, PROJECT_SLIDES_DIR } from '../workspace/protocol'
import { deckCardTitle, isSlidesProjectEntry } from './deckThumb'
import { extractText, pdfImportContent } from './pdf/extractText'
import {
  LEGACY_SUBAGENTS_DIR,
  LEGACY_TRANSCRIPTS_DIR,
  SUBAGENTS_DIR,
  TRANSCRIPTS_DIR,
} from '../session/sessionLayout'
import { appendDiag } from '../agent/agentDiag'

// ── Image content validation ──

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']

function validateImageContent(content: { path?: string; dataUrl?: string }, sessionId: string): void {
  if (content.dataUrl !== undefined) {
    if (!/^data:image\/[a-z0-9.+-]+;base64,/.test(content.dataUrl)) {
      throw new Error('Image dataUrl must be a base64 data:image/ URL')
    }
    return
  }
  if (typeof content.path !== 'string' || !content.path) {
    throw new Error('Image artifact needs a dataUrl or a path')
  }
  const resolved = resolveArtifactPathForSession(content.path, sessionId)
  if (!existsSync(resolved)) {
    throw new Error(`Image file not found: ${content.path}`)
  }
  if (!IMAGE_EXTS.includes(extname(resolved).toLowerCase())) {
    throw new Error(`Unsupported image extension: ${extname(resolved)}`)
  }
}

function isUncOrDevicePath(p: string): boolean {
  if (p.startsWith('\\\\') || p.startsWith('//')) return true
  if (p.includes('\\\\.\\') || p.includes('\\\\?\\')) return true
  return false
}

/** Jail file artifact path to the owning session cwd (never wider); stamp name/size. */
function validateFileContent(
  content: { path: string; name?: string; mime?: string; size?: number },
  sessionId: string,
  /**
   * Caller-known session cwd. Product callers already derived it via
   * `resolveSessionCwd(sessionId, dataRoot)`; passing it keeps the jail identical while letting a
   * caller that resolved it (or a harness with no session index) skip a second index-dependent
   * resolution. Omitted = the historical re-resolve (unchanged).
   */
  sessionCwdOverride?: string,
): { path: string; name?: string; mime?: string; size?: number } {
  const raw = content.path.trim()
  if (!raw) throw new Error('ARTIFACT_VALIDATION: path is required for format file')
  if (raw.includes('\0')) throw new Error('ARTIFACT_VALIDATION: path contains null bytes')
  if (isUncOrDevicePath(raw)) throw new Error('ARTIFACT_VALIDATION: UNC/device paths not allowed')

  const dataRoot = process.env['FATIAO_DATA_ROOT']
  if (!dataRoot) throw new Error('ARTIFACT_VALIDATION: data root not initialized')
  const sessionCwd = sessionCwdOverride ?? resolveSessionCwd(sessionId, dataRoot)
  const abs = resolve(sessionCwd, raw)
  if (abs !== sessionCwd && !abs.startsWith(sessionCwd + sep)) {
    throw new Error('ARTIFACT_VALIDATION: path escapes session directory')
  }
  // Store dataRoot-relative when under dataRoot (legacy normal sessions);
  // project sessions live outside dataRoot, so store the session-cwd-relative
  // path. Both forms re-resolve through resolveArtifactPathForSession, which
  // keeps the file inside the session cwd either way.
  const relToRoot = relative(dataRoot, abs)
  const underDataRoot = Boolean(relToRoot) && !relToRoot.startsWith('..') && !isAbsolute(relToRoot)
  const stored = (underDataRoot ? relToRoot : relative(sessionCwd, abs)).replace(/\\/g, '/')
  if (!stored || stored.startsWith('..') || isAbsolute(stored)) {
    throw new Error('ARTIFACT_VALIDATION: path escapes session directory')
  }
  if (!existsSync(abs)) {
    throw new Error(`ARTIFACT_VALIDATION: File not found: ${content.path}`)
  }
  const st = statSync(abs)
  if (!st.isFile()) throw new Error('ARTIFACT_VALIDATION: path is not a file')
  return {
    path: stored,
    name: content.name ?? basename(abs),
    ...(typeof content.mime === 'string' ? { mime: content.mime } : {}),
    size: content.size ?? st.size,
  }
}

// ── Session-cwd file auto-card ──

const AUTO_CARD_SKIP_NAMES = new Set([
  // current + legacy session-artifact dir names (legacy so a pre-rename session
  // folder is skipped just the same)
  TRANSCRIPTS_DIR,
  SUBAGENTS_DIR,
  LEGACY_TRANSCRIPTS_DIR,
  LEGACY_SUBAGENTS_DIR,
  'node_modules',
  '.git',
])

/** Basename skip only — any ext (incl. none) can card. */
export function shouldAutoCard(name: string): boolean {
  if (!name || name.startsWith('.') || name.startsWith('~$')) return false
  if (AUTO_CARD_SKIP_NAMES.has(name)) return false
  return true
}

const IGNORED_DIR_SEGMENTS = new Set([
  TRANSCRIPTS_DIR,
  SUBAGENTS_DIR,
  LEGACY_TRANSCRIPTS_DIR,
  LEGACY_SUBAGENTS_DIR,
  'node_modules',
  '.git',
])
export const FILE_IMPORT_MAX = 24 * 1024 * 1024
const MD_MAX = 524288
const HTML_MAX = 1048576

/**
 * The ONE judgment for "content went past its artifact format cap", plus the one user-facing reason.
 *
 * Two roads reached this situation with two different texts (the converter's own length check and the
 * schema backstop after the build), and a third (`.md`/`.html`/`.txt` sources) skipped the judgment
 * entirely — so two files of the same size degraded differently or silently (QA14 M25). Callers never
 * re-word the reason: same cap, same sentence, whatever produced the content.
 */
function overCapOf(content: unknown): number | null {
  const c = content as Record<string, unknown> | null | undefined
  if (!c) return null
  if (typeof c['markdown'] === 'string' && c['markdown'].length > MD_MAX) return MD_MAX
  if (typeof c['html'] === 'string' && c['html'].length > HTML_MAX) return HTML_MAX
  return null
}

function overCapWarning(cap: number): string {
  return `[${FatiaoErrorCode.ARTIFACT_OUTPUT_TOO_LARGE}] 转换结果超过上限 ${cap} 字符，已降级为文件卡（原件已保留）`
}

/**
 * #158: the ONE reason for "this CSV is too tall for a spreadsheet card". Names ROWS (header
 * included) and the row cap — never a character count, because a 54 KB / 2000-data-row CSV has
 * nothing to do with the 524288-`字符` document ceiling it used to be blamed for.
 *
 * Emitted in the same `[CODE] message` shape every other artifact degradation uses on this
 * channel (`onWarnings` is `string[]` in the upload path), so the code is machine-readable and
 * the sentence comes from the ONE zh copy in `uploadWarning()` — the copy the renderer's
 * `chat.warn.E_UPLOAD_WARN_CSV_ROWS` key mirrors.
 */
export function csvRowCapWarning(
  name: string,
  rows: number,
  limit: number = CSV_SPREADSHEET_MAX_ROWS,
): string {
  return `[${UPLOAD_WARN_CSV_ROWS}] ${uploadWarning(UPLOAD_WARN_CSV_ROWS, { name, rows, limit }).message}`
}
const AUTO_CARD_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const PREVIEW_INLINE_LIMIT = 512 * 1024

// `${sessionId}|${relFromCwd}` → { id, hash }，路径 + 内容指纹去重：内容相同复用旧卡，内容变则新建卡保留历史。
// ponytail: 进程内去重；跨重启同路径再写看指纹。新卡不删旧卡资源；复用时才清理孤儿 preview。需持久时把 sourcePath 索引落盘。
const importIndex = new Map<string, { id: string; hash: string }>()

/** Dedupe key for one import — the ONE place the read site and `forgetImportIndex` agree on it. */
function importKeyOf(opts: { absPath: string; sessionCwd: string; sessionId: string }): string {
  const relKey = relative(resolve(opts.sessionCwd), resolve(opts.absPath)).replace(/\\/g, '/')
  return `${opts.sessionId}|${relKey}`
}

/**
 * Drop the dedupe entry for one import. A caller that UNDID the import (an upload batch rolling
 * back) must call this or the retry finds `existing` and reuses the id of a card it just deleted.
 */
export function forgetImportIndex(opts: { absPath: string; sessionCwd: string; sessionId: string }): void {
  importIndex.delete(importKeyOf(opts))
}

/** Read-only probe for `forgetImportIndex` (selfcheck observability, no product caller). */
export function importIndexEntry(
  opts: { absPath: string; sessionCwd: string; sessionId: string },
): { id: string; hash: string } | undefined {
  return importIndex.get(importKeyOf(opts))
}

// `${sessionId}|${sourceRelPath}` → generated slide id. Re-importing the SAME source regenerates
// its own page instead of spawning a `-2` sibling — the content-dedup invariant in
// `importSessionCwdFile` compares the built card (which embeds the generated path), so an unstable
// path would silently defeat it. A DIFFERENT source with the same basename still misses this map
// and falls to `uniqueSlideId`'s `-2/-3` suffix (never overwriting another slide).
const workspaceSlideIds = new Map<string, string>()

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map((e) => stableStringify(e)).join(',') + ']'
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(o[k])).join(',') + '}'
}

function titleFromAbs(absPath: string): string {
  // Keep the full basename (including extension) so imported file titles carry
  // their original extension. Exception: a slides-project entry (`<proj>/slides/<id>/index.tsx`
  // whose project root holds open-slide.config.ts + slides/) is titled by PROJECT NAME so the
  // chat card reads `wangba-deck`, not `index.tsx`. Empty/dotfile/lock guards are enforced
  // separately in importSessionCwdFile before this is reached.
  return deckCardTitle(absPath, existsSync, dirExists)
}

function relToDataRoot(absPath: string): string | null {
  const dataRoot = process.env['FATIAO_DATA_ROOT']
  if (!dataRoot) return null
  const rel = relative(dataRoot, absPath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

/**
 * Path to store in an image artifact's `content.path`: dataRoot-relative when
 * the file lives under dataRoot (legacy normal sessions), else the session-cwd-
 * relative path (project-bound sessions live outside dataRoot).
 */
function storedArtifactPath(absPath: string, relFromCwd: string): string {
  return relToDataRoot(absPath) ?? relFromCwd.replace(/\\/g, '/')
}

function pathHasIgnoredSegment(relFromCwd: string): boolean {
  return relFromCwd.split(/[\\/]/).some((seg) => !seg || IGNORED_DIR_SEGMENTS.has(seg) || seg.startsWith('.'))
}

function fileFallback(
  relFromCwd: string,
  sessionId: string,
  sessionCwd?: string,
): { content: ArtifactContent; format: 'file' } | null {
  let stamped
  try {
    stamped = validateFileContent({ path: relFromCwd }, sessionId, sessionCwd)
  } catch {
    return null
  }
  if (!stamped.size || stamped.size > FILE_IMPORT_MAX) return null
  return { content: { format: 'file', ...stamped }, format: 'file' }
}

/**
 * Degrade an over-cap source to the file card the converters fall back to, carrying the ONE reason
 * (`overCapWarning`). Used by every non-conversion road (.md/.html/.txt) so they behave exactly like
 * an over-cap .docx conversion instead of returning null (invisible import) or a card with no reason.
 */
function overCapFileCard(
  relFromCwd: string,
  sessionId: string,
  artifactId: string,
  signal: AbortSignal | undefined,
  sessionCwd: string,
  cap: number,
  onWarnings?: (warnings: string[]) => void,
): { content: ArtifactContent; format: 'file'; warnings: string[] } | null {
  const warnings = [overCapWarning(cap)]
  const card = stampedFileCardOrNull(relFromCwd, sessionId, artifactId, null, signal, sessionCwd)
  if (!card) {
    // No card is possible (source over the file cap / unjailable) — the reason still has to travel.
    onWarnings?.(warnings)
    return null
  }
  return { ...card, warnings }
}

/**
 * Stamp the session-cwd source as a file card payload, or null when it cannot be jailed / is too big.
 * Shared by the Office fallback roads so every one of them reports the same "why no conversion".
 */
function stampedFileCardOrNull(
  relFromCwd: string,
  sessionId: string,
  artifactId: string,
  html: string | null,
  signal?: AbortSignal,
  sessionCwd?: string,
): { content: ArtifactContent; format: 'file' } | null {
  let stamped
  try {
    stamped = validateFileContent({ path: relFromCwd }, sessionId, sessionCwd)
  } catch {
    return null
  }
  if (!stamped.size || stamped.size > FILE_IMPORT_MAX) return null
  signal?.throwIfAborted?.()
  return buildFileCardWithPreview(stamped, artifactId, html)
}

function buildFileCardWithPreview(
  stamped: { path: string; name?: string; mime?: string; size?: number },
  artifactId: string,
  html: string | null,
): { content: ArtifactContent; format: 'file' } {
  const base: Record<string, unknown> = { format: 'file', ...stamped }
  if (html && html.length > 0) {
    if (html.length <= PREVIEW_INLINE_LIMIT) {
      base['previewHtml'] = html
    } else {
      // ponytail: large preview spilled to artifacts/<id>.preview.html to avoid json bloat; inline path kept for <512KB. Upgrade to chunked streaming if previews exceed 1MB regularly.
      // previewHash is pointer-free identity so hash stays stable across probeId→realId rebind
      // while still distinguishing different spilled contents.
      base['previewHash'] = createHash('sha1').update(html).digest('hex')
      try {
        const dr = process.env['FATIAO_DATA_ROOT']
        if (dr) {
          const fp = join(artifactStoreDir(), `${artifactId}.preview.html`)
          mkdirSync(dirname(fp), { recursive: true })
          writeFileSync(fp, html, 'utf8')
          base['previewRef'] = `library/${artifactId}.preview.html`
        } else {
          base['previewHtml'] = html.slice(0, PREVIEW_INLINE_LIMIT)
        }
      } catch {
        delete base['previewHash']
        if (html.length <= 1048576) base['previewHtml'] = html
      }
    }
  }
  return { content: base as ArtifactContent, format: 'file' }
}

// ── open-slide workspace project (pptx import → editable slides) ────────────
// Minimal project skeleton so `npm install` (run by the toolchain skill / the user) yields a
// runnable `open-slide dev`. No port is pinned (RULING R4.3: the CLI owns the port).
const MINIMAL_OPEN_SLIDE_CONFIG = `import type { OpenSlideConfig } from '@open-slide/core';

const openSlideConfig: OpenSlideConfig = {};

export default openSlideConfig;
`

function minimalOpenSlidePackageJson(name: string): string {
  return JSON.stringify(
    {
      name,
      private: true,
      type: 'module',
      scripts: {
        dev: 'open-slide dev',
        build: 'open-slide build',
        preview: 'open-slide preview',
        'sync:skills': 'open-slide sync:skills',
      },
      dependencies: {
        '@open-slide/core': '^2.0.0',
        react: '^19.2.8',
        'react-dom': '^19.2.8',
      },
    },
    null,
    2,
  ) + '\n'
}

function safeProjectName(dir: string): string {
  const base = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return base || 'slides'
}

function dirExists(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve the open-slide project root for an artifact, creating a minimal project when none exists.
 *
 * #192: slides projects leave the session. The project root is now
 * `library/slides/<projectId>` (one per artifact chain), NOT the session cwd —
 * the Library lists the deck and the workspace opens it without a session.
 * `dataRoot` is required (the library root lives under it); `sessionCwd` is
 * kept as the legacy hint: a project that ALREADY exists under the session cwd
 * (pre-#192 imports) keeps being used so existing cards stay openable — the
 * boot migration moves those trees afterwards and rewrites the card paths.
 */
export function ensureSlidesProject(
  dataRoot: string,
  artifactId: string,
  sessionCwd?: string,
  /**
   * Stable per-SOURCE key (`<sessionId>|<cwd-relative path>`). When given, the library project
   * dir is named from it — NOT from `artifactId`, which is a fresh `probeId` on the first build
   * and the real id afterwards; keying on it would move the project between two imports, change
   * `content.path`, and defeat the content-hash dedupe (one file → two cards).
   */
  stableKey?: string,
): string {
  const slidesRoot = join(dataRoot, 'library', 'slides')
  mkdirSync(slidesRoot, { recursive: true })
  // Existing in-cwd project (pre-#192 layout): keep using it (idempotent).
  if (sessionCwd) {
    const found = findProjectRoot(sessionCwd, (p) => existsSync(p), { isDir: dirExists })
    if (found && (found === sessionCwd || found.startsWith(sessionCwd + sep))) return found
  }
  const nameSource = stableKey ? stableKey.slice(stableKey.lastIndexOf('|') + 1) : artifactId || 'slides'
  // A stable per-source key gets a path-hash suffix: readable project dir, but two sources
  // with the same basename can never fight over it (and a re-import always lands in the SAME
  // dir — `content.path` must not drift or the dedupe misses and mints a second card).
  const base = safeProjectName(nameSource || 'slides')
  const projectId = stableKey ? `${base}-${createHash('sha1').update(stableKey).digest('hex').slice(0, 8)}` : base
  const existingRoot = join(slidesRoot, projectId)
  const projectRoot =
    existsSync(join(existingRoot, PROJECT_CONFIG_FILE)) ? existingRoot : join(slidesRoot, uniqueSlideIdIn(slidesRoot, projectId))
  mkdirSync(projectRoot, { recursive: true })
  const cfg = join(projectRoot, PROJECT_CONFIG_FILE)
  if (!existsSync(cfg)) writeFileSync(cfg, MINIMAL_OPEN_SLIDE_CONFIG, 'utf8')
  const pkg = join(projectRoot, 'package.json')
  if (!existsSync(pkg)) writeFileSync(pkg, minimalOpenSlidePackageJson(safeProjectName(projectRoot)), 'utf8')
  mkdirSync(join(projectRoot, PROJECT_SLIDES_DIR), { recursive: true })
  return projectRoot
}

/** A project dir name that cannot clobber an existing `slides/<name>/` (appends -2, -3, …). */
function uniqueSlideIdIn(slidesRoot: string, base: string): string {
  if (!existsSync(join(slidesRoot, base))) return base
  for (let n = 2; n <= 1000; n++) {
    const candidate = `${base}-${n}`
    if (!existsSync(join(slidesRoot, candidate))) return candidate
  }
  return `${base}-${Date.now()}`
}

/** A slide id that cannot clobber an existing `slides/<id>/` (appends -2, -3, …). */
export function uniqueSlideId(projectRoot: string, base: string): string {
  const slidesDir = join(projectRoot, PROJECT_SLIDES_DIR)
  if (!existsSync(join(slidesDir, base))) return base
  for (let n = 2; n <= 1000; n++) {
    const candidate = `${base}-${n}`
    if (!existsSync(join(slidesDir, candidate))) return candidate
  }
  return `${base}-${Date.now()}`
}

/**
 * Slides-project entry → file card, shipped immediately (no 20s thumb wait).
 *
 * Returns null when the file cannot be jailed / is too big, so the caller falls back to the
 * ordinary `fileFallback` path (byte-identical to before this feature). Thumbnail is filled in
 * AFTER save via {@link scheduleSlidesThumbFill} — import stays snappy; a missing thumb is a
 * skeleton, never source-as-code (B1).
 */
async function buildSlidesEntryCard(
  abs: string,
  projectRoot: string,
  relFromCwd: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ content: ArtifactContent; format: 'file'; _slidesThumb?: { abs: string; projectRoot: string } } | null> {
  let stamped
  try {
    stamped = validateFileContent({ path: relFromCwd }, sessionId)
  } catch {
    return null
  }
  if (!stamped.size || stamped.size > FILE_IMPORT_MAX) return null
  if (signal?.aborted) return null
  return {
    content: { format: 'file', ...stamped },
    format: 'file',
    _slidesThumb: { abs, projectRoot },
  }
}

/**
 * First-slide HTML for a pptx → workspace card's face (`renderSlide` of the parsed deck).
 *
 * Best-effort by contract: a parse miss / oversized page returns null and the card simply ships
 * without a preview (skeleton until the stacked PNG lands). Never throws, never fails the import.
 */
async function deckCardPreviewHtml(absPptx: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const [{ parseDeck }, { renderSlide }] = await Promise.all([import('./parseDeck'), import('./renderDeck')])
    const model = await parseDeck(absPptx, signal)
    const first = model?.slides?.[0]
    if (!first) return null
    const html = renderSlide(first, 0)
    return html && html.length <= PREVIEW_INLINE_LIMIT ? html : null
  } catch {
    return null
  }
}

/** User-facing degradation text: drop the machine's absolute session path from a thrown message. */
function reasonWithoutCwd(message: string, cwd: string): string {
  return message.split(cwd + sep).join('').split(cwd + '/').join('')
}

/** After the card is saved, render the stacked PNG and patch `content.thumbDataUrl`. Never throws. */
function scheduleSlidesThumbFill(opts: {
  artifactId: string
  sessionId: string
  projectRoot: string
  entryAbs: string
  signal?: AbortSignal
}): void {
  // Node selfchecks have no BrowserWindow / workspace tab — skip the 20s fill so import
  // assertions stay snappy and no vite child is spawned. Product path is Electron.
  if (!process.versions.electron) return
  if (process.env.FATIAO_DECK_THUMB_DEBUG === '1') {
    console.warn(`[deckThumb:diag] fill scheduled artifact=${opts.artifactId} root=${opts.projectRoot}`)
  }
  void (async () => {
    try {
      if (opts.signal?.aborted) return
      const { renderSlidesProjectThumbnail } = await import('./deckThumbRender')
      const thumbDataUrl = await renderSlidesProjectThumbnail({
        sessionId: opts.sessionId,
        projectRoot: opts.projectRoot,
        entryAbs: opts.entryAbs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
      if (process.env.FATIAO_DECK_THUMB_DEBUG === '1') {
        console.warn(
          `[deckThumb:diag] fill done artifact=${opts.artifactId} thumb=${thumbDataUrl ? `${thumbDataUrl.length}b` : 'null'}`,
        )
      }
      if (!thumbDataUrl) return
      const { loadArtifact } = await import('./store')
      const doc = await loadArtifact(opts.artifactId)
      if (!doc || doc.content.format !== 'file') return
      const next = {
        ...doc,
        content: { ...doc.content, thumbDataUrl },
        updatedAt: Date.now(),
      }
      const parsed = ArtifactDocument.safeParse(next)
      if (!parsed.success) {
        if (process.env.FATIAO_DECK_THUMB_DEBUG === '1') {
          console.warn(
            `[deckThumb:diag] persist rejected: ${JSON.stringify(parsed.error.issues?.[0])}`,
          )
        }
        return
      }
      await saveArtifact(parsed.data)
      notifyArtifactCard(opts.artifactId, opts.sessionId, 1)
    } catch (e) {
      console.warn(
        `[importSessionCwdFile] slides thumbnail fill skipped: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  })()
}

/** Build artifact content for an imported session-cwd file. Null = skip. */
async function buildImportedContent(
  abs: string,
  ext: string,
  relFromCwd: string,
  sessionId: string,
  sessionCwd: string,
  artifactId: string,
  signal?: AbortSignal,
  preferFile?: boolean,
  /** Called when the build produced reasons but NO card (e.g. source over FILE_IMPORT_MAX). */
  onWarnings?: (warnings: string[]) => void,
): Promise<{ content: ArtifactContent; format: ArtifactFormatType; warnings?: string[]; _slidesThumb?: { abs: string; projectRoot: string } } | null> {
  // Slides project entry: keep the file card (so clicking still routes to the workbench).
  // Thumbnail is filled AFTER save (B3) so import stays snappy; missing thumb = skeleton, never code.
  if (ext === '.tsx') {
    const projectRoot = isSlidesProjectEntry(abs, existsSync, dirExists)
    if (projectRoot) {
      const entry = await buildSlidesEntryCard(abs, projectRoot, relFromCwd, sessionId, signal)
      if (entry) return entry
    }
  }
  if (ext === '.md' || ext === '.mdx') {
    let markdown: string
    try {
      markdown = readFileSync(abs, 'utf8')
    } catch {
      return null
    }
    if (markdown.length === 0) return null
    // Same road as an over-cap .docx conversion: a file card plus the one reason, never a silent
    // `null` (the upload succeeded, so the user must still see a card) and never an over-cap document.
    if (markdown.length > MD_MAX) return overCapFileCard(relFromCwd, sessionId, artifactId, signal, sessionCwd, MD_MAX, onWarnings)
    return { content: { format: 'document', markdown }, format: 'document' }
  }
  if (ext === '.html' || ext === '.htm') {
    let html: string
    try {
      html = readFileSync(abs, 'utf8')
    } catch {
      return null
    }
    if (html.length === 0) return null
    if (html.length > HTML_MAX) return overCapFileCard(relFromCwd, sessionId, artifactId, signal, sessionCwd, HTML_MAX, onWarnings)
    return { content: { format: 'html', html }, format: 'html' }
  }
  if (ext === '.pdf') {
    const pdfAbs = pdfPath(artifactId)
    try {
      mkdirSync(dirname(pdfAbs), { recursive: true })
      copyFileSync(abs, pdfAbs)
    } catch {
      return null
    }
    // Text layer at import time so the agent can read the PDF (QA-149). `extractText` is
    // fail-open by contract: empty text (scan / over cap / unreadable / timeout) never fails the
    // import — only the bytes copy above can skip the card.
    const extracted = await extractText(abs, signal)
    return {
      content: pdfImportContent(extracted.text, extracted.pageCount, artifactId),
      format: 'pdf',
    }
  }
  if (AUTO_CARD_IMAGE_EXT.has(ext)) {
    const stored = storedArtifactPath(abs, relFromCwd)
    try {
      validateImageContent({ path: stored }, sessionId)
    } catch {
      return null
    }
    return { content: { format: 'image', path: stored }, format: 'image' }
  }
  if (ext === '.txt' || ext === '.json' || ext === '.js') {
    let text: string
    try {
      text = readFileSync(abs, 'utf8')
    } catch {
      return fileFallback(relFromCwd, sessionId, sessionCwd)
    }
    if (text.length === 0) return fileFallback(relFromCwd, sessionId, sessionCwd)
    if (text.length > MD_MAX) return overCapFileCard(relFromCwd, sessionId, artifactId, signal, sessionCwd, MD_MAX, onWarnings)
    return { content: { format: 'document', markdown: text }, format: 'document' }
  }
  if (ext === '.csv') {
    const parsed = await parseCsvSheet(abs)
    if (!parsed.ok) {
      // #158: a CSV over the row cap (2000 TOTAL rows, header included) keeps the original as a
      // `file` card, but it must say WHY it is not a spreadsheet card. The generic char-cap reason
      // (`… 超过上限 524288 字符`) described a 54 KB file as a 512K-character document, so the row
      // path gets its own coded reason that names ROWS. 'cols'/'unreadable' keep the old silent
      // fail-open (a really wide/garbled CSV is not the defect this fixes).
      if (parsed.reason === 'rows') {
        const warnings = [csvRowCapWarning(basename(abs), parsed.rows, CSV_SPREADSHEET_MAX_ROWS)]
        const card = fileFallback(relFromCwd, sessionId, sessionCwd)
        if (!card) {
          // No card is possible (source over FILE_IMPORT_MAX / unjailable) — the reason still has
          // to travel, exactly like `overCapFileCard` does.
          onWarnings?.(warnings)
          return null
        }
        return { ...card, warnings }
      }
      return fileFallback(relFromCwd, sessionId, sessionCwd)
    }
    // Defensive: parseCsvSheet already rejects over-cap dims against the same schema ceilings.
    if (parsed.colCount > SHEET_MAX_COLS || parsed.rowCount > SHEET_MAX_ROWS) {
      return fileFallback(relFromCwd, sessionId, sessionCwd)
    }
    return {
      content: { format: 'spreadsheet', columns: parsed.sheet.columns, rows: parsed.sheet.rows },
      format: 'spreadsheet',
    }
  }
  // Office → native SoR via importRouting: .docx/.doc→md, .xlsx/.xls→sheet (all worksheets),
  // .pptx/.ppt→an editable open-slide project page.
  {
    const route = getImportRoute(ext, true)
    // P1-D2 ①: Office-family formats the bundled engine cannot read (`.wps`). Say so WITH a code —
    // never a silent bare file card, and never a throw that would take the rest of the import down.
    if (route.unsupportedOffice) {
      const card = stampedFileCardOrNull(relFromCwd, sessionId, artifactId, null, signal, sessionCwd)
      if (!card) return null
      return { ...card, warnings: [`[${FatiaoErrorCode.OFFICE_UNSUPPORTED}] ${WPS_NEEDS_ENGINE_MESSAGE}`] }
    }
    if (route.office) {
      // try native conversion; on failure fall through to file preview
      let converted: { content: ArtifactContent; format: ArtifactFormatType } | null = null
      // Degradations reported by the converter travel with the built content (never dropped silently).
      let warnings: string[] = []
      /**
       * The existing per-target parsers, UNCHANGED except for which file they are handed. They only
       * ever open an OOXML package — for a legacy source that is the engine's normalized product, for
       * a native one the file itself. (Why the OOXML detour instead of the engine's own txt/csv:
       * `legacyConvert.ts` header.)
       */
      const parseOoxml = async (
        sourceAbs: string,
      ): Promise<{ art: { content: ArtifactContent; format: ArtifactFormatType } | null; warnings: string[] }> => {
        let art: { content: ArtifactContent; format: ArtifactFormatType } | null = null
        let warns: string[] = []
        if (route.target === 'markdown') {
          const { convertDocxToMarkdown } = await import('./convertToMd')
          const r = await convertDocxToMarkdown(sourceAbs)
          if (r.ok && r.content) {
            // F-IMPORT-4: a converted markdown over schema.ts's document cap would be saved and then
            // quarantined on the FIRST read (`.corrupt.<ts>` + a dead card). Keep the original as a
            // FILE card and carry a readable reason instead — never emit the oversized document.
            if (r.content.length > MD_MAX) {
              warns = [overCapWarning(MD_MAX)]
            } else {
              art = { content: { format: 'document', markdown: r.content }, format: 'document' }
            }
          }
        } else if (route.target === 'sheet') {
          // Keep EVERY worksheet: the artifact carries the full SheetModel (name/cells/maxRow/maxCol per tab).
          const { convertXlsxToSheets } = await import('./convertSpreadsheet')
          const r = await convertXlsxToSheets(sourceAbs, signal)
          if (r.ok && r.model) {
            art = { content: { format: 'sheet', sheet: r.model }, format: 'sheet' }
            warns = r.warnings
          }
        } else if (route.target === 'csv') {
          // Kept for backward compat: CSV-text callers (first worksheet only).
          const { convertXlsxToCsv } = await import('./convertSpreadsheet')
          const r = await convertXlsxToCsv(sourceAbs)
          if (r.ok) {
            // csv → spreadsheet model via parseCsvSheet on temp? reuse convert result content directly by parsing csv string
            const { parseCsvSheet: pcs } = await import('./officeHtmlSanitize')
            // write temp csv parse via inline parseCsv from exportFormats? use parseCsvSheet on a temp file trick: materialize csv string via rows
            // Simpler: parse r.content via exportFormats parseCsv
            const { parseCsv } = await import('./exportFormats')
            const grid = parseCsv(r.content)
            if (grid.length > 0) {
              const cols = grid[0] ?? []
              const rows = grid.slice(1)
              art = { content: { format: 'spreadsheet', columns: cols, rows }, format: 'spreadsheet' }
              if (grid.length === 1 && cols.length === 0) art = null
            } else if (r.content === '') {
              art = { content: { format: 'spreadsheet', columns: [], rows: [] }, format: 'spreadsheet' }
            }
            if (art) warns = r.warnings
          }
        } else if (route.target === 'workspace') {
          // `.ppt` reaches here already normalized to `.pptx` by the legacy wrapper around this
          // call (`route.legacyTo` + `withNormalizedOoxml`); `sourceAbs` is the OOXML package.
          try {
            const { convertPptxToWorkspace, isSafeSlideId, slideIdFromFilename } = await import(
              '../workspace/pptxToDeck'
            )
            // #192: slides projects live under `library/slides/<projectId>`, keyed by the
            // artifact — no session folder, no session jail. The card's stored path is
            // library-relative (`files/`-style form is not used here; it is the
            // dataRoot-relative `library/slides/...` form the resolver accepts).
            const dataRootForSlides = process.env['FATIAO_DATA_ROOT'] ?? ''
            const wsKey = `${sessionId}|${relFromCwd.replace(/\\/g, '/')}`
            const root = ensureSlidesProject(dataRootForSlides, artifactId, sessionCwd, wsKey)
            let base = slideIdFromFilename(sourceAbs).slice(0, 60).replace(/-+$/g, '')
            if (!isSafeSlideId(base)) base = 'slide'
            const prior = workspaceSlideIds.get(wsKey)
            const slideId = prior && isSafeSlideId(prior) ? prior : uniqueSlideId(root, base)
            const res = await convertPptxToWorkspace(sourceAbs, root, { slideId, signal })
            // #192: the project lives under `library/slides/…`, so the stored payload
            // path is dataRoot-relative (`library/slides/<proj>/slides/<id>/index.tsx`)
            // whenever the project is under the data root; a legacy in-cwd project
            // keeps the old cwd-relative form.
            const entryAbs = join(root, PROJECT_SLIDES_DIR, slideId, 'index.tsx')
            const relFromRoot = relative(dataRootForSlides || sessionCwd, entryAbs)
            const relIndex =
              dataRootForSlides && relFromRoot && !relFromRoot.startsWith('..') && !isAbsolute(relFromRoot)
                ? relFromRoot
                : relative(sessionCwd, entryAbs)
            if (!relIndex || relIndex.startsWith('..') || isAbsolute(relIndex)) {
              throw new Error('workspace import escaped the session cwd')
            }
            // Library-owned projects carry no session-cwd jail context; stamp directly against the
            // library root (the card path is `library/slides/…`, which the session jail rejects).
            const card =
              dataRootForSlides && relFromRoot && !relFromRoot.startsWith('..') && !isAbsolute(relFromRoot)
                ? stampedFileCardOrNull(relIndex, sessionId, artifactId, null, signal, dataRootForSlides)
                : stampedFileCardOrNull(relIndex, sessionId, artifactId, null, signal, sessionCwd)
            if (!card) throw new Error('workspace import produced no readable card')
            workspaceSlideIds.set(wsKey, slideId)
            // A `.pptx` import IS a slides artifact, so the card is a DECK card: the workspace
            // entry stays the payload (`content.path` is what the workspace route and the card
            // face key on), the name is the source file rather than `index.tsx`, and the first
            // slide rides along as the card's preview html.
            const previewHtml = await deckCardPreviewHtml(sourceAbs, signal)
            const deckContent = {
              ...(card.content as Record<string, unknown>),
              name: basename(relFromCwd),
              ...(previewHtml ? { previewHtml } : {}),
            } as ArtifactContent
            art = { content: deckContent, format: 'deck' }
            warns = res.warnings
          } catch (e) {
            if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e
            // The reason travels on the warning channel even when the degraded fallback card
            // cannot be built either (>24MB source): a failed conversion must never look like
            // "nothing happened".
            const reason = reasonWithoutCwd(e instanceof Error ? e.message : String(e), sessionCwd)
            warns = [`[E_WORKSPACE_PPTX_IMPORT] ${reason}`]
            // fail-closed: never a silent null (the file must not vanish). Degrade to a file card
            // of the ORIGINAL.
            const fallback = stampedFileCardOrNull(relFromCwd, sessionId, artifactId, null, signal, sessionCwd)
            if (fallback) art = { content: fallback.content, format: fallback.format }
          }
        }
        return { art, warnings: warns }
      }
      const previewOf = async (sourceAbs: string, sourceExt: string): Promise<string | null> => {
        try {
          return await ingestOfficeHtml({ abs: sourceAbs, ext: sourceExt as OfficeExt, signal })
        } catch (e) {
          if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e
          return null
        }
      }

      let preview: string | null = null
      let engineFailure: { code: string; message: string } | null = null
      if (route.legacyTo) {
        // P1-D2 ② THE FIXED CHAIN: `.doc →引擎→ .docx →既有 convertToMd → markdown` (same for
        // .xls→.xlsx→SheetModel, .ppt→.pptx→HTML). The engine is a format NORMALIZER here; its product
        // goes straight back into the pre-existing parser. It is never handed to the model and the
        // engine's `→txt`/`→csv` is never used. Normalization + parse happen inside ONE private temp
        // dir (see `withNormalizedOoxml`), so the file-card fallback can be previewed from the same
        // normalized bytes before the dir is torn down.
        try {
          const res = await withNormalizedOoxml({ abs, ext, signal }, async (ooxmlAbs) => {
            const parsed = await parseOoxml(ooxmlAbs)
            if (parsed.art) {
              return { art: parsed.art, preview: null as string | null, warnings: parsed.warnings }
            }
            return { art: null, preview: await previewOf(ooxmlAbs, route.legacyTo as string), warnings: parsed.warnings }
          })
          if (res.ok) {
            warnings = res.value.warnings
            if (res.value.art) {
              converted = res.value.art
            } else {
              preview = res.value.preview
            }
          } else {
            engineFailure = { code: res.code, message: legacyNeedsEngineMessage(ext, res.code, res.message) }
          }
        } catch (e) {
          if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e
          engineFailure = { code: FatiaoErrorCode.OFFICE_ENGINE, message: legacyNeedsEngineMessage(ext, FatiaoErrorCode.OFFICE_ENGINE, e instanceof Error ? e.message : String(e)) }
        }
      } else {
        try {
          const parsed = await parseOoxml(abs)
          warnings = parsed.warnings
          if (parsed.art) {
            converted = parsed.art
          } else {
            preview = await previewOf(abs, ext)
          }
        } catch (e) {
          if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e
        }
      }
      if (converted) return { content: converted.content, format: converted.format, ...(warnings.length ? { warnings } : {}) }
      // conversion failed → file card (with preview when one could be built). An engine-backed source
      // that never got normalized says WHY, with the code — an unexplained file card is the silent
      // degradation this whole item exists to remove.
      // F-IMPORT-5: parse failed AND no preview could be built → say so with a code. An unexplained
      // file card is indistinguishable from a user's genuinely unreadable file. The legacy
      // engine-failure road below keeps its own, more specific code.
      const card = stampedFileCardOrNull(relFromCwd, sessionId, artifactId, preview, signal, sessionCwd)
      if (!card) {
        // No card is possible (source over FILE_IMPORT_MAX / unjailable): hand the reasons to the
        // caller's warning channel — an import that produces NOTHING must still say why.
        if (warnings.length) onWarnings?.(warnings)
        return null
      }
      if (!engineFailure && preview === null) {
        warnings = [...warnings, `[${FatiaoErrorCode.OFFICE_UNSUPPORTED}] 无法解析该 Office 文件，已按原文件保留`]
      }
      if (engineFailure) return { ...card, warnings: [`[${engineFailure.code}] ${engineFailure.message}`] }
      return warnings.length ? { ...card, warnings } : card
    }
  }
  if (preferFile) {
    // Non-office preferFile: file card (preview only for office types above)
    return fileFallback(relFromCwd, sessionId, sessionCwd)
  }
  return fileFallback(relFromCwd, sessionId, sessionCwd)
}

/**
 * Fire the `artifact:changed` push for a saved card. One short retry, diag on failure — fail-open
 * (a node selfcheck has no electron ipc, so the first attempt is expected to reject there).
 */
function notifyArtifactCard(artifactId: string, sessionId: string, attempt = 1): void {
  const diagFail = (reason: string): void => {
    appendDiag(process.env['FATIAO_DATA_ROOT'] ?? '', {
      phase: 'artifact.broadcast_failed',
      artifactId,
      sessionId,
      attempt,
      reason,
    })
  }
  void import('./ipc')
    .then((m) => {
      const notifier = m.getArtifactChangeNotifier()
      if (!notifier) {
        diagFail('notifier_null')
        if (attempt === 1) setTimeout(() => notifyArtifactCard(artifactId, sessionId, 2), 150)
        return
      }
      try {
        notifier({ artifactId, sessionId })
      } catch (err) {
        diagFail(err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200))
        if (attempt === 1) setTimeout(() => notifyArtifactCard(artifactId, sessionId, 2), 150)
      }
    })
    .catch((err) => {
      diagFail(err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200))
      if (attempt === 1) setTimeout(() => notifyArtifactCard(artifactId, sessionId, 2), 150)
    })
}

/** Import a user-facing session-cwd file as a chat card. Null = skip / jail / bad ext. */
export async function importSessionCwdFile(opts: {
  absPath: string
  sessionCwd: string
  sessionId: string
  signal?: AbortSignal
  /** ponytail: outer chunk-load delta ms from artifactImportTools dynamic import; 0 when called directly. */
  chunkLoadMs?: number
  callId?: string
  preferFile?: boolean
  /** QA13: collect user-facing degradation warnings (over-limit fallback, parse failure) so the
   *  upload path can surface them in the UI. Absent = warnings keep their console/diag road only. */
  onWarnings?: (warnings: string[]) => void
}): Promise<ArtifactMetaType | null> {
  const t0 = performance.now()
  let t1Delta = opts.chunkLoadMs ?? 0
  let tOfficeStart = 0
  let tParseDone = 0
  let tSaveDone = 0
  let tCardBuilt = 0
  let fileSize: number | undefined
  let extLocal = ''
  let outcome: 'ok' | 'skip' | 'error' = 'skip'
  let format: string | undefined
  let artifactIdForDiag = ''
  const emit = (extra: Record<string, unknown> = {}) => {
    try {
      const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
      if (!dr) return
      const end = performance.now()
      const officeIngestDelta = tOfficeStart && tParseDone ? Math.round(tParseDone - tOfficeStart) : 0
      const parseDelta = tParseDone ? Math.round(tParseDone - (tOfficeStart || t0)) : 0
      const saveDelta = tParseDone && tSaveDone ? Math.round(tSaveDone - tParseDone) : 0
      const cardDelta = tSaveDone && tCardBuilt ? Math.round(tCardBuilt - tSaveDone) : 0
      const totalMs = Math.round(end - t0)
      appendDiag(dr, {
        phase: 'artifact.import',
        event: 'artifact_import_timing',
        sessionId: opts.sessionId,
        ...(opts.callId ? { callId: opts.callId.slice(0, 8) } : {}),
        ext: extLocal || undefined,
        fileSize,
        preferFile: opts.preferFile,
        format,
        outcome,
        t0_import_start: 0,
        t1_tools_chunk_loaded_ms: Math.round(t1Delta),
        t2_office_ingest_start_ms: tOfficeStart ? Math.round(tOfficeStart - t0) : 0,
        t3_parse_done_ms: tParseDone ? Math.round(tParseDone - t0) : 0,
        t4_save_done_ms: tSaveDone ? Math.round(tSaveDone - t0) : 0,
        t5_card_built_ms: tCardBuilt ? Math.round(tCardBuilt - t0) : totalMs,
        delta_tools_chunk: Math.round(t1Delta),
        delta_office_ingest: officeIngestDelta,
        delta_parse: parseDelta,
        delta_save: saveDelta,
        delta_card: cardDelta,
        totalMs,
        ...extra,
      })
    } catch {
      /* fail-open */
    }
  }
  try {
    const abs = resolve(opts.absPath)
    const cwd = resolve(opts.sessionCwd)
    extLocal = extname(abs).toLowerCase()
    if (abs !== cwd && !abs.startsWith(cwd + sep)) { emit({ reason: 'jail' }); return null }
    const base = basename(abs)
    if (!base || base.startsWith('.') || base.startsWith('~$')) { emit({ reason: 'basename' }); return null }
    const relFromCwd = relative(cwd, abs)
    if (pathHasIgnoredSegment(relFromCwd)) { emit({ reason: 'ignored_segment' }); return null }
    if (!shouldAutoCard(base)) { emit({ reason: 'skip_name' }); return null }
    let st
    try {
      st = statSync(abs)
    } catch {
      emit({ reason: 'stat_fail' }); return null
    }
    if (!st.isFile() || st.size === 0) { emit({ reason: 'not_file_or_empty' }); return null }
    fileSize = st.size

    const relKey = relFromCwd.replace(/\\/g, '/')
    const key = importKeyOf({ absPath: abs, sessionCwd: cwd, sessionId: opts.sessionId })
    const existing = importIndex.get(key)
    // probeId 恒新：spill 永远写新路径，绝不覆盖旧卡预览（fix 覆盖旧 preview 丢历史）。existing 仅用于指纹复用判定。
    const probeId = genArtifactId()
    opts.signal?.throwIfAborted?.()
    const isOffice = isOfficeExt(extLocal)
    if (isOffice) tOfficeStart = performance.now()
    const built = await buildImportedContent(
      abs,
      extLocal,
      relKey,
      opts.sessionId,
      cwd,
      probeId,
      opts.signal,
      !!opts.preferFile,
      (w) => {
        console.warn(`[importSessionCwdFile] ${relKey}: ${w.join(' | ')}`)
        try { opts.onWarnings?.(w) } catch { /* fail-open */ }
      },
    )
    tParseDone = performance.now()
    if (!built) { emit({ reason: 'build_null' }); return null }
    format = built.format
    // Converter degradations (e.g. "N worksheets kept, preview shows the first sheet") are never
    // dropped silently: they go on the diag row and the main-process log.
    if (built.warnings && built.warnings.length) {
      console.warn(`[importSessionCwdFile] ${relKey}: ${built.warnings.join(' | ')}`)
      emit({ warnings: built.warnings })
      try { opts.onWarnings?.(built.warnings) } catch { /* fail-open */ }
    }
    opts.signal?.throwIfAborted?.()
    // previewRef 含 artifactId（指针），剔除以避免 probeId→新id 漂移导致爆卡；
    // previewHash 为纯内容摘要，保留以在 spill 场景下区分不同内容。
    // thumbDataUrl 同理：它是渲染派生的缩略图，不是文件身份 —— 否则每次渲染的字节差异
    // 都会让同一个工程入口重复发卡（重试/重建一次多一张）。重复导入时新缩略图仍会随
    // contentForSave 落到同一张卡上。
    const hashOf = (c: ArtifactContent): string => {
      const o = c as Record<string, unknown>
      const { previewRef: _drop, thumbDataUrl: _dropThumb, ...rest } = o
      return createHash('sha1').update(stableStringify(rest)).digest('hex')
    }
    const newHash = hashOf(built.content)
    const reuse = !!existing && existing.hash === newHash
    let artifactId: string
    let contentForSave: ArtifactContent = built.content
    if (reuse) {
      const rPrev = (built.content as { previewRef?: unknown }).previewRef
      if (typeof rPrev === 'string' && rPrev === `library/${probeId}.preview.html`) {
        try { const dr = process.env['FATIAO_DATA_ROOT']; if (dr) { const src = join(artifactStoreDir(), `${probeId}.preview.html`); const dst = join(artifactStoreDir(), `${existing!.id}.preview.html`); if (existsSync(src)) { if (!existsSync(dst)) copyFileSync(src, dst); unlinkSync(src) } } } catch {}
        contentForSave = { ...(built.content as Record<string, unknown>), previewRef: `library/${existing!.id}.preview.html` } as ArtifactContent
      } else {
        try { const dr = process.env['FATIAO_DATA_ROOT']; if (dr) { const orphan = join(artifactStoreDir(), `${probeId}.preview.html`); if (existsSync(orphan)) unlinkSync(orphan) } } catch {}
      }
      artifactId = existing!.id
    } else if (existing) {
      // 内容变化 → 新建卡；旧卡资源不删。若 built.content 含 previewRef 指向 probeId，需重绑定到新 id
      artifactId = genArtifactId()
      const previewRef = (built.content as { previewRef?: unknown }).previewRef
      if (typeof previewRef === 'string' && previewRef === `library/${probeId}.preview.html`) {
        try {
          const dr2 = process.env['FATIAO_DATA_ROOT']
          if (dr2) {
            const src = join(artifactStoreDir(), `${probeId}.preview.html`)
            const dst = join(artifactStoreDir(), `${artifactId}.preview.html`)
            if (existsSync(src)) { copyFileSync(src, dst); try { unlinkSync(src) } catch {} }
          }
        } catch {}
        contentForSave = { ...(built.content as Record<string, unknown>), previewRef: `library/${artifactId}.preview.html` } as ArtifactContent
      }
    } else {
      artifactId = probeId
    }
    artifactIdForDiag = artifactId

    // P1-D1②: KEEP THE ORIGINAL for the engine PDF road (2026-10-01 user decision).
    //
    // WHY ONLY OFFICE SOURCES: the engine road exists to reproduce SOMEBODY ELSE'S layout, so it needs
    // their original bytes. A self-produced/`md`/`csv`/`html` import IS the SoR — there is no other
    // layout to preserve, so keeping a copy would only double the disk cost for nothing.
    // WHY A COPY and not just leaving the session file: `preserveOriginalFile` explains it (the session
    // cwd is the user's scratch space; every durable product lives under `artifacts/`).
    //  · Non-fatal by design: a failed copy costs this card only the engine PDF road (warn + diag);
    //    the md/csv/html SoR is already built and saved, and the import must still succeed.
    let originalRef: string | undefined
    if (OFFICE_SOURCE_EXTS.includes(extLocal)) {
      const preserveRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
      if (preserveRoot) {
        try {
          const kept = preserveOriginalFile({ abs, ext: extLocal, artifactId, dataRoot: preserveRoot })
          if (kept.ok) {
            originalRef = kept.ref
          } else {
            console.warn(`[importSessionCwdFile] preserved original skipped (${kept.code}): ${kept.message}`)
            emit({ preservedOriginal: 'failed', preservedOriginalCode: kept.code })
          }
        } catch (e) {
          console.warn('[importSessionCwdFile] preserved original crashed (non-fatal):', e instanceof Error ? e.message : String(e))
          emit({ preservedOriginal: 'crashed' })
        }
      }
    }

    // P1-D1 ①: while the original is still on disk, render ONE fidelity
    // PDF with the engine and keep it as a non-editable preview of the file we were given.
    //  · Opt-in (`FATIAO_OFFICE_FIDELITY_PDF=1`): this is a full engine render ON the import path.
    //  · SoR is unchanged — md/sheet/html above is already authoritative and already saved.
    //  · A failure here can never fail the import: logged, noted on the diag row, and the card simply
    //    carries no fidelity preview. That is exactly why it must not share the conversion's try/catch:
    //    an engine that is missing/unsupported/timed-out is a PREVIEW miss, not an import failure.
    //  · Gated on `OFFICE_SOURCE_EXTS` — the very set `planPdfExport` reads for the export road — so
    //    only a digest whose PDF would be produced by the engine ever burns a full render here. Since
    //    2026-10-01 that set covers all six Office extensions (the preserved-original decision above),
    //    so a `.doc/.xls/.ppt` import takes the bypass too when the env opt-in is set.
    let fidelityPdfRef: string | undefined
    if (OFFICE_SOURCE_EXTS.includes(extLocal) && built.format !== 'file') {
      try {
        const { fidelityPdfEnabled, renderFidelityPdf } = await import('./officeIngest')
        const fidelityRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
        if (fidelityPdfEnabled() && fidelityRoot) {
          opts.signal?.throwIfAborted?.()
          const made = await renderFidelityPdf({
            abs,
            ext: extLocal as OfficeExt,
            artifactId,
            dataRoot: fidelityRoot,
            signal: opts.signal,
          })
          if (made.ok) {
            fidelityPdfRef = made.ref
          } else {
            console.warn(`[importSessionCwdFile] fidelity PDF skipped (${made.code}): ${made.message}`)
            emit({ fidelityPdf: 'failed', fidelityCode: made.code })
          }
        }
      } catch (e) {
        if ((e as DOMException)?.name === 'AbortError' || opts.signal?.aborted) throw e
        console.warn('[importSessionCwdFile] fidelity PDF bypass crashed (non-fatal):', e instanceof Error ? e.message : String(e))
        emit({ fidelityPdf: 'crashed' })
      }
    }

    const now = Date.now()
    const { CURRENT_PIPELINE_VERSION: PV } = await import('./officeModel')
    let doc: ArtifactDocumentType = {
      id: artifactId,
      sessionId: opts.sessionId,
      format: built.format,
      title: titleFromAbs(abs),
      status: 'draft',
      createdAt: now,
      updatedAt: now,
      content: contentForSave,
      sourcePath: relKey,
      // P1-D1 ①: set only when the bypass ran AND produced a real PDF. Absent = today's behavior.
      ...(fidelityPdfRef ? { fidelityPdfRef } : {}),
      // P1-D1②: the preserved copy of somebody else's Office file (absent for non-Office imports and
      // whenever the copy failed — the card is still valid either way).
      ...(originalRef ? { originalRef } : {}),
      ...(built.format === 'doc' || built.format === 'deck' || built.format === 'sheet' ? { pipelineVersion: PV } : {}),
    }
    // 仅复用时清理孤儿 preview（覆盖旧 json 且新内容无 spill）；新建卡旧卡资源保留
    if (reuse) {
      const hasNewPreviewRef = typeof (contentForSave as { previewRef?: unknown }).previewRef === 'string'
      if (!hasNewPreviewRef) tryUnlinkPreviewFile(artifactId)
    }
    // F-IMPORT-4 backstop (§2.2): never WRITE a content shape the schema rejects — such a doc is
    // quarantined on the FIRST read (`.corrupt.<ts>` + a dead card + a ghost index row). One check
    // covers every over-limit combination, not just the markdown road above. Degrade to a file card
    // carrying the first zod issue; null (unjailable / >24MB source) = skip the import entirely.
    const contentCheck = ArtifactContentSchema.safeParse(doc.content)
    if (!contentCheck.success) {
      const issue = contentCheck.error.issues[0]
      const detail = issue ? `${issue.path.join('.') || 'content'}: ${issue.message}` : 'schema validation failed'
      const fallbackCard = stampedFileCardOrNull(relKey, opts.sessionId, artifactId, null, opts.signal, opts.sessionCwd)
      if (!fallbackCard) {
        emit({ reason: 'schema_fallback_null' })
        return null
      }
      const overCap = overCapOf(doc.content)
      const shrinkWarning = overCap !== null
        ? overCapWarning(overCap)
        : `[${FatiaoErrorCode.ARTIFACT_OUTPUT_TOO_LARGE}] 内容超出产物格式上限，已降级为文件卡（原件已保留）：${detail}`
      console.warn(`[importSessionCwdFile] ${relKey}: ${shrinkWarning}`)
      emit({ warnings: [shrinkWarning] })
      try { opts.onWarnings?.([shrinkWarning]) } catch { /* fail-open */ }
      tryUnlinkPreviewFile(artifactId)
      format = fallbackCard.format
      doc = { ...doc, format: fallbackCard.format, content: fallbackCard.content }
    }
    const meta = await saveArtifact(doc)
    tSaveDone = performance.now()
    // 2026-10-01: the imported source is NO LONGER DELETED. A successful Office conversion used to
    // unlink the session-cwd file right here ("Office conversion succeeded → delete source"). That
    // silently destroyed the only bytes the engine could render, so "导出原件 PDF" always fell back to
    // Chromium re-setting our md/csv/html model. The user decision is to KEEP the original; the durable
    // copy is written above (`originalRef`), and this file stays where the user put it too. Nothing
    // else deletes imports (non-Office sources were never deleted — an .md IS the SoR), so the whole
    // delete-on-import contract is gone; see `importRouting.deleteSource`.
    // ponytail: single impl via persistDeckMedia (re-opens zip, content-addressed, non-fatal). Upgrade when buildImportedContent carries entries.
    if (extLocal === '.pptx' && !opts.signal?.aborted) {
      try { await persistDeckMedia(artifactId, abs, opts.signal) } catch {}
    }
    importIndex.set(key, { id: artifactId, hash: newHash })
    notifyArtifactCard(artifactId, opts.sessionId, 1)
    tCardBuilt = performance.now()
    outcome = 'ok'
    emit({ artifactId: meta.id })
    // B3: import already returned a skeleton file card. Fill stacked PNG later in this process.
    if (built._slidesThumb && !opts.signal?.aborted) {
      scheduleSlidesThumbFill({
        artifactId,
        sessionId: opts.sessionId,
        projectRoot: built._slidesThumb.projectRoot,
        entryAbs: built._slidesThumb.abs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    }
    return meta
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || (e as Error)?.message === 'Aborted' || opts.signal?.aborted) {
      outcome = 'error'
      emit({ reason: 'aborted', aborted: true })
      throw e
    }
    outcome = 'error'
    emit({ reason: e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200), artifactId: artifactIdForDiag || undefined })
    return null
  }
}

/**
 * Import a session-cwd file as a plain FILE card, skipping every Office → native conversion.
 *
 * The workspace ⬇ export is a HOST-initiated write of a file the app just produced (pdf/pptx). The
 * normal import path would treat a `.pptx` as "somebody else's Office file" and convert it into a
 * workspace page — heavy and beside the point, because the exported pptx IS the deliverable. This
 * helper goes straight to the file-card payload, saves it, and fires the same `artifact:changed`
 * notifier the normal import uses.
 *
 * Returns null (no card) for a jail miss / missing file / empty file — callers treat that as
 * "card skipped", never as an export failure.
 */
export async function importSessionCwdFileAsFileCard(opts: {
  absPath: string
  sessionCwd: string
  sessionId: string
}): Promise<ArtifactMetaType | null> {
  const abs = resolve(opts.absPath)
  const cwd = resolve(opts.sessionCwd)
  if (abs !== cwd && !abs.startsWith(cwd + sep)) return null
  const relFromCwd = relative(cwd, abs)
  if (!relFromCwd || relFromCwd.startsWith('..') || isAbsolute(relFromCwd)) return null
  const artifactId = genArtifactId()
  const card = stampedFileCardOrNull(relFromCwd, opts.sessionId, artifactId, null, undefined, opts.sessionCwd)
  if (!card) return null
  const now = Date.now()
  const doc: ArtifactDocumentType = {
    id: artifactId,
    sessionId: opts.sessionId,
    format: card.format,
    title: titleFromAbs(abs),
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    content: card.content,
    sourcePath: relFromCwd.replace(/\\/g, '/'),
  }
  const meta = await saveArtifact(doc)
  notifyArtifactCard(artifactId, opts.sessionId, 1)
  return meta
}
