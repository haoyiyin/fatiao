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
import { basename, dirname, extname, join, relative } from 'node:path'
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
// node_modules is handled separately in walk(): skipped outside vendor/ (Python-era pip junk),
// kept under vendor/ (the knowledge pack's wasm audio codecs).
const SKIP_DIRS = new Set(['.probe-cache', 'pylibs', '__pycache__', 'screenshots'])
const SKIP_FILES = new Set(['config.json', 'status.json', 'control.json', 'STAGED.json'])
// 2026-10-02 用户定版：KB 只随 ONNX int8，gguf 永不进插件。仓库 working tree 里可能残留一份
// 本地产物 gguf（gitignored，供 FATIAO_KB_EMBED_RUNTIME=gguf 兜底），overlay 会把它重新带回
// 上传包——曾经只能手工 rm 暂存树才修好。这里从两条路径同时堵：`listFiles`（覆盖/计数）与
// `pruneExt`（cpSync 是全量拷，listFiles 管不到）。
const SKIP_EXT = new Set(['.gguf'])

const TARGETS = [
  { slug: 'browser', itemId: '3790847820', descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/browser/preview.png' },
  { slug: 'computer-use', itemId: '3795561172', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/computer-use/preview.png' },
  { slug: 'windows', itemId: '3790848624', preview: 'apps/desktop/scripts/workshop-previews/windows/preview.png' },
  { slug: 'ddgs', itemId: '3805005620', preview: 'apps/desktop/scripts/workshop-previews/ddgs/preview.png' },
  { slug: 'crawl4ai', itemId: '3805005675', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/crawl4ai/preview.png' },
  // 2026-10-02: the crawl4ai *skill* (a lone SKILL.md, workshop item 3796615340) — bundled in
  // resources/skills/crawl4ai and auto-subscribed. Distinct slug-space from the plugin above.
  { slug: 'crawl4ai', itemId: '3796615340', kind: 'skill', fromRepo: true },
  // 2026-10-03: repo-only now. The pure-Node rewrite replaced the Python payload, and the online item
  // still carries the retired runtime (wheels/ 341M, runtime/ 363M, models/ 391M, kb-service/), so an
  // overlay would preserve precisely what has to disappear.
  { slug: 'knowledge', itemId: '3790848051', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/knowledge/preview.png' },
  { slug: 'voice-input', itemId: '3790849087', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/voice-input/preview.png' },
  { slug: 'ask', itemId: '3790847722', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/ask/preview.png' },
  { slug: 'subagent', itemId: '3790848413', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/subagent/preview.png' },
  { slug: 'automation', itemId: '3790847767', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/automation/preview.png' },
  { slug: 'evolution', itemId: '3790847926', preview: 'apps/desktop/scripts/workshop-previews/evolution/preview.png' },
  { slug: 'file', itemId: '3790847977', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/file/preview.png' },
  { slug: 'memory', itemId: '3790848133', preview: 'apps/desktop/scripts/workshop-previews/memory/preview.png' },
  { slug: 'todo', itemId: '3790848502', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/todo/preview.png' },
  { slug: 'fatiao-ai', itemId: '3807101354', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/fatiao-ai/preview.png' },
  { slug: 'desktop-pet', itemId: '3808948886', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/desktop-pet/preview.png' },
  // 2026-09-28: the tavern plugin + the two authoring skills shipped with 1:1 covers
  { slug: 'tavern', itemId: '3809499307', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/tavern/preview.png' },
  { slug: 'plugin-authoring', itemId: '3809492124', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/plugin-authoring/preview.png' },
  { slug: 'write-a-skill', itemId: '3809497027', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/write-a-skill/preview.png' },
  // 2026-10-06: HTML 宣发图 / 宣传视频 (bundled + auto-subscribed, same shape as the other skill
  // items). itemId '0' makes steamcmd CREATE the item; the real id is written back here and into
  // resources/workshop/catalog.json after the first upload. Cover lives under workshop-previews/.
  { slug: 'html-promo-assets', itemId: '3814682052', kind: 'skill', fromRepo: true, title: 'HTML Promo Assets / HTML 宣发图', preview: 'apps/desktop/scripts/workshop-previews/html-promo-assets/preview.png' },
  // 2026-09-30: the Cloudflare pair — a bundled plugin and its skill. itemId '0' means
  // "create a new item" for steamcmd; the real ids are written back here after the first
  // upload (and into resources/workshop/catalog.json).
  { slug: 'cf-publish', itemId: '3810305810', fromRepo: false, title: 'Cloudflare Publish / Cloudflare 发布', preview: 'apps/desktop/scripts/workshop-previews/cf-publish/preview.png' },
  { slug: 'cloudflare-deploy', itemId: '3810306333', kind: 'skill', fromRepo: true, title: 'Cloudflare Deploy / Cloudflare 部署', preview: 'apps/desktop/scripts/workshop-previews/cloudflare-deploy/preview.png' },
  // 2026-10-01: Agents (养龙虾). Bundled AND auto-subscribed, so the workshop copy has to stay
  // byte-identical to resources/plugins/agents — otherwise the startup sync overwrites the
  // bundled pack on every launch. No descFromRepo: the workshop page owns its marketing copy.
  { slug: 'agents', itemId: '3810891864', fromRepo: true },
  // 2026-10-01: 手机号 (agent-phone) — created as itemId '0' (steamcmd wrote 3811317838 back into
  // the VDF); the real id is pinned here so every later republish hits the same item. fromRepo: no online content to overlay yet. descFromRepo: the
  // description is plugin.json's descriptionEn + \n\n + description, i.e. the same shape every
  // other plugin item uses. The 1:1 cover comes from agentPhonePreview.mjs.
  { slug: 'agent-phone', itemId: '3811317838', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/agent-phone/preview.png' },
  // Language packs are pure data shipped from resources/plugins/locale-*; their
  // hostLocales.json changed with the run-permission keys (2026-09-28).
  { slug: 'locale-ar', itemId: '3796972427', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-ar/preview.png' },
  { slug: 'locale-es', itemId: '3790848680', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-es/preview.png' },
  { slug: 'locale-ja', itemId: '3790848742', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-ja/preview.png' },
  { slug: 'locale-ko', itemId: '3790845424', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-ko/preview.png' },
  { slug: 'locale-ru', itemId: '3790848870', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-ru/preview.png' },
  { slug: 'locale-vi', itemId: '3790848939', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-vi/preview.png' },
  { slug: 'locale-zh-hant', itemId: '3790848986', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/locale-zh-hant/preview.png' },
  // 2026-10-01 cover pass: every listed item carries a 1080x1080 cover generated by
  // apps/desktop/scripts/workshopCovers.mjs (colour-emoji hero + the live zh/en title at one
  // shared size). Added here: the skills that never had a preview + deepseek-web / doubao-web.
  { slug: 'agent-browser', itemId: '3785631586', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/agent-browser/preview.png' },
  { slug: 'architecture-diagram', itemId: '3785721063', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/architecture-diagram/preview.png' },
  { slug: 'caveman', itemId: '3790845948', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/caveman/preview.png' },
  { slug: 'claude-design', itemId: '3785740370', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/claude-design/preview.png' },
  { slug: 'deepseek-web', itemId: '3797420598', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/deepseek-web/preview.png' },
  { slug: 'design-md', itemId: '3785740716', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/design-md/preview.png' },
  { slug: 'document-to-action-items', itemId: '3785740847', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/document-to-action-items/preview.png' },
  { slug: 'doubao-web', itemId: '3797420928', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/doubao-web/preview.png' },
  { slug: 'easy-subtitle', itemId: '3785741111', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/easy-subtitle/preview.png' },
  { slug: 'email-inbox-triage', itemId: '3785741284', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/email-inbox-triage/preview.png' },
  { slug: 'excalidraw', itemId: '3785741409', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/excalidraw/preview.png' },
  { slug: 'fatiao-docs', itemId: '3802117786', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/fatiao-docs/preview.png' },
  { slug: 'fatiao-sheets', itemId: '3802117857', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/fatiao-sheets/preview.png' },
  // 2026-10-08: the slide skill is the open-slide workspace now; this row re-publishes the SAME
  // item (3802117901) with the new tree. It was dropped from the catalog in 81d32d73 while the
  // skill was mid-migration (the workshop copy was still the retired single-file deck skill, so a
  // fresh install would have pulled it back over the bundled one); the item is updated to match the
  // bundle in the same change that restores the catalog entry, so bundled == subscribed again.
  { slug: 'fatiao-slides', itemId: '3802117901', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/fatiao-slides/preview.png' },
  { slug: 'frontend-design', itemId: '3785741625', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/frontend-design/preview.png' },
  { slug: 'grounded-citations', itemId: '3785741747', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/grounded-citations/preview.png' },
  { slug: 'himalaya', itemId: '3785741883', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/himalaya/preview.png' },
  { slug: 'humanizer', itemId: '3785742074', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/humanizer/preview.png' },
  { slug: 'llm-wiki', itemId: '3785742494', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/llm-wiki/preview.png' },
  { slug: 'manim-video', itemId: '3790846635', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/manim-video/preview.png' },
  { slug: 'maps', itemId: '3790846691', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/maps/preview.png' },
  { slug: 'meeting-action-items', itemId: '3790846738', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/meeting-action-items/preview.png' },
  { slug: 'ocr-and-documents', itemId: '3790846828', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/ocr-and-documents/preview.png' },
  { slug: 'p5js', itemId: '3790846870', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/p5js/preview.png' },
  { slug: 'pdf', itemId: '3790846929', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/pdf/preview.png' },
  { slug: 'ponytail', itemId: '3790846984', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/ponytail/preview.png' },
  { slug: 'popular-web-designs', itemId: '3790847027', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/popular-web-designs/preview.png' },
  { slug: 'pretext', itemId: '3790847169', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/pretext/preview.png' },
  { slug: 'soul', itemId: '3790848323', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/soul/preview.png' },
  { slug: 'sketch', itemId: '3790847392', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/sketch/preview.png' },
  { slug: 'three-tone-chime', itemId: '3787333944', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/three-tone-chime/preview.png' },
  { slug: 'web', itemId: '3790848555', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/web/preview.png' },
  // 2026-10-02: the web-search skill (hec-ovi/websearch-skill, MIT) — bundled in
  // resources/skills/web-search and auto-subscribed. Created 2026-10-02; steamcmd wrote the id
  // back (item 3811817455). NOTE: the item still needs the `skill` tag added by hand — steamcmd
  // cannot set tags.
  { slug: 'web-search', itemId: '3811817455', kind: 'skill', fromRepo: true },
  { slug: 'weekly-review-planning', itemId: '3790847566', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/weekly-review-planning/preview.png' },
  { slug: 'youtube-content', itemId: '3790847672', kind: 'skill', fromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/youtube-content/preview.png' },
  // 2026-10-29: proactive + the 15 provider packs became workshop items. They were bundled-only
  // (BUNDLED_WITHOUT_WORKSHOP_ITEM) since 199e564b / 192ac202; itemId '0' creates the item and
  // steamcmd writes the real id back — pin it here afterwards, together with catalog.json and a
  // matching AUTO_SUBSCRIBE_SKIP_PLUGINS / BUNDLED_WITHOUT_WORKSHOP_ITEM edit.
  { slug: 'proactive', itemId: '3829383254', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/proactive/preview.png' },
  { slug: 'provider-anthropic', itemId: '3829383808', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-anthropic/preview.png' },
  { slug: 'provider-azure', itemId: '3829384528', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-azure/preview.png' },
  { slug: 'provider-deepseek', itemId: '3829385000', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-deepseek/preview.png' },
  { slug: 'provider-github-copilot', itemId: '3829385611', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-github-copilot/preview.png' },
  { slug: 'provider-google', itemId: '3829386276', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-google/preview.png' },
  { slug: 'provider-groq', itemId: '3829386755', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-groq/preview.png' },
  { slug: 'provider-minimax', itemId: '3829387187', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-minimax/preview.png' },
  { slug: 'provider-mistral', itemId: '3829404979', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-mistral/preview.png' },
  { slug: 'provider-moonshot', itemId: '3829405291', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-moonshot/preview.png' },
  { slug: 'provider-openai', itemId: '3829405469', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-openai/preview.png' },
  { slug: 'provider-openai-codex', itemId: '3829405752', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-openai-codex/preview.png' },
  { slug: 'provider-openrouter', itemId: '3829406049', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-openrouter/preview.png' },
  { slug: 'provider-qwen', itemId: '3829406290', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-qwen/preview.png' },
  { slug: 'provider-xai', itemId: '3829406442', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-xai/preview.png' },
  { slug: 'provider-zai', itemId: '3829406621', fromRepo: true, descFromRepo: true, preview: 'apps/desktop/scripts/workshop-previews/provider-zai/preview.png' },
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
      // Python-era packs parked pip junk in node_modules/pylibs. The knowledge pack's own payload
      // IS vendor/node_modules (the wasm audio codecs), so only skip node_modules outside vendor/ —
      // otherwise a republished item silently ships without mp3/flac/ogg decoding.
      if (e.name === 'node_modules' && basename(d) !== 'vendor') continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      // pack-root settings only: a nested config.json belongs to a model, not to the pack
      // SKIP_EXT: never ship a local-only payload artifact (gguf) — see SKIP_EXT above.
      else if (!(depth === 0 && SKIP_FILES.has(e.name)) && !SKIP_EXT.has(extname(e.name))) out.push(p)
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

/**
 * Delete every file whose extension is in `exts` under `root`.
 * Needed because a `fromRepo:false` target is materialised with `cpSync(publishedRoot, staging)`
 * — a WHOLE-TREE copy that never goes through `listFiles`, so a gguf sitting in the downloaded
 * copy would ride along into the upload while `listFiles` correctly reported it as absent.
 */
function pruneExt(root, exts) {
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (exts.has(extname(e.name))) rmSync(p, { force: true })
    }
  }
  if (existsSync(root)) walk(root)
}

function sizeOf(root) {
  let n = 0
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (!SKIP_EXT.has(extname(e.name))) n += statSync(p).size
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
  // Every not-yet-published row shares itemId '0', so keying the stage/VDF by itemId makes them
  // overwrite each other (one 0/ dir, one 0.vdf — the last row wins). Key those by slug instead;
  // steamcmd still creates a new item because the VDF says publishedfileid 0.
  const stageKey = t.itemId === '0' ? `new-${t.slug}` : t.itemId
  const contentFolder = join(STAGE, stageKey)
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
    pruneExt(staging, SKIP_EXT)
  }
  rows.push({
    slug: t.slug,
    itemId: t.itemId,
    status: APPLY ? 'staged' : 'would stage',
    stageKey,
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
    // Match on BOTH slug and itemId: a slug can legitimately name two targets (crawl4ai exists as
    // both the plugin 3805005675 and the skill 3796615340), and slug-only lookup hands the skill the
    // plugin's title/description/preview.
    const t = TARGETS.find((x) => x.slug === r.slug && x.itemId === r.itemId)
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
    writeFileSync(join(STAGE, `${r.stageKey}.vdf`), vdf)
  }
}

console.log(APPLY ? 'STAGED' : 'DRY RUN (add --apply to write)')
console.log(['slug'.padEnd(16), 'itemId'.padEnd(12), 'files'.padEnd(6), 'MB'.padStart(8), 'status'].join(' '))
for (const r of rows) {
  console.log([String(r.slug).padEnd(16), String(r.itemId).padEnd(12), String(r.files ?? '-').padEnd(6), String(r.mb ?? '-').padStart(8), r.status].join(' '))
}
if (APPLY) console.log(`\nVDFs in ${STAGE}/<itemId>.vdf`)
