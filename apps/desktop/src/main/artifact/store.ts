import { join, resolve, basename, normalize, isAbsolute, sep } from 'path'
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  statSync,
  readdirSync,
  rmSync,
} from 'fs'
import {
  ArtifactDocument,
  ArtifactMeta,
  type ArtifactDocumentType,
  type ArtifactMetaType,
} from './schema'
import { resolveSessionCwd, resolveSessionAbsolutePath, getSessionEntry, type DeleteSessionResult } from '../session/store'
import { writeFileAtomicSync } from './writeAtomic'

// ── Slides → document migration (存量数据自动迁移) ──

/** Inline slide-to-markdown converter (no dependency on removed slideToMarkdown). */
function slideItemToMarkdown(
  s: { markdown: string } | { title: string; bullets: string[] },
): string {
  if ('markdown' in s) return s.markdown
  return ['# ' + s.title, '', ...s.bullets.map((b) => '- ' + b)].join('\n').trim()
}

/**
 * If `json` is a slides-format artifact, migrate in-memory to document format.
 * Does NOT mutate the original object; returns a new object when migration fires.
 * Otherwise returns json unchanged.
 */
export function migrateSlidesDoc(json: unknown): unknown {
  if (
    json !== null &&
    typeof json === 'object' &&
    'content' in (json as Record<string, unknown>) &&
    (json as Record<string, unknown>).content !== null &&
    typeof (json as Record<string, unknown>).content === 'object' &&
    ('format' in ((json as Record<string, unknown>).content as Record<string, unknown>) &&
      ((json as Record<string, unknown>).content as Record<string, unknown>).format === 'slides') &&
    Array.isArray(
      ((json as Record<string, unknown>).content as Record<string, unknown>).slides,
    )
  ) {
    const obj = json as Record<string, unknown>
    const content = obj.content as Record<string, unknown>
    const slidesArr = content.slides as Array<{ markdown?: string; title?: string; bullets?: string[] }>
    const parts: string[] = []
    for (const s of slidesArr) {
      // Narrow to union shape used by the legacy converter
      if ('markdown' in s && typeof s.markdown === 'string') {
        parts.push(slideItemToMarkdown(s as { markdown: string }))
      } else if ('title' in s && typeof s.title === 'string') {
        parts.push(
          slideItemToMarkdown(s as unknown as { title: string; bullets: string[] }),
        )
      } else {
        // Malformed slide item — skip rather than crash
        console.warn('[artifact] migrateSlidesDoc: skipping malformed slide item', s)
        continue
      }
    }
    const markdown = parts.join('\n\n---\n\n')
    return {
      ...obj,
      format: 'document',
      content: { format: 'document', markdown },
    }
  }
  return json
}

// ── ID helpers ──

let counter = 0
function genId(prefix: string): string {
  counter++
  const rnd = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `${prefix}${Date.now().toString(36)}_${rnd}_${counter}`
}

export function genArtifactId(): string {
  return genId('art_')
}

// ── Index ──

const INDEX_VERSION = 1

interface ArtifactIndex {
  version: number
  items: ArtifactMetaType[]
}

// ── Internal state ──

let dataRoot: string | null = null

export function setArtifactDataRoot(root: string): void {
  dataRoot = root
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Artifact dataRoot not initialized')
  return dataRoot
}

function artifactsDir(): string {
  return join(ensureDataRoot(), 'artifacts')
}

/** Resolve a user/agent-supplied path under dataRoot; reject escapes (image artifact paths). */
export function resolveArtifactPath(userPath: string): string {
  const root = ensureDataRoot()
  const abs = isAbsolute(userPath) ? userPath : join(root, userPath)
  const norm = normalize(abs)
  const rootNorm = normalize(root) + sep
  if (!norm.toLowerCase().startsWith(rootNorm.toLowerCase())) {
    throw new Error('Path escapes data root')
  }
  return norm
}

/**
 * Split a stored dataRoot-relative staging path (`sessions/.staging/<sid>/<suffix>`).
 * Returns null for anything that is not such a path. Relative paths only: an
 * absolute path never came from `storedArtifactPath`.
 */
export function parseStagedArtifactPath(
  userPath: string,
): { stagedSessionId: string; suffix: string } | null {
  if (!userPath || isAbsolute(userPath)) return null
  const parts = userPath.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.')
  if (parts.length < 4) return null
  if (parts[0] !== 'sessions' || parts[1] !== '.staging') return null
  return { stagedSessionId: parts[2], suffix: parts.slice(3).join('/') }
}

/**
 * Rewrite a pre-first-send staged upload path onto the session's own storage dir.
 *
 * Uploads attached before the first message are stored as
 * `sessions/.staging/<sessionId>/uploads/<name>` (the only dataRoot-relative form
 * `storedArtifactPath` can produce at that point). The first send moves them into
 * the real session folder and deletes the staging root
 * (`session/store.ts#moveStagedUploads`), so the stored path stops existing and the
 * card would die with "Artifact not found" without this rewrite. The move keeps the
 * suffix (`uploads/<name>`) verbatim, so only the prefix is replaced.
 *
 * A staged path owned by ANOTHER session never resolves onto this session (that
 * would silently serve a foreign file), and a suffix that leaves the session's
 * storage dir is refused by the same jail rule as every other path.
 *
 * Returns null when `userPath` is not a staged path.
 */
export function rewriteStagedArtifactPath(
  userPath: string,
  sessionId: string,
  storageDir: string | null,
): string | null {
  const staged = parseStagedArtifactPath(userPath)
  if (!staged) return null
  if (!storageDir || staged.stagedSessionId !== sessionId) {
    throw new Error('Path escapes session directory')
  }
  const abs = normalize(join(storageDir, staged.suffix))
  if (abs !== storageDir && !abs.startsWith(normalize(storageDir) + sep)) {
    throw new Error('Path escapes session directory')
  }
  return abs
}

/**
 * Jail-resolve an artifact file path for its owning session.
 *
 * Project-bound sessions live OUTSIDE dataRoot and store their file paths
 * relative to the project folder (or as an absolute path inside it). Normal
 * sessions store dataRoot-relative paths. Either way the resolved file must
 * land inside the session cwd — never the whole disk. Legacy callers with no
 * index entry (tooling tests) keep the old dataRoot-relative resolution.
 */
export function resolveArtifactPathForSession(userPath: string, sessionId: string): string {
  const dataRoot = ensureDataRoot()
  let entry: ReturnType<typeof getSessionEntry> = null
  try {
    entry = getSessionEntry(sessionId)
  } catch {
    entry = null
  }
  // No entry (legacy / tooling): resolve the historical dataRoot-relative way.
  if (!entry) return resolveArtifactPath(userPath)

  // A session owns two legal roots: its storage folder under dataRoot (uploads
  // and host-written files) and, for project sessions, the picked project folder
  // (files the agent wrote there). dataRoot stays allowed as the outer bound so
  // legacy dataRoot-relative paths keep working.
  const roots: string[] = []
  const storageDir = resolveSessionAbsolutePath(sessionId)
  if (storageDir) roots.push(storageDir)
  const sessionCwd = resolveSessionCwd(sessionId, dataRoot)
  if (sessionCwd && !roots.includes(sessionCwd)) roots.push(sessionCwd)
  const inRoots = (abs: string): boolean => roots.some((r) => abs === r || abs.startsWith(r + sep))
  const inDataRoot = (abs: string): boolean => {
    const root = normalize(dataRoot)
    return abs === root || abs.startsWith(root + sep)
  }

  // Candidates in priority order: host-written uploads store dataRoot-relative
  // paths (`sessions/<...>/uploads/x.png`); agent deliverables are cwd-relative
  // (`self-intro.md`). Take the first that exists inside an allowed root; if none
  // exists yet keep the first legal candidate so the caller reports "File not
  // found" (not a jail error).
  const candidates: string[] = []
  if (isAbsolute(userPath)) {
    candidates.push(normalize(userPath))
  } else {
    // A staged upload path is the one form that cannot be served as stored after the
    // first send: try the moved copy in the session folder first, then the staging
    // file itself (still there while the session has not been sent yet).
    const rewritten = rewriteStagedArtifactPath(userPath, sessionId, storageDir)
    if (rewritten) candidates.push(rewritten)
    candidates.push(normalize(join(dataRoot, userPath)))
    for (const r of roots) candidates.push(normalize(join(r, userPath)))
  }
  for (const abs of candidates) {
    if (!inRoots(abs) && !inDataRoot(abs)) continue
    if (existsSync(abs)) return abs
  }
  const fallback = candidates.find((abs) => inRoots(abs) || inDataRoot(abs))
  if (fallback) return fallback
  throw new Error('Path escapes session directory')
}

/**
 * Jail-resolve a file artifact's content.path under its session cwd.
 * Shared jail logic (mirrors ipc.ts); kept here for future office preview resolution.
 */
export function resolveFileArtifactAbs(doc: ArtifactDocumentType): string {
  if (doc.content.format !== 'file') {
    throw new Error('Not a file artifact')
  }
  const raw = doc.content.path
  if (raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new Error('Invalid file path')
  }
  const jailed = resolveArtifactPathForSession(raw, doc.sessionId)
  if (!existsSync(jailed) || !statSync(jailed).isFile()) {
    throw new Error('File not found')
  }
  return jailed
}

/** Unlink a file if it exists; swallow ENOENT. */
function tryUnlinkSync(fp: string): void {
  try {
    if (existsSync(fp)) unlinkSync(fp)
  } catch {
    // swallow — file may not exist or may already be gone
  }
}

/** Unlink a PDF artifact's data + hash cache files together. */
function tryUnlinkPdfFiles(id: string): void {
  const pdf = pdfPath(id)
  tryUnlinkSync(pdf)
  tryUnlinkSync(`${pdf}.mdhash`)
  tryUnlinkSync(`${pdf}.htmlhash`)
}

/** Absolute filesystem paths for an office artifact's preview cache files. */
export function officePreviewPaths(id: string): {
  html: string
  srchash: string
  thumb: (n: number) => string
  thumbHash: string
} {
  const safe = assertSafeArtifactId(id)
  return {
    html: join(artifactsDir(), `${safe}.html`),
    srchash: join(artifactsDir(), `${safe}.html.srchash`),
    // Slide 缩略图缓存：独立 hash 文件，避免污染 html.srchash 的 HTML 缓存键。
    thumb: (n: number) => {
      if (!Number.isInteger(n) || n < 1 || n > 50) {
        throw new Error('Invalid slide page')
      }
      return join(artifactsDir(), `${safe}.slide-${n}.png`)
    },
    thumbHash: join(artifactsDir(), `${safe}.thumbs.srchash`),
  }
}

/** Unlink slide PNG thumbs + thumbs.srchash for one artifact (HTML cache untouched). */
export function tryUnlinkOfficeThumbs(id: string): void {
  const safe = assertSafeArtifactId(id)
  const { thumbHash } = officePreviewPaths(id)
  tryUnlinkSync(thumbHash)
  // 批量删除 `<id>.slide-N.png` 缩略图（含历史页码），逐个吞错。
  try {
    const slideRe = new RegExp(`^${safe.replace(/\./g, '\\.')}\\.slide-\\d+\\.png$`)
    for (const name of readdirSync(artifactsDir())) {
      if (slideRe.test(name)) tryUnlinkSync(join(artifactsDir(), name))
    }
  } catch {
    // swallow — artifacts dir may be missing
  }
}

/** Unlink preferFile preview spill file (artifacts/<id>.preview.html) if present. */
export function tryUnlinkPreviewFile(id: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    tryUnlinkSync(join(artifactsDir(), `${safe}.preview.html`))
  } catch { /* swallow */ }
}

/**
 * Unlink the P1-D1 fidelity PDF (artifacts/<id>.fidelity.pdf). Deleting the card must not leave a
 * copy of somebody else's document on disk — the bypass product is ours to clean up, and it is the
 * one artifact file whose name is neither `<id>.pdf` nor a known preview/office path.
 */
export function tryUnlinkFidelityPdf(id: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    tryUnlinkSync(join(artifactsDir(), `${safe}.fidelity.pdf`))
  } catch { /* swallow */ }
}

/**
 * Unlink the preserved ORIGINAL copy of an imported Office file (artifacts/<id>.orig.<ext>). Deleting
 * the card must not leave a copy of somebody else's document on disk — same rationale as
 * `tryUnlinkFidelityPdf`. The suffix varies by source format, so scan the artifacts dir for the
 * `<id>.orig` prefix (the dot in the prefix keeps `art_1.orig*` from matching `art_10.orig*`) instead
 * of trying to reconstruct the extension.
 */
export function tryUnlinkPreservedOriginal(id: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    const prefix = `${safe}.orig`
    for (const name of readdirSync(artifactsDir())) {
      if (name.startsWith(prefix)) tryUnlinkSync(join(artifactsDir(), name))
    }
  } catch { /* swallow — artifacts dir may be missing */ }
}

/** Unlink media sidecar dir for an artifact (artifacts/<id>.media/). Non-fatal if missing. */
export function tryUnlinkMediaDir(id: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    const dir = join(artifactsDir(), `${safe}.media`)
    rmSync(dir, { recursive: true, force: true })
  } catch { /* swallow */ }
}

/** Unlink an office artifact's preview cache files together (html, hashes, slide thumbs). */
export function tryUnlinkOfficeFiles(id: string): void {
  const { html, srchash } = officePreviewPaths(id)
  tryUnlinkSync(html)
  tryUnlinkSync(srchash)
  tryUnlinkOfficeThumbs(id)
}

/** Absolute filesystem path for a PDF artifact file. */
export function pdfPath(id: string): string {
  const safe = assertSafeArtifactId(id)
  return join(artifactsDir(), `${safe}.pdf`)
}

/** Reject path traversal / separators in artifact ids. */
export function assertSafeArtifactId(id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 128) {
    throw new Error('Invalid artifact id')
  }
  if (id !== basename(id) || id === '.' || id === '..') {
    throw new Error('Invalid artifact id')
  }
  if (/[\\/]/.test(id) || id.includes('..')) {
    throw new Error('Invalid artifact id')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
    throw new Error('Invalid artifact id')
  }
  return id
}

function docPath(id: string): string {
  const safe = assertSafeArtifactId(id)
  const dir = resolve(artifactsDir())
  const fp = resolve(dir, `${safe}.json`)
  const expected = join(dir, `${safe}.json`)
  if (resolve(fp) !== resolve(expected)) {
    throw new Error('Invalid artifact id path')
  }
  return fp
}

function indexPath(): string {
  return join(artifactsDir(), 'index.json')
}

// ── Index helpers ──

function loadIndex(): ArtifactIndex {
  const fp = indexPath()
  try {
    if (!existsSync(fp)) return { version: INDEX_VERSION, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    return { version: json.version ?? INDEX_VERSION, items: Array.isArray(json.items) ? json.items : [] }
  } catch {
    return { version: INDEX_VERSION, items: [] }
  }
}

function saveIndex(idx: ArtifactIndex): void {
  const dir = artifactsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  // 原子写：崩溃/写满不会留下半截 index.json（旧行为是裸 writeFileSync，损坏后 loadIndex 静默空索引）。
  writeFileAtomicSync(indexPath(), JSON.stringify(idx, null, 2))
}

function upsertIndexEntry(meta: ArtifactMetaType): void {
  const idx = loadIndex()
  const pos = idx.items.findIndex((it) => it.id === meta.id)
  if (pos >= 0) {
    idx.items[pos] = meta
  } else {
    idx.items.push(meta)
  }
  saveIndex(idx)
}

function removeIndexEntry(id: string): void {
  const idx = loadIndex()
  idx.items = idx.items.filter((it) => it.id !== id)
  saveIndex(idx)
}

// ── Document I/O ──

function loadDoc(id: string): ArtifactDocumentType | null {
  const fp = docPath(id)
  try {
    if (!existsSync(fp)) return null
    const raw = readFileSync(fp, 'utf-8')
    const rawJson = JSON.parse(raw)
    const migrated = migrateSlidesDoc(rawJson)
    if (migrated !== rawJson) {
      // Slides artifact detected → validate migration result, then persist
      const doc = ArtifactDocument.parse(migrated)
      saveDoc(doc)
      upsertIndexEntry({
        id: doc.id,
        sessionId: doc.sessionId,
        format: doc.format,
        title: doc.title,
        status: doc.status,
        updatedAt: doc.updatedAt,
        sizeHint: JSON.stringify(doc.content).length,
      })
      return doc
    }
    return ArtifactDocument.parse(rawJson)
  } catch {
    // Quarantine corrupt file
    try {
      const ts = Date.now()
      const dst = `${fp}.corrupt.${ts}`
      renameSync(fp, dst)
      // rename succeeded ⇒ corrupt doc is safely quarantined; drop its index row so the
      // dead card ("产物不存在或已被删除") cannot survive as a ghost. If rename throws,
      // the file is still on disk → leave the index alone (never delete a live row).
      removeIndexEntry(id)
      console.warn(`[artifact store] quarantined corrupt artifact: ${id} → ${basename(dst)}`)
    } catch {
      // best-effort
    }
    return null
  }
}

function saveDoc(doc: ArtifactDocumentType): void {
  const dir = artifactsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const fp = docPath(doc.id)
  writeFileAtomicSync(fp, JSON.stringify(doc, null, 2))
}

// ── Public API ──

export function listArtifactMeta(opts?: { sessionId?: string }): ArtifactMetaType[] {
  const idx = loadIndex()
  let items = idx.items
  if (opts?.sessionId) {
    items = items.filter((it) => it.sessionId === opts.sessionId)
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getArtifactBySession(sessionId: string): ArtifactMetaType[] {
  return listArtifactMeta({ sessionId })
}

export function loadArtifact(id: string): Promise<ArtifactDocumentType | null> {
  return Promise.resolve(loadDoc(id))
}

export function saveArtifact(doc: ArtifactDocumentType): Promise<ArtifactMetaType> {
  saveDoc(doc)
  const sizeHint = JSON.stringify(doc.content).length
  const meta: ArtifactMetaType = ArtifactMeta.parse({
    id: doc.id,
    sessionId: doc.sessionId,
    format: doc.format,
    title: doc.title,
    status: doc.status,
    updatedAt: doc.updatedAt,
    sizeHint,
  })
  upsertIndexEntry(meta)
  return Promise.resolve(meta)
}

export function deleteArtifact(id: string): Promise<boolean> {
  const fp = docPath(id)
  try {
    if (existsSync(fp)) unlinkSync(fp)
    tryUnlinkPdfFiles(id)
    tryUnlinkOfficeFiles(id)
    tryUnlinkPreviewFile(id)
    tryUnlinkFidelityPdf(id)
    tryUnlinkPreservedOriginal(id)
    tryUnlinkMediaDir(id)
    removeIndexEntry(id)
    return Promise.resolve(true)
  } catch {
    return Promise.resolve(false)
  }
}

export function deleteArtifactsBySession(sessionId: string): Promise<number> {
  const meta = getArtifactBySession(sessionId)
  let count = 0
  for (const m of meta) {
    try {
      const fp = docPath(m.id)
      if (existsSync(fp)) unlinkSync(fp)
      tryUnlinkPdfFiles(m.id)
      tryUnlinkOfficeFiles(m.id)
      tryUnlinkPreviewFile(m.id)
      tryUnlinkFidelityPdf(m.id)
      tryUnlinkPreservedOriginal(m.id)
      tryUnlinkMediaDir(m.id)
      removeIndexEntry(m.id)
      count++
    } catch {
      // continue
    }
  }
  return Promise.resolve(count)
}

/**
 * Remove artifact blob files whose id is NOT in the index (QA-1029c #200).
 *
 * `deleteArtifactsBySession` walks the INDEX, so a blob written by an ingest that
 * lost the race with the session delete — the `file` card copies its bytes to
 * `<id>.pdf` BEFORE anything writes the index row — is invisible to that loop and
 * survives on disk with nothing pointing at it. Same for the aftermath of a crash
 * between the copy and `saveArtifact`. Nothing in the UI can ever delete such a
 * file, so it leaks for the life of the data root.
 *
 * `minAgeMs` protects a concurrent import's not-yet-indexed blob: at boot nothing
 * can be in flight, so 0 is correct there; after a delete a short grace window is.
 * A held file (Windows AV / cloud sync) is simply retried on the next pass.
 */
export function sweepOrphanArtifactBlobs(minAgeMs = 0, now: number = Date.now()): number {
  let dir: string
  try {
    dir = artifactsDir()
  } catch {
    return 0
  }
  if (!existsSync(dir)) return 0
  const live = new Set(loadIndex().items.map((it) => it.id))
  let removed = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const name = ent.name
    // `index.json` itself and the atomic-write temps (`.index.json.<pid>.<n>.tmp`).
    if (name === 'index.json' || name.startsWith('.')) continue
    // Artifact ids are `<prefix><base36>_<hex>_<n>` — never a dot — so the id is
    // everything before the first dot (`<id>.json`, `<id>.pdf`, `<id>.media`, …).
    const dot = name.indexOf('.')
    const id = dot < 0 ? name : name.slice(0, dot)
    if (live.has(id)) continue
    try {
      const fp = join(dir, name)
      if (minAgeMs > 0 && now - statSync(fp).mtimeMs < minAgeMs) continue
      rmSync(fp, { recursive: true, force: true })
      removed++
    } catch {
      // held by another process — next pass
    }
  }
  return removed
}

/**
 * Second half of `session:deleteDir`: drop every artifact card the session owned and fold the count
 * into the folder-delete result.
 *
 * `deleteSessionDir` alone leaves the cards in the index: the folder (and the session row) go away
 * while `artifact:list` keeps listing a draft card nothing can open or delete any more (QA14 M23).
 * The cards are dropped even when `removed` is false — that is the aftermath of a folder an external
 * holder (Defender, cloud sync) pinned on a previous pass, and the card must not outlive it.
 */
export async function deleteSessionAssets(
  sessionId: string,
  dir: DeleteSessionResult,
): Promise<DeleteSessionResult & { artifactsRemoved: number }> {
  const cards = await deleteArtifactsBySession(sessionId)
  // #200: a blob written by an ingest that lost the race with this delete has no
  // index row, so the loop above cannot see it. Grace window so a LIVE import on
  // another session is not collaterally removed.
  try {
    sweepOrphanArtifactBlobs(60_000)
  } catch {
    /* hygiene must never fail the delete */
  }
  return { ...dir, artifactsRemoved: cards }
}
