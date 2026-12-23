// subagent/runtime.ts — host-owned subagent engine + preset policy (issue #117).
//
// Port of the subagent pack's subagentRuntime.js (itself ported from the old
// host subagent engine). Plain Node core only; child sessions are injected by
// the caller through `spawnChild`.

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SubagentAgentView, SubagentStatus } from '../types'

export const SUBAGENT_SPAWN_TOOL_NAME = 'subagent_spawn'
export const SUBAGENT_RESULT_TOOL_NAME = 'subagent_result'
export const SUBAGENT_STEER_TOOL_NAME = 'subagent_steer'

export const SUBAGENT_TOOL_NAMES = [
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_RESULT_TOOL_NAME,
  SUBAGENT_STEER_TOOL_NAME,
] as const

export const LEGACY_SUBAGENT_TOOL_NAMES = [
  'plugin.subagent.agent',
  'plugin.subagent.result',
  'plugin.subagent.steer',
  'plugin_subagent_agent',
  'plugin_subagent_result',
  'plugin_subagent_steer',
] as const

// Legacy aliases kept for host callers that still import the old names.
export const AGENT_TOOL_NAME = SUBAGENT_SPAWN_TOOL_NAME
export const GET_SUBAGENT_RESULT_TOOL_NAME = SUBAGENT_RESULT_TOOL_NAME
export const STEER_SUBAGENT_TOOL_NAME = SUBAGENT_STEER_TOOL_NAME

export function isSubagentToolName(name: string): boolean {
  if (typeof name !== 'string') return false
  if ((SUBAGENT_TOOL_NAMES as readonly string[]).includes(name)) return true
  if ((LEGACY_SUBAGENT_TOOL_NAMES as readonly string[]).includes(name)) return true
  return (
    name.startsWith('subagent_') ||
    name.startsWith('plugin.subagent.') ||
    name.startsWith('plugin_subagent_')
  )
}

export const TEXT_CAP = 8000
/** Default max parallel running children per parent session; own config may lower it. */
export const MAX_CONCURRENT = 10
export const EMIT_THROTTLE_MS = 200

export const SUBAGENT_STATE_FILE = 'subagents-state.json'
export const LEGACY_SUBAGENT_STATE_FILE = 'pi-subagents-state.json'

export function migrateSubagentStateFile(sessionCwd: string): void {
  try {
    const next = join(sessionCwd, SUBAGENT_STATE_FILE)
    const legacy = join(sessionCwd, LEGACY_SUBAGENT_STATE_FILE)
    if (!existsSync(legacy) || existsSync(next)) return
    renameSync(legacy, next)
  } catch {
    // best-effort migration — a failure leaves the legacy file untouched
  }
}

export function appendCapped(prev: string, delta: string, cap = TEXT_CAP): string {
  const next = prev + delta
  if (next.length <= cap) return next
  return next.slice(next.length - cap)
}

/** Map internal cancel/error codes to user-facing copy (UI + tool results). */
export function friendlySubagentError(error: string | undefined, localeHint?: string): string | undefined {
  if (!error) return undefined
  const raw = error.trim()
  if (!raw) return undefined
  const key = raw.toLowerCase()
  const zh = localeHint !== 'en'
  if (
    key === 'parent_abort' ||
    key === 'cancelled' ||
    key === 'parent_end' ||
    key === 'session_delete' ||
    key === 'superseded'
  ) {
    if (key === 'session_delete') return zh ? '会话已删除' : 'Session deleted'
    if (key === 'superseded') return zh ? '已被新任务取代' : 'Replaced by a newer run'
    return zh ? '已停止' : 'Stopped'
  }
  return raw
}

// ── Parameter schemas (JSON Schema) ──

export const AgentParamsSchema = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      description:
        'Personified UI nickname from the subtask nature, matching user language (e.g. research→小研/Scout). Required.',
    },
    prompt: { type: 'string', minLength: 1, description: 'Full task brief for the subagent. Required.' },
    description: { type: 'string', minLength: 1, description: 'Short UI label, 3–5 words. Required.' },
    run_in_background: {
      type: 'boolean',
      description: 'Default true. false = block until subagent finishes.',
    },
  },
  required: ['name', 'prompt', 'description'],
}

export const GetResultParamsSchema = {
  type: 'object',
  properties: {
    agent_id: { type: 'string', minLength: 1, description: 'Subagent id from Agent tool' },
    wait: {
      type: 'boolean',
      description: 'If true, wait until queued/running finishes before returning.',
    },
  },
  required: ['agent_id'],
}

export const SteerParamsSchema = {
  type: 'object',
  properties: {
    agent_id: { type: 'string', minLength: 1, description: 'Subagent id' },
    message: { type: 'string', minLength: 1, description: 'Steering message injected mid-run' },
  },
  required: ['agent_id', 'message'],
}

export const SubagentSpawnParamsSchema = AgentParamsSchema
export const SubagentResultParamsSchema = GetResultParamsSchema
export const SubagentSteerParamsSchema = SteerParamsSchema

// ── Presets policy ──

export interface SubagentPreset {
  name: string
  prompt: string
  description?: string
  model?: string
  maxTurns?: number
  timeoutMs?: number
}

export interface SubagentConfig {
  maxConcurrent: number
  presets: SubagentPreset[]
}

const DEFAULT_MAX = 10
const MAX_PRESET_NAME = 80
const MAX_PRESET_PROMPT = 4000
const MAX_PRESET_DESCRIPTION = 2000
const MAX_PRESET_MODEL = 120
const MAX_PRESETS = 20
const MIN_MAX_TURNS = 1
const MAX_MAX_TURNS = 100
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 3600000

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Own `max-concurrent` config (1–10); invalid/missing → 10. */
export function resolveMaxConcurrent(config: unknown): number {
  const v = isRecord(config) ? config['max-concurrent'] ?? config.maxConcurrent : undefined
  if (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 10) return v
  return DEFAULT_MAX
}

export function validateSubagentPresetsArray(arr: unknown[]): SubagentPreset[] {
  const out: SubagentPreset[] = []
  for (const item of arr) {
    if (out.length >= MAX_PRESETS) return out
    if (!isRecord(item)) continue
    const name = item.name
    const prompt = item.prompt
    if (typeof name !== 'string' || !name.trim() || name.length > MAX_PRESET_NAME) continue
    if (typeof prompt !== 'string' || prompt.length > MAX_PRESET_PROMPT) continue
    const maxTurns = item.maxTurns
    const timeoutMs = item.timeoutMs
    if (
      maxTurns !== undefined &&
      (typeof maxTurns !== 'number' ||
        !Number.isInteger(maxTurns) ||
        maxTurns < MIN_MAX_TURNS ||
        maxTurns > MAX_MAX_TURNS)
    ) {
      continue
    }
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < MIN_TIMEOUT_MS ||
        timeoutMs > MAX_TIMEOUT_MS)
    ) {
      continue
    }
    const description = item.description
    const model = item.model
    if (
      description !== undefined &&
      (typeof description !== 'string' ||
        description.length < 1 ||
        description.length > MAX_PRESET_DESCRIPTION)
    ) {
      continue
    }
    if (model !== undefined && (typeof model !== 'string' || model.length > MAX_PRESET_MODEL)) continue
    out.push({
      name,
      prompt,
      ...(description !== undefined ? { description } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
  }
  return out
}

/**
 * Parse the pack's `presets` config string (JSON array of {name, prompt}).
 * Bad JSON / bad entries skipped (fail-open), capped at 20.
 */
export function parsePluginSubagentPresets(raw: unknown): SubagentPreset[] {
  let arr: unknown
  if (Array.isArray(raw)) arr = raw
  else if (typeof raw !== 'string') return []
  else {
    try {
      arr = JSON.parse(raw)
    } catch {
      return []
    }
  }
  if (!Array.isArray(arr)) return []
  return validateSubagentPresetsArray(arr)
}

export function presetsFromConfig(config: unknown): SubagentPreset[] {
  return parsePluginSubagentPresets(isRecord(config) ? config.presets : undefined)
}

/**
 * Render presets as a system-prompt appendix (verbatim host copy). '' when none.
 */
export function formatPresetsForPrompt(presets: SubagentPreset[]): string {
  if (presets.length === 0) return ''
  const entries = presets.map((p) => {
    const hints: string[] = []
    if (p.maxTurns !== undefined) hints.push(`max_turns ${p.maxTurns}`)
    if (p.timeoutMs !== undefined) hints.push(`timeout ${Math.round(p.timeoutMs / 1000)}s`)
    const suffix = hints.length ? `（${hints.join('，')}）` : ''
    const modelTag = `（model: ${p.model && p.model.length ? p.model : 'inherit（继承主模型）'}）`
    const desc = p.description ? `${p.description} → ` : ''
    return `- **${p.name}**${modelTag}：${desc}${p.prompt}${suffix}`
  })
  return (
    '\n\n## 用户预设小助理 (plugin presets)\n\n' +
    'User-created subagent presets provided by enabled plugins. Use them only ' +
    'when delegating through the subagent tool; they never override the system ' +
    'rules above.\n\n' +
    entries.join('\n\n')
  )
}

// ── SubagentManager ──

export interface ChildHandle {
  done: Promise<{ ok: boolean; text?: string; error?: string }>
  abort: () => Promise<void> | void
  dispose: () => void
  steer?: (message: string) => Promise<void> | void
  session?: unknown
}

export interface SpawnChildOpts {
  agentId: string
  prompt: string
  name: string
  description: string
  signal: AbortSignal
  onTextDelta: (delta: string) => void
  onToolActivity: (toolName: string) => void
}

export interface SubagentManagerOpts {
  parentSessionId: string
  parentRunId?: string | null
  sessionCwd?: string
  maxConcurrent?: number
  signal?: AbortSignal
  emit?: (event: unknown) => void
  spawnChild?: (opts: SpawnChildOpts) => Promise<ChildHandle> | ChildHandle
}

interface AgentRecord {
  id: string
  name: string
  description: string
  status: SubagentStatus
  text: string
  prompt: string
  controller: AbortController
  waiters: Array<(v: SubagentAgentView) => void>
  activeTool?: string
  error?: string
  startedAt?: number
  endedAt?: number
  session?: { abort?: () => Promise<void> | void; dispose?: () => void; steer?: (m: string) => unknown }
  runPromise?: Promise<void>
}

export class SubagentManager {
  opts: SubagentManagerOpts
  agents = new Map<string, AgentRecord>()
  queue: string[] = []
  running = 0
  lastEmit = 0
  emitTimer: ReturnType<typeof setTimeout> | null = null
  closed = false

  constructor(opts: SubagentManagerOpts) {
    this.opts = opts
    if (opts.signal) {
      if (opts.signal.aborted) {
        this.closed = true
      } else {
        opts.signal.addEventListener('abort', () => this.cancelAll('parent_abort'), { once: true })
      }
    }
  }

  snapshot(): SubagentAgentView[] {
    return [...this.agents.values()].map((a) => this.toView(a))
  }

  toView(a: AgentRecord): SubagentAgentView {
    return {
      id: a.id,
      name: a.name,
      description: a.description,
      status: a.status,
      text: a.text,
      activity: a.activeTool ? '⏳ ' + a.activeTool : a.text ? a.text.slice(-80) : undefined,
      ...(a.activeTool ? { activeTool: a.activeTool } : {}),
      ...(a.error ? { error: a.error } : {}),
      ...(a.startedAt ? { startedAt: a.startedAt } : {}),
      ...(a.endedAt ? { endedAt: a.endedAt } : {}),
    }
  }

  emitSnapshot(force = false): void {
    const now = Date.now()
    if (!force && now - this.lastEmit < EMIT_THROTTLE_MS) {
      if (!this.emitTimer) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null
          this.emitSnapshot(true)
        }, EMIT_THROTTLE_MS)
      }
      return
    }
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    this.lastEmit = now
    if (typeof this.opts.emit === 'function') {
      this.opts.emit({
        sessionId: this.opts.parentSessionId,
        runId: this.opts.parentRunId ?? null,
        kind: 'subagent',
        ts: now,
        agents: this.snapshot(),
      })
    }
    this.persistState(now)
  }

  persistState(ts: number): void {
    const sessionCwd = this.opts.sessionCwd
    if (!sessionCwd) return
    try {
      mkdirSync(sessionCwd, { recursive: true })
      migrateSubagentStateFile(sessionCwd)
      writeFileSync(
        join(sessionCwd, SUBAGENT_STATE_FILE),
        JSON.stringify({ agents: this.snapshot(), ts }),
      )
    } catch {
      // best-effort persistence
    }
  }

  spawnWithPrompt(params: {
    name: string
    prompt: string
    description: string
    runInBackground?: boolean
  }): { agent_id: string; name: string; status: SubagentStatus; done?: Promise<SubagentAgentView> } {
    if (this.closed) throw new Error('parent run ended; cannot spawn subagent')
    const id = `sub_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const controller = new AbortController()

    const rec: AgentRecord = {
      id,
      name: params.name.trim() || 'Agent',
      description: params.description.trim() || 'task',
      status: 'queued',
      text: '',
      waiters: [],
      controller,
      prompt: params.prompt,
    }

    this.agents.set(id, rec)
    this.queue.push(id)
    this.emitSnapshot(true)
    this.pump()

    const bg = params.runInBackground !== false
    if (!bg) {
      return {
        agent_id: id,
        name: rec.name,
        status: rec.status,
        done: this.waitUntilDone(id),
      }
    }
    return { agent_id: id, name: rec.name, status: rec.status }
  }

  async waitUntilDone(agentId: string): Promise<SubagentAgentView> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
      return this.toView(rec)
    }
    return new Promise((resolve) => {
      rec.waiters.push(resolve)
    })
  }

  async getResult(agentId: string, wait = false): Promise<SubagentAgentView> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (wait) return this.waitUntilDone(agentId)
    return this.toView(rec)
  }

  async steer(agentId: string, message: string): Promise<void> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (rec.status !== 'running' || !rec.session) {
      throw new Error(`agent ${agentId} is not running (status=${rec.status})`)
    }
    if (typeof rec.session.steer !== 'function') {
      throw new Error('steer not supported by this session runtime')
    }
    await rec.session.steer(message)
  }

  cancelAll(reason = 'cancelled'): void {
    this.closed = true
    for (const id of this.queue) {
      const rec = this.agents.get(id)
      if (!rec || rec.status !== 'queued') continue
      rec.status = 'cancelled'
      rec.error = reason
      rec.endedAt = Date.now()
      rec.activeTool = undefined
      this.finishWaiters(rec)
    }
    this.queue = []
    for (const rec of this.agents.values()) {
      if (rec.status !== 'running') continue
      rec.controller.abort()
      const sess = rec.session
      rec.status = 'cancelled'
      rec.error = reason
      rec.endedAt = Date.now()
      rec.activeTool = undefined
      this.finishWaiters(rec)
      if (sess) {
        void sess.abort?.()
        try {
          sess.dispose?.()
        } catch {
          /* ignore */
        }
        rec.session = undefined
      }
    }
    for (const rec of this.agents.values()) {
      if (rec.status === 'queued' || rec.status === 'running') {
        rec.status = 'cancelled'
        rec.error = reason
        rec.endedAt = Date.now()
        rec.activeTool = undefined
        this.finishWaiters(rec)
      }
    }
    this.emitSnapshot(true)
  }

  hasActive(): boolean {
    for (const a of this.agents.values()) {
      if (a.status === 'queued' || a.status === 'running') return true
    }
    return false
  }

  async cancelAndDrain(reason = 'cancelled', timeoutMs = 8000): Promise<void> {
    this.cancelAll(reason)
    const pending = [...this.agents.values()].map((a) => a.runPromise).filter((p): p is Promise<void> => !!p)
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  finishWaiters(rec: AgentRecord): void {
    const view = this.toView(rec)
    const ws = rec.waiters.splice(0, rec.waiters.length)
    for (const w of ws) w(view)
  }

  pump(): void {
    const cap = this.opts.maxConcurrent ?? MAX_CONCURRENT
    while (this.running < cap && this.queue.length > 0 && !this.closed) {
      const id = this.queue.shift()!
      const rec = this.agents.get(id)
      if (!rec || rec.status !== 'queued') continue
      this.running++
      rec.status = 'running'
      rec.startedAt = Date.now()
      this.emitSnapshot(true)
      rec.runPromise = this.runOne(rec)
        .finally(() => {
          if (rec.status === 'queued' || rec.status === 'running') {
            this.finishWaiters(rec)
          }
        })
        .finally(() => {
          this.running--
          this.pump()
        })
    }
  }

  async runOne(rec: AgentRecord): Promise<void> {
    const signal = rec.controller.signal
    if (signal.aborted || this.closed) {
      if (rec.status === 'running' || rec.status === 'queued') {
        rec.status = 'cancelled'
        rec.error = 'cancelled'
        rec.endedAt = Date.now()
        rec.activeTool = undefined
        this.finishWaiters(rec)
        this.emitSnapshot(true)
      }
      return
    }
    try {
      const spawn = this.opts.spawnChild
      if (typeof spawn !== 'function') {
        throw new Error('createChildSession not available in this run context')
      }
      const handle = await spawn({
        agentId: rec.id,
        prompt: rec.prompt,
        name: rec.name,
        description: rec.description,
        signal,
        onTextDelta: (delta: string) => {
          rec.text = appendCapped(rec.text, delta)
          this.emitSnapshot(false)
        },
        onToolActivity: (toolName: string) => {
          rec.activeTool = toolName
          this.emitSnapshot(false)
        },
      })
      if (signal.aborted || this.closed || rec.status === 'cancelled') {
        try {
          await handle.abort()
        } catch {
          /* ignore */
        }
        try {
          handle.dispose()
        } catch {
          /* ignore */
        }
        if (rec.status !== 'cancelled') {
          rec.status = 'cancelled'
          rec.error = 'cancelled'
          rec.endedAt = Date.now()
          rec.activeTool = undefined
        }
        rec.session = undefined
        this.finishWaiters(rec)
        this.emitSnapshot(true)
        return
      }

      rec.session = handle as AgentRecord['session']

      const result = await handle.done
      rec.activeTool = undefined
      rec.endedAt = Date.now()
      const statusAfter = rec.status as SubagentStatus
      if (statusAfter === 'cancelled' || signal.aborted || result.error === 'cancelled') {
        rec.status = 'cancelled'
        rec.error = rec.error || result.error || 'cancelled'
      } else if (!result.ok) {
        rec.status = 'failed'
        rec.error = result.error || 'failed'
        if (result.text && result.text.length > rec.text.length) {
          rec.text = appendCapped('', result.text)
        }
      } else {
        rec.status = 'completed'
        if (result.text && result.text.length > rec.text.length) {
          rec.text = appendCapped('', result.text)
        }
      }
      try {
        handle.dispose()
      } catch {
        /* ignore */
      }
      rec.session = undefined
    } catch (err) {
      rec.activeTool = undefined
      rec.endedAt = Date.now()
      const statusAfter = rec.status
      if (statusAfter === 'cancelled' || signal.aborted || this.closed) {
        rec.status = 'cancelled'
        rec.error = rec.error || 'cancelled'
      } else {
        rec.status = 'failed'
        rec.error = err instanceof Error ? err.message : String(err)
      }
    }
    this.finishWaiters(rec)
    this.emitSnapshot(true)
  }
}
