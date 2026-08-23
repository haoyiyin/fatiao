import {
  genArtifactId,
  saveArtifact,
  resolveArtifactPath,
  pdfPath,
} from './store'
import type { ArtifactContent, ArtifactFormatType, ArtifactDocumentType, ArtifactMetaType } from './schema'
import { ingestOffice, officeFileContent, type OfficeExt } from './officeIngest'
import { parseCsvSheet, SHEET_MAX_COLS, SHEET_MAX_ROWS } from './officeHtmlSanitize'
import { existsSync, readFileSync, statSync, copyFileSync, mkdirSync } from 'fs'
import { extname, basename, dirname, resolve, relative, isAbsolute, sep } from 'path'
import { resolveSessionCwd } from '../session/store'

// ── Image content validation ──

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']

function validateImageContent(content: { path?: string; dataUrl?: string }): void {
  if (content.dataUrl !== undefined) {
    if (!/^data:image\/[a-z0-9.+-]+;base64,/.test(content.dataUrl)) {
      throw new Error('Image dataUrl must be a base64 data:image/ URL')
    }
    return
  }
  if (typeof content.path !== 'string' || !content.path) {
    throw new Error('Image artifact needs a dataUrl or a path')
  }
  const resolved = resolveArtifactPath(content.path)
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

/** Jail file artifact path to session cwd + dataRoot; stamp name/size. */
function validateFileContent(
  content: { path: string; name?: string; mime?: string; size?: number },
  sessionId: string,
): { path: string; name?: string; mime?: string; size?: number } {
  const raw = content.path.trim()
  if (!raw) throw new Error('ARTIFACT_VALIDATION: path is required for format file')
  if (raw.includes('\0')) throw new Error('ARTIFACT_VALIDATION: path contains null bytes')
  if (isUncOrDevicePath(raw)) throw new Error('ARTIFACT_VALIDATION: UNC/device paths not allowed')

  const dataRoot = process.env['FATIAO_DATA_ROOT']
  if (!dataRoot) throw new Error('ARTIFACT_VALIDATION: data root not initialized')
  const sessionCwd = resolveSessionCwd(sessionId, dataRoot)
  const abs = resolve(sessionCwd, raw)
  if (abs !== sessionCwd && !abs.startsWith(sessionCwd + sep)) {
    throw new Error('ARTIFACT_VALIDATION: path escapes session directory')
  }
  const relToRoot = relative(dataRoot, abs)
  if (!relToRoot || relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
    throw new Error('ARTIFACT_VALIDATION: path escapes data root')
  }
  const jailed = resolveArtifactPath(relToRoot)
  if (!existsSync(jailed)) {
    throw new Error(`ARTIFACT_VALIDATION: File not found: ${content.path}`)
  }
  const st = statSync(jailed)
  if (!st.isFile()) throw new Error('ARTIFACT_VALIDATION: path is not a file')
  return {
    path: relToRoot.replace(/\\/g, '/'),
    name: content.name ?? basename(jailed),
    ...(typeof content.mime === 'string' ? { mime: content.mime } : {}),
    size: content.size ?? st.size,
  }
}

// ── Session-cwd file auto-card ──

const AUTO_CARD_SKIP_NAMES = new Set(['pi-sessions', 'pi-subagents', 'node_modules', '.git'])

/** Basename skip only — any ext (incl. none) can card. */
export function shouldAutoCard(name: string): boolean {
  if (!name || name.startsWith('.') || name.startsWith('~$')) return false
  if (AUTO_CARD_SKIP_NAMES.has(name)) return false
  return true
}

const IGNORED_DIR_SEGMENTS = new Set(['pi-sessions', 'pi-subagents', 'node_modules', '.git'])
export const FILE_IMPORT_MAX = 24 * 1024 * 1024
const MD_MAX = 524288
const HTML_MAX = 1048576
const AUTO_CARD_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

// `${sessionId}|${relFromCwd}` → artifactId. 同 session 同路径重复写入 = 更新原卡，不新建。
// ponytail: 进程内去重；跨重启同路径再写会出新卡。需持久时把 sourcePath 索引落盘。
const importIndex = new Map<string, string>()

function titleFromAbs(absPath: string): string {
  // Keep the full basename (including extension) so imported file titles carry
  // their original extension. Empty/dotfile/lock guards are enforced separately
  // in importSessionCwdFile before this is reached.
  return basename(absPath)
}

function relToDataRoot(absPath: string): string | null {
  const dataRoot = process.env['FATIAO_DATA_ROOT']
  if (!dataRoot) return null
  const rel = relative(dataRoot, absPath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

function pathHasIgnoredSegment(relFromCwd: string): boolean {
  return relFromCwd.split(/[\\/]/).some((seg) => !seg || IGNORED_DIR_SEGMENTS.has(seg) || seg.startsWith('.'))
}

function fileFallback(
  relFromCwd: string,
  sessionId: string,
): { content: ArtifactContent; format: 'file' } | null {
  let stamped
  try {
    stamped = validateFileContent({ path: relFromCwd }, sessionId)
  } catch {
    return null
  }
  if (!stamped.size || stamped.size > FILE_IMPORT_MAX) return null
  return { content: { format: 'file', ...stamped }, format: 'file' }
}

/** Build artifact content for an imported session-cwd file. Null = skip. */
async function buildImportedContent(
  abs: string,
  ext: string,
  relFromCwd: string,
  sessionId: string,
  artifactId: string,
): Promise<{ content: ArtifactContent; format: ArtifactFormatType } | null> {
  if (ext === '.md' || ext === '.mdx') {
    let markdown: string
    try {
      markdown = readFileSync(abs, 'utf8')
    } catch {
      return null
    }
    if (markdown.length === 0 || markdown.length > MD_MAX) return null
    return { content: { format: 'document', markdown }, format: 'document' }
  }
  if (ext === '.html' || ext === '.htm') {
    let html: string
    try {
      html = readFileSync(abs, 'utf8')
    } catch {
      return null
    }
    if (html.length === 0 || html.length > HTML_MAX) return null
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
    return {
      content: { format: 'pdf', markdown: '', pdfFile: `artifacts/${artifactId}.pdf` },
      format: 'pdf',
    }
  }
  if (AUTO_CARD_IMAGE_EXT.has(ext)) {
    const rel = relToDataRoot(abs)
    if (!rel) return null
    try {
      validateImageContent({ path: rel })
    } catch {
      return null
    }
    return { content: { format: 'image', path: rel }, format: 'image' }
  }
  if (ext === '.txt' || ext === '.json' || ext === '.js') {
    let text: string
    try {
      text = readFileSync(abs, 'utf8')
    } catch {
      return fileFallback(relFromCwd, sessionId)
    }
    if (text.length === 0 || text.length > MD_MAX) return fileFallback(relFromCwd, sessionId)
    return { content: { format: 'document', markdown: text }, format: 'document' }
  }
  if (ext === '.csv') {
    const parsed = await parseCsvSheet(abs)
    if (!parsed) return fileFallback(relFromCwd, sessionId)
    if (parsed.colCount > SHEET_MAX_COLS || parsed.rowCount > SHEET_MAX_ROWS) {
      return fileFallback(relFromCwd, sessionId)
    }
    return {
      content: { format: 'spreadsheet', columns: parsed.columns, rows: parsed.rows },
      format: 'spreadsheet',
    }
  }
  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
    let stamped
    try {
      stamped = validateFileContent({ path: relFromCwd }, sessionId)
    } catch {
      return null
    }
    if (!stamped.size || stamped.size > FILE_IMPORT_MAX) return null
    try {
      const dataRoot = process.env['FATIAO_DATA_ROOT']
      const cwd = dataRoot ? resolveSessionCwd(sessionId, dataRoot) : dirname(abs)
      const ingested = await ingestOffice({
        abs,
        ext: ext as OfficeExt,
        cwd,
        relPath: stamped.path,
        name: stamped.name,
        size: stamped.size,
        mime: stamped.mime,
      })
      return ingested
    } catch {
      return officeFileContent({
        path: stamped.path,
        ext: ext as OfficeExt,
        name: stamped.name,
        size: stamped.size,
        mime: stamped.mime,
      })
    }
  }
  return fileFallback(relFromCwd, sessionId)
}

/** Import a user-facing session-cwd file as a chat card. Null = skip / jail / bad ext. */
export async function importSessionCwdFile(opts: {
  absPath: string
  sessionCwd: string
  sessionId: string
}): Promise<ArtifactMetaType | null> {
  try {
    const abs = resolve(opts.absPath)
    const cwd = resolve(opts.sessionCwd)
    if (abs !== cwd && !abs.startsWith(cwd + sep)) return null
    if (relToDataRoot(abs) == null) return null
    const base = basename(abs)
    if (!base || base.startsWith('.') || base.startsWith('~$')) return null
    const relFromCwd = relative(cwd, abs)
    if (pathHasIgnoredSegment(relFromCwd)) return null
    const ext = extname(abs).toLowerCase()
    if (!shouldAutoCard(base)) return null
    let st
    try {
      st = statSync(abs)
    } catch {
      return null
    }
    if (!st.isFile() || st.size === 0) return null

    const relKey = relFromCwd.replace(/\\/g, '/')
    const key = `${opts.sessionId}|${relKey}`
    const existingId = importIndex.get(key)
    const artifactId = existingId ?? genArtifactId()
    const built = await buildImportedContent(abs, ext, relKey, opts.sessionId, artifactId)
    if (!built) return null

    const now = Date.now()
    const doc: ArtifactDocumentType = {
      id: artifactId,
      sessionId: opts.sessionId,
      format: built.format,
      title: titleFromAbs(abs),
      status: 'draft',
      createdAt: now,
      updatedAt: now,
      content: built.content,
      sourcePath: relKey,
    }
    const meta = await saveArtifact(doc)
    importIndex.set(key, artifactId)
    void import('./ipc')
      .then((m) => {
        const notifier = m.getArtifactChangeNotifier()
        if (notifier) notifier({ artifactId, sessionId: opts.sessionId })
      })
      .catch(() => {
        /* fail-open: node selfcheck has no electron ipc */
      })
    return meta
  } catch {
    return null
  }
}
