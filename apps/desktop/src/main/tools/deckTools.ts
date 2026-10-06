/**
 * `deck.*` host tool surface (L1) — the product path for the fatiao-slides skill.
 *
 * Seven actions: status / scaffold / themes / preview / check / render / finalize. They run in the Electron main process
 * (unsandboxed), which is the whole point: the old path shelled out to Python and a system browser,
 * neither of which the deck runtime may rely on. `status` is meant to be called first and, when it
 * reports `degraded:true`, the skill reports once and stops (G2) rather than re-trying via shell.
 *
 * Registration: the names are declared by the bundled `fatiao-slides` skill's
 * tools.json (read-only seed; kind 'desktop') and wired by `tools/familyTools.ts`
 * — the same declaration mechanism as the other desktop families, gated by the
 * skill's enabled state. This module keeps `registerDeckTools()` exported so
 * tests/harnesses can register explicitly; module load no longer self-registers.
 */
import { z } from 'zod'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Observation, ToolDef } from './types'
import { register, isRegistered } from './registry'
import { getCurrentAgentSessionId, getCurrentAgentRunId } from '../agent/runContext'
import { isRunAttended } from '../agent/toolApproval'
import { resolveSessionCwd } from '../session/store'
import { extractSlides, runGates } from './deck/gates'
import { renderDeck } from './deck/render'
import { finalizeCheck } from './deck/finalize'
import { deckStatus } from './deck/status'
import { planPages, pickTheme } from './deck/plan'
import { loadBlockSection, restampSection, scaffoldHtml } from './deck/scaffold'
import { deckPreview, deckThemes, readPickerEvidence, checkTierFullyPreviewed } from './deck/themes'
import { categoryForTheme } from './deck/categories'
import { blockRoleMap, filterBlocks, listThemes, readBlocksIndex, resolveSkillRoot } from './deck/catalog'

const DEFAULT_CANVAS = { w: 1920, h: 1080 }
const MAX_DECK_BYTES = 8 * 1024 * 1024

interface SessionCtx {
  sessionId: string
  dataRoot: string
  cwd: string
}

function sessionCtx(): { ok: true; ctx: SessionCtx } | { ok: false; observation: Observation } {
  const sid = getCurrentAgentSessionId()
  const dataRoot = process.env['FATIAO_DATA_ROOT'] ?? ''
  if (!sid || !dataRoot) {
    return { ok: false, observation: { ok: false, message: 'deck tool needs a session context (E_SESSION_CONTEXT)' } }
  }
  try {
    return { ok: true, ctx: { sessionId: sid, dataRoot, cwd: resolveSessionCwd(sid, dataRoot) } }
  } catch (e) {
    return { ok: false, observation: { ok: false, message: `session cwd unavailable: ${e instanceof Error ? e.message : String(e)}` } }
  }
}

/** Resolve a user-supplied relative path inside the session cwd (fail-closed on escape). */
function resolveInsideCwd(cwd: string, rel: string): { ok: true; abs: string; rel: string } | { ok: false; message: string } {
  const abs = resolve(cwd, rel)
  const r = relative(cwd, abs)
  // '' (the cwd itself, e.g. outDir '.'), '..' and absolute are all decided here; the deck-file
  // caller passes a file path so '' would fail later at readFileSync (EISDIR), never escape.
  if (r.startsWith('..') || isAbsolute(r)) {
    return { ok: false, message: `path must stay inside the session workspace (cwd=${cwd} path=${rel})` }
  }
  return { ok: true, abs, rel: r ? r.replace(/\\/g, '/') : '.' }
}

function readDeck(abs: string): { ok: true; html: string } | { ok: false; message: string } {
  try {
    if (!existsSync(abs) || !statSync(abs).isFile()) return { ok: false, message: `deck file not found: ${abs}` }
    const size = statSync(abs).size
    if (size === 0) return { ok: false, message: `deck file is empty: ${abs}` }
    if (size > MAX_DECK_BYTES) return { ok: false, message: `deck file is too large (${size} bytes)` }
    return { ok: true, html: readFileSync(abs, 'utf-8') }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** Blank out non-markup interiors (keeping length) so CSS/JS/comments cannot fake a tag. */
function maskNonMarkup(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => ' '.repeat(m.length))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => ' '.repeat(m.length))
    .replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length))
}

/** Locate the inner HTML of the first real `<div class="deck">` (balance scan; null = not a deck). */
function deckInnerRange(html: string): { start: number; end: number } | null {
  const masked = maskNonMarkup(html)
  const open = /<div\b[^>]*\bclass="[^"]*\bdeck\b[^"]*"[^>]*>/i.exec(masked)
  if (!open) return null
  const from = open.index + open[0].length
  const re = /<div\b|<\/div>/gi
  re.lastIndex = from
  let depth = 1
  let m: RegExpExecArray | null
  while ((m = re.exec(masked))) {
    if (m[0].toLowerCase() === '</div>') depth--
    else depth++
    if (depth === 0) return { start: from, end: m.index }
  }
  return null
}

function sectionSlug(sec: string): string {
  const m = /\bdata-family\s*=\s*"([^"]*)"/i.exec(sec)
  return (m?.[1] ?? '').trim()
}

function countFindings(findings: { severity: string }[]): { blocker: number; major: number; minor: number; note: number } {
  const out = { blocker: 0, major: 0, minor: 0, note: 0 }
  for (const f of findings) {
    if (f.severity === 'blocker') out.blocker++
    else if (f.severity === 'major') out.major++
    else if (f.severity === 'minor') out.minor++
    else out.note++
  }
  return out
}

// ── deck.status ──

const StatusSchema = z.object({})

const statusTool: ToolDef = {
  name: 'deck.status',
  timeoutMs: 30_000,
  description:
    'Check the slide engine before building a deck. Reports whether the in-app renderer is available, where the slide skill lives, and how many themes/families exist. Never throws. / 构建幻灯片前先调用：报告内置渲染引擎是否可用、技能目录与主题/版式数量。失败也返回结果（degraded:true）。',
  schema: StatusSchema,
  fn: async (): Promise<Observation> => {
    try {
      return { ok: true, value: await deckStatus() }
    } catch (e) {
      // The contract is "report, never throw": a thrown tool call is what makes the model try
      // another route. SKILL.md's hard rule covers ok:false the same way as degraded:true.
      return { ok: false, message: `deck.status: ${e instanceof Error ? e.message : String(e)}` }
    }
  },
}

// ── deck.scaffold ──

const ScaffoldSchema = z.object({
  path: z.string().min(1).max(512).describe('output HTML path relative to the session workspace, e.g. slides.html'),
  brief: z.string().min(1).max(4000).describe("the user's slide request, verbatim"),
  emphasis: z.enum(['data', 'story', 'process', 'compare']).optional().describe('narrative emphasis; biases the layout-family order, never narrows it'),
  pageCount: z.number().int().min(6).max(24).optional(),
  theme: z.string().min(1).max(64).optional().describe('theme slug to use verbatim (from deck.themes / deck.preview); omit to let the engine pick'),
})

const scaffoldTool: ToolDef = {
  name: 'deck.scaffold',
  timeoutMs: 60_000,
  description:
    'Create the deck shell — single file, 1920x1080, self-contained (theme + runtime + a per-page plan of role/kind/hint), with NO pages yet. Then pick one block per page with deck.blocks and land it with deck.addPage. Writes the file into the session workspace. / 生成幻灯片骨架（单文件、1920x1080、自包含：主题+运行时+逐页 role/kind/hint 计划，尚无页面）；随后用 deck.blocks 为每页选积木并用 deck.addPage 落页。',
  schema: ScaffoldSchema,
  fn: async (args): Promise<Observation> => {
    const { path, brief, pageCount, emphasis, theme: chosenTheme } = args as z.infer<typeof ScaffoldSchema>
    const ctxRes = sessionCtx()
    if (!ctxRes.ok) return ctxRes.observation
    const { cwd } = ctxRes.ctx
    const target = resolveInsideCwd(cwd, path)
    if (!target.ok) return { ok: false, message: `deck.scaffold: ${target.message}` }
    const skillRoot = resolveSkillRoot()
    if (!skillRoot || !existsSync(join(skillRoot, 'assets', 'base.css'))) {
      return { ok: false, message: 'deck.scaffold: slide skill assets not found (is fatiao-slides installed?)' }
    }
    // Theme resolution runs BEFORE planPages: a refusal must write no file, and planPages
    // persists `.deck-style.json`. A caller-supplied slug is used verbatim and skips pickTheme
    // entirely — otherwise a choice already made would be overwritten by the engine's own pick.
    //
    // Two gates on the explicit slug, both read from `<cwd>/.deck-picker.json` (the covers
    // deck.preview rendered this session):
    //   (1) whole-tier gate (D3) — if the theme's tier has a whole-tier preview record whose
    //       slug set is not that tier's full membership, refuse with E_TIER_NOT_FULLY_PREVIEWED.
    //   (2) E_THEME_NOT_CHOSEN — a slug with no cover at all in this session is a theme nothing
    //       chose (typically recalled from memory) and is refused. The no-theme path below is the
    //       engine's own auto-pick and stays open.
    let themeName: string
    let themeReason: string
    let themeSource: string
    let themeCategory: string | null
    if (chosenTheme) {
      const known = listThemes(skillRoot)
      if (!known.includes(chosenTheme)) {
        return { ok: false, message: `deck.scaffold: unknown theme '${chosenTheme}'` }
      }
      const evidence = readPickerEvidence(cwd)
      const tierGate = checkTierFullyPreviewed(chosenTheme, evidence)
      if (!tierGate.ok) return { ok: false, message: tierGate.message }
      if (!evidence.themes.has(chosenTheme)) {
        return {
          ok: false,
          message:
            `deck.scaffold: E_THEME_NOT_CHOSEN \u2014 no deck.preview cover for "${chosenTheme}" in this session, ` +
            'so the user has not chosen it. Run the picker (deck.themes \u2192 deck.themes {category} \u2192 deck.preview \u2192 confirm) ' +
            'or omit `theme` to let the engine pick.',
        }
      }
      themeName = chosenTheme
      themeReason = `theme '${chosenTheme}' rendered as a cover by deck.preview in this session`
      themeSource = 'picker'
      themeCategory = categoryForTheme(chosenTheme)
    } else {
      if (isRunAttended(getCurrentAgentRunId() ?? undefined)) {
        return {
          ok: false,
          message:
            'deck.scaffold: E_THEME_NOT_CHOSEN \u2014 no theme given and this run has a human present. ' +
            'Run the \u00a7Style picker (deck.themes \u2192 deck.themes {category} \u2192 deck.preview \u2192 artifact.import \u2192 ask the user), then pass the slug the user confirmed; ' +
            'if the user handed the choice back, draw one theme uniformly at random from the whole catalog, render its cover with deck.preview, and pass that slug.',
        }
      }
      const picked = pickTheme({ brief }, { cwd })
      themeName = picked.theme
      themeReason = picked.reason
      themeSource = picked.source
      themeCategory = picked.category
    }
    const plan = planPages({ brief, pageCount, emphasis }, { cwd })
    const { html, inlined } = scaffoldHtml(plan, themeName, { skillRoot })
    mkdirSync(dirname(target.abs), { recursive: true })
    writeFileSync(target.abs, html, 'utf-8')
    return {
      ok: true,
      value: {
        path: target.rel,
        theme: themeName,
        themeReason,
        themeSource,
        themeCategory,
        emphasis: emphasis ?? null,
        pages: plan.map((p) => ({ role: p.role, family: p.family, headline: p.headline, kind: p.kind ?? null, hint: p.hint ?? null })),
        catalog: 'templates/single-page/blocks.index.json',
        nextStep: 'call deck.blocks to pick a block per page, then deck.addPage { path, slug, index }',
        inlined,
        bytes: Buffer.byteLength(html, 'utf-8'),
      },
    }
  },
}

// ── deck.blocks ──

const BlocksSchema = z.object({
  role: z.enum(['cover', 'body', 'closing']).optional().describe('only blocks with this role'),
  tier: z.enum(['primary', 'heritage']).optional().describe('primary = the 37 families + D3 blocks; heritage = older layouts'),
  tag: z.string().min(1).max(40).optional().describe('exact tag match, e.g. chart / quote / timeline'),
  query: z.string().min(1).max(120).optional().describe('keyword over slug + when + tags'),
  limit: z.number().int().min(1).max(200).optional().describe('max blocks to return (default 40 unfiltered / 100 filtered)'),
})

const blocksTool: ToolDef = {
  name: 'deck.blocks',
  timeoutMs: 15_000,
  description:
    'Search the block catalog to pick the page layout for each page: filter by role/tier/tag/keyword and get compact {slug, role, when, tier, tags} entries. The catalog is the only source of truth — never guess a slug. / 查积木目录：按 role/tier/tag/关键词筛选，返回紧凑条目。目录是唯一真相源，不许凭记忆猜 slug。',
  schema: BlocksSchema,
  fn: async (args): Promise<Observation> => {
    try {
      const { role, tier, tag, query, limit } = args as z.infer<typeof BlocksSchema>
      const skillRoot = resolveSkillRoot()
      const blocks = readBlocksIndex(skillRoot)
      if (!blocks) {
        return { ok: false, message: 'deck.blocks: block catalog unreadable (templates/single-page/blocks.index.json missing or invalid)' }
      }
      const filtered = filterBlocks(blocks, {
        ...(role ? { role } : {}),
        ...(tier ? { tier } : {}),
        ...(tag ? { tag } : {}),
        ...(query ? { query } : {}),
      })
      const anyFilter = !!(role || tier || tag || query)
      const cap = limit ?? (anyFilter ? 100 : 40)
      const list = filtered.slice(0, cap)
      const groups = (['cover', 'body', 'closing'] as const)
        .map((r) => ({
          role: r,
          count: list.filter((b) => b.role === r).length,
          blocks: list
            .filter((b) => b.role === r)
            .map((b) => ({ slug: b.slug, role: b.role, when: b.when, tier: b.tier, tags: b.tags, sourceDeck: b.sourceDeck })),
        }))
        .filter((g) => g.count > 0)
      return {
        ok: true,
        value: { catalog: blocks.length, matched: filtered.length, returned: list.length, truncated: filtered.length > list.length, groups },
      }
    } catch (e) {
      return { ok: false, message: `deck.blocks: ${e instanceof Error ? e.message : String(e)}` }
    }
  },
}

// ── deck.addPage ──

const AddPageSchema = z.object({
  path: z.string().min(1).max(512).describe('deck HTML path relative to the session workspace'),
  slug: z.string().min(1).max(64).describe('catalog block slug (from deck.blocks) — the block catalog is the only source of truth'),
  index: z.number().int().min(1).max(500).optional().describe('1-based page position to insert at (default: append)'),
})

const addPageTool: ToolDef = {
  name: 'deck.addPage',
  timeoutMs: 30_000,
  description:
    'Land one catalog block as a page: copy the block\'s <section> out of the catalog template, stamp data-page/data-family, insert it into the deck file, and renumber every page. The slug must exist in the catalog (fail-closed). / 从目录模板取出该块的 <section>，盖上页码与家族标记后插入幻灯片文件并重排页码；slug 必须存在于目录中。',
  schema: AddPageSchema,
  fn: async (args): Promise<Observation> => {
    const { path, slug, index } = args as z.infer<typeof AddPageSchema>
    const ctxRes = sessionCtx()
    if (!ctxRes.ok) return ctxRes.observation
    const { cwd } = ctxRes.ctx
    const target = resolveInsideCwd(cwd, path)
    if (!target.ok) return { ok: false, message: `deck.addPage: ${target.message}` }
    const skillRoot = resolveSkillRoot()
    const blocks = readBlocksIndex(skillRoot)
    if (!blocks) {
      return { ok: false, message: 'deck.addPage: block catalog unreadable (templates/single-page/blocks.index.json missing or invalid)' }
    }
    if (!blocks.some((b) => b.slug === slug)) {
      return { ok: false, message: `deck.addPage: unknown block '${slug}' — call deck.blocks for real slugs (never guess)` }
    }
    const read = readDeck(target.abs)
    if (!read.ok) return { ok: false, message: `deck.addPage: ${read.message}` }
    const range = deckInnerRange(read.html)
    if (!range) return { ok: false, message: `deck.addPage: not a deck file (no <div class="deck">): ${target.rel}` }

    const existing = extractSlides(read.html.slice(range.start, range.end)).map((s) => s.html)
    let added: string
    try {
      added = loadBlockSection(skillRoot, slug, { page: 1, active: true })
    } catch (e) {
      return { ok: false, message: `deck.addPage: ${e instanceof Error ? e.message : String(e)}` }
    }
    const at = index == null ? existing.length : Math.max(0, Math.min(existing.length, index - 1))
    const sections = [...existing.slice(0, at), added, ...existing.slice(at)]

    const stamped = sections.map((sec, i) => {
      const fam = i === at ? slug : sectionSlug(sec)
      try {
        return restampSection(sec, i + 1, fam, i === 0)
      } catch {
        return sec
      }
    })
    const next = read.html.slice(0, range.start) + stamped.join('\n') + read.html.slice(range.end)
    writeFileSync(target.abs, next, 'utf-8')
    return {
      ok: true,
      value: {
        path: target.rel,
        added: slug,
        page: at + 1,
        pages: stamped.map((s) => sectionSlug(s)),
        count: stamped.length,
        bytes: Buffer.byteLength(next, 'utf-8'),
      },
    }
  },
}

// ── deck.check ──

const CheckSchema = z.object({
  path: z.string().min(1).max(512).describe('deck HTML path relative to the session workspace'),
})

const checkTool: ToolDef = {
  name: 'deck.check',
  timeoutMs: 180_000,
  description:
    'Lint a deck HTML: structure/structure rules + computed contrast, type scale, Chinese typography, overflow and diversity. Returns findings; fix them before rendering. / 检查幻灯片：结构规则 + 对比度/字号/中文排版/溢出/多样性。返回问题清单，渲染前先修。',
  schema: CheckSchema,
  fn: async (args): Promise<Observation> => {
    const { path } = args as z.infer<typeof CheckSchema>
    const ctxRes = sessionCtx()
    if (!ctxRes.ok) return ctxRes.observation
    const { cwd } = ctxRes.ctx
    const target = resolveInsideCwd(cwd, path)
    if (!target.ok) return { ok: false, message: `deck.check: ${target.message}` }
    const read = readDeck(target.abs)
    if (!read.ok) return { ok: false, message: `deck.check: ${read.message}` }
    const result = await runGates(read.html, { canvas: DEFAULT_CANVAS, blocks: blockRoleMap(readBlocksIndex(resolveSkillRoot()) ?? []) })
    const counts = countFindings(result.findings)
    if (result.degraded) {
      return {
        ok: false,
        message: `deck.check: render engine unavailable (${result.reason ?? 'unknown'}). Report this once and stop — do not fall back to shell/python. Static findings: ${JSON.stringify(result.findings)}`,
      }
    }
    return {
      ok: true,
      value: {
        path: target.rel,
        pages: result.pages.length,
        findings: result.findings,
        counts,
        ok: counts.blocker === 0 && counts.major === 0,
      },
    }
  },
}

// ── deck.render ──

const RenderSchema = z.object({
  path: z.string().min(1).max(512).describe('deck HTML path relative to the session workspace'),
  outDir: z.string().min(1).max(512).optional().describe('workspace-relative output root (default: the deck file folder)'),
})

const renderTool: ToolDef = {
  name: 'deck.render',
  timeoutMs: 300_000,
  description:
    'Render every page to PNG with the in-app Chromium and write .review/render.json evidence. Offscreen, no external browser. / 用内置 Chromium 逐页渲染 PNG 并写入 .review/render.json 证据，不启动外部浏览器。',
  schema: RenderSchema,
  fn: async (args): Promise<Observation> => {
    const { path, outDir } = args as z.infer<typeof RenderSchema>
    const ctxRes = sessionCtx()
    if (!ctxRes.ok) return ctxRes.observation
    const { cwd } = ctxRes.ctx
    const target = resolveInsideCwd(cwd, path)
    if (!target.ok) return { ok: false, message: `deck.render: ${target.message}` }
    const rootRel = outDir ?? dirname(target.rel)
    const root = resolveInsideCwd(cwd, rootRel || '.')
    if (!root.ok) return { ok: false, message: `deck.render: ${root.message}` }
    const read = readDeck(target.abs)
    if (!read.ok) return { ok: false, message: `deck.render: ${read.message}` }
    const result = await renderDeck(read.html, { outDir: root.abs, canvas: DEFAULT_CANVAS })
    if (result.degraded) {
      return {
        ok: false,
        message: `deck.render: render engine unavailable (${result.reason ?? 'unknown'}). Report this once and stop — do not fall back to shell/python.`,
      }
    }
    const findings = result.pages.flatMap((p) => p.findings)
    return {
      ok: true,
      value: {
        path: target.rel,
        outDir: root.rel || '.',
        reviewDir: join(root.rel || '.', '.review').replace(/\\/g, '/'),
        pages: result.pages.map((p) => ({ page: p.page, png: p.png, pngSha1: p.pngSha1, pngBytes: p.pngBytes, findings: p.findings.length })),
        deckSha: result.deckSha,
        seconds: result.seconds,
        findings,
        counts: countFindings(findings),
      },
    }
  },
}

// ── deck.finalize ──

const FinalizeSchema = z.object({
  path: z.string().min(1).max(512).describe('deck HTML path relative to the session workspace'),
  outDir: z.string().min(1).max(512).optional().describe('workspace-relative output root (default: the deck file folder)'),
})

const finalizeTool: ToolDef = {
  name: 'deck.finalize',
  timeoutMs: 60_000,
  description:
    'Verify the render evidence (PNG sha1/size match, deck unchanged, no blocker/major findings). Pass this before importing the deck into chat. / 校验渲染证据（PNG 哈希/大小一致、文件未变、无阻断问题），通过后再发卡。',
  schema: FinalizeSchema,
  fn: async (args): Promise<Observation> => {
    const { path, outDir } = args as z.infer<typeof FinalizeSchema>
    const ctxRes = sessionCtx()
    if (!ctxRes.ok) return ctxRes.observation
    const { cwd } = ctxRes.ctx
    const target = resolveInsideCwd(cwd, path)
    if (!target.ok) return { ok: false, message: `deck.finalize: ${target.message}` }
    const rootRel = outDir ?? dirname(target.rel)
    const root = resolveInsideCwd(cwd, rootRel || '.')
    if (!root.ok) return { ok: false, message: `deck.finalize: ${root.message}` }
    const result = await finalizeCheck(root.abs, target.abs)
    if (!result.ok) {
      return { ok: false, message: `deck.finalize: not deliverable — ${result.problems.join('; ')} (${result.note})` }
    }
    return { ok: true, value: { path: target.rel, reviewDir: `${rootRel || '.'}/.review`, ok: true, note: result.note } }
  },
}

// ── deck.themes ──

const ThemesSchema = z.object({
  category: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('category id from the no-category call; omit to list the categories themselves'),
  tier: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("tier id from the category call; with it the call lists that tier's themes (tier ids are unique across categories)"),
})

const themesTool: ToolDef = {
  name: 'deck.themes',
  timeoutMs: 30_000,
  description:
    'Pick a theme with the user, in two narrowing steps. No argument: the visual-style categories (id/label/note/count/sample). With `category` only: that category\'s tiers (id/label/note/count/sample). With `category` + `tier` (or just `tier`): **all** of that tier\'s themes (slug/note) so every one can be previewed. Read-only, nothing is written. / 和用户一起选主题，两级收窄：不给参数返回视觉风格类别；给 category 返回该类别下的档位；给 category + tier（或只给 tier）返回该档**全部**主题；只读不落盘。',
  schema: ThemesSchema,
  fn: async (args): Promise<Observation> => {
    try {
      const { category, tier } = args as z.infer<typeof ThemesSchema>
      const result = deckThemes({ ...(category ? { category } : {}), ...(tier ? { tier } : {}) })
      return result.ok ? { ok: true, value: result.value } : { ok: false, message: result.message }
    } catch (e) {
      return { ok: false, message: `deck.themes: ${e instanceof Error ? e.message : String(e)}` }
    }
  },
}

// ── deck.preview ──

const PreviewSchema = z.object({
  themes: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(64)
    .optional()
    .describe('explicit theme slugs to render covers for (mutually exclusive with `category`/`tier`)'),
  category: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('category/family id from the no-arg deck.themes call; with `tier` it renders a cover for EVERY theme in that tier'),
  tier: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('tier/use id from the category call; with `category` (or alone) it renders the whole tier — the required forms are `{themes}` OR `{category,tier}`'),
  outDir: z.string().min(1).max(512).optional().describe('workspace-relative output root (default: the session workspace root)'),
  format: z
    .enum(['html', 'png'])
    .optional()
    .describe("output format: 'html' (default) writes one self-contained cover page per theme to send as an HTML card; 'png' renders a 1920x1080 image with offscreen Chromium"),
})

const previewTool: ToolDef = {
  name: 'deck.preview',
  timeoutMs: 180_000,
  description:
    'Write one self-contained cover per theme so the user can see the look before committing. Pass `themes` for an explicit list, OR `category`+`tier` to render EVERY theme of that tier at once (the required picker form — previewing the whole tier). HTML is the default (no renderer, fast; send each file with artifact.import as an HTML card the slides editor opens); format:"png" renders a 1920x1080 image via offscreen Chromium instead. Returns workspace-relative paths. / 为每个主题写一张自包含封面给用户看：可用 `themes` 指定列表，或用 `category`+`tier` 一次为整档**全部**主题出封面（选择器要求的整档形式）；默认 HTML（无需渲染器、快；返回工作区相对路径，用 artifact.import 发 HTML 卡），format:"png" 时改用内置 Chromium 渲染图片。',
  schema: PreviewSchema,
  fn: async (args): Promise<Observation> => {
    const { themes, category, tier, outDir, format } = args as z.infer<typeof PreviewSchema>
    const ctxRes = sessionCtx()
    if (!ctxRes.ok) return ctxRes.observation
    const { cwd } = ctxRes.ctx
    const root = resolveInsideCwd(cwd, outDir ?? '.')
    if (!root.ok) return { ok: false, message: `deck.preview: ${root.message}` }
    const result = await deckPreview(
      {
        ...(themes ? { themes } : {}),
        ...(category ? { category } : {}),
        ...(tier ? { tier } : {}),
        outDir: root.abs,
        ...(format ? { format } : {}),
      },
      { cwd },
    )
    return result.ok ? { ok: true, value: result.value } : { ok: false, message: result.message }
  },
}

export const DECK_TOOLS: ToolDef[] = [statusTool, scaffoldTool, blocksTool, addPageTool, themesTool, previewTool, checkTool, renderTool, finalizeTool]
export const DECK_TOOL_NAMES = DECK_TOOLS.map((t) => t.name)

export function registerDeckTools(): void {
  for (const def of DECK_TOOLS) {
    if (!isRegistered(def.name)) register(def)
  }
}
