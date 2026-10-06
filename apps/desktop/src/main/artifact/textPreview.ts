/**
 * Text/code chat-card previews (lane L1).
 *
 * File artifacts carry no inline content, so the renderer cannot draw a thumbnail. The
 * artifact read path attaches the first bytes of a whitelisted text file as `previewText`.
 * Pure node (no electron) so a plain-node selfcheck can drive it.
 */
import { openSync, readSync, closeSync } from 'fs'

/** Extensions whose leading bytes are shown as a text/code card thumbnail (D7). */
export const TEXT_PREVIEW_EXTS = new Set([
  'txt', 'text', 'log', 'md', 'markdown', 'rst',
  'json', 'jsonc', 'json5', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env',
  'csv', 'tsv',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte', 'css', 'scss', 'sass', 'less',
  'html', 'htm', 'xml', 'svg', 'sql', 'graphql', 'gql',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs',
  'php', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'lua', 'pl', 'pm', 'r', 'dart', 'scala',
  'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs', 'hs', 'gradle', 'makefile', 'dockerfile', 'gitignore',
  'patch', 'diff', 'lock', 'editorconfig', 'npmrc', 'prettierrc', 'eslintrc',
])

/** Bytes read for the preview; a bigger file is sliced, never fully read. */
export const TEXT_PREVIEW_MAX_BYTES = 8 * 1024

/**
 * First TEXT_PREVIEW_MAX_BYTES of a text-looking file, UTF-8 decoded, or null when the
 * extension is not whitelisted, the file is empty/unreadable, or a NUL byte marks it
 * binary (D7 — extension plus one NUL sniff, no MIME guessing).
 */
export function readTextPreview(abs: string, ext: string): string | null {
  const bare = ext.startsWith('.') ? ext.slice(1) : ext
  if (!TEXT_PREVIEW_EXTS.has(bare)) return null
  let fd: number | undefined
  try {
    fd = openSync(abs, 'r')
    const buf = Buffer.allocUnsafe(TEXT_PREVIEW_MAX_BYTES)
    const read = readSync(fd, buf, 0, TEXT_PREVIEW_MAX_BYTES, 0)
    if (read <= 0) return null
    const head = buf.subarray(0, read)
    if (head.includes(0)) return null
    const text = head.toString('utf8')
    return text.trim() === '' ? null : text
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }
}
