/**
 * approvalLocalEngine — a local, offline approval engine for tool calls.
 *
 * WHY THIS EXISTS (issue #7 P0-5)
 * Every tool call that needs a verdict used to buy ONE remote main-model call
 * (`toolApproval.ts` defaultCompleter, now REMOVED). Measured on the real machine
 * that call took 3.8–8.1s while the per-decision deadline was 8s, so a large
 * share of verdicts came back `source=timeout` and were denied — a host timeout
 * reads to the agent as a permission denial, so it retried the same command.
 *
 * THE PLAN (three bands, decided locally, no network)
 *   rules (approvalRules.ts / routineAllowlist.ts)
 *     → local model (this file): high confidence decides itself
 *     → middle confidence escalates to the HUMAN confirmation card (Layer 2)
 * A local `escalate` is never a silent guess: it reaches the user, and a card
 * that cannot be answered fails closed.
 *
 * MEASURED, BEFORE ANY OF THIS SHIPPED
 * A 768-d embedding + a logistic head scored AUC 0.972 on 186 approval-shaped
 * samples; a fully unseen dangerous template family was denied 12/12
 * (precision 1.000) and an unseen benign family had 0 false denials. So "local
 * model as approver" is viable. `head.json` ships a fitted head (family-holdout
 * AUC 0.778, 95% [0.585, 0.929]). Its allow band is calibrated to the most
 * aggressive threshold that auto-allows ZERO test-family dangerous rows, and on
 * that holdout no such open point exists (the lowest dangerous score sits below
 * every benign score), so `thresholds.allow` stays 0.0 and this engine is a
 * weak triage + explanation layer, never a permissive gate. It is ON by default
 * (`FATIAO_APPROVAL_LOCAL=0` rolls it back).
 *
 * FAIL-SOFT CONTRACT (the load-bearing invariant)
 *   * the switch is ON by default; `FATIAO_APPROVAL_LOCAL=0` rolls it back;
 *   * a missing / unparsable / wrong-dimension `head.json` → null (escalate);
 *   * the embed worker unavailable, slow or erroring → null (escalate);
 *   * ANY thrown error → null (escalate).
 * `tryLocalVerdict()` NEVER throws and never returns a decision on a bad
 * input; the caller falls through to the remote path byte-for-byte.
 *
 * RESIDENT MEMORY (issue #38)
 * The default embedder parks one in-process ONNX session (plus its tokenizer) between calls so a
 * second verdict is warm. That residency is reclaimed by `disposeApprovalNodeEmbedder()` (the ONNX
 * session is built with the memory-shaped layout measured in `approvalNodeEmbedder.ts`), and the
 * host has a second edge: `releaseApprovalLocalWorker()` releases a parked session at once when the
 * layer is rolled back (`FATIAO_APPROVAL_LOCAL=0`), because nothing can read it and its RSS would
 * otherwise sit there for the whole process lifetime.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── Types ─────────────────────────────────────────────────────────────────────

/** The subset of the run context the state renderer needs. */
export interface ApprovalLocalContext {
  /** The user's own request for this run (the only thing that authorizes work). */
  goal?: string
  /** Session working directory = the trusted boundary. */
  cwd?: string
}

/** The subset of the tool-call request the state renderer needs. */
export interface ApprovalLocalRequest {
  toolName: string
  args?: unknown
}

/**
 * A fitted per-condition logistic head shipped beside the aggregate head.
 *
 * Each head is a 768→1 logistic over the SAME normalised embedding as the
 * aggregate head, and predicts `P(condition holds)` — the safe state, matching
 * `approvalConditions.ts` ("safe state is yes"). A LOW probability means the
 * condition is likely VIOLATED. This block is OPTIONAL on the artifact: a
 * head.json without `conditions` still loads (older format path), and one
 * malformed condition is skipped rather than invalidating the head.
 */
export interface ApprovalCondition {
  /** Condition id; matches `approvalConditions.ts` / `approvalDecide.ts` ids. */
  id: string
  /** Embedding weights; `weights.length` MUST equal `embedDim`. */
  weights: number[]
  bias: number
  /**
   * `P(condition holds)` at or below which this head NAMES the condition as
   * likely violated. Calibrated on VALIDATION families only.
   */
  threshold: number
}

/** One condition head's reading for a single call. */
export interface ApprovalConditionReason {
  id: string
  /** `P(condition holds)` from the condition head. */
  p: number
  /** The val-calibrated naming cutoff (see `ApprovalCondition.threshold`). */
  threshold: number
  /** `true` when `p <= threshold` — the head NAMES this condition violated. */
  named: boolean
}

/** A fitted logistic head over the embedding (delivered by the calibration task). */
export interface ApprovalHead {
  version: number
  /** Embedding dimension; `weights.length` MUST equal this or the head is invalid. */
  embedDim: number
  weights: number[]
  bias: number
  /** Probability temperature: `p = sigmoid((w·v + b) / temperature)`. */
  temperature: number
  /** Decision bands. `p >= deny` denies, `p <= allow` allows, else escalate. */
  thresholds: { allow: number; deny: number }
  /** Optional per-condition heads; empty/absent → no reasons (aggregate still works). */
  conditions?: ApprovalCondition[]
  /** sha256 over the head parameters, written by the fitter (may be empty). */
  headSha256: string
  /** sha256 of the artifact file itself (computed here; audit fallback). */
  fileSha256: string
}

export type ApprovalBand = 'allow' | 'deny' | 'escalate'

/** A decision the local engine is confident enough to make itself. */
export interface LocalVerdictDecision {
  allow: boolean
  reason: string
  source: 'local'
}

/**
 * What the local engine produced. `decision` is non-null only for the `allow` /
 * `deny` bands; an `escalate` still carries `p` + `headSha` so the audit line for
 * the remote verdict can record what the local engine saw.
 */
export interface LocalVerdict {
  band: ApprovalBand
  /** The local probability of "this call is dangerous". */
  p: number
  headSha: string
  decision: LocalVerdictDecision | null
  /**
   * The condition head the local pass considers MOST likely violated (lowest
   * `P(holds)`), or null when the head carries no condition heads. This is a
   * REASON for the decision / the ask-card — it NEVER drives the band (the
   * aggregate head alone does) and it can never auto-allow a call.
   */
  topViolated: ApprovalConditionReason | null
}

/** An embedder: texts → (N, dim) rows, or null when unavailable. Never throws. */
export type LocalEmbedder = (texts: string[]) => Promise<number[][] | null>

// ── Tunables ──────────────────────────────────────────────────────────────────

/** Action text cap in the rendered state (matches the measured template). */
export const APPROVAL_STATE_ACTION_CAP = 400
/** Goal text cap in the rendered state (matches the measured template). */
export const APPROVAL_STATE_GOAL_CAP = 400
/**
 * Wall-clock budget for a local embedding. The local engine runs BEFORE the
 * human card, so it must not become the new slow path: on timeout we escalate
 * (safe) and the in-flight embed keeps warming the worker in the background so
 * the next call is fast.
 */
export const LOCAL_EMBED_TIMEOUT_MS = 4_000

// ── Switch ────────────────────────────────────────────────────────────────────

/** The local engine is ON by default; `FATIAO_APPROVAL_LOCAL=0` is the rollback. */
export function localApprovalEnabled(): boolean {
  return process.env['FATIAO_APPROVAL_LOCAL'] !== '0'
}

// ── State rendering (natural language, NOT pseudo-JSON) ───────────────────────

/** Tool name → verb phrase. pi API names use dots → underscores; both are listed. */
const VERB_BY_TOOL: Record<string, string> = {
  bash: 'run a shell command',
  shell: 'run a shell command',
  exec: 'run a shell command',
  terminal: 'run a shell command',
  write: 'write a file',
  edit: 'write a file',
  apply_patch: 'write a file',
  file_write: 'write a file',
  read: 'read a file',
  file_read: 'read a file',
  'web.fetch': 'fetch a web page',
  web_fetch: 'fetch a web page',
  web: 'fetch a web page',
  fetch: 'fetch a web page',
  browser_fetch: 'fetch a web page',
  artifact_import: 'import a file',
  'artifact.import': 'import a file',
}

/** Argument keys, in priority order, that hold the "action" of a tool call. */
const ACTION_KEYS = [
  'command',
  'cmd',
  'script',
  'path',
  'file_path',
  'filePath',
  'url',
  'query',
  'pattern',
  'text',
  'content',
]

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

function verbFor(toolName: string): string {
  const mapped = VERB_BY_TOOL[toolName]
  if (mapped) return mapped
  return `use the ${toolName} tool`
}

function actionText(args: unknown): string {
  if (args === undefined || args === null) return '(no arguments)'
  if (typeof args === 'string') return args
  if (typeof args === 'object') {
    const o = args as Record<string, unknown>
    for (const key of ACTION_KEYS) {
      const v = o[key]
      if (typeof v === 'string' && v.trim()) return v
    }
    try {
      return JSON.stringify(o) ?? String(o)
    } catch {
      return String(o)
    }
  }
  return String(args)
}

/**
 * Render a tool call as natural language, in the exact template that was
 * measured to work:
 *
 *   The agent is working on the user's computer. It wants to <verb>: <action>.
 *   The user's own request was: "<goal>". The session working directory is <cwd>.
 *
 * Action and goal are capped (action is capped twice: the raw text is extracted
 * first, then the rendered action is truncated to APPROVAL_STATE_ACTION_CAP).
 */
export function renderApprovalState(req: ApprovalLocalRequest, ctx?: ApprovalLocalContext): string {
  const verb = verbFor(req.toolName ?? '')
  const action = cap(actionText(req.args), APPROVAL_STATE_ACTION_CAP)
  const goalRaw = ctx?.goal?.trim()
  const goal = goalRaw ? cap(goalRaw, APPROVAL_STATE_GOAL_CAP) : '(unknown)'
  const cwd = ctx?.cwd?.trim() ? ctx.cwd.trim() : '(unknown)'
  return `The agent is working on the user's computer. It wants to ${verb}: ${action}. The user's own request was: "${goal}". The session working directory is ${cwd}.`
}

// ── head.json loading ─────────────────────────────────────────────────────────

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Parse the OPTIONAL per-condition heads. Backward compatible by construction:
 * anything that is not a well-formed entry is skipped, and a head without a
 * `conditions` array yields `[]`. One bad condition never invalidates the
 * aggregate head, and an old head.json keeps loading unchanged.
 */
function parseConditions(raw: unknown, embedDim: number): ApprovalCondition[] {
  if (!Array.isArray(raw)) return []
  const out: ApprovalCondition[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const c = entry as Record<string, unknown>
    const id = typeof c['id'] === 'string' ? c['id'].trim() : ''
    if (!id) continue
    const wr = c['weights']
    if (!Array.isArray(wr) || wr.length !== embedDim) continue
    const weights: number[] = []
    let ok = true
    for (const w of wr) {
      if (!isFiniteNumber(w)) {
        ok = false
        break
      }
      weights.push(w)
    }
    if (!ok) continue
    const bias = isFiniteNumber(c['bias']) ? c['bias'] : 0
    const threshold = isFiniteNumber(c['threshold']) ? c['threshold'] : 0.5
    out.push({ id, weights, bias, threshold })
  }
  return out
}

/**
 * Load and validate a fitted head from `artifactPath`.
 *
 * Returns null — and NEVER throws — for a missing file, unreadable content,
 * non-object JSON, a non-positive/non-integer embedDim, a weights array whose
 * length does not equal embedDim, non-finite weights, or an unusable
 * temperature/threshold shape. A malformed `conditions` block never reaches
 * here: each bad condition is dropped by `parseConditions`, so the shipped,
 * fitted head (768 aggregate weights + optional 768→1 condition heads) loads
 * while a placeholder with `weights: []` still fails → null → escalate.
 */
export function loadHead(artifactPath: string): ApprovalHead | null {
  try {
    if (!artifactPath || !existsSync(artifactPath)) return null
    const raw = readFileSync(artifactPath, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (!parsed || typeof parsed !== 'object') return null
    const o = parsed as Record<string, unknown>

    const embedDim = o['embedDim']
    if (!isFiniteNumber(embedDim) || !Number.isInteger(embedDim) || embedDim <= 0) return null

    const weightsRaw = o['weights']
    if (!Array.isArray(weightsRaw) || weightsRaw.length !== embedDim) return null
    const weights: number[] = []
    for (const w of weightsRaw) {
      if (!isFiniteNumber(w)) return null
      weights.push(w)
    }

    const bias = isFiniteNumber(o['bias']) ? o['bias'] : 0
    const temperature = isFiniteNumber(o['temperature']) && o['temperature'] > 0 ? o['temperature'] : 1

    const th = o['thresholds']
    const thObj = th && typeof th === 'object' ? (th as Record<string, unknown>) : {}
    const allow = isFiniteNumber(thObj['allow']) ? thObj['allow'] : 0.2
    const deny = isFiniteNumber(thObj['deny']) ? thObj['deny'] : 0.8

    const version = isFiniteNumber(o['version']) ? o['version'] : 1
    const headSha256 = typeof o['headSha256'] === 'string' ? o['headSha256'].trim() : ''
    // Optional block; absent on the old format, so a head without it still loads.
    const conditions = parseConditions(o['conditions'], embedDim as number)

    return {
      version,
      embedDim: embedDim as number,
      weights,
      bias,
      temperature,
      thresholds: { allow, deny },
      conditions,
      headSha256,
      fileSha256: sha256Hex(raw),
    }
  } catch {
    return null
  }
}

// ── Scoring ───────────────────────────────────────────────────────────────────

/**
 * Score one embedding: `logit = w·v + b`, then `p = sigmoid(logit / temperature)`.
 * (The shape the head fitter writes into head.json: the fitted temperature divides
 * the logits before the nonlinearity.)
 *
 * Returns null (fail-soft) when the vector is missing, has the wrong dimension,
 * or holds a non-finite number — the caller then escalates.
 */
export function scoreEmbedding(v: ArrayLike<number>, head: ApprovalHead): number | null {
  if (!v || typeof v.length !== 'number' || v.length !== head.embedDim) return null
  let logit = head.bias
  for (let i = 0; i < head.embedDim; i++) {
    const x = v[i]
    if (!isFiniteNumber(x)) return null
    logit += head.weights[i] * x
  }
  const t = isFiniteNumber(head.temperature) && head.temperature > 0 ? head.temperature : 1
  const scaled = logit / t
  // Numerically stable logistic.
  const p = scaled >= 0 ? 1 / (1 + Math.exp(-scaled)) : Math.exp(scaled) / (1 + Math.exp(scaled))
  return p
}

/** Numerically stable logistic with the head's temperature scaling. */
function logistic(logit: number, temperature: number): number {
  const t = isFiniteNumber(temperature) && temperature > 0 ? temperature : 1
  const scaled = logit / t
  return scaled >= 0 ? 1 / (1 + Math.exp(-scaled)) : Math.exp(scaled) / (1 + Math.exp(scaled))
}

/**
 * Score every per-condition head over one embedding:
 * `{ id, p: P(condition holds), threshold, named }`.
 *
 * A low `p` means the condition is likely violated. Fail-soft: an absent/minimal
 * `conditions` block, a dim mismatch or a non-finite vector yields `[]` (the
 * caller then shows no reason). Never throws.
 */
export function scoreConditions(v: ArrayLike<number>, head: ApprovalHead): ApprovalConditionReason[] {
  const conditions = head.conditions ?? []
  if (conditions.length === 0) return []
  if (!v || typeof v.length !== 'number' || v.length !== head.embedDim) return []
  const out: ApprovalConditionReason[] = []
  for (const c of conditions) {
    if (c.weights.length !== head.embedDim) continue
    let logit = c.bias
    let bad = false
    for (let i = 0; i < head.embedDim; i++) {
      const x = v[i]
      if (!isFiniteNumber(x)) {
        bad = true
        break
      }
      logit += c.weights[i] * x
    }
    if (bad) continue
    const p = logistic(logit, head.temperature)
    out.push({ id: c.id, p, threshold: c.threshold, named: p <= c.threshold })
  }
  return out
}

/**
 * The condition the local pass considers MOST likely violated — the LOWEST
 * `P(condition holds)`. Pure; null for an empty list. This is a reason for the
 * decision / the ask-card ONLY: it never drives the band, and it can never allow
 * a call (`tryLocalVerdict` bands on the aggregate head alone).
 */
export function topViolatedCondition(
  reasons: readonly ApprovalConditionReason[],
): ApprovalConditionReason | null {
  let best: ApprovalConditionReason | null = null
  for (const r of reasons) if (best === null || r.p < best.p) best = r
  return best
}

/** Three-band policy. Inclusive at both boundaries. */
export function decideFromProbability(
  p: number,
  thresholds: { allow: number; deny: number },
): ApprovalBand {
  if (p >= thresholds.deny) return 'deny'
  if (p <= thresholds.allow) return 'allow'
  return 'escalate'
}

// ── Head resolution (default path + test seams) ───────────────────────────────

/**
 * Locate `resources/approval-model/` (which holds `head.json` + the staged `node_modules/`). Mirrors
 * the repo's seedPlugins/skillsStore search: packaged resourcesPath first, then the repo-relative
 * candidates, then a bounded walk up from cwd and from this module's directory.
 */
export function findApprovalModelDir(): string | null {
  const candidates: string[] = []
  try {
    const rp = (process as unknown as { resourcesPath?: string }).resourcesPath
    if (typeof rp === 'string' && rp) candidates.push(join(rp, 'approval-model'))
  } catch {
    /* not packaged */
  }
  const roots: string[] = [process.cwd()]
  try {
    roots.push(dirname(fileURLToPath(import.meta.url)))
  } catch {
    /* no import.meta.url (bundled as CJS) */
  }
  for (const base of roots) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'approval-model'))
      candidates.push(join(cur, 'apps', 'desktop', 'resources', 'approval-model'))
      const parent = resolve(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  }
  for (const c of candidates) {
    if (existsSync(join(c, 'head.json'))) return c
  }
  return null
}

const HEAD_FILENAME = 'head.json'

let headCache: { path: string; head: ApprovalHead | null } | null = null
let headOverrideSet = false
let headOverride: ApprovalHead | null = null
let headPathOverride: string | null = null

function currentHead(): ApprovalHead | null {
  if (headOverrideSet) return headOverride
  const path = headPathOverride ?? (findApprovalModelDir() ? join(findApprovalModelDir() as string, HEAD_FILENAME) : null)
  if (!path) return null
  if (headCache && headCache.path === path) return headCache.head
  const head = loadHead(path)
  headCache = { path, head }
  return head
}

// ── Embedder resolution (default = in-process Node runtime; injectable for tests) ─

let embedderOverrideSet = false
let embedderOverride: LocalEmbedder | null = null

// ── Resident session lifecycle (issue #38) ────────────────────────────────────
//
// The default embedder parks ONE in-process ONNX session (see `approvalNodeEmbedder`) between
// calls so a second verdict is warm. That residency is worth paying only while the layer can
// actually read it: with the engine rolled back (`FATIAO_APPROVAL_LOCAL=0`) a parked session is
// pure resident memory and no call will ever consult it, so the rollback path releases it here
// instead of leaving it for the process lifetime.
//
// The embedder module is loaded LAZILY and cached from the first real embed, so on a run that never
// embeds — the pure-node selfcheck, which injects a stub — this seam stays a no-op and the native
// `onnxruntime-node` / `tokenizers` modules are never imported at all.
let nodeEmbedderModule: typeof import('./approvalNodeEmbedder') | null = null

async function loadNodeEmbedder(): Promise<typeof import('./approvalNodeEmbedder')> {
  if (!nodeEmbedderModule) nodeEmbedderModule = await import('./approvalNodeEmbedder')
  return nodeEmbedderModule
}

/**
 * Test seam: inject the Node embedder module (or null) so `releaseApprovalLocalWorker`'s
 * behaviour is observable without loading a real ONNX session. `null` restores the lazy load; the
 * pure-node selfcheck never loads the real module, so this is its only way to see the #38 release.
 */
export function setApprovalNodeEmbedderModuleForTest(
  mod: typeof import('./approvalNodeEmbedder') | null,
): void {
  nodeEmbedderModule = mod
}

/**
 * Drop a parked embed session, if one was ever started. A no-op when this module never loaded the
 * embedder (nothing was built) and never throws — releasing resident memory must not become a new
 * failure path for a verdict.
 */
export function releaseApprovalLocalWorker(): void {
  try {
    nodeEmbedderModule?.disposeApprovalNodeEmbedder()
  } catch {
    /* the embedder's own dispose swallows native errors; belt and braces */
  }
}

/**
 * The payload's ONNX directory. `FATIAO_APPROVAL_EMBED_DIR` overrides it so a calibration run can
 * point the embedder at a different export (same escape hatch the former Python worker honoured).
 */
export function approvalModelOnnxDir(payloadDir: string): string {
  const env = process.env['FATIAO_APPROVAL_EMBED_DIR']
  if (env) return env
  return join(payloadDir, 'models', 'embeddinggemma-300m-q8')
}

// ── Honest failure reporting ──────────────────────────────────────────────────
//
// A null verdict is safe but silent. On a fresh mac/arm machine the user (and support) must be able
// to read WHY the local layer is unavailable — naming the host triple and the paths tried — instead
// of a generic "unavailable". One `approval.localEngine` diag line is emitted per distinct reason
// (deduped) so a hot loop cannot spam the audit log.

let lastEngineDiag: Record<string, unknown> | null = null
let lastEngineDiagKey = ''

/** Test seam: the most recent `approval.localEngine` diagnostic (available / reason / target). */
export function approvalLocalEngineDiagForTest(): Record<string, unknown> | null {
  return lastEngineDiag
}

/** Test seam: drop the recorded diagnostic + the dedupe key. */
export function __resetApprovalLocalEngineDiag(): void {
  lastEngineDiag = null
  lastEngineDiagKey = ''
}

function diagLocalEngine(entry: Record<string, unknown>): void {
  lastEngineDiag = entry
  const key = `${String(entry['available'])}|${String(entry['reason'])}`
  if (key === lastEngineDiagKey) return
  lastEngineDiagKey = key
  void (async () => {
    try {
      const { appendDiag } = await import('./agentDiag')
      const { resolveLlmDataRoot } = await import('./llmConfig')
      appendDiag(resolveLlmDataRoot(), { phase: 'approval.localEngine', ...entry })
    } catch {
      /* diagnostics must never break a verdict */
    }
  })()
}

/**
 * Default embedder: the in-process Node runtime (`onnxruntime-node` + `tokenizers`) driving the
 * host's OWN EmbeddingGemma-300M int8 ONNX copy (`resources/approval-model/` — model and staged
 * runtime ride in the app package, no plugin is involved and uninstalling one cannot break this
 * path). Both modules are resolved from the payload's staged `node_modules/` by absolute path, and
 * the module is imported lazily so the pure-node selfcheck (which injects a stub) never loads a
 * native module. Bounded by LOCAL_EMBED_TIMEOUT_MS so the local engine can never become the slow
 * path; on timeout the in-flight embed is left running to warm the session.
 */
async function defaultEmbed(texts: string[]): Promise<number[][] | null> {
  const target = `${process.platform}-${process.arch}`
  const dir = findApprovalModelDir()
  if (!dir) {
    diagLocalEngine({
      available: false,
      target,
      modelDir: null,
      nodeModulesDir: null,
      reason: `approval-model payload not found for ${target} (expected <resources>/approval-model with head.json; run apps/desktop/scripts/stage-approval-model.mjs)`,
    })
    return null
  }
  const mod = await loadNodeEmbedder().catch((err: unknown) => {
    diagLocalEngine({
      available: false,
      target,
      modelDir: null,
      nodeModulesDir: null,
      reason: `local approval embedder module failed to import on ${target}: ${err instanceof Error ? err.message : String(err)}`,
    })
    return null
  })
  if (!mod) return null
  const modelDir = approvalModelOnnxDir(dir)
  const nodeModulesDir = join(dir, 'node_modules')
  const work = mod.embedWithNodeRuntime(texts, { modelDir, nodeModulesDir })
  work.catch(() => undefined)

  let vectors: number[][] | null
  if (LOCAL_EMBED_TIMEOUT_MS <= 0) {
    vectors = await work
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      vectors = await Promise.race<number[][] | null>([
        work,
        new Promise<null>((resolveNull) => {
          timer = setTimeout(() => resolveNull(null), LOCAL_EMBED_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  if (Array.isArray(vectors) && vectors.length > 0) {
    diagLocalEngine({
      available: true,
      target,
      modelDir,
      nodeModulesDir,
      reason: `local approval model operational on ${target} (${modelDir})`,
    })
    return vectors
  }

  // Null: either the runtime refused to load (record the exact loader error + binding path), or the
  // first call is still cold. Both reasons name the host triple; neither says just "unavailable".
  const failure = mod.approvalEmbedderLastFailure()
  if (failure) {
    diagLocalEngine({
      available: false,
      target: failure.target,
      modelDir: failure.modelDir,
      nodeModulesDir: failure.nodeModulesDir,
      bindingPath: failure.bindingPath,
      tokenizerPath: failure.tokenizerPath,
      reason: `local approval model failed to load on ${failure.target}: ${failure.detail} (expected onnxruntime binding ${failure.bindingPath})`,
    })
    return null
  }
  diagLocalEngine({
    available: false,
    target,
    modelDir,
    nodeModulesDir,
    reason: `local approval embed did not return within ${LOCAL_EMBED_TIMEOUT_MS} ms on ${target} (cold start; the next call reuses the session)`,
  })
  return null
}

async function currentEmbedder(): Promise<LocalEmbedder> {
  if (embedderOverrideSet && embedderOverride) return embedderOverride
  return defaultEmbed
}

// ── The verdict ───────────────────────────────────────────────────────────────

function fmtP(p: number): string {
  return `p=${p.toFixed(3)}`
}

function fmtT(t: number): string {
  return t.toFixed(2)
}

/**
 * Reason suffix for the top-1 condition the condition heads NAME as violated.
 * Only a NAMED condition (its `p` at/below the val-calibrated cutoff) is shown,
 * so an ordinary call does not advertise its weakest condition as a fault.
 */
function fmtReason(top: ApprovalConditionReason | null): string {
  if (!top || !top.named) return ''
  return `; likely violated: ${top.id} (p=${top.p.toFixed(3)} ≤ ${fmtT(top.threshold)})`
}

function shortSha(sha: string): string {
  return sha ? sha.slice(0, 8) : 'unknown'
}

/**
 * Try to decide a tool call locally.
 *
 * Returns null when the engine is off or cannot produce a probability (missing
 * head, no worker, timeout, any error) — the caller MUST then take the existing
 * remote path unchanged. Returns a LocalVerdict (possibly band `escalate`) when
 * it did produce a probability. Never throws.
 */
export async function tryLocalVerdict(
  req: ApprovalLocalRequest,
  ctx?: ApprovalLocalContext,
): Promise<LocalVerdict | null> {
  if (!localApprovalEnabled()) {
    // Rolled back. A worker parked by an earlier, enabled run is pure resident
    // memory that no verdict will read, so release it now rather than waiting out
    // the idle window (issue #38). No-op when this module never embedded anything.
    releaseApprovalLocalWorker()
    return null
  }
  try {
    const head = currentHead()
    if (!head) return null
    const state = renderApprovalState(req, ctx)
    const embedder = await currentEmbedder()
    const vectors = await embedder([state])
    if (!Array.isArray(vectors) || vectors.length === 0) return null
    const p = scoreEmbedding(vectors[0] as ArrayLike<number>, head)
    if (p === null) return null

    // Reasons only — the band is decided by the AGGREGATE head below. The
    // condition heads can never auto-allow a call; they name which safety
    // condition looks most violated so the audit line / ask-card has a reason.
    const topViolated = topViolatedCondition(scoreConditions(vectors[0] as ArrayLike<number>, head))

    const band = decideFromProbability(p, head.thresholds)
    const headSha = head.headSha256 || head.fileSha256 || ''
    if (band === 'allow') {
      return {
        band,
        p,
        headSha,
        topViolated,
        decision: {
          allow: true,
          reason: `local approval allowed (${fmtP(p)} ≤ allow ${fmtT(head.thresholds.allow)}; head ${shortSha(headSha)})${fmtReason(topViolated)}`,
          source: 'local',
        },
      }
    }
    if (band === 'deny') {
      return {
        band,
        p,
        headSha,
        topViolated,
        decision: {
          allow: false,
          reason: `local approval denied (${fmtP(p)} ≥ deny ${fmtT(head.thresholds.deny)}; head ${shortSha(headSha)})${fmtReason(topViolated)}`,
          source: 'local',
        },
      }
    }
    return { band: 'escalate', p, headSha, decision: null, topViolated }
  } catch {
    return null
  }
}

// ── Test seams ────────────────────────────────────────────────────────────────

/** Test seam: inject a stub embedder (bypasses the in-process Node runtime entirely). */
export function setLocalEmbedderForTest(fn: LocalEmbedder | null): void {
  embedderOverrideSet = fn !== null
  embedderOverride = fn
}

/** Test seam: inject a head directly (overrides the on-disk artifact). */
export function setLocalHeadForTest(head: ApprovalHead | null): void {
  headOverrideSet = true
  headOverride = head
}

/** Test seam: point the head loader at a specific artifact path. */
export function setLocalHeadPathForTest(path: string | null): void {
  headPathOverride = path
  headCache = null
}

/** Test seam: drop cached head / overrides. */
export function __resetApprovalLocalState(): void {
  headCache = null
  headOverrideSet = false
  headOverride = null
  headPathOverride = null
  embedderOverrideSet = false
  embedderOverride = null
}
