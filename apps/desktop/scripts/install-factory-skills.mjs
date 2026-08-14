#!/usr/bin/env node
// Install fatiao factory-default skills.
// Sources are single-skill GitHub repos/dirs (multi-skill repos excluded by product
// decision). Writes each skill tree into
// apps/desktop/resources/skills/<category>/<slug>/
// (bundled via electron-builder extraResources) and, if absent, into the runtime
// dataRoot agent/skills/<category>/<slug>/ (mirrors seedDefaultSkills "never overwrite").
// Keep the category/slug list in sync with FACTORY_SKILLS in src/main/skillsStore.ts.
// Local-only (vendored in resources, not in SOURCES): default/write-a-skill, work/smart-ocr.
// Broad categories: work / creative / research (+ default storage-only).
import { join, dirname, resolve } from 'path'
import { mkdirSync, writeFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'

const UA = 'Fatiao-Desktop'
const MAX_FILES = 200
const MAX_BYTES = 5 * 1024 * 1024

const SOURCES = [
  // work — office docs
  { repo: 'anthropics/skills', path: 'skills/docx', slug: 'docx', category: 'work' },
  { repo: 'anthropics/skills', path: 'skills/pdf', slug: 'pdf', category: 'work' },
  { repo: 'anthropics/skills', path: 'skills/pptx', slug: 'pptx', category: 'work' },
  { repo: 'anthropics/skills', path: 'skills/xlsx', slug: 'xlsx', category: 'work' },
  // work — browser / site
  {
    repo: 'vercel-labs/agent-browser',
    path: 'skills/agent-browser',
    slug: 'agent-browser',
    category: 'work',
  },
  { repo: 'haoyiyin/instant-site', path: '', slug: 'instant-site', category: 'work' },
  // work — hermes productivity (skip hermes docx/pdf/xlsx — already above)
  ...[
    'powerpoint',
    'nano-pdf',
    'ocr-and-documents',
    'document-to-action-items',
    'meeting-action-items',
    'teams-meeting-pipeline',
    'weekly-review-planning',
    'product-price-monitor',
    'maps',
  ].map((slug) => ({
    repo: 'nousresearch/hermes-agent',
    path: `skills/productivity/${slug}`,
    slug,
    category: 'work',
  })),
  // work — email
  {
    repo: 'nousresearch/hermes-agent',
    path: 'skills/email/himalaya',
    slug: 'himalaya',
    category: 'work',
  },
  {
    repo: 'nousresearch/hermes-agent',
    path: 'skills/email/email-inbox-triage',
    slug: 'email-inbox-triage',
    category: 'work',
  },
  // research
  ...[
    'blogwatcher',
    'competitor-news-monitor',
    'grounded-citations',
    'llm-wiki',
    'research-paper-writing',
  ].map((slug) => ({
    repo: 'nousresearch/hermes-agent',
    path: `skills/research/${slug}`,
    slug,
    category: 'research',
  })),
  // creative — design / media / hermes creative
  {
    repo: 'anthropics/skills',
    path: 'skills/frontend-design',
    slug: 'frontend-design',
    category: 'creative',
  },
  { repo: 'haoyiyin/easy-subtitle', path: '', slug: 'easy-subtitle', category: 'creative' },
  {
    repo: 'haoyiyin/clone-voice',
    path: 'skill',
    slug: 'qwen3-tts-voice-clone',
    category: 'creative',
  },
  {
    repo: 'nousresearch/hermes-agent',
    path: 'skills/media/youtube-content',
    slug: 'youtube-content',
    category: 'creative',
  },
  ...[
    'architecture-diagram',
    'ascii-art',
    'ascii-video',
    'baoyu-infographic',
    'claude-design',
    'comfyui',
    'design-md',
    'excalidraw',
    'humanizer',
    'manim-video',
    'p5js',
    'popular-web-designs',
    'pretext',
    'sketch',
    'songwriting-and-ai-music',
  ].map((slug) => ({
    repo: 'nousresearch/hermes-agent',
    path: `skills/creative/${slug}`,
    slug,
    category: 'creative',
  })),
]

function dataRoot() {
  if (process.env.FATIAO_DATA_ROOT) return process.env.FATIAO_DATA_ROOT
  if (process.env.APPDATA) return join(process.env.APPDATA, 'Fatiao')
  return resolve(process.env.HOME || '.', 'AppData/Roaming/Fatiao')
}

async function fetchTree(repo) {
  const url = `https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
  })
  if (!res.ok) throw new Error(`${repo} tree: HTTP ${res.status}`)
  const json = await res.json()
  if (json.truncated) throw new Error(`${repo} tree truncated`)
  return json.tree.filter((e) => e.type === 'blob')
}

async function download(repo, path) {
  const url =
    `https://raw.githubusercontent.com/${repo}/HEAD/` +
    path.split('/').map(encodeURIComponent).join('/')
  let lastErr
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 800 * attempt))
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(`download ${url}: ${lastErr?.message || 'failed'}`)
}

function frontmatter(content) {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return {}
  const out = {}
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') break
    const m = lines[i].match(/^(name|description):\s*(.+)$/)
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  return out
}

async function fetchSkill(src) {
  const blobs = await fetchTree(src.repo)
  const prefix = src.path ? src.path + '/' : ''
  const files = src.path ? blobs.filter((e) => e.path.startsWith(prefix)) : blobs
  if (files.length === 0) throw new Error(`${src.repo} ${src.path}: no files`)
  if (files.length > MAX_FILES) throw new Error(`${src.repo}: too many files (${files.length})`)
  const total = files.reduce((s, e) => s + (e.size || 0), 0)
  if (total > MAX_BYTES) throw new Error(`${src.repo}: too large (${total} bytes)`)

  const skillMdPath = prefix + 'SKILL.md'
  if (!files.some((e) => e.path === skillMdPath)) {
    throw new Error(`${src.repo} ${src.path}: no SKILL.md`)
  }

  const out = []
  for (const f of files) {
    const rel = f.path === skillMdPath ? 'SKILL.md' : f.path.slice(prefix.length)
    out.push({ rel, buf: await download(src.repo, f.path) })
  }

  const md = out.find((f) => f.rel === 'SKILL.md').buf.toString('utf-8')
  const fm = frontmatter(md)
  if (!fm.description || !fm.description.trim()) {
    throw new Error(`${src.repo}: SKILL.md missing description frontmatter`)
  }
  if (fm.name && fm.name !== src.slug) {
    console.warn(`  warn: frontmatter name "${fm.name}" != slug "${src.slug}"; keeping ${src.slug}`)
  }
  return out
}

function writeTree(destRoot, category, slug, files) {
  const dest = join(destRoot, category, slug)
  mkdirSync(dest, { recursive: true })
  for (const f of files) {
    const p = join(dest, f.rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, f.buf)
  }
  return dest
}

function skillExists(root, category, slug) {
  return existsSync(join(root, category, slug, 'SKILL.md'))
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const bundleRoot = join(repoRoot, 'apps', 'desktop', 'resources', 'skills')
const dataSkills = join(dataRoot(), 'agent', 'skills')
mkdirSync(bundleRoot, { recursive: true })
mkdirSync(dataSkills, { recursive: true })

let failures = 0
for (const src of SOURCES) {
  console.log(`== ${src.repo} ${src.path || '(root)'} -> ${src.category}/${src.slug}`)
  try {
    const files = await fetchSkill(src)
    const kb = Math.round(files.reduce((s, f) => s + f.buf.length, 0) / 1024)
    const bundleDest = writeTree(bundleRoot, src.category, src.slug, files)
    console.log(`  bundle: ${bundleDest} (${files.length} files, ${kb}KB)`)
    if (skillExists(dataSkills, src.category, src.slug)) {
      console.log(`  dataRoot: exists, skip`)
    } else {
      const dataDest = writeTree(dataSkills, src.category, src.slug, files)
      console.log(`  dataRoot: ${dataDest}`)
    }
  } catch (err) {
    failures++
    console.error(`  FAILED: ${err.message}`)
  }
}
if (failures > 0) {
  console.error(`\n${failures} source(s) failed.`)
  process.exit(1)
}
console.log('\nDone.')
