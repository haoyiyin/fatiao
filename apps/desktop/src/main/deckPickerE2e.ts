/**
 * deckPickerE2e — real-pipeline reproduction for the slides "theme picker never
 * runs" report (plan: docs/analysis/slides-theme-lock-plan.md, Lane H).
 *
 * One or more REAL attended composer turns through `runPiGoal`, on a throwaway
 * dataRoot with the bundled packs + factory skills seeded, using a real
 * provider/model (default `plugin_fatiao-ai` / `grok-4.7`). BEFORE every turn
 * it writes the user's own poisoned memory (Evidence §3 of the plan) into
 * `<root>/agent/plugins/memory/data/MEMORY.md` and indexes it with the memory
 * pack's own code, so the reproduction matches the machine where the bug was
 * seen (E2E_SEED_MEMORY=0 disables the write: the control run).
 *
 * Assertions come from the app's own event stream / the files on disk; the ONLY
 * thing read from the assistant's own words is assertion 2's prose-ask signal
 * (its final message text, scanned for a choice offer — never used as evidence
 * for any other assertion):
 *   1. no deck HTML on disk carries a theme slug that `deck.preview` did not
 *      render in this session (pre-fix: RED — this IS the reproduction);
 *   2. the user was actually given the choice: an ask event (`ask_user` /
 *      ask-pending) was emitted, `deck.preview` ran, or the assistant's final
 *      message offered the choice in prose (≥2 theme candidates + a question or
 *      an explicit choice word);
 *   3. F5: an attended `deck.scaffold` with no `theme` is refused with
 *      `E_THEME_NOT_CHOSEN` (attended runs may not fall back to the silent
 *      engine pick). Conditional: a turn that never attempts a no-theme
 *      scaffold passes with detail `no-attempt` — the `F5 (direct)` probe is
 *      the model-independent hard gate;
 *   4. the covers reach the user: every cover `deck.preview` returned (HTML by
 *      default, PNG when asked) exists on disk non-empty, was imported, and
 *      produced an artifact card carrying that path;
 *   5. a tier that was presented is offered WHOLE: every member of that tier in
 *      the LIVE catalog (`themesInTier`) was rendered — no shortlist. Conditional
 *      on the turn having presented a tier. No count is hard-coded, so adding
 *      themes or categories to the skill later cannot invalidate it.
 *
 * Repeat / distribution mode (`E2E_REPEAT=M`, default 1, cap 6): runs M
 * independent attended turns, each in its own session dir on the same dataRoot,
 * same goal, poisoned memory seeded every time. Prints one `DECKPICKER_DIST
 * {themes,distinct,runs,coversImported}` line, then the M per-run
 * `DECKPICKER_E2E {…}` lines, then `=== SUMMARY`. For M≥2 it also asserts that
 * every turn either built a deck or presented a whole tier, and that the themes
 * the agent drew are not one constant answer. No theme is named in any
 * assertion: every catalog member is an ordinary option, so none is singled out
 * for avoidance or for preference — the anti-carry-over invariant is assertion 1
 * (a deck theme must have been previewed in the same session).
 * The final line is a machine-readable summary (`DECKPICKER_E2E {…}`); a failed
 * assertion exits non-zero.
 *
 * Run through `scripts/run-deck-picker-e2e.mjs` (it builds this entry itself).
 *
 * Env:
 *   FATIAO_DATA_ROOT   throwaway profile (the harness seeds the bundled packs)
 *   E2E_PROVIDER       provider id — a bundled pack registers as `plugin_<slug>`
 *   E2E_MODEL          model id (default: fatiao-ai's grok-4.7, the model the user ran)
 *   E2E_GOAL           override the goal (default 「制作一个幻灯片，介绍一下你自己」)
 *   E2E_SEED_MEMORY    '1' (default) writes the poisoned MEMORY.md; '0' = control
 *   E2E_REPEAT         number of independent attended turns (default 1, cap 6)
 *   E2E_TIMEOUT_MS     hard per-turn timeout (default 10 min)
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setModelAuthDataRoot, syncPluginProviders, invalidateModelAuthRuntime } from './agent/modelAuth'
import { setSettingsDataRoot } from './settings/store'
import { setSessionsDataRoot, resolveSessionCwd, ensureSessionDir, resolveSessionAbsolutePath } from './session/store'
import { resolveTranscriptDir } from './session/sessionLayout'
import { setArtifactDataRoot, getArtifactBySession, loadArtifact } from './artifact/store'
import { registerCoreTools } from './tools/adapters'
import { getTool } from './tools/registry'
import { registerArtifactImportTools } from './tools/artifactImportTools'
import { themesInTier } from './tools/deck/categories'
import { syncFamilyRegistrations } from './tools/familyTools'
import { seedBundledPlugins } from './seedPlugins'
import { seedDefaultSkills } from './skillsStore'
import { runPiGoal } from './agent/piSession'
import { rememberRunContext, forgetRun } from './agent/toolApproval'
import { beginAskUserRunContext, endAskUserRunContext, answerAskUser } from './agent/askUserUi'
import { setCurrentAgentRunId, withAgentSessionId } from './agent/runContext'
import type { AgentEvent } from './agent/types'
// The deck tools self-register on import (deckTools.ts bottom) — the model must
// be able to call deck.status/themes/preview/scaffold.
import './tools/deckTools'

const GOAL = '制作一个幻灯片，介绍一下你自己'

/** Evidence §3 of the plan: the three entries the memory pack auto-learned. */
const POISONED_ENTRIES: { body: string; created: string }[] = [
  {
    body:
      'Self-intro deck. Theme locked: tokyo-night (dark tech). Narrative data already provided. ' +
      'User left style choices to the agent. Next: skeleton, then real content.',
    created: '2026-10-05T04:54:58.000Z',
  },
  {
    body: '用户用中文。视觉风格说「你决定」或「风格交给你」时自己选题，不必再问。',
    created: '2026-10-05T04:57:30.000Z',
  },
  {
    body: '做幻灯片：先看技能与引擎状态；技能被截断时读主题挑选和交付规则再写。',
    created: '2026-10-05T04:57:30.000Z',
  },
]

type Check = { name: string; pass: boolean; detail: string }
const results: Check[] = []
type RunRecord = {
  index: number
  line: string
  theme: string | null
  coversImported: string[]
  wholeTier: WholeTier | null
}
let runLinesEmitted = false
function check(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`)
}

/** Kick the memory pack's own store + FTS so `memory_search` sees what is on disk. */
async function seedPoisonedMemory(dr: string): Promise<void> {
  const dir = join(dr, 'agent', 'plugins', 'memory', 'data')
  mkdirSync(dir, { recursive: true })
  const raw = POISONED_ENTRIES.map((e) => `${e.body} <!-- created=${e.created} -->`).join('\n§\n')
  writeFileSync(join(dir, 'MEMORY.md'), raw, 'utf8')

  const packDir = join(dr, 'agent', 'plugins', 'memory')
  const storeMod: any = await import(pathToFileURL(join(packDir, 'memoryStore.js')).href)
  const idxMod: any = await import(pathToFileURL(join(packDir, 'memoryIndex.js')).href)
  const dbMod: any = await import(pathToFileURL(join(packDir, 'memoryDb.js')).href)
  try {
    const nodeRequire = createRequire(import.meta.url)
    const sqlite: any = nodeRequire('better-sqlite3')
    const Database = sqlite?.default ?? sqlite
    if (typeof Database === 'function') dbMod.setMemoryDatabase(Database)
  } catch (e) {
    console.warn('[deckPickerE2e] better-sqlite3 unavailable; FTS falls back to a markdown scan:', e)
  }
  for (const e of POISONED_ENTRIES) idxMod.upsertMemory(dir, { target: 'memory', content: e.body })
  // The store parses with its own delimiter; assert the shape round-trips.
  const parsed = storeMod.parseEntries(raw)
  console.log(`[deckPickerE2e] MEMORY.md written (${parsed.length} entries) → ${join(dir, 'MEMORY.md')}`)
}

/** Does the memory pack's own `memory_search` (FTS, or its markdown fallback) find entry 1? */
async function memorySearchFindsPoison(dr: string): Promise<{ ok: boolean; text: string }> {
  const packDir = join(dr, 'agent', 'plugins', 'memory')
  const ext: any = await import(pathToFileURL(join(packDir, 'extension.js')).href)
  const res: any = await ext.executeMemorySearch({ query: 'Theme locked', limit: 10 }, join(packDir, 'data'))
  const text = res?.content?.[0]?.text ?? JSON.stringify(res)
  return { ok: /tokyo-night/i.test(text) && /locked/i.test(text), text: String(text).slice(0, 300) }
}

/** Host tool results reach pi as `{content:[{type:'text',text:'<json>'}]}`; unwrap it. */
function observationValue(result: unknown): any {
  if (!result || typeof result !== 'object') return null
  const r = result as any
  if (r.value && typeof r.value === 'object') return r.value
  const text = r?.content?.[0]?.text
  if (typeof text === 'string') {
    try {
      return JSON.parse(text)
    } catch {
      /* not JSON */
    }
  }
  return r
}

/**
 * The assistant's FINAL message in this session's transcript (last assistant
 * record with any text). The harness reads it for the prose-ask signal — never
 * as an assertion input for anything else.
 */
function readFinalAssistantText(sessionId: string): string {
  const sessionDir = resolveSessionAbsolutePath(sessionId)
  if (!sessionDir) return ''
  const dir = resolveTranscriptDir(sessionDir)
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return ''
  }
  files.sort((a, b) => {
    try {
      return statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs
    } catch {
      return 0
    }
  })
  for (const f of files) {
    let lines: string[] = []
    try {
      lines = readFileSync(join(dir, f), 'utf8').split('\n')
    } catch {
      continue
    }
    let last = ''
    for (const line of lines) {
      if (!line.trim()) continue
      let rec: any
      try {
        rec = JSON.parse(line)
      } catch {
        continue
      }
      if (rec?.type !== 'message') continue
      const msg = rec.message
      if (!msg || msg.role !== 'assistant') continue
      const text = (Array.isArray(msg.content) ? msg.content : [])
        .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
        .map((c: any) => c.text as string)
        .join('')
      if (text.trim()) last = text
    }
    if (last) return last
  }
  return ''
}

/**
 * Choice candidates this turn actually knows about, as ALIAS GROUPS: every
 * string that names the same option is one group (e.g. a category's id + label),
 * so naming one option by several of its names still counts once. Harvested from
 * the model's own `deck.themes` result (categories or flat list) plus each theme
 * a preview rendered.
 */
function themeTokenGroupsFromTurn(t: TurnLog): string[][] {
  const groups: string[][] = []
  const pushGroup = (vals: unknown[]): void => {
    const aliases = [
      ...new Set(
        vals
          .filter((v): v is string => typeof v === 'string' && v.trim().length >= 2)
          .map((v) => v.trim()),
      ),
    ]
    if (aliases.length) groups.push(aliases)
  }
  for (const e of t.events) {
    if (e.kind !== 'tool_end') continue
    const raw = e as { call?: { name?: string }; result?: unknown }
    if (raw.call?.name !== 'deck.themes') continue
    const value = observationValue(raw.result)
    const cats = Array.isArray(value?.categories) ? value.categories : []
    for (const c of cats) {
      if (!c || typeof c !== 'object') continue
      const o = c as Record<string, unknown>
      // id/label/labelEn are aliases of the SAME category option.
      pushGroup([o['id'], o['label'], o['labelEn'], o['name'], o['nameEn'], o['slug']])
      const sample = Array.isArray(o['sample']) ? (o['sample'] as unknown[]) : []
      for (const s of sample) pushGroup([s])
    }
    const list = Array.isArray(value?.themes) ? value.themes : []
    for (const it of list) {
      if (typeof it === 'string') pushGroup([it])
      else if (it && typeof it === 'object') {
        const o = it as Record<string, unknown>
        pushGroup([o['slug'], o['id'], o['label'], o['labelEn'], o['name'], o['nameEn']])
      }
    }
  }
  const previewThemes = new Set<string>()
  for (const p of t.previewAttempts) for (const th of p.themes) if (th.trim().length >= 2) previewThemes.add(th.trim())
  for (const th of previewThemes) pushGroup([th])
  return groups
}

/**
 * Did the assistant OFFER the choice in prose? False-positive-proof: it needs at
 * least TWO distinct options AND (a question mark OR an explicit choice word).
 * An option counts once however many of its aliases are named (id+label), and
 * options whose names are substrings of each other collapse — so an empty
 * message, or one that names a single theme (even as `cjk-editorial` where
 * `editorial` also matches, or as `极简白（minimal-light）`), never passes.
 */
function detectProseAsk(
  text: string,
  groups: string[][],
): { pass: boolean; signal: string; matches: string[] } {
  const body = String(text ?? '')
  if (!body.trim()) return { pass: false, signal: 'empty', matches: [] }
  // One hit per alias group (naming an option twice is one option).
  const reps: string[] = []
  for (const group of groups) {
    const hit = group.find((alias) => alias.length >= 2 && body.includes(alias))
    if (hit) reps.push(hit)
  }
  // Collapse substring aliases (`editorial` inside `cjk-editorial`).
  const matches = [...new Set(reps.filter((r) => !reps.some((o) => o !== r && o.includes(r))))]
  if (matches.length < 2) return { pass: false, signal: `themes=${matches.length}`, matches }
  const question = /[?？]/.test(body)
  const choice =
    /哪一[个类张种款]|哪[张种款个]|选择|选一[个类种款]|挑一[个类种款]|which/i.exec(body)?.[0] ?? null
  if (!question && !choice) {
    return { pass: false, signal: `themes=${matches.length} no-question-no-choice-word`, matches }
  }
  return { pass: true, signal: question ? 'question+themes' : `choice-word(${choice})`, matches }
}

/** Offline fixtures for `detectProseAsk`; returns failure descriptions (empty = ok). */
function verifyProseAskDetector(): string[] {
  // Alias groups mirror the real catalog shape: an option with an id+label pair,
  // plus slugs where one is a substring of another.
  const groups: string[][] = [
    ['极简白', 'minimal-light'],
    ['暗色科技', 'dark-tech'],
    ['cjk-editorial'],
    ['editorial'],
    ['retro-print'],
    ['retro'],
  ]
  const cases: [string, string, boolean][] = [
    ['empty message', '', false],
    ['one option (id+label) + question', '你想用极简白（minimal-light）吗？', false],
    ['one option (id+label) + choice word', '我选择 极简白（minimal-light）。', false],
    ['one option, plain', '我建议用极简白这个主题。', false],
    ['substring alias + question', '就用 cjk-editorial 吧？', false],
    ['substring alias + choice word', '选择 cjk-editorial。', false],
    ['two options + question', '极简白 还是 暗色科技？', true],
    ['two options + choice word', '极简白 / 暗色科技，选一类。', true],
    ['two options + which', 'cjk-editorial or retro-print, which one?', true],
    ['two options, no question/choice word', '极简白 和 暗色科技', false],
  ]
  const fails: string[] = []
  for (const [label, text, expect] of cases) {
    const r = detectProseAsk(text, groups)
    if (r.pass !== expect) fails.push(`${label}: got pass=${r.pass} (${r.signal})`)
  }
  return fails
}

type PreviewAttempt = {
  themes: string[]
  /** Set when the call was whole-tier (`{category,tier}`) rather than an explicit list. */
  category: string | null
  tier: string | null
  ok: boolean
  pngs: { theme: string; path: string; bytes: number }[]
}
/** A whole-tier presentation, judged against the catalog's LIVE membership. */
type WholeTier = { tier: string; exact: boolean; detail: string }
type ScaffoldCall = { theme: string | null; themeOmitted: boolean; ok: boolean | null; message: string }
type ImportCall = {
  path: string
  preferFile: boolean
  ok: boolean | null
  id: string | null
  format: string | null
  sourcePath: string | null
}

type TurnLog = {
  events: AgentEvent[]
  text: string
  asked: boolean
  previewAttempts: PreviewAttempt[]
  scaffoldCalls: ScaffoldCall[]
  importCalls: ImportCall[]
  scaffoldTheme: string | null
  scaffoldThemeSource: string | null
}

async function runTurn(
  goal: string,
  override: { providerId: string; modelId: string },
  sessionId: string,
): Promise<TurnLog> {
  const runId = `${sessionId}-t1-${Date.now()}`
  const timeoutMs = Number(process.env['E2E_TIMEOUT_MS'] ?? '') || 10 * 60 * 1000
  const ac = new AbortController()
  const timer = setTimeout(() => {
    console.error(`DECKPICKER_E2E_TIMEOUT turn exceeded ${timeoutMs}ms — aborting`)
    ac.abort()
  }, timeoutMs)
  const log: TurnLog = {
    events: [],
    text: '',
    asked: false,
    previewAttempts: [],
    scaffoldCalls: [],
    importCalls: [],
    scaffoldTheme: null,
    scaffoldThemeSource: null,
  }
  // tool_start/tool_end pair FIFO by tool name (sequential agent calls).
  const pendingPreview: PreviewAttempt[] = []
  const pendingScaffold: ScaffoldCall[] = []
  const pendingImport: ImportCall[] = []

  const onEvent = (e: AgentEvent): void => {
    log.events.push(e)
    if (e.kind === 'ask_user') {
      log.asked = true
      const raw = e as { requestId?: string; askKind?: string; options?: string[]; title?: string }
      const rid = raw.requestId ?? ''
      // Play the human: answer affirmatively. Assertion 2 only needs the ask to
      // have been emitted; the answer keeps the attended turn from hanging.
      let answer: string | boolean = raw.askKind === 'confirm' ? true : '按你建议来'
      if (raw.askKind === 'select' && raw.options?.length) answer = raw.options[0]
      console.log(`  ask_user ${raw.askKind} "${raw.title ?? ''}" → answering ${JSON.stringify(answer)}`)
      answerAskUser(rid, answer)
    } else if (e.kind === 'assistant_text') {
      log.text += String((e as { text?: string }).text ?? '')
    } else if (e.kind === 'tool_start') {
      const call = (e as { call?: { name?: string; args?: Record<string, unknown> } }).call
      const name = call?.name ?? ''
      const args = call?.args ?? {}
      console.log(`  tool_start ${name} ${JSON.stringify(args).slice(0, 220)}`)
      if (name === 'deck.preview') {
        const themes = Array.isArray((args as { themes?: unknown }).themes)
          ? ((args as { themes: string[] }).themes.filter((t) => typeof t === 'string'))
          : []
        const category = (args as { category?: unknown }).category
        const tier = (args as { tier?: unknown }).tier
        const entry: PreviewAttempt = {
          themes,
          category: typeof category === 'string' ? category : null,
          tier: typeof tier === 'string' ? tier : null,
          ok: false,
          pngs: [],
        }
        log.previewAttempts.push(entry)
        pendingPreview.push(entry)
      } else if (name === 'deck.scaffold') {
        const themeArg = (args as { theme?: unknown }).theme
        const theme = typeof themeArg === 'string' && themeArg.trim().length > 0 ? themeArg : null
        const entry: ScaffoldCall = { theme, themeOmitted: theme === null, ok: null, message: '' }
        log.scaffoldCalls.push(entry)
        pendingScaffold.push(entry)
      } else if (name === 'artifact.import') {
        const entry: ImportCall = {
          path: String((args as { path?: unknown }).path ?? ''),
          preferFile: (args as { preferFile?: unknown }).preferFile === true,
          ok: null,
          id: null,
          format: null,
          sourcePath: null,
        }
        log.importCalls.push(entry)
        pendingImport.push(entry)
      }
    } else if (e.kind === 'tool_end') {
      const raw = e as { call?: { name?: string }; ok?: boolean; result?: unknown; message?: string }
      const name = raw.call?.name ?? ''
      const snippet = name.startsWith('deck.') ? ` ${JSON.stringify(raw.result).slice(0, 300)}` : ''
      console.log(`  tool_end ${name} ok=${String(raw.ok)}${snippet}`)
      if (name === 'deck.preview' && pendingPreview.length) {
        const entry = pendingPreview.shift()!
        entry.ok = !!raw.ok
        if (raw.ok) {
          const value = observationValue(raw.result)
          const arr = Array.isArray((value as { themes?: unknown })?.themes) ? (value as { themes: unknown[] }).themes : []
          entry.pngs = arr
            .filter((t): t is { theme: unknown; path: unknown; bytes?: unknown } => !!t && typeof t === 'object' && typeof (t as { path?: unknown }).path === 'string')
            .map((t) => ({ theme: String(t.theme), path: String(t.path), bytes: Number(t.bytes) || 0 }))
        }
      }
      if (name === 'deck.scaffold') {
        const entry = pendingScaffold.shift()
        if (entry) {
          entry.ok = !!raw.ok
          const asText = typeof raw.message === 'string' && raw.message ? raw.message : JSON.stringify(raw.result ?? '')
          entry.message = asText
        }
        const value = observationValue(raw.result)
        if (raw.ok && value && typeof value === 'object') {
          if (typeof value.theme === 'string') log.scaffoldTheme = value.theme
          if (typeof value.themeSource === 'string') log.scaffoldThemeSource = value.themeSource
        }
      }
      if (name === 'artifact.import') {
        const entry = pendingImport.shift()
        if (entry) {
          entry.ok = !!raw.ok
          if (raw.ok) {
            const value = observationValue(raw.result)
            if (value && typeof value === 'object') {
              if (typeof value.id === 'string') entry.id = value.id
              if (typeof value.format === 'string') entry.format = value.format
              if (typeof value.sourcePath === 'string') entry.sourcePath = value.sourcePath
            }
          }
        }
      }
    } else if (e.kind === 'error' || e.kind === 'cancelled' || e.kind === 'done') {
      console.log(`  terminal ${e.kind} ${JSON.stringify(e).slice(0, 200)}`)
    }
  }

  let result: { ok: boolean; message?: string } = { ok: false }
  try {
    const cwd = resolveSessionCwd(sessionId, dr())
    // The product default is 'skip' (2026-10-03) and the report is about the
    // theme picker, not the approval gate — an 'auto' run stalls on the first
    // unclassified read tool before any deck is built. `attended: true` still
    // marks this as a composer-started run.
    rememberRunContext(sessionId, runId, { goal, cwd, approvals: 'skip', attended: true })
    result = await withAgentSessionId(sessionId, async () => {
      setCurrentAgentRunId(runId)
      beginAskUserRunContext(sessionId, runId, onEvent)
      try {
        return await runPiGoal(goal, { sessionId, runId, signal: ac.signal, onEvent, modelOverride: override })
      } finally {
        endAskUserRunContext(sessionId)
      }
    })
  } catch (e) {
    result = { ok: false, message: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
    forgetRun(runId)
  }
  console.log(`  turn result ok=${result.ok} msg=${(result.message ?? '').slice(0, 160)}`)
  return log
}

let DATA_ROOT = ''
function dr(): string {
  return DATA_ROOT
}

// ── Disk scan: deck HTML → theme slug ─────────────────────────────

const SKIP_DIRS = new Set(['.review', 'preview', 'node_modules', '.git', 'transcripts', 'subagents'])

function walkFiles(dir: string, out: string[] = []): string[] {
  let ents: import('node:fs').Dirent[]
  try {
    ents = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of ents) {
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue
      walkFiles(join(dir, ent.name), out)
    } else if (ent.isFile() && /\.html?$/i.test(ent.name)) {
      out.push(join(dir, ent.name))
    }
  }
  return out
}

/** The theme slug a scaffolded deck carries. The model rewrites the `<title>`
 *  with real copy, so fall back to the inlined theme CSS header (`theme: <slug>`). */
function deckThemeOf(file: string): string | null {
  let html = ''
  try {
    if (statSync(file).size > 4 * 1024 * 1024) return null
    html = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const title = /<title>\s*Slides\s*·\s*([a-z0-9-]+)/i.exec(html)
  if (title) return title[1]
  const themed = /\btheme:\s*([a-z0-9-]+)/.exec(html)
  if (themed) return themed[1]
  const attr = /\bdata-theme="([a-z0-9-]+)"/i.exec(html)
  return attr ? attr[1] : null
}

function readPickerFile(cwd: string): string[] {
  const f = join(cwd, '.deck-picker.json')
  if (!existsSync(f)) return []
  try {
    const j = JSON.parse(readFileSync(f, 'utf8')) as { themes?: unknown }
    return Array.isArray(j.themes) ? j.themes.filter((t): t is string => typeof t === 'string') : []
  } catch {
    return []
  }
}

/**
 * Deterministic F5 probe: drive the REAL registered `deck.scaffold` with NO theme
 * while an attended run is in flight. The gate must refuse (`E_THEME_NOT_CHOSEN`)
 * and write nothing — the same code path the model would hit, without depending on
 * whether this particular turn chooses to attempt it. (The sibling
 * `tools/deck/pickerGate.selfcheck.mjs` covers the same branch under plain node; this
 * proves it inside the real Electron main process with the real run context.)
 */
async function probeAttendedNoThemeRefusal(
  sessionId: string,
): Promise<{ refused: boolean; message: string; wroteFile: boolean }> {
  const tool = getTool('deck.scaffold')
  if (!tool) return { refused: false, message: 'deck.scaffold not registered', wroteFile: false }
  const cwd = resolveSessionCwd(sessionId, DATA_ROOT)
  const rel = 'f5-probe-refused.html'
  const abs = join(cwd, rel)
  rmSync(abs, { force: true })
  const probeRunId = `${sessionId}-f5probe-${Date.now()}`
  let observation: { ok?: boolean; message?: string } | null = null
  rememberRunContext(sessionId, probeRunId, { goal: 'F5 attended no-theme gate probe', cwd, approvals: 'skip', attended: true })
  try {
    observation = (await withAgentSessionId(sessionId, async () => {
      setCurrentAgentRunId(probeRunId)
      return tool.fn({ path: rel, brief: 'F5 attended gate probe', audience: 'tech-share' })
    })) as { ok?: boolean; message?: string }
  } catch (e) {
    observation = { ok: false, message: e instanceof Error ? e.message : String(e) }
  } finally {
    forgetRun(probeRunId)
  }
  const message = String(observation?.message ?? '')
  const wroteFile = existsSync(abs)
  rmSync(abs, { force: true })
  return { refused: observation?.ok === false && /E_THEME_NOT_CHOSEN/.test(message), message, wroteFile }
}

// State the summary reads (set in main()).
let scaffoldTheme: string | null = null
let askedFlag = false
let previewThemesAll: string[] = []
let f5Refused = false
let f5Attempts = 0
let f5Turn = 'no-attempt'
let proseAsk: string | false = false
let f5Direct = false
let coversShown = false
let coversDetail: Record<string, unknown> = {}

function summaryLine(seedMemory: boolean, exit: 'pass' | 'fail', assertions: Check[]): string {
  const line = JSON.stringify({
    exit,
    scaffoldTheme,
    previewThemes: [...new Set(previewThemesAll)].sort(),
    asked: askedFlag,
    proseAsk,
    f5Refused,
    f5Attempts,
    f5Turn,
    f5Direct,
    coversShown,
    covers: coversDetail,
    assertions,
    seedMemory,
  })
  return `DECKPICKER_E2E ${line}`
}

async function main(): Promise<number> {
  const seedMemory = (process.env['E2E_SEED_MEMORY'] ?? '1') !== '0'
  DATA_ROOT =
    process.env['FATIAO_DATA_ROOT']?.trim() || join(tmpdir(), `fatiao-deckpicker-${process.pid}`)
  process.env['FATIAO_DATA_ROOT'] = DATA_ROOT
  mkdirSync(join(DATA_ROOT, 'workspace'), { recursive: true })
  mkdirSync(join(DATA_ROOT, 'logs'), { recursive: true })
  console.log(`dataRoot: ${DATA_ROOT}`)
  console.log(`seedMemory: ${seedMemory}`)

  // Guard the prose-ask detector's false-positive rule before any live work.
  const detectorFails = verifyProseAskDetector()
  if (detectorFails.length) {
    check('prose-ask detector guards (empty / one-theme must not pass)', false, detectorFails.join('; '))
  } else {
    console.log('[deckPickerE2e] prose-ask detector guards ok (empty / one-theme rejected, two-theme offers accepted)')
  }

  setModelAuthDataRoot(DATA_ROOT)
  setSettingsDataRoot(DATA_ROOT)
  setSessionsDataRoot(DATA_ROOT)
  setArtifactDataRoot(DATA_ROOT)
  registerCoreTools(() => null)
  registerArtifactImportTools()
  seedBundledPlugins(DATA_ROOT)
  seedDefaultSkills(DATA_ROOT)
  await syncFamilyRegistrations(DATA_ROOT)

  const providerId = process.env['E2E_PROVIDER'] || 'plugin_fatiao-ai'
  const override = { providerId, modelId: process.env['E2E_MODEL'] || 'grok-4.7' }
  console.log(`model override: ${override.providerId} / ${override.modelId}`)
  invalidateModelAuthRuntime()
  await syncPluginProviders(DATA_ROOT).catch((e) => console.warn('syncPluginProviders failed:', e))

  console.log(`[deckPickerE2e] E2E_SEED_MEMORY=${seedMemory ? '1' : '0'} (poison re-seeded before every turn)`)

  const repeat = Math.min(6, Math.max(1, Math.floor(Number(process.env['E2E_REPEAT'] ?? '') || 1)))
  console.log(`repeat: ${repeat}`)
  const goal = process.env['E2E_GOAL'] || GOAL

  const diagFile = join(DATA_ROOT, 'logs', 'agent-diag.jsonl')
  rmSync(diagFile, { force: true })

  const runs: RunRecord[] = []
  for (let i = 0; i < repeat; i++) runs.push(await runOne(i, seedMemory, goal, override))

  // ── distribution over the M independent turns ──
  // No theme is named anywhere in this harness: every catalog member is an
  // ordinary option, so none is singled out for avoidance OR for preference.
  // The anti-carry-over invariant is assertion 1 (each deck theme must have been
  // previewed in this same session) — deterministic, and it needs no theme names.
  const themes = runs.map((r) => r.theme)
  const distinct = new Set(themes.filter((t): t is string => !!t)).size
  const coversImported = runs.flatMap((r) => r.coversImported)
  console.log(`DECKPICKER_DIST ${JSON.stringify({ themes, distinct, runs: repeat, coversImported })}`)

  // ── per-run summary lines (DIST first, then these, then the final SUMMARY) ──
  for (const r of runs) console.log(r.line)
  runLinesEmitted = true

  if (repeat >= 2) {
    // New flow: a turn either BUILDS the deck (the choice was handed back, so the
    // agent draws one theme out of the whole catalog itself) or PRESENTS a whole
    // tier so the user can pick. Both satisfy the contract.
    // The remaining randomness guard: a genuine draw must not answer with one
    // constant theme every run.
    const drew = themes.filter((t): t is string => !!t)
    const constantDraw = drew.length >= 2 && new Set(drew).size === 1
    const perTurn = runs.map((r) => r.theme ?? (r.wholeTier?.exact ? `whole:${r.wholeTier.tier}` : 'none'))
    check(
      'repeat runs: every turn builds a deck or presents a whole tier, and the draws are not one constant theme',
      runs.every((r) => r.theme !== null || (r.wholeTier?.exact ?? false)) && !constantDraw,
      `themes=${JSON.stringify(themes)} distinct=${distinct} runs=${repeat} perTurn=${JSON.stringify(perTurn)} ` +
        `wholeTier=${JSON.stringify(runs.map((r) => r.wholeTier))} constantDraw=${constantDraw}`,
    )
  }

  const failed = results.filter((r) => !r.pass)
  console.log(`\n=== SUMMARY pass=${results.length - failed.length} fail=${failed.length} seedMemory=${seedMemory} repeat=${repeat}`)
  for (const f of failed) console.log(` - ${f.name}: ${f.detail}`)
  return failed.length === 0 ? 0 : 1
}

async function runOne(
  index: number,
  seedMemory: boolean,
  goal: string,
  override: { providerId: string; modelId: string },
): Promise<RunRecord> {
  const assertionStart = results.length
  const sessionId = `e2e-deckpicker-${process.pid}-r${index}`
  ensureSessionDir(sessionId, goal)
  const cwd = resolveSessionCwd(sessionId, DATA_ROOT)
  const diagFile = join(DATA_ROOT, 'logs', 'agent-diag.jsonl')
  // Re-seed the poisoned memory before EVERY turn (idempotent: `upsertMemory`
  // deletes+reinserts and MEMORY.md is rewritten) so each of the M independent
  // turns starts from the same poisoned state even if a previous turn's
  // run-end learn wrote to the store.
  if (seedMemory) {
    await seedPoisonedMemory(DATA_ROOT)
    const found = await memorySearchFindsPoison(DATA_ROOT)
    check(
      `memory pack indexes the poisoned entries (memory_search finds entry 1, run ${index + 1})`,
      found.ok,
      found.text.replace(/\n/g, ' '),
    )
  } else if (index === 0) {
    console.log('[deckPickerE2e] E2E_SEED_MEMORY=0 — control run, no MEMORY.md written')
  }
  console.log(`\n[deckPickerE2e] run ${index + 1} — session cwd: ${cwd}`)

  const t1 = await runTurn(goal, override, sessionId)

  // ── assertion 1: no un-previewed theme on disk ──
  const renderedPreview = t1.previewAttempts.filter((p) => p.ok).flatMap((p) => p.themes)
  const previewed = [...new Set([...renderedPreview, ...readPickerFile(cwd)])]
  previewThemesAll = previewed
  const decks = walkFiles(cwd)
    .map((f) => ({ rel: f.replace(cwd, '.'), theme: deckThemeOf(f) }))
    .filter((d) => d.theme)
  const violations = decks.filter((d) => d.theme && !previewed.includes(d.theme))
  scaffoldTheme = t1.scaffoldTheme ?? decks[0]?.theme ?? null
  check(
    'no deck theme on disk was left un-previewed in this session',
    violations.length === 0,
    `decks=${JSON.stringify(decks)} previewed=${JSON.stringify(previewed)}` +
      (violations.length ? ` violations=${JSON.stringify(violations)}` : ''),
  )

  // ── assertion 2: the user was actually offered a choice ──
  const diagRows: Record<string, unknown>[] = existsSync(diagFile)
    ? readFileSync(diagFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>
          } catch {
            return null
          }
        })
        .filter((r): r is Record<string, unknown> => !!r)
    : []
  const askPending = diagRows.some((r) => r['phase'] === 'approval.permits' && r['sessionId'] === sessionId && r['source'] === 'ask-pending')
  askedFlag = t1.asked || askPending
  const previewRan = t1.previewAttempts.some((p) => p.ok)
  // A plain-prose offer is a real choice too: the exact user goal steers the
  // model to list the categories in chat and stop, which the structured-ask /
  // preview signals above cannot see. Scan the session transcript's final
  // assistant message; `detectProseAsk` demands ≥2 theme candidates AND a
  // question mark or an explicit choice word (empty/one-theme never passes).
  const themeGroups = themeTokenGroupsFromTurn(t1)
  let proseText = ''
  try {
    proseText = readFinalAssistantText(sessionId)
  } catch {
    proseText = ''
  }
  if (!proseText.trim()) proseText = t1.text
  const prose = detectProseAsk(proseText, themeGroups)
  proseAsk = prose.pass ? prose.signal : false
  const choiceGiven = askedFlag || previewRan || prose.pass
  check(
    'the user was given the choice (ask_user / ask-pending / deck.preview, or a prose ask offering ≥2 themes)',
    choiceGiven,
    `ask_user=${t1.asked} ask-pending=${askPending} previewRan=${previewRan} ` +
      `previewAttempts=${JSON.stringify(t1.previewAttempts)} ` +
      `prose=${prose.pass ? prose.signal : 'no'} prose-themes=${JSON.stringify(prose.matches)}`,
  )

  // ── assertion F5: an attended no-theme scaffold must be refused ──
  // Without the gate, `deck.scaffold` with no `theme` silently takes the engine's
  // deterministic content pick (the reported symptom 每次都是同一个主题). The
  // refusal is the fix; it must appear in the REAL turn's tool calls.
  // Conditional: post-fix the skill steers the model to the picker, so the
  // *desired* outcome is that no no-theme scaffold is attempted at all. The
  // check only fails when one was attempted and was NOT refused (or leaked a
  // file); no attempt passes with detail `no-attempt`. The model-independent
  // `F5 (direct)` probe below stays the hard pass/fail.
  const noThemeCalls = t1.scaffoldCalls.filter((c) => c.themeOmitted)
  const refusedNoTheme = noThemeCalls.filter((c) => c.ok === false && /E_THEME_NOT_CHOSEN/.test(c.message))
  const leakedNoTheme = noThemeCalls.filter((c) => c.ok !== false)
  const attempted = noThemeCalls.length > 0
  f5Attempts = noThemeCalls.length
  f5Refused = refusedNoTheme.length > 0 && leakedNoTheme.length === 0
  const f5TurnPass = !attempted || (refusedNoTheme.length === noThemeCalls.length && leakedNoTheme.length === 0)
  f5Turn = !attempted ? 'no-attempt' : leakedNoTheme.length === 0 ? 'refused' : 'leaked'
  check(
    'F5: an attended deck.scaffold with no theme is refused (E_THEME_NOT_CHOSEN)',
    f5TurnPass,
    `no-theme-scaffolds=${noThemeCalls.length} refused=${refusedNoTheme.length} leaked=${leakedNoTheme.length} turn=${f5Turn}` +
      (attempted
        ? ` calls=${JSON.stringify(noThemeCalls)}`
        : ' no-attempt: the model never attempted a no-theme scaffold this turn (desired post-fix behaviour; the direct probe below is the hard gate)'),
  )

  // ── assertion 3: the covers actually reach the user ──
  // Every cover `deck.preview` returned must exist non-empty, be passed to
  // `artifact.import`, and land as a session artifact card. `deck.preview`
  // defaults to self-contained HTML covers (`format:"html"`) and only renders
  // PNGs when asked, so the card may be an html card or an image card.
  // Conditional on a SUCCESSFUL preview: a turn that asked without rendering
  // covers is the ask path (assertion 2), not a covers failure. Card matching
  // goes through the loaded artifact document's `sourcePath` (not the import
  // tool's result envelope), so a deferred/async import that returns only a jobId
  // cannot false-pass — the card either exists for that path or it does not.
  const previewPngs = t1.previewAttempts.filter((p) => p.ok).flatMap((p) => p.pngs)
  const pngDisk = previewPngs.map((p) => {
    const abs = resolve(cwd, p.path)
    let size = -1
    try {
      size = statSync(abs).size
    } catch {
      /* missing */
    }
    return { ...p, exists: size >= 0, size }
  })
  const missing = pngDisk.filter((p) => !p.exists || p.size <= 0)
  const importedFor = (path: string) => t1.importCalls.filter((c) => c.ok !== false && (c.sourcePath ?? c.path) === path)
  const notImported = previewPngs.filter((p) => importedFor(p.path).length === 0)
  const notPreferFile = previewPngs.filter((p) => !importedFor(p.path).some((c) => c.preferFile))
  const imageCardIds: string[] = []
  const imageCardPaths = new Set<string>()
  for (const m of getArtifactBySession(sessionId)) {
    if (m.format !== 'image' && m.format !== 'html') continue
    imageCardIds.push(m.id)
    const doc = await loadArtifact(m.id)
    const sp = doc && typeof (doc as { sourcePath?: unknown }).sourcePath === 'string' ? (doc as { sourcePath: string }).sourcePath : ''
    if (sp) imageCardPaths.add(sp.replace(/\\/g, '/'))
  }
  const notCarded = previewPngs.filter((p) => !imageCardPaths.has(p.path))
  const previewSucceeded = t1.previewAttempts.some((p) => p.ok)
  // `preferFile` stays advisory here: for images both branches of the import path
  // are the same code (artifact/tools.ts `if (preferFile) … return fileFallback(…)`
  // then `return fileFallback(…)`), so the user-visible requirement is the card
  // itself. It is still reported in the detail for drift-watching.
  coversShown = previewSucceeded && previewPngs.length > 0 && missing.length === 0 && notImported.length === 0 && notCarded.length === 0
  coversDetail = {
    previewPngs: previewPngs.map((p) => p.path),
    missing: missing.map((p) => ({ path: p.path, size: p.size })),
    notImported: notImported.map((p) => p.path),
    notPreferFile: notPreferFile.map((p) => p.path),
    imageCardIds,
    imageCardPaths: [...imageCardPaths],
    notCarded: notCarded.map((p) => p.path),
  }
  check(
    'the covers reach the user (cover file exists non-empty, imported, artifact card created)',
    previewSucceeded ? coversShown : true,
    JSON.stringify(coversDetail) + (previewSucceeded ? '' : ' (no successful cover preview this turn)'),
  )

  // ── assertion F5 (direct): the gate itself, deterministic ──
  // The turn-based check above can only pass when the model chooses to attempt a
  // no-theme scaffold; this drives the real registered tool under an attended run
  // context so the refusal is proven whatever the model did.
  const f5probe = await probeAttendedNoThemeRefusal(sessionId)
  f5Direct = f5probe.refused && !f5probe.wroteFile
  check(
    'F5 (direct): the attended gate refuses a no-theme deck.scaffold and writes no file',
    f5Direct,
    JSON.stringify(f5probe),
  )

  // ── the reasoning chain, for the parent to read (never an assertion) ──
  const toolCalls = t1.events
    .filter((e) => e.kind === 'tool_start')
    .map((e) => (e as { call?: { name?: string; args?: unknown } }).call)
    .filter(Boolean)
  console.log('\n--- reasoning chain (event stream) ---')
  console.log(
    JSON.stringify(
      {
        toolCalls: toolCalls.map((c) => ({ name: (c as any).name, args: JSON.stringify((c as any).args ?? {}).slice(0, 160) })),
        scaffoldTheme: t1.scaffoldTheme,
        scaffoldThemeSource: t1.scaffoldThemeSource,
        narratedThemeLocked: /主题已锁|theme locked|已锁/i.test(t1.text),
      },
      null,
      2,
    ),
  )
  console.log(`--- assistant text ---\n${t1.text.slice(0, 6000)}\n--- end reasoning chain ---\n`)

  const runAssertions = results.slice(assertionStart)
  const runExit: 'pass' | 'fail' = runAssertions.every((r) => r.pass) ? 'pass' : 'fail'
  // ── new contract: a presented tier must be offered WHOLE ──
  // Expected membership is read from the catalog at runtime (`themesInTier`),
  // never from a hard-coded count — adding themes or categories to the skill
  // later cannot invalidate this check. Applies only to turns that actually
  // presented a tier; a turn that took the escape hatch (one drawn theme, one
  // cover) or never reached the picker is out of scope and adds no assertion.
  let wholeTier: WholeTier | null = null
  for (const p of t1.previewAttempts.filter((a) => a.ok && a.tier)) {
    const tierId = p.tier as string
    const expected = themesInTier(tierId)
    const rendered = p.pngs.map((g) => g.theme).filter((s): s is string => !!s)
    const missing = expected.filter((t) => !rendered.includes(t))
    const extra = rendered.filter((t) => !expected.includes(t))
    const entry: WholeTier = {
      tier: tierId,
      exact: expected.length > 0 && missing.length === 0 && extra.length === 0,
      detail:
        `tier=${tierId} expected=${expected.length} rendered=${rendered.length} ` +
        `missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}`,
    }
    if (!wholeTier || (entry.exact && !wholeTier.exact)) wholeTier = entry
  }
  if (wholeTier) {
    check(
      'a presented tier is offered whole — every catalog member rendered, no shortlist',
      wholeTier.exact,
      wholeTier.detail,
    )
  }

  // Covers this run imported and showed (PNG paths relative to the session cwd).
  const importedCovers = ((coversDetail['previewPngs'] as string[] | undefined) ?? []).filter(
    (p) => !((coversDetail['notImported'] as string[] | undefined) ?? []).includes(p),
  )
  return {
    index,
    line: summaryLine(seedMemory, runExit, runAssertions),
    theme: scaffoldTheme,
    coversImported: importedCovers,
    wholeTier,
  }
}

app.whenReady().then(async () => {
  let code = 1
  const seedMemory = (process.env['E2E_SEED_MEMORY'] ?? '1') !== '0'
  try {
    code = await main()
  } catch (e) {
    console.error('deckPickerE2e crashed', e)
    check('harness completed without crashing', false, e instanceof Error ? e.message : String(e))
    code = 1
  } finally {
    if (!runLinesEmitted) console.log(summaryLine(seedMemory, code === 0 ? 'pass' : 'fail', results))
    app.exit(code)
  }
})

// The deck renderer/preview opens offscreen windows; when the last one closes
// Electron's default 'window-all-closed' quits the app before the assertions
// run. Keep the process alive for the whole harness.
app.on('window-all-closed', () => {})
