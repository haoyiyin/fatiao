#!/usr/bin/env node
// stage-workshop-updates.mjs — assemble workshop upload content for items that drifted
// from the repo, and write one VDF per item.
//
// Per item:
//   default        → start from the *published* content (so untracked runtime assets
//                    like the knowledge venv/models are reused byte-for-byte) and
//                    overlay the repo's files on top.
//   fromRepo: true → stage the repo pack alone (used when the item carries junk we
//                    want gone, e.g. voice-input's stale client.js.bak).
//
// Each staging root holds exactly one `<slug>/` directory: steamcmd packs the whole
// contentfolder, so sharing a parent would cross-pack items.
//
// VDF rules learned the hard way: real newlines, never the two-character escape, and
// no ASCII double quotes inside a value (the KeyValues parser truncates there).
//
// Usage:
//   node apps/desktop/scripts/stage-workshop-updates.mjs            # dry run
//   node apps/desktop/scripts/stage-workshop-updates.mjs --apply
//   node apps/desktop/scripts/stage-workshop-updates.mjs --apply --only browser,ddgs

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const APPLY = process.argv.includes('--apply')
const onlyIdx = process.argv.indexOf('--only')
const ONLY = onlyIdx >= 0 ? new Set(String(process.argv[onlyIdx + 1]).split(',')) : null

const STEAM_CANDIDATES = [
  join(homedir(), 'Library', 'Application Support', 'Steam', 'steamapps', 'workshop', 'content', '1416190'),
  'C:\\Program Files (x86)\\Steam\\steamapps\\workshop\\content\\1416190',
]
const STEAM = STEAM_CANDIDATES.find((p) => existsSync(p)) || STEAM_CANDIDATES[0]
const STAGE = join(homedir(), 'fatiao-ws-stage')
const SKIP_DIRS = new Set(['.probe-cache', 'pylibs', '__pycache__', 'node_modules', 'screenshots'])
const SKIP_FILES = new Set(['config.json', 'status.json', 'control.json', 'STAGED.json'])

const TARGETS = [
  { slug: 'browser', itemId: '3790847820', descFromRepo: true },
  { slug: 'computer-use', itemId: '3795561172', fromRepo: true, descFromRepo: true },
  { slug: 'windows', itemId: '3790848624' },
  { slug: 'ddgs', itemId: '3805005620' },
  { slug: 'crawl4ai', itemId: '3805005675', fromRepo: true, descFromRepo: true },
  { slug: 'knowledge', itemId: '3790848051', fromRepo: true, descFromRepo: true },
  { slug: 'decisions', itemId: '3805534647', fromRepo: true, descFromRepo: true },
  { slug: 'voice-input', itemId: '3790849087', fromRepo: true },
  { slug: 'ask', itemId: '3790847722', fromRepo: true },
  { slug: 'subagent', itemId: '3790848413', fromRepo: true },
  { slug: 'fatiao-slides', itemId: '3802117901', kind: 'skill', fromRepo: true },
  { slug: 'typed-decisions', itemId: '3805535905', kind: 'skill', fromRepo: true },
  { slug: 'automation', itemId: '3790847767' },
  { slug: 'evolution', itemId: '3790847926' },
  { slug: 'file', itemId: '3790847977', fromRepo: true },
  { slug: 'memory', itemId: '3790848133' },
  { slug: 'todo', itemId: '3790848502', fromRepo: true },
  { slug: 'models', itemId: '3790848182', fromRepo: true, descFromRepo: true },
  { slug: 'fatiao-ai', itemId: '3807101354', fromRepo: true, descFromRepo: true },
  { slug: 'desktop-pet', itemId: '3808948886', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/desktop-pet/preview.png' },
  // 2026-09-28: the tavern plugin + the two authoring skills shipped with 1:1 covers
  { slug: 'tavern', itemId: '3809499307', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/tavern/preview.png' },
  { slug: 'plugin-authoring', itemId: '3809492124', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/plugin-authoring/preview.png' },
  { slug: 'write-a-skill', itemId: '3809497027', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/write-a-skill/preview.png' },
  // 2026-09-30: the Cloudflare pair — a bundled plugin and its skill. itemId '0' means
  // "create a new item" for steamcmd; the real ids are written back here after the first
  // upload (and into resources/workshop/catalog.json).
  { slug: 'cf-publish', itemId: '3810305810', fromRepo: true, title: 'Cloudflare Publish / Cloudflare 发布', preview: 'apps/desktop/scripts/workshop-previews/cf-publish/preview.png' },
  { slug: 'cloudflare-deploy', itemId: '3810306333', kind: 'skill', fromRepo: true, title: 'Cloudflare Deploy / Cloudflare 部署', preview: 'apps/desktop/scripts/workshop-previews/cloudflare-deploy/preview.png' },
  // 2026-10-01: Agents (养龙虾). Bundled AND auto-subscribed, so the workshop copy has to stay
  // byte-identical to resources/plugins/agent-bot — otherwise the startup sync overwrites the
  // bundled pack on every launch. No descFromRepo: the workshop page owns its marketing copy.
  { slug: 'agent-bot', itemId: '3810891864', fromRepo: true },
  // 2026-10-01: 手机号 (agent-phone) — created as itemId '0' (steamcmd wrote 3811317838 back into
  // the VDF); the real id is pinned here so every later republish hits the same item. fromRepo: no online content to overlay yet. descFromRepo: the
  // description is plugin.json's descriptionEn + \n\n + description, i.e. the same shape every
  // other plugin item uses. The 1:1 cover comes from agentPhonePreview.mjs.
  { slug: 'agent-phone', itemId: '3811317838', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/agent-phone/preview.png' },
  // Language packs are pure data shipped from resources/plugins/locale-*; their
  // hostLocales.json changed with the run-permission keys (2026-09-28).
  { slug: 'locale-ar', itemId: '3796972427', fromRepo: true },
  { slug: 'locale-es', itemId: '3790848680', fromRepo: true },
  { slug: 'locale-ja', itemId: '3790848742', fromRepo: true },
  { slug: 'locale-ko', itemId: '3790845424', fromRepo: true },
  { slug: 'locale-ru', itemId: '3790848870', fromRepo: true },
  { slug: 'locale-vi', itemId: '3790848939', fromRepo: true },
  { slug: 'locale-zh-hant', itemId: '3790848986', fromRepo: true },
]

const repoDir = (slug) => join(REPO, 'apps', 'desktop', 'resources', 'plugins', slug)
/** Skills live in resources/skills; plugins in resources/plugins. */
const repoRoot = (target) =>
  join(REPO, 'apps', 'desktop', 'resources', target?.kind === 'skill' ? 'skills' : 'plugins', target.slug)

function listFiles(root) {
  const out = []
  const walk = (d, depth = 0) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      // pack-root settings only: a nested config.json belongs to a model, not to the pack
      else if (!(depth === 0 && SKIP_FILES.has(e.name))) out.push(p)
    }
  }
  if (existsSync(root)) walk(root)
  return out
}

function overlay(fromRoot, toRoot) {
  for (const f of listFiles(fromRoot)) {
    const dst = join(toRoot, relative(fromRoot, f))
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(f, dst)
  }
}

function sizeOf(root) {
  let n = 0
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else n += statSync(p).size
    }
  }
  if (existsSync(root)) walk(root)
  return n
}

async function fetchMeta(ids) {
  const body = new URLSearchParams()
  body.set('itemcount', String(ids.length))
  ids.forEach((id, i) => body.set(`publishedfileids[${i}]`, id))
  // The Steam Web API is flaky from here (proxy fake-ip: ECONNRESET /
  // ERR_HTTP2_ERROR on roughly half the attempts) — retry before giving up.
  let lastErr = null
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetch('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      })
      const d = await res.json()
      return new Map((d?.response?.publishedfiledetails ?? []).map((f) => [String(f.publishedfileid), f]))
    } catch (err) {
      lastErr = err
      console.warn(`  ! GetPublishedFileDetails attempt ${attempt}/5 failed (${err?.cause?.code ?? err?.message}) — retrying`)
      await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  throw lastErr
}

/** KeyValues-safe value: real newlines, no ASCII double quotes (parser truncates there). */
function vdfValue(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\n/g, '\n')      // literal backslash-n in the source becomes a real newline
    .replace(/"/g, '\u201c')    // ASCII quote → opening curly quote (never truncate)
    .trim()
}

const targets = TARGETS.filter((t) => !ONLY || ONLY.has(t.slug))
const meta = await fetchMeta(targets.map((t) => t.itemId))

const rows = []
for (const t of targets) {
  const itemRoot = join(STEAM, t.itemId)
  const nested = existsSync(itemRoot) ? readdirSync(itemRoot, { withFileTypes: true }).filter((e) => e.isDirectory()) : []
  const publishedRoot = nested.length === 1 ? join(itemRoot, nested[0].name) : itemRoot
  const contentFolder = join(STAGE, t.itemId)
  const staging = join(contentFolder, t.slug)
  const repo = repoRoot(t)
  const m = meta.get(t.itemId) ?? {}
  if (!existsSync(repo) || (!t.fromRepo && !existsSync(publishedRoot))) {
    rows.push({ slug: t.slug, itemId: t.itemId, status: `SKIP (${!existsSync(repo) ? 'no repo dir' : 'no downloaded content'})` })
    continue
  }
  if (APPLY) {
    rmSync(contentFolder, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    if (!t.fromRepo) cpSync(publishedRoot, staging, { recursive: true })
    overlay(repo, staging)
    for (const bad of ['config.json', 'status.json', 'control.json']) rmSync(join(staging, bad), { force: true })
  }
  rows.push({
    slug: t.slug,
    itemId: t.itemId,
    status: APPLY ? 'staged' : 'would stage',
    contentFolder,
    files: existsSync(staging) ? listFiles(staging).length : null,
    mb: existsSync(staging) ? (sizeOf(staging) / 1e6).toFixed(1) : null,
    title: m.title ?? '(missing online title!)',
    vis: m.visibility ?? 0,
  })
}

// P0-B6: 上传前扫暂存内容。工坊内容一旦发出去就收不回来，所以这里 fail-closed：
// 命中就不写 VDF、非 0 退出（由人去看上面列出的命中行）。
if (APPLY) {
  const stagedFolders = rows.filter((r) => r.status === 'staged' && r.contentFolder).map((r) => r.contentFolder)
  if (stagedFolders.length) {
    const scan = spawnSync(
      process.execPath,
      [join(HERE, 'privacy-scan.mjs'), ...stagedFolders.flatMap((dir) => ['--dir', dir])],
      { stdio: 'inherit' },
    )
    if (scan.status !== 0) {
      console.error(`\nstage-workshop-updates: privacy scan refused to pass (exit ${scan.status}) — VDFs NOT written.`)
      process.exit(1)
    }
  }
}

if (APPLY) {
  for (const r of rows.filter((x) => x.status === 'staged')) {
    const m = meta.get(r.itemId) ?? {}
    const t = TARGETS.find((x) => x.slug === r.slug)
    // Skills have no plugin.json; plugins do (used only as a fallback when the
    // item has no online title/description yet).
    const plugin =
      t?.kind === 'skill' ? null : JSON.parse(readFileSync(join(repoRoot(t), 'plugin.json'), 'utf-8'))
    const repoTitle = plugin ? `${plugin.nameEn ?? plugin.name} / ${plugin.name}` : r.slug
    const repoDesc = plugin ? `${plugin.descriptionEn ?? ''}\n\n${plugin.description ?? ''}` : ''
    const title = vdfValue(m.title || t?.title || repoTitle)
    // A preview image is only re-sent when the target names one (repo-relative);
    // leaving the field out keeps whatever the item already shows.
    const previewChat = t?.preview ? join(REPO, t.preview) : null
    if (previewChat && !existsSync(previewChat)) console.warn(`  ! missing preview for ${r.slug}: ${previewChat}`)
    const description = vdfValue(t?.descFromRepo ? repoDesc : (m.description || repoDesc))
    const vdf = [
      '"workshopitem"',
      '{',
      '\t"appid"\t\t"1416190"',
      `\t"publishedfileid"\t"${r.itemId}"`,
      `\t"contentfolder"\t"${r.contentFolder}"`,
      ...(previewChat && existsSync(previewChat) ? [`\t"previewfile"\t"${previewChat}"`] : []),
      `\t"visibility"\t"${m.visibility ?? 0}"`,
      `\t"title"\t\t"${title}"`,
      `\t"description"\t"${description}"`,
      '\t"changenote"\t"Sync with the current release."',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(STAGE, `${r.itemId}.vdf`), vdf)
  }
}

console.log(APPLY ? 'STAGED' : 'DRY RUN (add --apply to write)')
console.log(['slug'.padEnd(16), 'itemId'.padEnd(12), 'files'.padEnd(6), 'MB'.padStart(8), 'status'].join(' '))
for (const r of rows) {
  console.log([String(r.slug).padEnd(16), String(r.itemId).padEnd(12), String(r.files ?? '-').padEnd(6), String(r.mb ?? '-').padStart(8), r.status].join(' '))
}
if (APPLY) console.log(`\nVDFs in ${STAGE}/<itemId>.vdf`)
