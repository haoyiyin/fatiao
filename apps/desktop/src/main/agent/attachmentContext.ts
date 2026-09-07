import { readFileSync } from 'fs'
import { join } from 'path'

/** Small inline cap: larger/binary attachments get a path note instead. */
const INLINE_MAX_BYTES = 16384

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
    if (p) {
      try {
        const buf = readFileSync(p)
        const text = buf.toString('utf8')
        if (buf.length <= INLINE_MAX_BYTES && !text.includes('\uFFFD')) {
          blocks.push(`## 附件: ${a.name}\n\n\`\`\`txt\n${text}\n\`\`\``)
          inlined = true
        }
      } catch {
        /* fall through to note-only */
      }
    }
    if (!inlined) {
      blocks.push(`[附件] ${a.name} (${a.relPath}, ${a.size ?? '?'} bytes) — 可用 read 工具按相对路径读取`)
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
