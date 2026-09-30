// evolution/extension.js — the selfImprove capability, pack-owned.
//
// Ported from the host's harness extension (src/main/agent/harness/*):
//   tools   harness_list / harness_get / harness_upsert / harness_remove /
//           skill_author / harness_refine / harness_rollback
//   prompt  harness prompt notes + evolution subagent block, appended via
//           agent.on('before_agent_start') (no host prompt port needed)
//
// Runs in BOTH seats (Electron main and the sandboxed agent worker): the api
// shape is identical there, so this file never imports host modules and only
// uses the pack api + node core (through its sibling modules).
//
// Data lives under api.dataDir (the host migrator moves the old
// agent/harness + agent/evolution trees in):
//   data/harness/...                        (SoR: harness_state.json, snapshots)
//   data/evolution/skills/<slug>/SKILL.md   (host still reads these for skill loading)
//   data/evolution/subagents/<slug>/AGENT.md
//
// `harness_refine` needs an LLM. The pack reaches one through
// api.createChildSession(opts) — a child agent session runs the proposal prompt and
// its done.text is the model output. `harness_upsert kind:'memory'`, memory
// refine edits and their rollback need the memory store; they call the host
// service `memoryOps` (readTarget/execute/restore) and fall back to the same
// E_NOT_WIRED error the ported code produces when the host has not provided the
// service yet.

import { loadHarnessState, formatPromptNotesForPrompt, formatEvolutionSubagentsForPrompt } from './harnessStore.js'
import {
  authorSkillOp,
  getHarnessOp,
  listHarnessOps,
  removeHarnessOp,
  upsertHarnessOp,
} from './harnessOps.js'
import { makeDeps, makeMemoryOpsClient } from './packCtx.js'
import { refineHarnessOnce, rollbackRefinement } from './refineLoop.js'

export const HARNESS_TOOL_NAMES = [
  'harness_list',
  'harness_get',
  'harness_upsert',
  'harness_remove',
  'skill_author',
  'harness_refine',
  'harness_rollback',
]

// ── json schema helpers (same wire shape TypeBox emitted on the host) ──

const KindSchema = {
  anyOf: [
    { type: 'string', const: 'prompt' },
    { type: 'string', const: 'skill' },
    { type: 'string', const: 'subagent' },
    { type: 'string', const: 'memory' },
  ],
}

const ListParamsSchema = { type: 'object', properties: { kind: KindSchema } }

const GetParamsSchema = {
  type: 'object',
  required: ['kind', 'id'],
  properties: { kind: KindSchema, id: { type: 'string', minLength: 1 } },
}

const UpsertParamsSchema = {
  type: 'object',
  required: ['kind', 'title', 'content'],
  properties: {
    kind: KindSchema,
    title: { type: 'string' },
    content: { type: 'string' },
    id: { type: 'string' },
    target: { type: 'string' },
  },
}

const RemoveParamsSchema = {
  type: 'object',
  required: ['kind', 'id'],
  properties: { kind: KindSchema, id: { type: 'string', minLength: 1 }, target: { type: 'string' } },
}

const AuthorParamsSchema = {
  type: 'object',
  required: ['slug', 'description', 'body'],
  properties: {
    slug: { type: 'string', minLength: 1 },
    description: { type: 'string', minLength: 1 },
    body: { type: 'string' },
  },
}

const RefineParamsSchema = {
  type: 'object',
  properties: { instructions: { type: 'string' } },
}

const RollbackParamsSchema = {
  type: 'object',
  required: ['refinementId'],
  properties: { refinementId: { type: 'string', minLength: 1 } },
}

// ── refine LLM via a child agent session ──

/**
 * A child session that died with `cancelled`/`aborted` while the run was NOT
 * stopped is the stale-api signature: the request was issued through an api
 * bound to an earlier run whose abort signal is already gone. Such a failure
 * is retried once on a freshly resolved api (the current run's model/runtime).
 */
function isCancelledChildError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /cancel|abort/i.test(msg)
}

/**
 * `getApi` may be a resolver (preferred) or a fixed api. The resolver is called
 * per attempt so a retry can pick up the CURRENT run's api instead of the one
 * captured when the tool was registered.
 */
export function makeChildLlm(getApi) {
  const resolve = typeof getApi === 'function' ? getApi : () => getApi

  const childOnce = async (api, systemPrompt, userMessages) => {
    if (!api || typeof api.createChildSession !== 'function') {
      throw new Error('E_NOT_WIRED: createChildSession unavailable')
    }
    const body = userMessages
      .map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))
      .join('\n')
    const handle = await api.createChildSession({
      agentId: 'harness-refine',
      name: 'Harness refine',
      description: 'one /refine proposal pass',
      prompt: `${systemPrompt}\n\n${body}`,
    })
    let res
    try {
      res = await handle.done
    } finally {
      try {
        handle.dispose?.()
      } catch {
        /* ignore */
      }
    }
    if (!res || res.ok !== true) throw new Error(res?.error || 'refine child session failed')
    // child session handles do not surface a stopReason; truncated output is
    // caught by parseProposal's JSON shape check instead.
    return { text: res.text ?? '' }
  }

  return {
    completeSimple: async (systemPrompt, userMessages) => {
      const first = resolve()
      try {
        return await childOnce(first, systemPrompt, userMessages)
      } catch (err) {
        if (!isCancelledChildError(err)) throw err
        const current = resolve()
        if (!current || current === first) throw err
        console.warn(
          '[evolution] refine child was cancelled on the previously bound run api; retrying once on the current run:',
          err instanceof Error ? err.message : String(err),
        )
        return await childOnce(current, systemPrompt, userMessages)
      }
    },
  }
}

// ── run registry (resident sessions) ──
//
// FIX 9: the loader calls createExtensions once per RUN even when the agent
// session is reused, but the factories it returns are registered only at
// session creation (piSession.ts). A tool that closed over the api it was
// built with would keep using run 1's createChildSession (old signal/model/
// runId) forever. Tools therefore resolve the LATEST api bound for their
// session at call time — mirroring the subagent pack's per-run registry.

const runApis = new Map() // sessionId -> latest bound pack api
let lastApi = null

/** Bind the api of the current run (called from createExtensions every run). */
export function bindRunApi(api) {
  if (!api || typeof api !== 'object') return
  lastApi = api
  if (typeof api.sessionId === 'string' && api.sessionId) runApis.set(api.sessionId, api)
}

/** Latest api for a session (session-less callers fall back to the last bound). */
export function apiForRun(sessionId) {
  if (typeof sessionId === 'string' && sessionId) return runApis.get(sessionId) ?? lastApi
  return lastApi
}

/**
 * Drop the run api of a settled run. pi awaits `agent_settled` handlers before
 * the prompt resolves, so deleting by sessionId at settle time can only remove
 * the api of the run that just ended — the next run calls createExtensions
 * (and bindRunApi) after this, which is what keeps "run 2 wins" on a resident
 * session. Without this prune a long-lived process retains one api (and its
 * run-scoped emitEvent closure) per session forever.
 */
export function pruneRunApi(api) {
  if (!api || typeof api !== 'object') return
  const sessionId = typeof api.sessionId === 'string' && api.sessionId ? api.sessionId : null
  if (!sessionId) return
  runApis.delete(sessionId)
  if (lastApi === api || (lastApi && lastApi.sessionId === sessionId)) lastApi = null
}

// ── context ──

export function makePackCtx(api) {
  const dataDir = api.dataDir
  const deps = makeDeps(dataDir, api.dataRoot)
  const memory = makeMemoryOpsClient((name, args) => api.hostCall(name, args), (msg) => api.log?.(msg))
  return { api, dataDir, deps, memory }
}

// ── tool execution (host-parity dispatch) ──

export async function executeHarnessTool(name, args, ctx) {
  const withMemory = async () => ({ ...ctx.deps, memoryOps: (await ctx.memory()) || undefined })
  switch (name) {
    case 'harness_list': {
      const { kind } = args
      const result = await listHarnessOps(await withMemory(), kind)
      return JSON.stringify(result)
    }
    case 'harness_get': {
      const { kind, id } = args
      const entry = await getHarnessOp(await withMemory(), kind, id)
      return entry ? JSON.stringify(entry) : 'not found'
    }
    case 'harness_upsert': {
      const entry = await upsertHarnessOp(await withMemory(), args)
      return JSON.stringify(entry)
    }
    case 'harness_remove': {
      const { kind, id, target } = args
      await removeHarnessOp(await withMemory(), kind, id, target)
      return `removed ${kind}:${id}`
    }
    case 'skill_author': {
      const { slug, description, body } = args
      const entry = await authorSkillOp(ctx.deps, { slug, description, body })
      return JSON.stringify(entry)
    }
    case 'harness_refine': {
      const getApi = typeof ctx.resolveApi === 'function' ? ctx.resolveApi : () => ctx.api
      const deps = { ...makeChildLlm(getApi), memoryOps: (await ctx.memory()) || undefined }
      const res = await refineHarnessOnce(deps, ctx.dataDir, {
        instructions: args.instructions,
        trigger: 'harness.refine',
      })
      if (!res.ok) throw new Error(`${res.code}: ${res.message ?? ''}`)
      return JSON.stringify(res)
    }
    case 'harness_rollback': {
      const res = await rollbackRefinement(ctx.dataDir, args.refinementId, (await ctx.memory()) || undefined)
      if (!res.ok) throw new Error(`${res.code}: ${res.message ?? ''}`)
      return JSON.stringify(res)
    }
    default:
      return `Error: unknown tool: ${name}`
  }
}

function toolResult(text) {
  return { content: [{ type: 'text', text }], details: {} }
}

/**
 * The 7 tool definitions. Exported so the selfcheck can drive them without a
 * real pi runtime.
 */
export function createHarnessToolDefs(api) {
  const sessionId = typeof api?.sessionId === 'string' && api.sessionId ? api.sessionId : null
  // One ctx per api instance (keeps the memoryOps probe cached per run) but the
  // live api is resolved at CALL time: on a resident session this closure holds
  // run 1's api, while the registry holds the current run's.
  const ctxs = new WeakMap()
  const ctxFor = (live) => {
    let ctx = ctxs.get(live)
    if (!ctx) {
      ctx = makePackCtx(live)
      ctxs.set(live, ctx)
    }
    return ctx
  }
  const run = async (name, params) => {
    // Resolve the CURRENT run's api at call time (resident sessions rebind per
    // run); `resolveApi` is handed to the LLM path so a cancelled child can be
    // retried on the live run api/model rather than the registration-time one.
    const resolveLive = () => (sessionId && runApis.get(sessionId)) || api
    const live = resolveLive()
    return toolResult(await executeHarnessTool(name, params, { ...ctxFor(live), resolveApi: resolveLive }))
  }
  return [
    {
      name: 'harness_list',
      label: 'Harness List',
      description:
        'List harness entries (prompts, skills, subagents) and recent self-improvement refinements. Optional kind filter.',
      parameters: ListParamsSchema,
      execute: (_id, params) => run('harness_list', params),
    },
    {
      name: 'harness_get',
      label: 'Harness Get',
      description: 'Get a single harness entry by kind and id.',
      parameters: GetParamsSchema,
      execute: (_id, params) => run('harness_get', params),
    },
    {
      name: 'harness_upsert',
      label: 'Harness Upsert',
      description:
        'Create or update a harness entry. kind: prompt|skill|subagent|memory. For skill, content must include frontmatter whose name equals the slug (id or slugified title) and a non-empty description.',
      parameters: UpsertParamsSchema,
      execute: (_id, params) => run('harness_upsert', params),
    },
    {
      name: 'harness_remove',
      label: 'Harness Remove',
      description:
        'Remove a harness entry by kind and id. For skill, also deletes the agent/skills/<slug> directory.',
      parameters: RemoveParamsSchema,
      execute: (_id, params) => run('harness_remove', params),
    },
    {
      name: 'skill_author',
      label: 'Skill Author',
      description:
        'Author a custom skill: build frontmatter (name + description) from slug/description and materialize agent/skills/<slug>/SKILL.md. 何时用：复杂多步桌面操作成功且套路可复用后，沉淀成技能；用户要求「创建/制作技能」时。落盘：agent/skills/<slug>/SKILL.md（扁平目录）。规范结构：frontmatter 含 name + description（description 写清何时用、触发词）；body 分节 When to Use / Procedure / Pitfalls / Verification（可含脚本资源）。分界句：技能是说明书 SKILL.md，不是插件包（plugin.json），也不是一次性工具；用户说『做个插件』时用 plugin.author。',
      parameters: AuthorParamsSchema,
      execute: (_id, params) => run('skill_author', params),
    },
    {
      name: 'harness_refine',
      label: 'Harness Refine',
      description:
        'Run one /refine pass over the current trajectory: propose prompt/skill/subagent edits via the model, validate, snapshot, and apply them to the harness state.',
      parameters: RefineParamsSchema,
      execute: (_id, params) => run('harness_refine', params),
    },
    {
      name: 'harness_rollback',
      label: 'Harness Rollback',
      description:
        'Roll back a prior refinement to its pre-apply snapshot, restoring the harness state.',
      parameters: RollbackParamsSchema,
      execute: (_id, params) => run('harness_rollback', params),
    },
  ]
}

// ── prompt contribution ──

/**
 * before_agent_start handler body: append the (UNTRUSTED-labelled) harness
 * prompt notes and evolution subagent block, in the same order the host used.
 * Exported for the selfcheck.
 */
export async function appendHarnessNotes(api, event) {
  const dataDir = api.dataDir
  try {
    const notes = formatPromptNotesForPrompt(await loadHarnessState(dataDir))
    const subs = await formatEvolutionSubagentsForPrompt(dataDir)
    if (!notes && !subs) return undefined
    return { systemPrompt: event.systemPrompt + notes + subs }
  } catch (err) {
    api.log(`before_agent_start harness notes failed: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

// ── factory ──

export function createExtensions(api) {
  bindRunApi(api)
  const sessionId = typeof api?.sessionId === 'string' && api.sessionId ? api.sessionId : null
  return {
    selfImprove: [
      // `agent` = the runtime's extension api handed to this hook factory.
      (agent) => {
        for (const tool of createHarnessToolDefs(api)) agent.registerTool(tool)
        agent.on('before_agent_start', (event) =>
          appendHarnessNotes((sessionId && runApis.get(sessionId)) || api, event),
        )
        // Run settle (normal, error or abort): prune the session's run api so
        // the registry does not grow with the number of sessions.
        agent.on('agent_settled', () => {
          try {
            pruneRunApi(api)
          } catch {
            /* never throw into pi */
          }
        })
      },
    ],
  }
}
