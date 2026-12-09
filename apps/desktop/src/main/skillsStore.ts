import { join, resolve, relative, isAbsolute, basename } from 'path'
import { createHash } from 'crypto'
import { capabilityEnabled, capabilityOwnerSlugs } from './pluginHost/capabilityRegistry'
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  statSync,
  lstatSync,
  renameSync,
} from 'fs'
import { DEFAULT_BOT_ID, assertSafeBotId } from './bots/types'

// ── Types ──

export type SkillSource = 'custom'

export type SkillRow = {
  skillId: string // skill:<slug>
  slug: string
  name: string
  description?: string
  source: SkillSource
  /** false when user disabled. */
  enabled: boolean
  /** #265 — installed in the shared Marketplace catalog (installed.js). */
  installed?: boolean
  /** #265 — installed from the shared catalog, so a bot page may only toggle it;
   *  deleting belongs to the Marketplace. Independent of this bot's on/off state:
   *  switching it OFF must not hand the bot page a delete button back. */
  marketplace?: boolean
}

/** Factory catalog kept only for seed + compatibility; no skill is privileged. */
export const FACTORY_SKILLS: ReadonlyArray<string> = [
  'caveman',
  'ponytail',
  // work
  'fatiao-docs',
  'fatiao-sheets',
  // slides: the open-slide workspace skill (renamed from the retired `open-slide` slug)
  'fatiao-slides',
  'pdf',
  'ocr-and-documents',
  'document-to-action-items',
  'meeting-action-items',
  'weekly-review-planning',
  'maps',
  'himalaya',
  'email-inbox-triage',
  'agent-browser',
  'plugin-authoring',
  'write-a-skill',
  // publish — ship the deployed artifact (bundled with the cf-publish plugin)
  'cloudflare-deploy',
  // research
  'grounded-citations',
  'llm-wiki',
  // web fetch/crawl via the crawl4ai library (the bundled skill; the heavy crawl4ai *plugin*
  // is workshop-only — see electron-builder filter / AUTO_SUBSCRIBE_SKIP_PLUGINS)
  'crawl4ai',
  // keyless multi-engine search + clean-Markdown reader (hec-ovi/websearch-skill, MIT).
  // Replaces the ddgs plugin, which is workshop-only now.
  'web-search',
  // creative
  'frontend-design',
  'html-promo-assets',
  'easy-subtitle',
  'youtube-content',
  'architecture-diagram',
  'claude-design',
  'design-md',
  'excalidraw',
  'humanizer',
  'manim-video',
  'p5js',
  'popular-web-designs',
  'pretext',
  'sketch',
]

const FACTORY_SET = new Set<string>(FACTORY_SKILLS)

/** Keep export name for compatibility */
/** @deprecated no skill is privileged; kept only for compat */
export const FACTORY_BY_SLUG = FACTORY_SET

// Legacy category names — kept only for one-time migration of old installs
const LEGACY_CATEGORIES = ['default', 'custom', 'work', 'creative', 'research'] as const

// ── Paths ──

/**
 * #250 — skills are per bot. `default` (and every pre-#250 caller that omits
 * `botId`) keeps the legacy `<dataRoot>/agent/skills` dir byte-for-byte, so an
 * existing install loses nothing. Every other bot owns
 * `<dataRoot>/bots/<botId>/skills/` — strictly inside the bot's own folder, so
 * deleting the bot takes its skills, disabled list and tombstones with it.
 */
export function skillsRoot(dataRoot: string, botId: string = DEFAULT_BOT_ID): string {
  const id = assertSafeBotId(botId)
  if (id === DEFAULT_BOT_ID) return resolve(join(dataRoot, 'agent', 'skills'))
  return resolve(join(dataRoot, 'bots', id, 'skills'))
}

function disabledPath(dataRoot: string, botId: string): string {
  return join(skillsRoot(dataRoot, botId), 'disabled.json')
}

function uninstalledPath(dataRoot: string, botId: string): string {
  return join(skillsRoot(dataRoot, botId), 'uninstalled.json')
}

/**
 * Digest record for bundled (factory) skills: slug → the source-tree digest we
 * last seeded. Lives in the data dir (never in the bundle). `seedDefaultSkills`
 * replaces a skill dir whose recorded digest no longer matches the bundle, so a
 * renamed / re-cut factory skill actually refreshes on upgrade instead of
 * staying stale forever (the old "SKILL.md exists → skip" behaviour).
 */
function factoryRecordPath(dataRoot: string, botId: string): string {
  return join(skillsRoot(dataRoot, botId), '.factory.json')
}

function readFactoryRecord(dataRoot: string, botId: string): Record<string, string> {
  const p = factoryRecordPath(dataRoot, botId)
  if (!existsSync(p)) return {}
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (isSafeSlug(k) && typeof v === 'string' && v) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeFactoryRecord(
  dataRoot: string,
  botId: string,
  record: Record<string, string>,
): void {
  const root = skillsRoot(dataRoot, botId)
  mkdirSync(root, { recursive: true })
  writeFileSync(factoryRecordPath(dataRoot, botId), JSON.stringify(record, null, 2), 'utf-8')
}

/**
 * Content digest of a directory tree: sorted relative paths + file bytes.
 * Deterministic across runs/machines; symlinks are skipped (the skill importer
 * rejects them anyway). Read errors propagate — the caller only digests a tree
 * that just came from the bundle.
 */
function digestTree(dir: string): string {
  const hash = createHash('sha256')
  const files: string[] = []
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const abs = rel ? join(dir, rel) : dir
    for (const name of readdirSync(abs)) {
      const childRel = rel ? join(rel, name) : name
      const childAbs = join(dir, childRel)
      const st = lstatSync(childAbs)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) stack.push(childRel)
      else if (st.isFile()) files.push(childRel)
    }
  }
  files.sort()
  for (const f of files) {
    hash.update(f)
    hash.update('\0')
    hash.update(readFileSync(join(dir, f)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Locate a bundled skill dir: flat `<source>/<slug>` first, then legacy nested. */
function findBundledSkillDir(source: string, slug: string): string | null {
  const flat = join(source, slug)
  if (existsSync(join(flat, 'SKILL.md'))) return flat
  try {
    for (const ent of readdirSync(source, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const cand = join(source, ent.name, slug)
      if (existsSync(join(cand, 'SKILL.md'))) return cand
    }
  } catch {
    // ignore
  }
  return null
}

function readUninstalled(dataRoot: string, botId: string = DEFAULT_BOT_ID): Set<string> {
  const p = uninstalledPath(dataRoot, botId)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    return new Set(
      raw.filter((x): x is string => typeof x === 'string' && isSafeSlug(x)),
    )
  } catch {
    return new Set()
  }
}

/**
 * Remove a slug's skill tombstone (agent/skills/uninstalled.json) so a
 * deliberate workshop re-subscribe resumes updates. Idempotent; no-op for
 * unsafe slugs or absent entries.
 */
export function clearSkillTombstone(
  dataRoot: string,
  slug: string,
  botId: string = DEFAULT_BOT_ID,
): void {
  if (!isSafeSlug(slug)) return
  const p = uninstalledPath(dataRoot, botId)
  let slugs: string[] = []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (Array.isArray(raw)) slugs = raw.filter((x): x is string => typeof x === 'string')
  } catch {
    return
  }
  if (!slugs.includes(slug)) return
  const next = slugs.filter((s) => s !== slug)
  mkdirSync(skillsRoot(dataRoot, botId), { recursive: true })
  writeFileSync(p, JSON.stringify(next, null, 2), 'utf-8')
}

/**
 * Tombstone slugs the user explicitly uninstalled (agent/skills/uninstalled.json).
 * Exposed for workshop auto-subscribe / sync gating: a tombstoned slug must
 * never be re-subscribed, re-seeded, or re-imported from a lingering Steam
 * subscription. Empty/corrupt file → empty set (fail-open read, callers gate).
 */
export function readUninstalledSkillSlugs(
  dataRoot: string,
  botId: string = DEFAULT_BOT_ID,
): Set<string> {
  return readUninstalled(dataRoot, botId)
}

function writeUninstalled(
  dataRoot: string,
  botId: string,
  set: Set<string>,
): void {
  const root = skillsRoot(dataRoot, botId)
  mkdirSync(root, { recursive: true })
  const list = [...set].sort()
  writeFileSync(uninstalledPath(dataRoot, botId), JSON.stringify(list, null, 2), 'utf-8')
}

// ── Path jail ──

function assertInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape')
  }
  return abs
}

function resolveUnder(root: string, ...parts: string[]): string {
  return assertInside(resolve(root, ...parts), root)
}

export function isSafeSlug(s: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

export function isFactorySlug(_slug: string): boolean {
  return false
}

// ── Disabled skills (SoR: agent/skills/disabled.json) ──

function readDisabled(dataRoot: string, botId: string): Set<string> {
  const p = disabledPath(dataRoot, botId)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    return new Set(
      raw.filter((x): x is string => typeof x === 'string' && isSafeSlug(x)),
    )
  } catch {
    return new Set()
  }
}

function writeDisabled(dataRoot: string, botId: string, set: Set<string>): void {
  const root = skillsRoot(dataRoot, botId)
  mkdirSync(root, { recursive: true })
  const list = [...set].sort()
  writeFileSync(disabledPath(dataRoot, botId), JSON.stringify(list, null, 2), 'utf-8')
}

// ── Migration: legacy category dirs → flat ──

function migrateLegacyCategoriesToFlat(dataRoot: string, botId: string): void {
  // Legacy category dirs (<root>/<category>/<slug>) only ever existed in the
  // pre-#250 default dir; a bot's dir is created flat, so there is nothing to
  // migrate and no reason to touch it.
  if (botId !== DEFAULT_BOT_ID) return
  const root = skillsRoot(dataRoot, botId)
  if (!existsSync(root)) return
  try {
    for (const cat of LEGACY_CATEGORIES) {
      const catDir = join(root, cat)
      if (!existsSync(catDir)) continue
      let stat: ReturnType<typeof statSync>
      try {
        stat = statSync(catDir)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      for (const ent of readdirSync(catDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
        const slug = ent.name
        const src = join(catDir, slug)
        if (!existsSync(join(src, 'SKILL.md'))) continue
        const dest = join(root, slug)
        if (existsSync(dest)) {
          // already migrated (flat wins); remove legacy copy
          // keep flat, drop legacy
          try {
            rmSync(src, { recursive: true, force: true })
          } catch {
            // ignore
          }
          continue
        }
        // move legacy category/slug → flat/slug
        try {
          // Ensure dest parent exists (root)
          // Use rename if possible, else copy
          const tmpDest = dest
          mkdirSync(root, { recursive: true })
          // try rename (same volume)
          try {
            // Node fs.renameSync would work but we use rm/copy for safety across volumes
            // Simple: copy tree then rm src
            copySkillTree(src, tmpDest)
            rmSync(src, { recursive: true, force: true })
          } catch {
            // copy already attempted partially; ensure cleanup not leaving half
            if (existsSync(tmpDest) && !existsSync(join(tmpDest, 'SKILL.md'))) {
              rmSync(tmpDest, { recursive: true, force: true })
            }
          }
        } catch {
          // ignore migration errors per slug
        }
      }
      // remove empty category dir
      try {
        const remaining = readdirSync(catDir)
        if (remaining.length === 0) rmSync(catDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  } catch {
    // migration is best-effort
  }
}

// ── YAML frontmatter (single-line keys only) ──

export function parseFrontmatter(content: string): {
  name?: string
  description?: string
} {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return {}
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  if (end >= lines.length) return {}

  let name: string | undefined
  let description: string | undefined
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim()
    const nm = line.match(/^name:\s*(.+)$/)
    if (nm) {
      name = nm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
    const dm = line.match(/^description:\s*(.+)$/)
    if (dm) {
      description = dm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
  }
  return { name: name || undefined, description }
}

function readSkillRow(
  skillDir: string,
  slug: string,
  disabled: Set<string>,
): SkillRow | null {
  const skillMd = join(skillDir, 'SKILL.md')
  if (!existsSync(skillMd)) return null
  const raw = readFileSync(skillMd, 'utf-8')
  const fm = parseFrontmatter(raw)
  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
    source: 'custom',
    enabled: !disabled.has(slug),
  }
}

/** Find skill dir: flat layout agent/skills/<slug> */
export function findSkillDirBySlug(
  dataRoot: string,
  slug: string,
  botId: string = DEFAULT_BOT_ID,
): { path: string } | null {
  if (!isSafeSlug(slug)) return null
  const root = skillsRoot(dataRoot, botId)
  if (!existsSync(root)) return null

  // migrate legacy before lookup (best-effort, idempotent)
  migrateLegacyCategoriesToFlat(dataRoot, botId)

  const flat = join(root, slug)
  if (existsSync(join(flat, 'SKILL.md'))) {
    return { path: flat }
  }
  // fallback: legacy nested location (if migration hasn't run yet due to race)
  for (const cat of LEGACY_CATEGORIES) {
    const p = join(root, cat, slug)
    if (existsSync(join(p, 'SKILL.md'))) {
      return { path: p }
    }
  }
  return null
}

/** Hard cap on the body the renderer may receive from `skills:read`. */
export const SKILL_MARKDOWN_MAX_BYTES = 256 * 1024

export type SkillMarkdown = {
  markdown: string
  /** Absolute path of the SKILL.md that was read. */
  path: string
  /** true when the file was longer than SKILL_MARKDOWN_MAX_BYTES and got cut. */
  truncated: boolean
}

/**
 * Read one skill's SKILL.md for the Skills panel drawer.
 *
 * Accepts the row's `skill:<slug>` id or a bare slug, like `removeSkill`.
 * `resolveUnder` (the same path jail `listSkills` builds its rows with) is the
 * ONLY guard: whatever the renderer names must land inside the skills root, so
 * `..` and absolute ids are refused instead of read. Returns null when nothing
 * resolves — the IPC turns that into E_SKILL_NOT_FOUND.
 */
export function readSkillMarkdown(
  dataRoot: string,
  skillId: string,
  botId: string = DEFAULT_BOT_ID,
): SkillMarkdown | null {
  const id = skillId.startsWith('skill:') ? skillId.slice('skill:'.length) : skillId
  if (!id || id.includes('\0')) return null

  let skillMd: string
  try {
    skillMd = join(resolveUnder(skillsRoot(dataRoot, botId), id), 'SKILL.md')
  } catch {
    return null
  }
  if (!existsSync(skillMd)) return null

  if (!statSync(skillMd).isFile()) return null
  const buf = readFileSync(skillMd)
  if (buf.length <= SKILL_MARKDOWN_MAX_BYTES) {
    return { markdown: buf.toString('utf-8'), path: skillMd, truncated: false }
  }
  // Cut at the cap, then drop a half UTF-8 sequence at the seam so the body does
  // not end in a replacement char. Read-only: the file itself is never written.
  // ponytail: the whole file is still read main-side; stream it only if a skill
  // body ever gets big enough to matter (they are markdown, ~KiB).
  let end = SKILL_MARKDOWN_MAX_BYTES
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { markdown: buf.subarray(0, end).toString('utf-8'), path: skillMd, truncated: true }
}

// ── Shared catalog (#265) ──
//
// The skill FOLDERS stay per bot (`skillsRoot`): every bot has its own copy, so
// one bot's edit/retire cannot reach into another's. What is shared is the
// INSTALL list — `<dataRoot>/agent/skills/installed.json`, the slugs that came in
// from the Marketplace — which is what tells a page whether a row may be
// uninstalled here (Marketplace) or merely switched on/off (inside a bot).

function installedCatalogPath(dataRoot: string): string {
  return join(skillsRoot(dataRoot), 'installed.json')
}

/** Slugs the Marketplace installed from the shared catalog. Corrupt → empty. */
export function readInstalledCatalog(dataRoot: string): Set<string> {
  const p = installedCatalogPath(dataRoot)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    const list = Array.isArray(raw) ? raw : (raw as { slugs?: unknown })?.slugs
    if (!Array.isArray(list)) return new Set()
    return new Set(list.filter((s): s is string => typeof s === 'string' && isSafeSlug(s)))
  } catch {
    return new Set()
  }
}

/** Record (or drop) a Marketplace install. Idempotent; mkdirs the skills root. */
export function setInstalledFromMarketplace(dataRoot: string, slug: string, on: boolean): void {
  if (!isSafeSlug(slug)) return
  const set = readInstalledCatalog(dataRoot)
  if (on === set.has(slug)) return
  if (on) set.add(slug)
  else set.delete(slug)
  mkdirSync(skillsRoot(dataRoot), { recursive: true })
  writeFileSync(installedCatalogPath(dataRoot), JSON.stringify([...set].sort(), null, 2), 'utf-8')
}

function markMarketplace(row: SkillRow | null, catalog: Set<string>): SkillRow | null {
  if (!row) return null
  const installed = catalog.has(row.slug)
  // Catalog membership, not "enabled here": the bot page's delete gate keys on
  // this, and a per-bot OFF must never look like a locally-owned skill.
  return { ...row, installed, marketplace: installed }
}

export function listSkills(dataRoot: string, botId: string = DEFAULT_BOT_ID): SkillRow[] {
  const root = skillsRoot(dataRoot, botId)
  const catalog = readInstalledCatalog(dataRoot)
  if (!existsSync(root)) return []

  migrateLegacyCategoriesToFlat(dataRoot, botId)

  const disabled = readDisabled(dataRoot, botId)
  const rows: SkillRow[] = []
  const seen = new Set<string>()

  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    // skip files like disabled.json; only dirs with SKILL.md are skills
    if (seen.has(ent.name)) continue
    let skillDir: string
    try {
      skillDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }
    const row = markMarketplace(readSkillRow(skillDir, ent.name, disabled), catalog)
    if (row) {
      seen.add(ent.name)
      rows.push(row)
    }
  }

  return rows
}

/**
 * Paths for agent additionalSkillPaths: each enabled skill dir.
 * Disabled skills omitted so pi never loads them.
 */
export function resolveEnabledSkillPaths(
  dataRoot: string,
  botId: string = DEFAULT_BOT_ID,
): string[] {
  const root = skillsRoot(dataRoot, botId)
  if (!existsSync(root)) return []

  migrateLegacyCategoriesToFlat(dataRoot, botId)

  const disabled = readDisabled(dataRoot, botId)
  const paths: string[] = []

  for (const slug of FACTORY_SKILLS) {
    if (disabled.has(slug)) continue
    const dir = join(root, slug)
    if (existsSync(join(dir, 'SKILL.md'))) {
      paths.push(dir)
    }
  }

  // custom + any other flat skills (including factory already covered, but dedupe)
  const seen = new Set(paths)
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    const dir = join(root, ent.name)
    if (!existsSync(join(dir, 'SKILL.md'))) continue
    if (disabled.has(ent.name)) continue
    if (seen.has(dir)) continue
    // FACTORY_SKILLS already added; custom and any other
    paths.push(dir)
    seen.add(dir)
  }

  // evolution products: whichever ENABLED pack declares `capabilities.selfImprove`
  // owns the mirror inside its OWN data dir (<plugins>/<slug>/data/evolution/skills).
  // Resolving the owner by capability — instead of the literal `evolution`
  // directory — is what lets a replacement or renamed pack still feed pi's loader.
  // Gated on the capability: nobody declaring it → no evolution skills at all.
  // Slugs already emitted from the skills root win (no duplicate registration).
  if (capabilityEnabled(dataRoot, 'selfImprove')) {
    const emittedSlugs = new Set(paths.map((p) => basename(p)))
    for (const owner of capabilityOwnerSlugs(dataRoot, 'selfImprove')) {
      const evolutionRoot = join(dataRoot, 'agent', 'plugins', owner, 'data', 'evolution', 'skills')
      if (!existsSync(evolutionRoot)) continue
      for (const ent of readdirSync(evolutionRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
        if (disabled.has(ent.name) || emittedSlugs.has(ent.name)) continue
        const dir = join(evolutionRoot, ent.name)
        if (!existsSync(join(dir, 'SKILL.md'))) continue
        paths.push(dir)
        emittedSlugs.add(ent.name)
      }
    }
  }

  return paths
}

export function setSkillEnabled(
  dataRoot: string,
  skillId: string,
  enabled: boolean,
  botId: string = DEFAULT_BOT_ID,
): { ok: boolean; message?: string; row?: SkillRow } {
  let slug: string
  const prefixed = /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(skillId)) slug = skillId
  else return { ok: false, message: 'Invalid skill id' }

  const found = findSkillDirBySlug(dataRoot, slug, botId)
  if (!found) return { ok: false, message: 'Skill not found' }

  const disabled = readDisabled(dataRoot, botId)
  if (enabled) disabled.delete(slug)
  else disabled.add(slug)
  writeDisabled(dataRoot, botId, disabled)

  const row = readSkillRow(found.path, slug, disabled)
  return row ? { ok: true, row } : { ok: false, message: 'Skill not found' }
}

export function removeSkill(
  dataRoot: string,
  skillId: string,
  botId: string = DEFAULT_BOT_ID,
): { removed: boolean; message?: string } {
  let slug: string
  const prefixed = /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(skillId)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(skillId)) slug = skillId
  else return { removed: false, message: 'Invalid skill id' }

  const found = findSkillDirBySlug(dataRoot, slug, botId)
  if (!found) return { removed: false, message: 'Skill not found' }

  rmSync(found.path, { recursive: true, force: true })
  // also clean disabled entry if present
  const disabled = readDisabled(dataRoot, botId)
  if (disabled.delete(slug)) writeDisabled(dataRoot, botId, disabled)
  // tombstone: removed skills must never be re-seeded
  const uninstalled = readUninstalled(dataRoot, botId)
  uninstalled.add(slug)
  writeUninstalled(dataRoot, botId, uninstalled)
  // #265 — a Marketplace item belongs to the shared catalog, not to a bot: taking
  // it out here also takes it out of the catalog, or the next seed puts it back.
  setInstalledFromMarketplace(dataRoot, slug, false)
  return { removed: true }
}

// Factory skills deleted from the catalog but possibly still on disk from an
// older install. `removeSkill` deletes the copy AND writes the uninstalled
// tombstone, so neither seed nor the workshop sync can revive it. Idempotent:
// a second run finds no directory and does nothing.
// The retired slug is the old brand name: installs that predate the rename keep
// an `open-slide` dir, and it must be deleted + tombstoned so neither seed nor
// the workshop sync brings it back.
// ponytail: one hardcoded slug; grow into a list only when a second skill retires.
const RETIRED_FACTORY_SKILLS = ['open-slide'] as const

export function retireRemovedFactorySkills(
  dataRoot: string,
  botId: string = DEFAULT_BOT_ID,
): void {
  const root = skillsRoot(dataRoot, botId)
  for (const slug of RETIRED_FACTORY_SKILLS) {
    if (!existsSync(join(root, slug, 'SKILL.md'))) continue
    const r = removeSkill(dataRoot, slug, botId)
    if (!r.removed) console.warn(`[skills] retire ${slug}:`, r.message ?? 'failed')
  }
}

/**
 * Current version wins over a stale tombstone. A slug that is BOTH tombstoned
 * and listed in `FACTORY_SKILLS` was retired by an older build by mistake (e.g.
 * the `fatiao-slides` rename) — the tombstone would otherwise block the bundled
 * skill forever. Drop only those tombstones; a slug the current version no
 * longer ships (a deliberate user uninstall, or a retired slug like
 * `open-slide`) is left blocked.
 *
 * Returns the reconciled set. Idempotent: no tombstone to clear → no write, no
 * log. One write + one log per stale slug on the run that clears it.
 */
function reconcileFactoryTombstones(dataRoot: string, botId: string): Set<string> {
  const uninstalled = readUninstalled(dataRoot, botId)
  const stale = [...uninstalled].filter((slug) => FACTORY_SET.has(slug))
  if (stale.length === 0) return uninstalled
  for (const slug of stale) uninstalled.delete(slug)
  writeUninstalled(dataRoot, botId, uninstalled)
  for (const slug of stale) {
    console.info(
      `[skills] seed: cleared stale tombstone '${slug}' — the current version ships it as a factory skill ` +
        '(a previous version retired it by mistake)',
    )
  }
  return uninstalled
}

// ── Seed ──

function isSkillsBundleDir(p: string): boolean {
  try {
    if (!existsSync(p) || !statSync(p).isDirectory()) return false
    // flat layout: p/<slug>/SKILL.md (check caveman)
    if (existsSync(join(p, 'caveman', 'SKILL.md'))) return true
    // legacy nested: p/default/caveman/SKILL.md
    if (existsSync(join(p, 'default', 'caveman', 'SKILL.md'))) return true
    return false
  } catch {
    return false
  }
}

function findSeedSource(): string | null {
  const candidates: string[] = []

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'skills'))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'skills'))
      candidates.push(join(appPath, '..', 'resources', 'skills'))
      candidates.push(join(appPath, '..', '..', 'resources', 'skills'))
    }
  } catch {
    // electron not available
  }

  if (typeof process.cwd === 'function') {
    const cwd = process.cwd()
    candidates.push(join(cwd, 'resources', 'skills'))
    candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'skills'))
  }

  let dir = __dirname
  for (let i = 0; i < 12; i++) {
    candidates.push(join(dir, 'resources', 'skills'))
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }

  for (const raw of candidates) {
    const p = resolve(raw)
    if (isSkillsBundleDir(p)) return p
  }
  return null
}

const MAX_IMPORT_FILES = 20000 // 20k (was 200): keep parity with the plugin importer (knowledge workshop pack)

function copySkillTree(sourceDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  const stack: string[] = ['']
  let fileCount = 0

  while (stack.length > 0) {
    const rel = stack.pop()!
    const srcDir = rel ? join(sourceDir, rel) : sourceDir

    for (const name of readdirSync(srcDir)) {
      const childRel = rel ? join(rel, name) : name
      const childSrc = join(sourceDir, childRel)
      const st = lstatSync(childSrc)

      if (st.isSymbolicLink()) {
        throw new Error('Symbolic links are not allowed in skill packages')
      }

      const parts = childRel.split(/[/\\]/).filter(Boolean)
      const childDest = resolveUnder(destDir, ...parts)

      if (st.isDirectory()) {
        mkdirSync(childDest, { recursive: true })
        stack.push(childRel)
      } else if (st.isFile()) {
        fileCount++
        if (fileCount > MAX_IMPORT_FILES) {
          throw new Error(
            `Source directory has too many files (max ${MAX_IMPORT_FILES})`,
          )
        }
        mkdirSync(join(childDest, '..'), { recursive: true })
        copyFileSync(childSrc, childDest)
      }
    }
  }
}

export function importSkillDir(
  dataRoot: string,
  sourceDir: string,
  opts?: { preferredSlug?: string; botId?: string },
): SkillRow {
  if (!existsSync(sourceDir)) {
    throw new Error('Source directory does not exist: ' + sourceDir)
  }
  const srcStat = lstatSync(sourceDir)
  if (srcStat.isSymbolicLink()) {
    throw new Error('Symbolic links are not allowed in skill packages')
  }
  if (!srcStat.isDirectory()) {
    throw new Error('Source is not a directory: ' + sourceDir)
  }

  const srcSkillMd = join(sourceDir, 'SKILL.md')
  if (!existsSync(srcSkillMd)) {
    throw new Error('SKILL.md not found in: ' + sourceDir)
  }
  if (lstatSync(srcSkillMd).isSymbolicLink() || !statSync(srcSkillMd).isFile()) {
    throw new Error('SKILL.md must be a regular file')
  }

  const raw = readFileSync(srcSkillMd, 'utf-8')
  const fm = parseFrontmatter(raw)
  if (!fm.description || fm.description.trim().length === 0) {
    throw new Error(
      'SKILL.md is missing a description in its frontmatter — pi requires description',
    )
  }

  let slug: string | undefined
  if (opts?.preferredSlug && isSafeSlug(opts.preferredSlug)) {
    slug = opts.preferredSlug
  } else if (fm.name && isSafeSlug(fm.name)) {
    slug = fm.name
  } else {
    const base = basename(sourceDir)
    if (isSafeSlug(base)) slug = base
  }
  if (!slug) {
    throw new Error(
      'Cannot determine a valid skill slug. Frontmatter name must be a safe slug ' +
        '(a-z0-9 + hyphens), or the directory name must be one.',
    )
  }

  const botId = opts?.botId ?? DEFAULT_BOT_ID
  const root = skillsRoot(dataRoot, botId)
  mkdirSync(root, { recursive: true })
  migrateLegacyCategoriesToFlat(dataRoot, botId)
  const dest = resolveUnder(root, slug)
  const existing = findSkillDirBySlug(dataRoot, slug, botId)
  const parkedForOverwrite = existing ? existing.path + '.bak-overwrite-' + Date.now() : null
  if (existing) {
    try {
      renameSync(existing.path, parkedForOverwrite!)
    } catch {
      throw new Error('Skill already exists: ' + slug)
    }
  } else if (existsSync(dest)) {
    throw new Error('Skill already exists: ' + slug)
  }

  try {
    copySkillTree(sourceDir, dest)
  } catch (error) {
    rmSync(dest, { recursive: true, force: true })
    if (parkedForOverwrite && existsSync(parkedForOverwrite)) {
      try {
        renameSync(parkedForOverwrite, existing!.path)
      } catch {
        // best-effort restore
      }
    }
    throw error
  }
  if (parkedForOverwrite) {
    rmSync(parkedForOverwrite, { recursive: true, force: true })
  }

  return {
    skillId: `skill:${slug}`,
    slug,
    name: fm.name || slug,
    description: fm.description,
    source: 'custom',
    enabled: true,
  }
}

export type SeedDefaultSkillsOpts = {
  /** Test seam: use this bundle dir instead of walking for `resources/skills`. */
  sourceDir?: string
  /** Run once per process. */
  oncePerProcess?: boolean
}

const seededDefaultSkillsInProcess = new Set<string>()

export function seedDefaultSkills(dataRoot: string, opts: SeedDefaultSkillsOpts = {}): void {
  const onceKey = `${resolve(dataRoot)}::${opts.sourceDir ? resolve(opts.sourceDir) : ''}`
  if (opts.oncePerProcess && seededDefaultSkillsInProcess.has(onceKey)) return

  const botId = DEFAULT_BOT_ID
  const root = skillsRoot(dataRoot, botId)
  mkdirSync(root, { recursive: true })
  migrateLegacyCategoriesToFlat(dataRoot, botId)
  retireRemovedFactorySkills(dataRoot, botId)

  // Current factory set wins over a stale tombstone (see
  // `reconcileFactoryTombstones`): drop tombstones for slugs this version still
  // bundles, keep every other tombstone so removed skills are never revived.
  const uninstalled = reconcileFactoryTombstones(dataRoot, botId)

  const source = opts.sourceDir ? resolve(opts.sourceDir) : findSeedSource()
  if (!source) {
    console.warn('[skills] seed: no bundled skills source found')
    return
  }

  const record = readFactoryRecord(dataRoot, botId)
  let recordDirty = false

  for (const slug of FACTORY_SKILLS) {
    if (uninstalled.has(slug)) continue

    const srcDir = findBundledSkillDir(source, slug)
    if (!srcDir) {
      console.warn('[skills] seed: missing', slug)
      continue
    }

    // Everything per-slug is best-effort: one bad bundle dir must not stop the rest.
    try {
      const digest = digestTree(srcDir)
      const destDir = join(root, slug)
      const hasDest = existsSync(join(destDir, 'SKILL.md'))

      // Up to date: the recorded digest is the bundle's current content — leave the
      // on-disk copy alone (also lets a user's local edits survive until the bundle
      // itself changes).
      if (hasDest && record[slug] === digest) continue

      // Fresh install, or the bundle content changed since we last seeded (a rename
      // re-cut, an edit, …) → replace the whole dir so upgrade users get the new one.
      // Park the old copy first: a failed copy must not leave the user with nothing.
      const parked = hasDest ? `${destDir}.bak-seed-${process.pid}` : null
      if (parked && existsSync(parked)) rmSync(parked, { recursive: true, force: true })
      if (parked) renameSync(destDir, parked)
      try {
        copySkillTree(srcDir, destDir)
      } catch (err) {
        rmSync(destDir, { recursive: true, force: true })
        if (parked && existsSync(parked)) {
          try {
            renameSync(parked, destDir)
          } catch {
            // best-effort restore
          }
        }
        throw err
      }
      if (parked && existsSync(parked)) rmSync(parked, { recursive: true, force: true })

      if (record[slug] !== digest) {
        record[slug] = digest
        recordDirty = true
      }
    } catch (err) {
      console.warn('[skills] seed: failed to refresh', slug, err instanceof Error ? err.message : err)
    }
  }

  if (recordDirty) writeFactoryRecord(dataRoot, botId, record)

  if (opts.oncePerProcess) {
    seededDefaultSkillsInProcess.add(onceKey)
  }
}

