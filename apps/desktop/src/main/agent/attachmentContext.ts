import { readFileSync } from 'fs'
import { extname, join } from 'path'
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
 * Did the session-cwd import consume the source file?
 *
 * `session:uploadFiles` copies the picked file into `uploads/` and then calls
 * `importSessionCwdFile`, which DELETES that copy once an Office conversion
 * succeeds (`artifact/tools.ts`, "Office conversion succeeded → delete source").
 * The routing table owns which extensions that applies to (`deleteSource`), so
 * ask it instead of keeping a second list here.
 */
function sourceConsumedByImport(name: string): boolean {
  try {
    return getImportRoute(extname(name), true).deleteSource
  } catch {
    return false
  }
}

export type AttachmentPayload = { name: string; relPath: string; size?: number }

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
    const p = sessionDir ? join(sessionDir, a.relPath) : ''
    let inlined = false
    let present = false
    let readErr: string | null = null
    if (p) {
      try {
        const buf = readFileSync(p)
        present = true
        const text = buf.toString('utf8')
        if (buf.length <= INLINE_MAX_BYTES && !text.includes('\uFFFD') && isInlineableText(a.name)) {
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
        blocks.push(`[附件] ${a.name} — 已由应用转换为产物卡，原文件不保留（无法用 read 读取 ${a.relPath}）`)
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
