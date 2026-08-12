import { join, resolve, relative, isAbsolute, dirname } from 'path'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { importSkillDir, SkillRow } from './skillsStore'

// ── Types ──

interface GithubRef {
  owner: string
  repo: string
  ref?: string
  path?: string
}

interface GhEntry {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink'
  download_url?: string | null
  content?: string
  encoding?: string
  size?: number
}

// ── Constants ──

const GITHUB_API = 'https://api.github.com/repos'
const UA = 'Fatiao-Desktop'
const MAX_FILES = 200
const MAX_BYTES = 5 * 1024 * 1024 // 5MB
const TIMEOUT_MS = 30_000

/** Hosts allowed for raw file download (SSRF guard). */
const DOWNLOAD_HOSTS = new Set([
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
  'api.github.com',
])

// ── Path jail for temp writes ──

/** Normalize API path → safe relative segments; reject .. / absolute. */
function safeRelPath(relPath: string): string {
  if (!relPath || !relPath.trim()) throw new Error('Invalid file path in skill package')
  const normalized = relPath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error('Absolute paths not allowed in skill package')
  }
  const parts = normalized.split('/').filter((p) => p && p !== '.')
  if (parts.length === 0) throw new Error('Invalid file path in skill package')
  if (parts.some((p) => p === '..')) {
    throw new Error('Path escape in skill package')
  }
  return parts.join('/')
}

function resolveUnderTmp(tmpDir: string, relPath: string): string {
  const safe = safeRelPath(relPath)
  const abs = resolve(tmpDir, ...safe.split('/'))
  const rootAbs = resolve(tmpDir)
  if (abs === rootAbs) throw new Error('Invalid dest path')
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape in skill package')
  }
  return abs
}

// ── URL parse ──

function parseGithubUrl(url: string): GithubRef | Error {
  let u = url.trim()

  const qi = u.indexOf('?')
  if (qi !== -1) u = u.slice(0, qi)
  const hi = u.indexOf('#')
  if (hi !== -1) u = u.slice(0, hi)

  if (u.endsWith('.git')) u = u.slice(0, -4)
  u = u.replace(/\/+$/, '')

  let parsed: URL
  try {
    parsed = new URL(u)
  } catch {
    return new Error('Invalid URL')
  }

  if (parsed.hostname !== 'github.com') {
    return new Error('Only github.com URLs are supported')
  }

  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length < 2) {
    return new Error('Invalid GitHub URL: expected github.com/owner/repo')
  }

  const owner = segments[0]
  const repo = segments[1]

  if (segments.length === 2) {
    return { owner, repo }
  }

  if (segments[2] === 'tree' && segments.length >= 4) {
    const ref = segments[3]
    const path = segments.slice(4).join('/') || undefined
    return { owner, repo, ref, path }
  }

  if (segments[2] === 'blob' && segments.length >= 4) {
    const ref = segments[3]
    const filePath = segments.slice(4).join('/')
    const parts = filePath.split('/')
    parts.pop()
    const path = parts.join('/') || undefined
    return { owner, repo, ref, path }
  }

  const rest = segments.slice(2).join('/')
  return { owner, repo, path: rest || undefined }
}

// ── GitHub API helpers ──

async function ghRequest(url: string): Promise<any> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(
      `GitHub API request failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  if (!res.ok) {
    if (res.status === 403) {
      throw new Error(
        'GitHub denied access (403). Public repositories only; if rate-limited, wait and retry.',
      )
    }
    if (res.status === 404) throw new Error('Repository or path not found (404).')
    throw new Error(`GitHub API error: ${res.status}`)
  }

  return res.json()
}

async function ghRaw(url: string, remainingBudget: number): Promise<Buffer> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Invalid download URL')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only https downloads allowed')
  }
  if (!DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error('Download host not allowed: ' + parsed.hostname)
  }

  let res: Response
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(`Download failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!res.ok) {
    throw new Error(`Download failed (${res.status})`)
  }

  const cl = res.headers.get('content-length')
  if (cl) {
    const n = parseInt(cl, 10)
    if (!Number.isNaN(n) && n > remainingBudget) {
      throw new Error('Skill package too large (over 5MB)')
    }
  }

  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > remainingBudget) {
    throw new Error('Skill package too large (over 5MB)')
  }
  return buf
}

async function listDir(
  owner: string,
  repo: string,
  path: string,
  ref?: string,
): Promise<GhEntry[]> {
  let url = `${GITHUB_API}/${owner}/${repo}/contents`
  if (path) url += `/${path}`
  const params = new URLSearchParams()
  if (ref) params.set('ref', ref)
  const qs = params.toString()
  if (qs) url += `?${qs}`
  return ghRequest(url) as Promise<GhEntry[]>
}

async function downloadFile(entry: GhEntry, remainingBudget: number): Promise<Buffer> {
  if (typeof entry.size === 'number' && entry.size > remainingBudget) {
    throw new Error('Skill package too large (over 5MB)')
  }
  if (entry.download_url) return ghRaw(entry.download_url, remainingBudget)
  if (entry.content && entry.encoding === 'base64') {
    const buf = Buffer.from(entry.content, 'base64')
    if (buf.length > remainingBudget) {
      throw new Error('Skill package too large (over 5MB)')
    }
    return buf
  }
  throw new Error(`Cannot download ${entry.path}: no download_url or content`)
}

// ── Fetch tree ──

async function fetchTree(
  owner: string,
  repo: string,
  skillPath: string,
  ref?: string,
): Promise<{ relPath: string; buf: Buffer }[]> {
  const result: { relPath: string; buf: Buffer }[] = []
  let totalBytes = 0

  async function walk(dirPath: string): Promise<void> {
    if (result.length >= MAX_FILES) {
      throw new Error(`Skill package has too many files (max ${MAX_FILES})`)
    }
    if (totalBytes >= MAX_BYTES) {
      throw new Error('Skill package too large (over 5MB)')
    }

    const entries = await listDir(owner, repo, dirPath, ref)

    for (const entry of entries) {
      if (result.length >= MAX_FILES) {
        throw new Error(`Skill package has too many files (max ${MAX_FILES})`)
      }
      if (entry.type === 'symlink') {
        throw new Error('Symbolic links are not allowed in skill packages')
      }

      if (entry.type === 'dir') {
        await walk(entry.path)
      } else if (entry.type === 'file') {
        const remaining = MAX_BYTES - totalBytes
        const buf = await downloadFile(entry, remaining)
        totalBytes += buf.length

        let relPath = entry.path
        if (skillPath) {
          if (relPath.startsWith(skillPath + '/')) {
            relPath = relPath.slice(skillPath.length + 1)
          }
          if (relPath === skillPath) relPath = entry.name
        }

        // Jail check early (also re-checked on write)
        safeRelPath(relPath)
        result.push({ relPath, buf })
      }
    }
  }

  await walk(skillPath)
  if (result.length === 0) throw new Error('No files found in skill directory')
  return result
}

// ── Install from GitHub ──

export async function installGithub(dataRoot: string, url: string): Promise<SkillRow> {
  const parsed = parseGithubUrl(url)
  if (parsed instanceof Error) throw parsed

  const { owner, repo } = parsed
  let ref = parsed.ref
  let skillPath = parsed.path || ''

  if (!ref) {
    try {
      const repoInfo = await ghRequest(`${GITHUB_API}/${owner}/${repo}`)
      ref = repoInfo.default_branch as string
    } catch {
      ref = 'main'
    }
  }

  const rootEntries = await listDir(owner, repo, skillPath, ref)
  const hasSkillMd = rootEntries.some((e) => e.name === 'SKILL.md' && e.type === 'file')
  if (!hasSkillMd) {
    if (!skillPath) {
      throw new Error(
        'No SKILL.md at repository root. Provide a URL to a specific skill directory, ' +
          `e.g. https://github.com/${owner}/${repo}/tree/${ref}/path/to/skill`,
      )
    }
    throw new Error(
      'SKILL.md not found in the specified directory. Make sure the URL points to a skill folder containing SKILL.md.',
    )
  }

  const files = await fetchTree(owner, repo, skillPath, ref)

  // Prefer leaf of skill path, else repo name — tmp folder name is never a safe slug.
  const pathLeaf = skillPath
    ? skillPath.split('/').filter(Boolean).pop() || ''
    : ''
  const preferredSlug =
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pathLeaf)
      ? pathLeaf
      : /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(repo)
        ? repo
        : undefined

  const tmpDir = join(tmpdir(), `fatiao-skill-install-${randomUUID()}`)
  mkdirSync(tmpDir, { recursive: true })
  try {
    for (const file of files) {
      const dest = resolveUnderTmp(tmpDir, file.relPath)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.buf)
    }

    return importSkillDir(dataRoot, tmpDir, preferredSlug ? { preferredSlug } : undefined)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}
