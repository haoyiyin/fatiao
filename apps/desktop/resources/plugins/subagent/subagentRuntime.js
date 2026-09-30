// subagent/subagentRuntime.js — ported subagent engine + preset policy.
//
// Faithful port of apps/desktop/src/main/agent/subagent/:
//   types.ts (constants, schemas, appendCapped, friendlySubagentError)
//   SubagentManager.ts (per-session queue/cap/emit/persist/runOne)
//   subagentPolicy.ts (max-concurrent clamp + presets parse/format)
//
// Plain ESM, node core only: this module is imported by backend.js, which runs
// in BOTH seats (Electron main and the sandboxed agent worker). Children are
// spawned by the caller through an injected spawnChild fn; this file never
// constructs a child session.

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// ── Tool names + constants (ported from types.ts) ──
// Registry ids of the agent-seat tools (the model-facing api names are
// plugin_subagent_agent / _result / _steer; the registry ids below are what
// host-side name checks use).

export const AGENT_TOOL_NAME = 'plugin.subagent.agent'
export const GET_SUBAGENT_RESULT_TOOL_NAME = 'plugin.subagent.result'
export const STEER_SUBAGENT_TOOL_NAME = 'plugin.subagent.steer'

export const SUBAGENT_TOOL_NAMES = [
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
]

export function isSubagentToolName(name) {
  return SUBAGENT_TOOL_NAMES.includes(name)
}

export const TEXT_CAP = 8000
/** Default max parallel running children per parent session; own config may lower it. */
export const MAX_CONCURRENT = 10
export const EMIT_THROTTLE_MS = 200

/**
 * Session-dir snapshot the host re-reads on re-subscribe. The legacy
 * pi-subagents-state.json is only honored as a fallback so an existing data
 * dir keeps its dock snapshot; the first write migrates it (see
 * migrateSubagentStateFile). Keep in sync with
 * apps/desktop/src/main/session/sessionLayout.ts.
 */
export const SUBAGENT_STATE_FILE = 'subagents-state.json'
export const LEGACY_SUBAGENT_STATE_FILE = 'pi-subagents-state.json'

/** Move a legacy snapshot onto the new name; never destroys anything. */
export function migrateSubagentStateFile(sessionCwd) {
  try {
    const next = join(sessionCwd, SUBAGENT_STATE_FILE)
    const legacy = join(sessionCwd, LEGACY_SUBAGENT_STATE_FILE)
    if (!existsSync(legacy) || existsSync(next)) return
    renameSync(legacy, next)
  } catch {
    // best-effort migration — a failure leaves the legacy file untouched and
    // the host still reads it through its own fallback
  }
}

export function appendCapped(prev, delta, cap = TEXT_CAP) {
  const next = prev + delta
  if (next.length <= cap) return next
  return next.slice(next.length - cap)
}

/** Map internal cancel/error codes to user-facing copy (UI + tool results). */
export function friendlySubagentError(error, localeHint) {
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
    // parent stop / normal cancel
    return zh ? '已停止' : 'Stopped'
  }
  return raw
}

// ── Parameter schemas (ported from types.ts typebox shapes → JSON Schema) ──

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

// ── Presets policy (ported from subagentPolicy.ts) ──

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

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Own `max-concurrent` config (1–10); invalid/missing → 10. */
export function resolveMaxConcurrent(config) {
  const v = isRecord(config) ? config['max-concurrent'] : undefined
  if (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 10) return v
  return DEFAULT_MAX
}

/**
 * Parse the pack's `presets` config string (JSON array of {name, prompt}).
 * Bad JSON / bad entries skipped (fail-open), capped at 20.
 */
export function parsePluginSubagentPresets(raw) {
  if (typeof raw !== 'string') return []
  let arr
  try {
    arr = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(arr)) return []
  const out = []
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
      (typeof maxTurns !== 'number' || !Number.isInteger(maxTurns) ||
        maxTurns < MIN_MAX_TURNS || maxTurns > MAX_MAX_TURNS)
    ) continue
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) ||
        timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS)
    ) continue
    const description = item.description
    const model = item.model
    if (
      description !== undefined &&
      (typeof description !== 'string' || description.length < 1 ||
        description.length > MAX_PRESET_DESCRIPTION)
    ) continue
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

export function presetsFromConfig(config) {
  return parsePluginSubagentPresets(isRecord(config) ? config.presets : undefined)
}

/**
 * Render presets as a system-prompt appendix (verbatim host copy). '' when none.
 */
export function formatPresetsForPrompt(presets) {
  if (presets.length === 0) return ''
  const entries = presets.map((p) => {
    const hints = []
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

// ── SubagentManager (ported from SubagentManager.ts) ──

export class SubagentManager {
  constructor(opts) {
    this.opts = opts
    this.agents = new Map()
    this.queue = []
    this.running = 0
    this.lastEmit = 0
    this.emitTimer = null
    this.closed = false

    if (opts.signal) {
      if (opts.signal.aborted) {
        this.closed = true
      } else {
        opts.signal.addEventListener('abort', () => this.cancelAll('parent_abort'), { once: true })
      }
    }
  }

  snapshot() {
    return [...this.agents.values()].map((a) => this.toView(a))
  }

  toView(a) {
    // Keep raw error codes; UI/tool layer maps via friendlySubagentError + locale
    return {
      id: a.id,
      name: a.name,
      description: a.description,
      status: a.status,
      text: a.text,
      activity: a.activeTool ? '⏳ ' + a.activeTool : (a.text ? a.text.slice(-80) : undefined),
      ...(a.activeTool ? { activeTool: a.activeTool } : {}),
      ...(a.error ? { error: a.error } : {}),
      ...(a.startedAt ? { startedAt: a.startedAt } : {}),
      ...(a.endedAt ? { endedAt: a.endedAt } : {}),
    }
  }

  emitSnapshot(force = false) {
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

  persistState(ts) {
    const sessionCwd = this.opts.sessionCwd
    if (!sessionCwd) return
    try {
      mkdirSync(sessionCwd, { recursive: true })
      // Silent first-write migration: an existing data dir holds the legacy
      // name; move it so old and new sessions end up on the same file.
      migrateSubagentStateFile(sessionCwd)
      writeFileSync(
        join(sessionCwd, SUBAGENT_STATE_FILE),
        JSON.stringify({
          agents: this.snapshot(),
          ts,
        }),
      )
    } catch {
      // best-effort persistence — never crash a run over a snapshot write
    }
  }

  spawnWithPrompt(params) {
    if (this.closed) {
      throw new Error('parent run ended; cannot spawn subagent')
    }
    const id = `sub_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const controller = new AbortController()

    const rec = {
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

  async waitUntilDone(agentId) {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
      return this.toView(rec)
    }
    return new Promise((resolve) => {
      rec.waiters.push(resolve)
    })
  }

  async getResult(agentId, wait = false) {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`unknown agent_id: ${agentId}`)
    if (wait) return this.waitUntilDone(agentId)
    return this.toView(rec)
  }

  async steer(agentId, message) {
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

  cancelAll(reason = 'cancelled') {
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
      // Mark cancelled immediately so UI stops spinning even if session.abort hangs.
      rec.status = 'cancelled'
      rec.error = reason
      rec.endedAt = Date.now()
      rec.activeTool = undefined
      this.finishWaiters(rec)
      if (sess) {
        void sess.abort().catch(() => {})
        try {
          sess.dispose()
        } catch {
          /* ignore */
        }
        rec.session = undefined
      }
    }
    // Defensive forced settle: any agent still queued/running (e.g. a hung
    // handle whose runOne never settles on await handle.done) must still release
    // the parent's waiters. finishWaiters is idempotent (splices waiters).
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

  /** True if any agent is still queued/running. */
  hasActive() {
    for (const a of this.agents.values()) {
      if (a.status === 'queued' || a.status === 'running') return true
    }
    return false
  }

  /** Cancel all + wait for in-flight runOne finally (bounded). */
  async cancelAndDrain(reason = 'cancelled', timeoutMs = 8000) {
    this.cancelAll(reason)
    const pending = [...this.agents.values()]
      .map((a) => a.runPromise)
      .filter((p) => !!p)
    if (pending.length === 0) return
    let timer
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  finishWaiters(rec) {
    const view = this.toView(rec)
    const ws = rec.waiters.splice(0, rec.waiters.length)
    for (const w of ws) w(view)
  }

  pump() {
    const cap = this.opts.maxConcurrent ?? MAX_CONCURRENT
    while (this.running < cap && this.queue.length > 0 && !this.closed) {
      const id = this.queue.shift()
      const rec = this.agents.get(id)
      if (!rec || rec.status !== 'queued') continue
      this.running++
      rec.status = 'running'
      rec.startedAt = Date.now()
      this.emitSnapshot(true)
      rec.runPromise = this.runOne(rec)
        .finally(() => {
          // Defensive net: if runOne short-circuited before its final
          // finishWaiters (throw, or a hang on await handle.done never
          // settling), settle any waiters still pending. Idempotent.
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

  async runOne(rec) {
    const signal = rec.controller.signal
    // Abort before session create (stop mid-queue-start)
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
        onTextDelta: (delta) => {
          rec.text = appendCapped(rec.text, delta)
          this.emitSnapshot(false)
        },
        onToolActivity: (toolName) => {
          rec.activeTool = toolName
          this.emitSnapshot(false)
        },
      })
      // Stop may have fired while spawn was in flight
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

      rec.session = handle

      const result = await handle.done
      rec.activeTool = undefined
      rec.endedAt = Date.now()
      // cancelAll may flip status during await — re-read
      const statusAfter = rec.status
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
