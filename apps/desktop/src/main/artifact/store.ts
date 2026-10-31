import { join, resolve, basename, normalize, isAbsolute, sep, dirname, extname, relative } from 'path'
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
import { exportFileName } from './export'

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

/**
 * One global artifact surface on disk (issue #192): every artifact byte lives
 * under `dataRoot/library/`. The old `dataRoot/artifacts/` is gone after the
 * one-time boot migration (`library/migrate.ts`); this helper is the single
 * seam a future rename goes through.
 */
export function artifactStoreDir(): string {
  return join(ensureDataRoot(), 'library')
}

/** Kept for the internal call sites below (docs, blobs, index, media). */
function artifactsDir(): string {
  return artifactStoreDir()
}

/**
 * Rewrite one legacy dataRoot-relative artifact path to its post-#192 home.
 *
 * Before the migration every durable artifact product was `artifacts/<x>`
 * (blobs, `previewRef`, `fidelityPdfRef`, `originalRef`, generated `pdfFile`,
 * media) while the artifact DOC lived in `artifacts/<id>.json`. #192 moved the
 * whole store to `library/`, so a stale ref recorded by an old doc — or a ref
 * still minted by a producer that was not converted — has to land on
 * `library/<x>`. Anchored on the `artifacts/` prefix only: `sessions/…` and
 * `library/…` refs pass through untouched.
 */
export function shiftLegacyArtifactRef(p: string): string {
  if (isAbsolute(p)) return p
  const norm = p.replace(/\\/g, '/').replace(/^\.\//, '')
  if (norm === 'artifacts') return 'library'
  return norm.startsWith('artifacts/') ? 'library/' + norm.slice('artifacts/'.length) : p
}

/** Resolve a user/agent-supplied path under dataRoot; reject escapes (image artifact paths). */
export function resolveArtifactPath(userPath: string): string {
  const root = ensureDataRoot()
  const shifted = shiftLegacyArtifactRef(userPath)
  const abs = isAbsolute(shifted) ? shifted : join(root, shifted)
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
  // legacy dataRoot-relative paths keep working, and the post-#192 session tree
  // lives under dataRoot/library/files/<id> — covered by the dataRoot bound.
  const roots: string[] = []
  const storageDir = resolveSessionAbsolutePath(sessionId)
  if (storageDir) roots.push(storageDir)
  const sessionCwd = resolveSessionCwd(sessionId, dataRoot)
  if (sessionCwd && !roots.includes(sessionCwd)) roots.push(sessionCwd)

  // §2.4 old-layout read fallback: a doc written BEFORE the #192 migration
  // stores `sessions/<relativeDir>/uploads/a.png` (dataRoot-relative). After the
  // move the same bytes live at `library/files/<sid>/uploads/a.png`, so that one
  // legacy form is re-pointed at the migrated location and probed FIRST — the
  // pre-migration path stays the second candidate ("first existing wins" is
  // unchanged). The rewrite is anchored on THIS session's relativeDir: shifting
  // any other `sessions/` prefix would map one session's path onto another's.
  const relDir = String(entry.relativeDir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const legacyToMigrated = (abs: string): string | null => {
    if (!relDir) return null
    const from = normalize(join(dataRoot, 'sessions', relDir)) + sep
    const n = normalize(abs)
    if (!n.startsWith(from)) return null
    return normalize(join(dataRoot, 'library', 'files', sessionId)) + sep + n.slice(from.length)
  }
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
    const abs = normalize(userPath)
    const migrated = legacyToMigrated(abs)
    if (migrated) candidates.push(migrated)
    candidates.push(abs)
  } else {
    // A staged upload path is the one form that cannot be served as stored after the
    // first send: try the moved copy in the session folder first, then the staging
    // file itself (still there while the session has not been sent yet).
    const rewritten = rewriteStagedArtifactPath(userPath, sessionId, storageDir)
    if (rewritten) candidates.push(rewritten)
    // #192: a legacy `artifacts/<x>` ref (pre-migration doc, or a producer that still
    // mints that form) points at `library/<x>` now. An `artifacts/`-rooted path is
    // never cwd-relative, so it short-circuits the cwd joins below.
    const shifted = shiftLegacyArtifactRef(userPath)
    if (shifted !== userPath) {
      candidates.push(normalize(join(dataRoot, shifted)))
      return firstExistingOr(candidates, inRoots, inDataRoot)
    }
    // §2.4: the migrated location of a legacy dataRoot-relative path first, then
    // the cwd-relative joins (what the agent writes), then the legacy path itself.
    const dataRootJoin = normalize(join(dataRoot, userPath))
    const migrated = legacyToMigrated(dataRootJoin)
    if (migrated) candidates.push(migrated)
    for (const r of roots) candidates.push(normalize(join(r, userPath)))
    candidates.push(dataRootJoin)
  }
  return firstExistingOr(candidates, inRoots, inDataRoot)
}

/** First legal candidate that exists; else the first legal one; else the jail error. */
function firstExistingOr(
  candidates: string[],
  inRoots: (abs: string) => boolean,
  inDataRoot: (abs: string) => boolean,
): string {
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

/**
 * Absolute path of the real file a `file`-format artifact owns (its
 * `content.path`), when it is currently jailed-resolvable. Null otherwise.
 * Used by delete/rename so the Library owns the file's lifecycle too (#192).
 */
function ownedFilePathAbs(doc: ArtifactDocumentType): string | null {
  if (doc.content.format !== 'file') return null
  const raw = (doc.content as { path?: unknown }).path
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return null
  try {
    const abs = resolveArtifactPathForSession(raw, doc.sessionId)
    return existsSync(abs) ? abs : null
  } catch {
    return null
  }
}

/**
 * Delete the real file a `file` artifact points at — but ONLY when it lives
 * inside `library/` (#192 `library:delete` contract: a projectPath session's
 * file is the user's own and is never touched; the doc/index row still goes).
 */
function deleteArtifactOwnedFileIfPresent(id: string): void {
  try {
    const doc = loadDoc(id)
    if (!doc) return
    const fp = ownedFilePathAbs(doc)
    if (!fp) return
    const libRoot = normalize(artifactStoreDir() + sep)
    if (normalize(fp).startsWith(libRoot)) tryUnlinkSync(fp)
  } catch {
    // never fail the delete over the owned file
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

/**
 * The Library's data source (issue #192): every artifact, all sessions, newest
 * first — exactly `listArtifactMeta()` with no filter. A named export so the
 * IPC layer can say "all" instead of relying on the optional-arg default.
 */
export function listArtifactMetaAll(): ArtifactMetaType[] {
  return listArtifactMeta()
}

/**
 * Cheap row liveness probe for the Library list path: does the artifact's JSON
 * doc exist on disk? A sync `existsSync` on purpose — `loadArtifact` per row
 * would parse megabytes of JSON on the main thread for a list of thousands.
 * (The doc can still be corrupt; `exists` is only the list-level probe.
 * Opening a row runs the full parse, exactly as before.)
 */
export function artifactDocExists(id: string): boolean {
  try {
    return existsSync(docPath(id))
  } catch {
    return false
  }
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
    // #192: when the doc carries a `file`-format content.path or sourcePath,
    // drop the real file too (a `file` card's bytes lived in the session cwd;
    // only delete when the file is inside the library tree).
    deleteArtifactOwnedFileIfPresent(id)
    return Promise.resolve(true)
  } catch {
    return Promise.resolve(false)
  }
}

/** Result of a rename: `fileRenamed: false` means the index/doc title moved only. */
export interface RenameArtifactResult {
  ok: boolean
  meta: ArtifactMetaType
  /** true when an owned on-disk file was also renamed (files under library/ only) */
  fileRenamed: boolean
  /** true when the owned file lives outside library/ and was deliberately kept */
  fileKept?: boolean
}

/**
 * Rename an artifact: the index title, the doc title, and — when the artifact
 * OWNS a real file inside `library/` — that file on disk too (`<name><ext>`
 * beside its old location, `_1` collision suffix, `content.path` rewritten).
 * A file outside `library/` (a projectPath session's own folder) is never
 * touched — only the titles move.
 */
export async function renameArtifact(id: string, newTitleRaw: string): Promise<RenameArtifactResult> {
  const safe = assertSafeArtifactId(id)
  const title = String(newTitleRaw ?? '').trim()
  if (!title || title.length > 200) throw new Error('Invalid artifact title')
  const doc = loadDoc(safe)
  if (!doc) throw new Error('Artifact not found')
  const now = Date.now()
  const fp = ownedFilePathAbs(doc)
  let fileRenamed = false
  let fileKept = false
  if (fp) {
    const libRoot = normalize(artifactStoreDir() + sep)
    if (normalize(fp).startsWith(libRoot)) {
      const dir = dirname(fp)
      const ext = extname(fp)
      const desired = exportFileName(title, ext)
      let target = join(dir, desired)
      if (normalize(target) !== normalize(fp)) {
        let n = 1
        while (existsSync(target)) {
          const stem = desired.slice(0, desired.length - ext.length)
          target = join(dir, `${stem}_${n}${ext}`)
          n++
        }
        try {
          renameSync(fp, target)
          fileRenamed = true
          const relOld = normalize(join(artifactStoreDir(), 'files')) + sep
          const rel = relative(artifactStoreDir(), target).replace(/\\/g, '/')
          const rewrite = (p: string): string => {
            // library-relative stored form: `files/<sid>/uploads/old.md` → new name
            if (p.replace(/\\/g, '/').startsWith('files/')) {
              return relative(artifactStoreDir(), target).replace(/\\/g, '/')
            }
            return p
          }
          void relOld
          if (doc.content.format === 'file' && typeof (doc.content as { path?: unknown }).path === 'string') {
            ;(doc.content as { path: string }).path = rewrite((doc.content as { path: string }).path)
          }
          if (typeof doc.sourcePath === 'string' && doc.sourcePath) doc.sourcePath = rewrite(doc.sourcePath)
        } catch {
          // rename failed (held / readonly): titles still move, file stays
        }
      }
    } else {
      // §4.4: a projectPath session's file lives in the user's folder — never touched.
      fileKept = true
    }
  }
  doc.title = title
  doc.updatedAt = now
  saveDoc(doc)
  const meta = ArtifactMeta.parse({
    id: doc.id,
    sessionId: doc.sessionId,
    format: doc.format,
    title: doc.title,
    status: doc.status,
    updatedAt: doc.updatedAt,
    sizeHint: JSON.stringify(doc.content).length,
  })
  upsertIndexEntry(meta)
  return { ok: true, meta, fileRenamed, ...(fileKept ? { fileKept: true } : {}) }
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
 *
 * #192: the store root is `library/`, which ALSO holds the session work trees
 * (`files/`) and the slides projects (`slides/`). Those are not blobs and have no
 * index row, so "no row ⇒ orphan" would recursively wipe every session's output and
 * every deck at boot — they are skipped by name (STORE_RESERVED_DIRS).
 */
const STORE_RESERVED_DIRS = new Set(['files', 'slides'])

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
    // `library/files/` + `library/slides/` are not blobs (see STORE_RESERVED_DIRS).
    if (ent.isDirectory() && STORE_RESERVED_DIRS.has(name)) continue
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
 * Second half of `session:deleteDir` — but ONLY the session's own assets.
 *
 * Product rule (issue #192 §0.4): **artifacts outlive their session.** A
 * session delete no longer touches artifact docs, blobs or index rows — the
 * Library still lists them, and delete lives in the Library alone. The result
 * shape keeps `artifactsRemoved` (always 0) so no caller changes.
 *
 * `sweepOrphanArtifactBlobs` is deliberately NOT called here (it used to clean
 * the deleted session's blobs; with artifacts surviving it would delete live
 * blobs). The boot sweep owns blob hygiene.
 */
export async function deleteSessionAssets(
  sessionId: string,
  dir: DeleteSessionResult,
): Promise<DeleteSessionResult & { artifactsRemoved: number }> {
  void sessionId
  return { ...dir, artifactsRemoved: 0 }
}
