import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  realpathSync,
} from 'fs'
import { dirname, sep } from 'path'
import { assertSafeArtifactId, officePreviewPaths, resolveArtifactPath } from '../artifact/store'
import type { ArtifactDocumentType } from '../artifact/schema'
import { runOfficecli, withFileLock } from './officecli'

// 4MB HTML 上限：预览走 IPC 字符串回传，避免超大 xlsx 撑爆主进程。
const OFFICE_HTML_MAX_BYTES = 4 * 1024 * 1024

/** Office 预览错误，携带 fatiaoCode 供 IPC 层映射。 */
export class OfficePreviewError extends Error {
  readonly fatiaoCode: string

  constructor(message: string, fatiaoCode = 'E_OFFICE_ENGINE') {
    super(message)
    this.name = 'OfficePreviewError'
    this.fatiaoCode = fatiaoCode
  }
}

/**
 * Jail-resolve 一个 office artifact 的源文件绝对路径。
 * 复用 artifact/ipc.ts resolveFileArtifactAbs 的 jail 思路：
 * path 相对 dataRoot 解析后必须仍位于 session cwd 内，且必须存在。
 */
export function officeSourceAbs(doc: ArtifactDocumentType, sessionCwd: string): string {
  if (doc.content.format !== 'office') {
    throw new OfficePreviewError('Not an office artifact')
  }
  const raw = doc.content.path
  if (raw.includes('\0') || raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new OfficePreviewError('Invalid file path')
  }
  const dataRoot = process.env['FATIAO_DATA_ROOT']
  if (!dataRoot) throw new OfficePreviewError('data root not initialized')
  const jailed = resolveArtifactPath(raw)
  if (jailed !== sessionCwd && !jailed.startsWith(sessionCwd + sep)) {
    throw new OfficePreviewError('Path escapes session directory')
  }
  let real = jailed
  try {
    real = realpathSync(jailed)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    // ENOENT: file missing → keep pre-realpath; existence check below throws.
  }
  if (real !== sessionCwd && !real.startsWith(sessionCwd + sep)) {
    throw new OfficePreviewError('Path escapes session directory')
  }
  if (!existsSync(real) || !statSync(real).isFile()) {
    throw new OfficePreviewError('源文件不存在。')
  }
  return real
}

function isHtmlLike(out: string): boolean {
  return out.length >= 100 || /<\s*html/i.test(out)
}

/**
 * 生成（或复用）office artifact 的预览 HTML。
 *
 * 幂等：`<id>.html` 存在且 `.srchash` 与源文件 `${mtimeMs}:${size}` 一致时直接返回缓存。
 * 否则串行调用 `officecli view <abs> html`（stdout 即 HTML），tmp-then-rename 落盘。
 */
export async function ensureOfficeHtmlGenerated(
  doc: ArtifactDocumentType,
  sessionCwd: string,
): Promise<string> {
  assertSafeArtifactId(doc.id)
  const abs = officeSourceAbs(doc, sessionCwd)
  const { html, srchash } = officePreviewPaths(doc.id)
  const st = statSync(abs)
  const sig = `${st.mtimeMs}:${st.size}`

  if (existsSync(html) && existsSync(srchash)) {
    try {
      if (readFileSync(srchash, 'utf-8').trim() === sig) {
        const cached = readFileSync(html, 'utf-8')
        if (Buffer.byteLength(cached, 'utf-8') > OFFICE_HTML_MAX_BYTES) {
          throw new OfficePreviewError('Office 文件过大，无法预览。')
        }
        return cached
      }
    } catch (err) {
      if (err instanceof OfficePreviewError) throw err
      // 缓存损坏 → 重新生成
    }
  }

  return withFileLock(abs, async () => {
    const { stdout } = await runOfficecli(['view', abs, 'html'], { cwd: sessionCwd })
    if (!stdout || !isHtmlLike(stdout)) {
      throw new OfficePreviewError('OfficeCLI 未返回有效 HTML。')
    }
    if (Buffer.byteLength(stdout, 'utf-8') > OFFICE_HTML_MAX_BYTES) {
      throw new OfficePreviewError('Office 文件过大，无法预览。')
    }

    const dir = dirname(html)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const tmp = `${html}.tmp`
    writeFileSync(tmp, stdout, 'utf-8')
    renameSync(tmp, html)
    writeFileSync(srchash, sig, 'utf-8')

    return stdout
  })
}
