#!/usr/bin/env node
/**
 * gen-workshop-catalog — one-shot dev-machine tool. Reads the developer's
 * dataRoot workshop-published.json (SoR written by workshopPublish.ts) and
 * emits resources/workshop/catalog.json, the slug→itemId map bundled with
 * the installer for first-run auto-subscribe (workshop/autoSubscribe.ts).
 *
 * Run from repo root after publishing/updating workshop items:
 *   node apps/desktop/scripts/gen-workshop-catalog.mjs
 *
 * Fail-closed: refuses to write when any key/value fails validation, when
 * the catalog shrinks vs an existing catalog.json (protects against reading
 * a corrupted/partial published map), or when nothing changed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const ITEM_ID_RE = /^\d+$/

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const outPath = join(repoRoot, 'apps', 'desktop', 'resources', 'workshop', 'catalog.json')

// Same default dataRoot resolution as main/index.ts (app.getPath('appData')/Fatiao).
const dataRoot = process.env.FATIAO_DATA_ROOT?.trim() || join(process.env.APPDATA ?? '', 'Fatiao')
const publishedPath = join(dataRoot, 'agent', 'workshop-published.json')

if (!existsSync(publishedPath)) {
  console.error(`[gen-workshop-catalog] published map not found: ${publishedPath}`)
  console.error('[gen-workshop-catalog] Run on the dev machine that published the 67 items, or set FATIAO_DATA_ROOT.')
  process.exit(1)
}

let raw
try {
  raw = JSON.parse(readFileSync(publishedPath, 'utf-8'))
} catch (err) {
  console.error(`[gen-workshop-catalog] published map is not valid JSON: ${err.message}`)
  process.exit(1)
}
if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
  console.error('[gen-workshop-catalog] published map must be a JSON object')
  process.exit(1)
}

const skills = {}
const plugins = {}
const problems = []
for (const [key, value] of Object.entries(raw)) {
  const colon = key.indexOf(':')
  const kind = colon < 0 ? null : key.slice(0, colon)
  const slug = colon < 0 ? null : key.slice(colon + 1)
  if (kind !== 'skill' && kind !== 'plugin') {
    problems.push(`bad kind in key: ${JSON.stringify(key)}`)
    continue
  }
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    problems.push(`bad slug in key: ${JSON.stringify(key)}`)
    continue
  }
  if (typeof value !== 'string' || !ITEM_ID_RE.test(value)) {
    problems.push(`bad itemId for ${key}: ${JSON.stringify(value)}`)
    continue
  }
  const bucket = kind === 'skill' ? skills : plugins
  if (bucket[slug] !== undefined && bucket[slug] !== value) {
    problems.push(`duplicate slug with different itemId: ${key}`)
    continue
  }
  bucket[slug] = value
}

if (problems.length > 0) {
  console.error('[gen-workshop-catalog] validation failed:')
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}

const skillCount = Object.keys(skills).length
const pluginCount = Object.keys(plugins).length
if (skillCount + pluginCount === 0) {
  console.error('[gen-workshop-catalog] published map is empty — refusing to write an empty catalog')
  process.exit(1)
}

const catalog = { version: 1, skills, plugins }

if (existsSync(outPath)) {
  let prev
  try {
    prev = JSON.parse(readFileSync(outPath, 'utf-8'))
  } catch {
    prev = null
  }
  const prevCount =
    prev && typeof prev === 'object'
      ? Object.keys(prev.skills ?? {}).length + Object.keys(prev.plugins ?? {}).length
      : 0
  if (skillCount + pluginCount < prevCount) {
    console.error(
      `[gen-workshop-catalog] refusing to shrink catalog: existing ${prevCount} items → new ${skillCount + pluginCount}. ` +
        'If the published map is corrupted, restore it before regenerating.',
    )
    process.exit(1)
  }
  const prevJson = JSON.stringify({ version: 1, skills: prev?.skills ?? {}, plugins: prev?.plugins ?? {} })
  if (prevJson === JSON.stringify(catalog)) {
    console.log(`[gen-workshop-catalog] no changes (skills ${skillCount}, plugins ${pluginCount})`)
    process.exit(0)
  }
}

mkdirSync(dirname(outPath), { recursive: true })
// CRLF on purpose: the repo tracks this file with CRLF, so a plain '\n' write made every regeneration a
// whole-file diff (git saw no common lines) instead of the one or two lines that actually changed.
writeFileSync(outPath, JSON.stringify(catalog, null, 2).replace(/\n/g, '\r\n') + '\r\n', 'utf-8')
console.log(`[gen-workshop-catalog] wrote ${outPath}`)
console.log(`[gen-workshop-catalog] skills: ${skillCount}, plugins: ${pluginCount}, total: ${skillCount + pluginCount}`)
