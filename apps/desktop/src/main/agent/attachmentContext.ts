import { existsSync, readFileSync, realpathSync, statSync } from 'fs'
import { extname, isAbsolute, join, resolve, sep } from 'path'
import { getImportRoute } from '../artifact/importRouting'

/** Small inline cap: larger/binary attachments get a path note instead. */
const INLINE_MAX_BYTES = 16384

/**
 * Extensions we are willing to inline as text.
 *
 * `≤ INLINE_MAX_BYTES and no U+FFFD` is NOT proof that a file is text: a small
 * binary whose bytes happen to be valid UTF-8 (control bytes, a packed blob)
 * passed that test and was pasted into the agent's message as garbage. Inline
 * only formats that are text by construction; anything else (an Office file, an
 * archive, an image, an unknown or missing extension) gets the path note — and
 * since the note is only emitted when the file really exists, the agent can
 * still read it. Nothing is lost, only the garbage-inline path is closed.
 */
const INLINE_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.txt', '.text', '.md', '.mdx', '.markdown', '.rst', '.org', '.log',
  '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.geojson', '.yaml', '.yml',
  '.toml', '.ini', '.cfg', '.conf', '.properties', '.env', '.xml', '.svg',
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.tsx', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.c', '.h',
  '.cpp', '.hpp', '.cs', '.php', '.sh', '.bash', '.zsh', '.ps1', '.bat',
  '.cmd', '.sql', '.graphql', '.gql', '.srt', '.vtt', '.tex', '.diff', '.patch',
])

function isInlineableText(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false // no extension (Makefile, LICENSE, …) → path note
  return INLINE_TEXT_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

/**
 * Will the session-cwd import turn this attachment into an artifact card?
 *
 * `session:uploadFiles` copies the picked file into `uploads/` and then calls
 * `importSessionCwdFile`, which converts an Office input into an artifact card. Issue #20 wanted the
 * note to explain why a path is dead once the import has "consumed" the file — and this used to ask
 * the routing table's `deleteSource`. Since 2026-10-01 the import never deletes its source
 * (`deleteSource` is now always false; the app keeps a durable copy of the original instead), so
 * that field would make this branch dead code and leave the agent with a bare "不存在". The fact
 * that still holds is the routing table's `office` flag: an Office input becomes a card.
 */
function sourceConsumedByImport(name: string): boolean {
  try {
    return getImportRoute(extname(name), true).office
  } catch {
    return false
  }
}

export type AttachmentPayload = { name: string; relPath: string; size?: number }

/**
 * Resolve an attachment relPath strictly inside `sessionDir`.
 * Returns null for absolute paths, NUL bytes, `..` traversal, paths that
 * resolve (or realpath through a symlink) outside the session dir, or paths
 * that are not a regular file. A missing target degrades to the lexical
 * inside-check so the existing missing-file note still renders.
 */
export function resolveInsideSessionDir(sessionDir: string, relPath: string): string | null {
  if (!sessionDir || !relPath || relPath.includes('\0')) return null
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath.replace(/\\/g, '/'))) return null
  const segments = relPath.replace(/\\/g, '/').split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (segments.length === 0 || segments.some((seg) => seg === '..')) return null
  const base = resolve(sessionDir)
  const target = resolve(base, ...segments)
  if (target === base || !target.startsWith(base + sep)) return null
  if (existsSync(target)) {
    let realBase: string
    let realTarget: string
    try {
      realBase = realpathSync(base)
      realTarget = realpathSync(target)
    } catch {
      return null
    }
    if (realTarget === realBase || !realTarget.startsWith(realBase + sep)) return null
    // A directory (or other non-file) inside the jail is NOT inlined/read as a
    // file, but it is still "present" for the note logic: return the lexical
    // target so readFileSync surfaces EISDIR and the note reports it honestly.
    // (Symlink escapes are already rejected above via realpath.)
    try {
      if (!statSync(realTarget).isFile()) return target
    } catch {
      return target
    }
    return realTarget
  }
  return target
}

/** Exported for the agentIpc relPath gate (run/steer) — same rules as the context builder. */
export function validateAttachmentRelPath(sessionDir: string | null, relPath: string): boolean {
  if (!relPath || relPath.includes('\0')) return false
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath.replace(/\\/g, '/'))) return false
  const segments = relPath.replace(/\\/g, '/').split('/').filter((seg) => seg.length > 0 && seg !== '.')
  if (segments.length === 0 || segments.some((seg) => seg === '..')) return false
  if (!sessionDir) return true // lexical checks passed; no dir to escape yet
  return resolveInsideSessionDir(sessionDir, relPath) !== null
}

/**
 * Build the goal suffix for user attachments. Small UTF-8-clean files are
 * inlined in a fenced block; everything else gets a note telling the agent to
 * read it via the read tool (cwd = sessionCwd, relPath = uploads/<name>).
 * Never throws — a missing/unreadable file degrades to the note line.
 */
export function buildAttachmentContext(
  sessionDir: string | null,
  attachments?: AttachmentPayload[],
): string {
  if (!attachments || attachments.length === 0) return ''
  const blocks: string[] = []
  for (const a of attachments) {
    const p = sessionDir ? resolveInsideSessionDir(sessionDir, a.relPath) ?? '' : ''
    let inlined = false
    let present = false
    let readErr: string | null = null
    if (p) {
      try {
        const buf = readFileSync(p)
        present = true
        const text = buf.toString('utf8')
        if (buf.length <= INLINE_MAX_BYTES && !text.includes('\uFFFD') && isInlineableText(a.name) && isInlineableText(p)) {
          blocks.push(`## 附件: ${a.name}\n\n\`\`\`txt\n${text}\n\`\`\``)
          inlined = true
        }
      } catch (err) {
        readErr = (err as NodeJS.ErrnoException)?.code ?? 'error'
      }
    }
    if (!inlined) {
      // Issue #20: only promise a read when the file is really there. An Office
      // attachment is converted into an artifact card and its source is deleted,
      // so the old note pointed at a path that no longer exists and the agent
      // burned turns on ENOENT.
      if (present) {
        blocks.push(`[附件] ${a.name} (${a.relPath}, ${a.size ?? '?'} bytes) — 可用 read 工具按相对路径读取`)
      } else if (readErr && readErr !== 'ENOENT') {
        // There but unreadable (EISDIR/EACCES/…): do not misreport it as converted or absent.
        blocks.push(`[附件] ${a.name} — 无法用 read 读取 ${a.relPath}（${readErr}）`)
      } else if (sourceConsumedByImport(a.name)) {
        blocks.push(`[附件] ${a.name} — 已由应用转换为产物卡（会话目录中的 ${a.relPath} 已不在，无法用 read 读取）`)
      } else {
        blocks.push(`[附件] ${a.name} — 会话目录中不存在 ${a.relPath}，无法用 read 读取`)
      }
    }
  }
  return '\n\n' + blocks.join('\n\n')
}

const NOTE_SUFFIX_RE =
  /\n\n\[附件\] [^\n]* \([^,]+, (?:\d+|\?) bytes\) — 可用 read 工具按相对路径读取$/
const INLINE_SUFFIX_RE = /\n\n## 附件: [^\n]+\n\n```txt\n[\s\S]*\n```$/

const NOTE_PREFIX_RE =
  /^(?:\n\n)?\[附件\] [^\n]* \([^,]+, (?:\d+|\?) bytes\) — 可用 read 工具按相对路径读取(?:\n\n)?/
const INLINE_PREFIX_RE = /^(?:\n\n)?## 附件: [^\n]+\n\n```txt\n[\s\S]*?\n```(?:\n\n)?/
/** Issue #20: the file is gone, so the note promises no read (converted / missing). */
const NO_READ_NOTE_SUFFIX_RE = /\n\n\[附件\] [^\n]* — [^\n]*无法用 read 读取[^\n]*$/
const NO_READ_NOTE_PREFIX_RE = /^(?:\n\n)?\[附件\] [^\n]* — [^\n]*无法用 read 读取[^\n]*(?:\n\n)?/
/**
 * Single-chat `@bot` delegation note, header verbatim from `bots/a2a.ts#singleChatDelegation`.
 * Display-only: the model still receives it, the user's bubble must not. The `[A2A · `
 * reply-line requirement keeps a user sentence that merely quotes the header intact.
 */
const A2A_HOST_NOTE_SUFFIX_RE =
  /\n\n--- host: A2A replies from other bots \(not the user\) ---\n\[A2A · [\s\S]*$/

/**
 * Undo every host annotation appended to a user turn, for display only: the
 * attachment notes and the single-chat A2A delegation note. Loops because a turn
 * can carry both, in either order (attachment context is appended after the A2A note).
 */
export function stripDisplayAttachmentSuffix(text: string): string {
  if (!text) return text
  let prev: string
  let cur = text
  do {
    prev = cur
    let nxt = cur.replace(NOTE_PREFIX_RE, '')
    if (nxt !== cur) {
      cur = nxt
      continue
    }
    nxt = cur.replace(INLINE_PREFIX_RE, '')
    if (nxt !== cur) {
      cur = nxt
      continue
    }
    nxt = cur.replace(NO_READ_NOTE_PREFIX_RE, '')
    if (nxt !== cur) {
      cur = nxt
      continue
    }
    nxt = cur.replace(NO_READ_NOTE_SUFFIX_RE, '')
    if (nxt !== cur) {
      cur = nxt
      continue
    }
    nxt = cur.replace(A2A_HOST_NOTE_SUFFIX_RE, '')
    if (nxt !== cur) {
      cur = nxt
      continue
    }
    nxt = cur.replace(NOTE_SUFFIX_RE, '')
    if (nxt !== cur) {
      cur = nxt
      continue
    }
    nxt = cur.replace(INLINE_SUFFIX_RE, '')
    if (nxt !== cur) cur = nxt
  } while (cur !== prev)
  return cur
}
