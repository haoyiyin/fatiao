import { join, resolve, basename, normalize, isAbsolute, sep, relative, dirname, extname, win32 as pathWin32 } from 'path'
import { createHash } from 'crypto'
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
  realpathSync,
  lstatSync,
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

// ── Search index lifecycle hook (issue #233) ──
//
// The host search index is a decoupled observer: it must NOT be imported here
// (search imports this module for reads, so a direct import would be a cycle).
// `search/index.ts` installs one hook at boot; every write path below announces
// the save/delete so the index stays consistent without store.ts knowing where
// the index lives.
export type ArtifactIndexEvent =
  | { type: 'save'; doc: ArtifactDocumentType }
  | { type: 'delete'; id: string }

let artifactIndexHook: ((event: ArtifactIndexEvent) => void) | null = null

/** Install (or clear) the single search-index observer. Last writer wins. */
export function setArtifactIndexHook(fn: ((event: ArtifactIndexEvent) => void) | null): void {
  artifactIndexHook = fn
}

function emitArtifactIndex(event: ArtifactIndexEvent): void {
  try {
    artifactIndexHook?.(event)
  } catch {
    /* best-effort: the index must never break a save/delete */
  }
}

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
 * 产物**卡**（index.json + `<id>.json` doc）的唯一根：`dataRoot/library/`。
 * 这个目录里只放卡，一个字节都不放 —— id 命名的字节文件跟着拥有它的会话走
 * （见 `bytesDirForSession`）。
 */
export function artifactStoreDir(): string {
  return join(ensureDataRoot(), 'library')
}

/** 会话目录里存 id 命名字节文件的子目录名。 */
const ARTIFACT_BYTES_DIRNAME = '.artifacts'

/** 没有 index 行时（tooling / legacy）的字节落点，按 id 的 sha1 分桶。 */
const UNKNOWN_BYTES_ROOT = '.artifacts-unknown'

/**
 * 拥有某个 artifact id 命名字节文件的目录：`<会话存储目录>/.artifacts`。
 *
 * 会话存储目录 = `resolveSessionAbsolutePath(sessionId)`，永远是
 * `dataRoot/sessions/<relativeDir>`（projectPath 会话也一样 —— 用户的项目文件夹不当存储）。
 * 没有 index 行时退回 `dataRoot/sessions/.artifacts-unknown/<sha1 前 16 位>/.artifacts`：
 * 确定性（同一个 id 每次解析到同一个目录），且两个未知 id 不会撞同一个目录。
 *
 * `setArtifactDataRoot` 没被调用过时用 `FATIAO_DATA_ROOT`：这个函数在工具/自检里
 * 也会被调用，不能只认进程内的那一份状态。
 */
export function bytesDirForSession(sessionId: string): string {
  const abs = trySessionDir(sessionId)
  if (abs) return join(abs, ARTIFACT_BYTES_DIRNAME)
  const key = createHash('sha1').update(String(sessionId ?? '')).digest('hex').slice(0, 16)
  return join(resolveDataRoot(), 'sessions', UNKNOWN_BYTES_ROOT, key, ARTIFACT_BYTES_DIRNAME)
}

/** dataRoot：进程内设置优先，退回 `FATIAO_DATA_ROOT`（无则不抛错的那条路仍走 ensureDataRoot）。 */
function resolveDataRoot(): string {
  if (dataRoot) return dataRoot
  const fromEnv = process.env['FATIAO_DATA_ROOT']
  if (fromEnv) return fromEnv
  return ensureDataRoot()
}

/** 会话存储目录，解析不出（无 index 行 / 脏 id / sessions 未初始化）⇒ null。 */
function trySessionDir(sessionId: string): string | null {
  if (typeof sessionId !== 'string' || !sessionId) return null
  try {
    return resolveSessionAbsolutePath(sessionId)
  } catch {
    return null
  }
}

/**
 * 这个 id 的字节目录；index 行与 doc 都没有（未知产物）⇒ null。
 * 顺序固定：index 行 → doc 里的 `sessionId`（index 丢行时 doc 还在）。
 */
export function bytesDirOfArtifact(id: string): string | null {
  const safe = assertSafeArtifactId(id)
  const sessionId = ownerSessionIdOf(safe)
  return sessionId ? bytesDirForSession(sessionId) : null
}

/**
 * 内部唯一入口：给了 sessionId 就用它，否则从 index 行 / doc 反查；
 * 反查不到时按 artifact id 自己分桶（写和读都会落到同一处，绝不会落到会话交付物旁边）。
 */
function bytesDirFor(id: string, sessionId?: string): string {
  const safe = assertSafeArtifactId(id)
  if (sessionId) return bytesDirForSession(sessionId)
  return bytesDirForSession(ownerSessionIdOf(safe) ?? `artifact:${safe}`)
}

/** 拥有这个 artifact 的 sessionId：index 行优先，其次 doc 字段；都读不出 ⇒ null。 */
function ownerSessionIdOf(id: string): string | null {
  try {
    const row = loadIndex().items.find((it) => it.id === id)
    if (row && typeof row.sessionId === 'string' && row.sessionId) return row.sessionId
  } catch {
    // 索引读不出（dataRoot 未就绪 / 坏 json）→ 继续看 doc
  }
  try {
    const fp = docPath(id)
    if (!existsSync(fp)) return null
    const raw = JSON.parse(readFileSync(fp, 'utf-8')) as { sessionId?: unknown }
    return typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : null
  } catch {
    return null
  }
}

/**
 * 一个 id 命名字节文件的 dataRoot 相对 REF（存进 `content.previewRef` / `fidelityPdfRef` /
 * `originalRef` / 返回的 `pdfFile` 的那种形状）：
 * `sessions/<relativeDir>/.artifacts/<id>.pdf`。
 */
export function artifactByteRef(id: string, fileName: string, sessionId?: string): string {
  const safe = assertSafeArtifactId(id)
  if (!fileName || fileName !== basename(fileName) || /[\\/]/.test(fileName)) {
    throw new Error('Invalid artifact byte file name')
  }
  const root = resolveDataRoot()
  const abs = join(bytesDirFor(safe, sessionId), fileName)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Artifact byte ref escapes data root')
  }
  return rel.replace(/\\/g, '/')
}

/**
 * Case-aware path containment. Windows paths are case-insensitive (drive letter and
 * folder casing both vary), while POSIX paths are case-sensitive. The platform is
 * injectable so the Windows behaviour is testable on a Linux worker.
 */
export function isPathContained(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32' || platform === 'darwin') {
    // Windows NTFS and macOS APFS (default) are case-insensitive; fold case + Unicode (NFC)
    // so `<dataRoot>/Agent/credentials.enc` cannot slip past `agent` on either host.
    const fold = (p: string): string => {
      const n = platform === 'win32' ? pathWin32.normalize(p) : normalize(p)
      return n.normalize('NFC').toLowerCase()
    }
    const c = fold(candidate)
    const r = fold(root)
    if (c === r) return true
    const s = platform === 'win32' ? '\\' : sep
    const prefix = r.endsWith(s) ? r : r + s
    return c.startsWith(prefix)
  }
  const c = normalize(candidate)
  const r = normalize(root)
  if (c === r) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return c.startsWith(prefix)
}

/** Sensitive host-owned paths under dataRoot that artifact resolution must never reach. */
const SENSITIVE_DATA_ROOT_DIRS = ['agent', 'channels', 'bots', 'logs']
const SENSITIVE_DATA_ROOT_FILES = ['settings.json', 'llm.json', 'mcp.json', 'bots.json']

function isSensitiveDataRootPath(
  abs: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  for (const rel of SENSITIVE_DATA_ROOT_DIRS) {
    if (isPathContained(abs, join(root, rel), platform)) return true
  }
  for (const rel of SENSITIVE_DATA_ROOT_FILES) {
    if (isPathContained(abs, join(root, rel), platform)) return true
  }
  return false
}

function lstatExists(fp: string): boolean {
  try {
    lstatSync(fp)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a path's real location for containment checks. Missing leaf paths project
 * through their nearest existing ancestor so a symlinked parent still cannot escape.
 * A broken/unreadable symlink returns `ok: false` so callers fail closed.
 */
function resolveRealPathState(
  fp: string,
): { ok: boolean; real: string } {
  const norm = normalize(fp)
  try {
    return { ok: true, real: normalize(realpathSync.native(norm)) }
  } catch {
    // lstat succeeds on a broken symlink (realpath fails) — fail closed.
    if (lstatExists(norm)) return { ok: false, real: norm }
    let cur = dirname(norm)
    const suffix: string[] = [basename(norm)]
    while (cur && cur !== dirname(cur)) {
      try {
        const realAncestor = normalize(realpathSync.native(cur))
        return { ok: true, real: join(realAncestor, ...suffix.reverse()) }
      } catch {
        if (lstatExists(cur)) return { ok: false, real: norm }
        suffix.push(basename(cur))
        cur = dirname(cur)
      }
    }
    return { ok: true, real: norm }
  }
}

/** Resolve a user/agent-supplied path under dataRoot; reject escapes (image artifact paths). */
export function resolveArtifactPath(userPath: string): string {
  const root = ensureDataRoot()
  const abs = isAbsolute(userPath) ? userPath : join(root, userPath)
  const norm = normalize(abs)
  if (!isPathContained(norm, root)) {
    throw new Error('Path escapes data root')
  }
  if (isSensitiveDataRootPath(norm, root)) {
    throw new Error('Path escapes data root')
  }
  const rootReal = resolveRealPathState(root).real
  const realState = resolveRealPathState(norm)
  if (
    !realState.ok ||
    !isPathContained(realState.real, rootReal) ||
    isSensitiveDataRootPath(realState.real, rootReal)
  ) {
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
  const rootReal = normalize(resolveRealPathState(dataRoot).real)
  const rootsReal = roots.map((r) => normalize(resolveRealPathState(r).real))
  const inRoots = (abs: string): boolean => roots.some((r) => isPathContained(abs, r))
  const inDataRoot = (abs: string): boolean => isPathContained(abs, dataRoot)
  const realInRoots = (abs: string): boolean => rootsReal.some((r) => isPathContained(abs, r))
  const realInDataRoot = (abs: string): boolean => isPathContained(abs, rootReal)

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

  const legalCandidates: string[] = []
  let blockedExisting = false
  for (const abs of candidates) {
    const entryExists = lstatExists(abs)
    const lexicallyAllowed =
      (inRoots(abs) || inDataRoot(abs)) && !isSensitiveDataRootPath(abs, dataRoot)
    if (!lexicallyAllowed) {
      if (entryExists) blockedExisting = true
      continue
    }
    const realState = resolveRealPathState(abs)
    const realAllowed =
      realState.ok &&
      (realInRoots(realState.real) || realInDataRoot(realState.real)) &&
      !isSensitiveDataRootPath(realState.real, rootReal)
    if (!realAllowed) {
      if (entryExists) blockedExisting = true
      continue
    }
    if (entryExists) return abs
    legalCandidates.push(abs)
  }
  if (blockedExisting) throw new Error('Path escapes session directory')
  const fallback = legalCandidates[0]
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
 * Absolute path of the real file a `file` artifact owns (its `content.path`), when it is
 * currently jailed-resolvable. Null otherwise. Used by delete/rename so the Library also owns
 * the file's lifecycle, but ONLY inside the artifact's own session tree (see
 * `isInsideSessionTree`).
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
 * Absolute session storage dir for an artifact's owner, or null when it cannot be resolved.
 * This — NOT `projectPath` — is "this artifact's own tree": a project-bound session's own file
 * lives in the user's folder and must never be deleted or renamed by us.
 */
function sessionTreeOf(sessionId: string | undefined): string | null {
  if (!sessionId) return null
  const abs = trySessionDir(sessionId)
  return abs ? normalize(abs) + sep : null
}

/** True when `abs` lives inside THIS session's storage tree. */
function isInsideSessionTree(abs: string, sessionId: string | undefined): boolean {
  const root = sessionTreeOf(sessionId)
  if (!root) return false
  return isPathContained(abs, root)
}

/**
 * Stored-ref form of an absolute path for artifact `sessionId`, mirroring `validateFileContent`
 * in `artifact/tools.ts`: under dataRoot ⇒ dataRoot-relative, otherwise session-cwd-relative.
 */
function storeRefFor(target: string, sessionId: string): string {
  const root = resolveDataRoot()
  const rel = relative(root, target)
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.replace(/\\/g, '/')
  let cwd = root
  try {
    cwd = resolveSessionCwd(sessionId, root)
  } catch {
    // no session index / dataRoot not ready → keep the dataRoot-relative answer if any
  }
  const relCwd = relative(cwd, target)
  return (relCwd && !relCwd.startsWith('..') ? relCwd : basename(target)).replace(/\\/g, '/')
}

/**
 * Delete the real file a `file` artifact points at — but ONLY when it lives inside THIS
 * artifact's session tree. A projectPath session's file is the user's own: the doc/index row
 * still goes, the bytes stay.
 */
function deleteOwnedFileIfPresent(doc: ArtifactDocumentType | null): void {
  if (!doc) return
  try {
    const fp = ownedFilePathAbs(doc)
    if (!fp) return
    if (isInsideSessionTree(fp, doc.sessionId)) tryUnlinkSync(fp)
  } catch {
    // never fail the delete over the owned file
  }
}

/** Unlink a PDF artifact's data + hash cache files together. */
function tryUnlinkPdfFiles(id: string, sessionId?: string): void {
  const pdf = pdfPath(id, sessionId)
  tryUnlinkSync(pdf)
  tryUnlinkSync(`${pdf}.mdhash`)
  tryUnlinkSync(`${pdf}.htmlhash`)
}

/** Absolute filesystem paths for an office artifact's preview cache files. */
export function officePreviewPaths(
  id: string,
  sessionId?: string,
): {
  html: string
  srchash: string
  thumb: (n: number) => string
  thumbHash: string
} {
  const safe = assertSafeArtifactId(id)
  const dir = bytesDirFor(safe, sessionId)
  return {
    html: join(dir, `${safe}.html`),
    srchash: join(dir, `${safe}.html.srchash`),
    // Slide 缩略图缓存：独立 hash 文件，避免污染 html.srchash 的 HTML 缓存键。
    thumb: (n: number) => {
      if (!Number.isInteger(n) || n < 1 || n > 50) {
        throw new Error('Invalid slide page')
      }
      return join(dir, `${safe}.slide-${n}.png`)
    },
    thumbHash: join(dir, `${safe}.thumbs.srchash`),
  }
}

/** Unlink slide PNG thumbs + thumbs.srchash for one artifact (HTML cache untouched). */
export function tryUnlinkOfficeThumbs(id: string, sessionId?: string): void {
  const safe = assertSafeArtifactId(id)
  const { thumbHash } = officePreviewPaths(safe, sessionId)
  tryUnlinkSync(thumbHash)
  // 批量删除 `<id>.slide-N.png` 缩略图（含历史页码），逐个吞错。
  try {
    const dir = bytesDirFor(safe, sessionId)
    const slideRe = new RegExp(`^${safe.replace(/\./g, '\\.')}\\.slide-\\d+\\.png$`)
    for (const name of readdirSync(dir)) {
      if (slideRe.test(name)) tryUnlinkSync(join(dir, name))
    }
  } catch {
    // swallow — bytes dir may be missing
  }
}

/** Unlink preferFile preview spill file (`<id>.preview.html`) if present. */
export function tryUnlinkPreviewFile(id: string, sessionId?: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    tryUnlinkSync(join(bytesDirFor(safe, sessionId), `${safe}.preview.html`))
  } catch { /* swallow */ }
}

/**
 * Unlink the P1-D1 fidelity PDF (`<id>.fidelity.pdf`). Deleting the card must not leave a
 * copy of somebody else's document on disk — the bypass product is ours to clean up.
 */
export function tryUnlinkFidelityPdf(id: string, sessionId?: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    tryUnlinkSync(join(bytesDirFor(safe, sessionId), `${safe}.fidelity.pdf`))
  } catch { /* swallow */ }
}

/**
 * Unlink the preserved ORIGINAL copy of an imported Office file (`<id>.orig.<ext>`). Deleting
 * the card must not leave a copy of somebody else's document on disk — same rationale as
 * `tryUnlinkFidelityPdf`. The suffix varies by source format, so scan the bytes dir for the
 * `<id>.orig` prefix (the dot in the prefix keeps `art_1.orig*` from matching `art_10.orig*`).
 */
export function tryUnlinkPreservedOriginal(id: string, sessionId?: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    const dir = bytesDirFor(safe, sessionId)
    const prefix = `${safe}.orig`
    for (const name of readdirSync(dir)) {
      if (name.startsWith(prefix)) tryUnlinkSync(join(dir, name))
    }
  } catch { /* swallow — bytes dir may be missing */ }
}

/** Unlink media sidecar dir for an artifact (`<id>.media/`). Non-fatal if missing. */
export function tryUnlinkMediaDir(id: string, sessionId?: string): void {
  try {
    const safe = assertSafeArtifactId(id)
    const dir = join(bytesDirFor(safe, sessionId), `${safe}.media`)
    rmSync(dir, { recursive: true, force: true })
  } catch { /* swallow */ }
}

/** Unlink an office artifact's preview cache files together (html, hashes, slide thumbs). */
export function tryUnlinkOfficeFiles(id: string, sessionId?: string): void {
  const { html, srchash } = officePreviewPaths(id, sessionId)
  tryUnlinkSync(html)
  tryUnlinkSync(srchash)
  tryUnlinkOfficeThumbs(id, sessionId)
}

/** Absolute filesystem path for a PDF artifact file (inside its session's `.artifacts/`). */
export function pdfPath(id: string, sessionId?: string): string {
  const safe = assertSafeArtifactId(id)
  return join(bytesDirFor(safe, sessionId), `${safe}.pdf`)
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
  const dir = resolve(artifactStoreDir())
  const fp = resolve(dir, `${safe}.json`)
  const expected = join(dir, `${safe}.json`)
  if (resolve(fp) !== resolve(expected)) {
    throw new Error('Invalid artifact id path')
  }
  return fp
}

function indexPath(): string {
  return join(artifactStoreDir(), 'index.json')
}

// ── Index helpers ──

const EMPTY_INDEX: ArtifactIndex = { version: INDEX_VERSION, items: [] }

interface IndexLoadState {
  status: 'ok' | 'missing' | 'unreadable'
  index: ArtifactIndex
  error?: unknown
}

/**
 * Distinguish a genuinely absent index (fresh dataRoot) from a corrupt or
 * transiently locked one. Treating an unreadable index as "empty" wipes blobs in
 * sweeps and clobbers the whole index on the next write.
 */
function loadIndexState(): IndexLoadState {
  const fp = indexPath()
  let raw: string
  try {
    raw = readFileSync(fp, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'missing', index: { version: INDEX_VERSION, items: [] } }
    }
    return { status: 'unreadable', index: { version: INDEX_VERSION, items: [] }, error: err }
  }
  try {
    const json = JSON.parse(raw) as unknown
    if (
      json === null ||
      typeof json !== 'object' ||
      Array.isArray(json) ||
      !Array.isArray((json as { items?: unknown }).items)
    ) {
      return {
        status: 'unreadable',
        index: { version: INDEX_VERSION, items: [] },
        error: new Error('Invalid artifact index: items must be an array'),
      }
    }
    const record = json as { version?: unknown; items: ArtifactMetaType[] }
    const version =
      typeof record.version === 'number' ? record.version : INDEX_VERSION
    return { status: 'ok', index: { version, items: record.items } }
  } catch (err) {
    return { status: 'unreadable', index: { version: INDEX_VERSION, items: [] }, error: err }
  }
}

/** Safe read-only view: unreadable/missing indexes degrade to an empty list, never throw. */
function loadIndex(): ArtifactIndex {
  const state = loadIndexState()
  return state.status === 'ok' ? state.index : { ...EMPTY_INDEX, items: [] }
}

function assertIndexWritable(state: IndexLoadState): ArtifactIndex {
  if (state.status === 'unreadable') {
    const detail =
      state.error instanceof Error ? state.error.message : String(state.error ?? 'unknown error')
    throw new Error(
      `Artifact index is unreadable; refusing to overwrite ${indexPath()} (${detail})`,
    )
  }
  return state.index
}

function saveIndex(idx: ArtifactIndex): void {
  const dir = artifactStoreDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  // 原子写：崩溃/写满不会留下半截 index.json（旧行为是裸 writeFileSync，损坏后 loadIndex 静默空索引）。
  writeFileAtomicSync(indexPath(), JSON.stringify(idx, null, 2))
}

function upsertIndexEntry(meta: ArtifactMetaType): void {
  const idx = assertIndexWritable(loadIndexState())
  const pos = idx.items.findIndex((it) => it.id === meta.id)
  if (pos >= 0) {
    idx.items[pos] = meta
  } else {
    idx.items.push(meta)
  }
  saveIndex(idx)
}

function removeIndexEntry(id: string): void {
  const idx = assertIndexWritable(loadIndexState())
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
      emitArtifactIndex({ type: 'save', doc })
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
  const dir = artifactStoreDir()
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
  emitArtifactIndex({ type: 'save', doc })
  return Promise.resolve(meta)
}

export function deleteArtifact(id: string): Promise<boolean> {
  const safe = assertSafeArtifactId(id)
  const fp = docPath(safe)
  try {
    // ORDERING TRAP: the doc carries the owner sessionId, and the bytes dir is resolved from
    // it. Resolve BEFORE the doc goes away, or `bytesDirFor` falls back to the unknown-id dir
    // and every `<id>.*` byte file in the session survives the delete.
    const doc = loadDoc(safe)
    const sessionId = doc?.sessionId ?? ownerSessionIdOf(safe) ?? undefined
    if (existsSync(fp)) unlinkSync(fp)
    tryUnlinkPdfFiles(safe, sessionId)
    tryUnlinkOfficeFiles(safe, sessionId)
    tryUnlinkPreviewFile(safe, sessionId)
    tryUnlinkFidelityPdf(safe, sessionId)
    tryUnlinkPreservedOriginal(safe, sessionId)
    tryUnlinkMediaDir(safe, sessionId)
    deleteOwnedFileIfPresent(doc)
    removeIndexEntry(safe)
    emitArtifactIndex({ type: 'delete', id: safe })
    return Promise.resolve(true)
  } catch {
    return Promise.resolve(false)
  }
}

/**
 * Drop every artifact card owned by `sessionId` together with the bytes each one owns.
 *
 * `sessionId` is passed into every unlink so the bytes dir never depends on the index row that
 * this very loop is removing (DATA-SAFETY GUARD #2: a session delete takes its artifacts AND
 * their bytes, and nothing else).
 */
export function deleteArtifactsBySession(sessionId: string): Promise<number> {
  const meta = getArtifactBySession(sessionId)
  let count = 0
  for (const m of meta) {
    try {
      const doc = loadDoc(m.id)
      const owner = doc?.sessionId ?? sessionId
      const fp = docPath(m.id)
      if (existsSync(fp)) unlinkSync(fp)
      tryUnlinkPdfFiles(m.id, owner)
      tryUnlinkOfficeFiles(m.id, owner)
      tryUnlinkPreviewFile(m.id, owner)
      tryUnlinkFidelityPdf(m.id, owner)
      tryUnlinkPreservedOriginal(m.id, owner)
      tryUnlinkMediaDir(m.id, owner)
      deleteOwnedFileIfPresent(doc)
      removeIndexEntry(m.id)
      emitArtifactIndex({ type: 'delete', id: m.id })
      count++
    } catch {
      // continue
    }
  }
  return Promise.resolve(count)
}

/**
 * The Library's data source: every artifact, all sessions, newest first — exactly
 * `listArtifactMeta()` with no filter. A named export so the IPC layer can say "all" instead of
 * relying on the optional-arg default.
 */
export function listArtifactMetaAll(): ArtifactMetaType[] {
  return listArtifactMeta()
}

/**
 * Cheap row liveness probe for the Library list path: does the artifact's JSON doc exist on disk?
 * A sync `existsSync` on purpose — `loadArtifact` per row would parse megabytes of JSON on the
 * main thread for a list of thousands. (The doc can still be corrupt; `exists` is only the
 * list-level probe. Opening a row runs the full parse, exactly as before.)
 */
export function artifactDocExists(id: string): boolean {
  try {
    return existsSync(docPath(id))
  } catch {
    return false
  }
}

/** Result of a rename: `fileRenamed: false` means the index/doc title moved only. */
export interface RenameArtifactResult {
  ok: boolean
  meta: ArtifactMetaType
  /** true when an owned on-disk file was also renamed (files inside this session's tree only) */
  fileRenamed: boolean
  /** true when the owned file lives outside the session tree and was deliberately kept */
  fileKept?: boolean
}

/**
 * Rename an artifact: the index title, the doc title, and — when the artifact OWNS a real file
 * inside its own session tree — that file on disk too (`<name><ext>` beside its old location,
 * `_1` collision suffix, `content.path` / `sourcePath` rewritten to the stored-ref form).
 * A file outside that tree (a projectPath session's own folder) is never touched — only the
 * titles move.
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
    if (isInsideSessionTree(fp, doc.sessionId)) {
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
          const ref = storeRefFor(target, doc.sessionId)
          const rewrite = (p: unknown): unknown => (typeof p === 'string' && p ? ref : p)
          if (doc.content.format === 'file' && typeof (doc.content as { path?: unknown }).path === 'string') {
            ;(doc.content as { path: string }).path = rewrite((doc.content as { path: string }).path) as string
          }
          if (typeof doc.sourcePath === 'string' && doc.sourcePath) doc.sourcePath = ref
        } catch {
          // rename failed (held / readonly): titles still move, file stays
        }
      }
    } else {
      // a projectPath session's file lives in the user's folder — never touched.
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
  emitArtifactIndex({ type: 'save', doc })
  return { ok: true, meta, fileRenamed, ...(fileKept ? { fileKept: true } : {}) }
}

/**
 * Remove artifact blob files whose id is NOT in the index (QA-1029c #200).
 *
 * `deleteArtifactsBySession` walks the INDEX, so a blob written by an ingest that lost the race
 * with the session delete — the `file` card copies its bytes to `<id>.pdf` BEFORE anything writes
 * the index row — is invisible to that loop and survives on disk with nothing pointing at it. Same
 * for the aftermath of a crash between the copy and `saveArtifact`. Nothing in the UI can ever
 * delete such a file, so it leaks for the life of the data root.
 *
 * `minAgeMs` protects a concurrent import's not-yet-indexed blob: at boot nothing can be in
 * flight, so 0 is correct there; after a delete a short grace window is. A held file (Windows AV /
 * cloud sync) is simply retried on the next pass.
 *
 * The store root holds ONLY docs now (`index.json` + `<id>.json`), so a leftover here is either a
 * doc or the debris of the pre-#214 layout. DATA-SAFETY GUARD #1: only an id-named blob may be
 * removed — a dot-less name is never touched (a legacy `files/` / `slides/` DIRECTORY would
 * otherwise be recursively wiped at boot).
 */
/**
 * A blob name belongs to a live artifact when the live id is the whole name or a
 * dot-delimited prefix. This preserves ids that themselves contain dots (e.g.
 * `art.v1.2` + `.pdf`) instead of truncating at the first dot.
 */
function blobNameMatchesLive(name: string, live: Set<string>): boolean {
  if (live.has(name)) return true
  for (let dot = name.indexOf('.'); dot >= 0; dot = name.indexOf('.', dot + 1)) {
    if (live.has(name.slice(0, dot))) return true
  }
  return false
}

export function sweepOrphanArtifactBlobs(minAgeMs = 0, now: number = Date.now()): number {
  let dir: string
  try {
    dir = artifactStoreDir()
  } catch {
    return 0
  }
  if (!existsSync(dir)) return 0
  const indexState = loadIndexState()
  if (indexState.status === 'unreadable') return 0
  const live = new Set(indexState.index.items.map((it) => it.id))
  let removed = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const name = ent.name
    // `index.json` itself and the atomic-write temps (`.index.json.<pid>.<n>.tmp`).
    if (name === 'index.json' || name.startsWith('.')) continue
    const dot = name.indexOf('.')
    // No dot ⇒ not an id-named blob (a legacy directory) ⇒ never removed by a sweep.
    if (dot < 0) continue
    if (blobNameMatchesLive(name, live)) continue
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
 * Sweep ONE session's `.artifacts/` against the index (no global boot walk of session dirs).
 *
 * DATA-SAFETY GUARD #1: a sweep may only remove an id-named artifact byte. Everything the user
 * (or the agent) produced for this session — `report.md`, `deck/`, `uploads/` — sits one level
 * ABOVE `.artifacts/` and is never visited; inside `.artifacts/` a dot-less name is skipped for
 * the same reason as in `sweepOrphanArtifactBlobs`.
 */
export function sweepSessionArtifactBlobs(
  sessionId: string,
  minAgeMs = 0,
  now: number = Date.now(),
): number {
  const dir = bytesDirForSession(sessionId)
  if (!existsSync(dir)) return 0
  const indexState = loadIndexState()
  if (indexState.status === 'unreadable') return 0
  const live = new Set(
    indexState.index.items
      .filter((it) => it.sessionId === sessionId)
      .map((it) => it.id),
  )
  let removed = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const name = ent.name
    if (name.startsWith('.')) continue
    const dot = name.indexOf('.')
    if (dot < 0) continue
    if (blobNameMatchesLive(name, live)) continue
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
 * Second half of `session:deleteDir`: drop every artifact card the session owned, its bytes, and
 * fold the count into the folder-delete result.
 *
 * `deleteSessionDir` alone leaves the cards in the index: the folder (and the session row) go
 * away while `artifact:list` keeps listing a draft card nothing can open or delete any more
 * (QA14 M23). The cards are dropped even when `removed` is false — that is the aftermath of a
 * folder an external holder (Defender, cloud sync) pinned on a previous pass, and the card must
 * not outlive it.
 *
 * Bytes die with the session (issue #214, accepted): the cards loop already unlinks each
 * artifact's own byte files; the session sweep then takes the leftovers of a blob written by an
 * ingest that lost the race (no index row ⇒ the loop cannot see it). Grace window so a LIVE
 * import on the SAME session is not collaterally removed.
 */
export async function deleteSessionAssets(
  sessionId: string,
  dir: DeleteSessionResult,
): Promise<DeleteSessionResult & { artifactsRemoved: number }> {
  const cards = await deleteArtifactsBySession(sessionId)
  try {
    sweepSessionArtifactBlobs(sessionId, 60_000)
  } catch {
    /* hygiene must never fail the delete */
  }
  return { ...dir, artifactsRemoved: cards }
}
