// extension.js — PORT B: ONE extension for the whole pack.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker). The backend
// is a DIFFERENT module instance in a DIFFERENT process, so nothing here shares
// mutable state with it: everything is read from disk (session map, agents,
// bindings) or through api.hostCall.
//
// Routing (frozen):
//   api.sessionId → sessionmap-core context { agentId, channel, botId, peerKey, … }
//                 → agent record (agents.json)
//                 → channel module (channels/registry.js auto-discovery)
//                 → that channel's runtime hooks
// A session without a context record, an agent that no longer exists, or a
// channel whose module is gone emits NOTHING (fail-closed). The channel hooks
// additionally check "channel on + bot enabled + token" before any send.
//
// System prompt assembly for a channel session (appended to the product base so
// the prompt package, other plugin appendices and memory notes all survive):
//   base + agent persona + 过程消息 rules + own-skill-dir hint
//   + onboarding appendix (ONLY while that agent's onboarding is pending)
//   + the channel's own appendix
// The channel's promptAppendix goes LAST because it is the operational constraint
// set that must stay effective (this is how the standalone packs behaved).
//
// Every hook is wrapped in try/catch — a channel failure must never break a run.

import { dirname, join } from 'node:path'

import { getAgent } from './agents.js'
import { buildMemoryDigest, applyMemoryOps, learnExtractPrompt, memoryPolicyAppendix, parseMemoryOps, readAgentMemory } from './memory.js'
import { ONBOARDING_STEPS, guidanceText, pendingFor, stepQuestion, stepResolutionLines } from './onboarding.js'
import { createChannelDeps, discoverChannels } from './channels/registry.js'
import { readSessionContext } from './sessionmap-core.js'

/**
 * Injected ONLY while the answering agent's onboarding is pending (v7/v9): the
 * appendix carries the record's current step (1 name,
 * 2 identity, 3 reuse) in the user's language. Steps 1/3 carry their numbered
 * options + the digit→value mapping the model must resolve through (it records
 * the RESOLVED value, never the digit). Step 2 carries no list at all: the
 * model invents 3-4 options for this agent, resolves the answer against them
 * and POLISHES it into a short identity before storing it. The copy never tells
 * the user how many questions are left. No channel sends anything: the model
 * asks the one question in its reply, reads the answer next turn, lands it with
 * the agent-update tool and the appendix moves on to the next step.
 */
export function onboardingAppendix(skillDir, question, resolution, next) {
  const dir = typeof skillDir === 'string' && skillDir ? skillDir : ''
  const ask = typeof question === 'string' && question.trim() ? question.trim() : stepQuestion('zh', 'name')
  const map = (Array.isArray(resolution) ? resolution : []).filter(Boolean)
  // v13: the SAME reply asks the next question once the current one is answered
  // (the user should never have to send 然后呢). The next step's text + mapping
  // ride along; the last step carries none.
  const n = next && typeof next === 'object' ? next : null
  const nextAsk = n && typeof n.question === 'string' && n.question.trim() ? n.question.trim() : ''
  const nextMap = n && Array.isArray(n.resolution) ? n.resolution.filter(Boolean) : []
  return [
    nextAsk
      ? '这是新智能体的第一次对话（养龙虾 / Agents 引导）。这一轮最多问一个问题：先按【当前问题】的文本问它；只有用户回答了它，才接着问【下一题】。'
      : '这是新智能体的第一次对话（养龙虾 / Agents 引导）。这一轮只问【当前问题】这一个问题，问完就等对方回答。',
    '【当前问题】',
    ask,
    ...(nextAsk
      ? ['【下一题】', nextAsk, '【下一题的选项与映射】', ...(nextMap.length ? nextMap : ['（这一题的选项由你自己现场编，见下面的说明。）'])]
      : []),
    '用户这一轮的内容就是答案：用 plugin_agent-bot_agent-update 把解析后的结果写进去（只传这一项）。',
    nextAsk
      ? '写完之后，在同一条回复里直接问【下一题】——不要等用户再发消息催，也不要提「还剩几题」。'
      : '这是最后一题：写完之后简短确认一句就结束，不要再问任何问题。',
    nextAsk
      ? '如果这一轮用户没有回答当前问题（答非所问、只是在催你、或者回了个问号），不要写、也不要问【下一题】，把【当前问题】再问一遍。'
      : '如果这一轮用户没有回答当前问题（答非所问、只是在催你、或者回了个问号），不要写，把【当前问题】再问一遍。',
    '用户可以直接回序号，也可以回选项原文，或者自己说一句。回序号时按下面的说明写入解析后的值，永远不要把序号本身写进去：',
    ...map,
    nextAsk
      ? '选项里让你等用户下一轮的那一个（「自己起一个 / 自己描述」这类）这一轮不要调用 agent-update，也不要问【下一题】：等用户下一条消息把内容发来，再把那段文字写进去，然后接着问下一题。'
      : '选项里让你等用户下一轮的那一个（「自己起一个 / 自己描述」这类）这一轮不要调用 agent-update：等用户下一条消息把内容发来，再把那段文字写进去。',
    '序号不在说明里、或者看不出用户选的是哪一项时，把同一题和同样的选项再问一遍，不要猜。',
    '用户不回答也没关系，不要追问；没回答的项保持默认（名字默认、身份空、复用全局技能）。身份可以留空，留空也算答过。',
    dir
      ? `这个智能体自己的技能目录是 ${dir}（就是上面那行绝对路径）。用户想让智能体学一个新技能时，用 write 工具把 SKILL.md 写到这个目录里，一个技能一个子目录；不要写发条的全局技能目录。`
      : '智能体自己的技能目录在它自己的 data 目录下；用户要新技能时用 write 写 SKILL.md（不要写发条的全局技能目录）。',
    '不要向用户索要令牌或密码——渠道凭证由用户在「养龙虾」页面里配置。',
  ].join('\n')
}

/** One line telling a channel run where the agent's own skills live. */
export function skillDirHint(api, agentId) {
  const base = typeof api?.dataDir === 'string' ? api.dataDir : ''
  if (!base || !agentId) return ''
  return `Skill directory (write new skills here): ${join(base, 'agents', String(agentId), 'skills')}`
}

/** 过程消息 level → a short operational hint for the model. */
export const PROGRESS_RULES = {
  off: '过程消息档位：只发最终回复。不要在回答里写「我先看看」这类过程叙述。',
  chat: '过程消息档位：只发进度。不要写过程叙述，只给最终结果。',
  verbose: '过程消息档位：详细（每步）。可以有一两句简短的过程说明，每条都要短。',
}

export function progressRules(level) {
  return PROGRESS_RULES[level === 'off' || level === 'chat' ? level : 'verbose']
}

// ── per-agent memory (this agent only) ─────────────────────────────
//
// The store is `data/agents/<agentId>/memory.json` (memory.js) and the tools
// that write it live in backend.js (agent-seat). This file owns the other two
// halves of the feature:
//   1. the policy + the stored entries injected into the system prompt of a
//      channel session (never of a desktop session — the appendix is assembled
//      only for a resolved channel session, like every other hook here), and
//   2. ONE auto-learn pass at run end, through the host LLM port.
// Both are keyed by the AGENT and never by the session: two peers chatting with
// the same agent share its memory on purpose, and another agent reads another
// file. Nothing here is ever keyed by sessionId, so switching chats (or `/new`)
// keeps the agent's memory.

/** Policy + the agent's stored entries; the policy alone when the store is unreadable. */
export function memoryAppendix(api, agentId) {
  const base = memoryPolicyAppendix()
  try {
    const { entries } = readAgentMemory(api?.dataDir, agentId)
    return `${base}\n\n${buildMemoryDigest(entries)}`
  } catch {
    return base
  }
}

/** Below this many chars a settled run is not worth a learn pass (cost gate). */
export const LEARN_MIN_CHARS = 300

/** The assistant text of one message_end event (thinking/tool blocks skipped). */
export function assistantMessageText(msg) {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
}

/**
 * ONE learn pass for one settled run: ask the host's one-shot LLM port to turn
 * the conversation into memory ops and apply them to this agent's store.
 * Every failure path is soft (a skipped pass, never a broken run): the caller
 * serialises these calls, so a busy rejection should not happen at all.
 */
export async function runLearnPass({ api, log, agentId, roomKey, transcript }) {
  const body = String(transcript || '').trim()
  if (!agentId || body.length < LEARN_MIN_CHARS) return { ok: false, reason: 'too-short' }
  let existing = []
  try {
    existing = readAgentMemory(api.dataDir, agentId).entries
  } catch {
    existing = []
  }
  let res = null
  try {
    res = await api.hostCall('completeOnce', { system: '', user: learnExtractPrompt({ transcript: body, existing }) })
  } catch (e) {
    log?.(`memory learn skipped: ${e instanceof Error ? e.message : String(e)}`)
    return { ok: false, reason: 'llm-failed' }
  }
  if (!res || res.ok !== true || typeof res.text !== 'string') {
    log?.(`memory learn skipped: ${res?.message ?? 'no text returned'}`)
    return { ok: false, reason: 'llm-empty' }
  }
  const ops = parseMemoryOps(res.text)
  if (ops.length === 0) return { ok: true, applied: 0, skipped: 0 }
  const out = applyMemoryOps(api.dataDir, agentId, ops, { room: roomKey })
  log?.(`memory learn: ${out.applied} applied / ${out.skipped} skipped`)
  return { ok: true, ...out }
}

/**
 * @param api  the extension api (slug/dataRoot/dataDir/sessionId/cwd/hostCall/require/log).
 * @param overrides  test seam only: { packDir?, deps?, channels? }
 */
export function createExtensions(api, overrides) {
  const packDir = overrides?.packDir || dirname(String(api.dataDir))
  const log = (message) => api.log?.(`[agent-bot] ${message}`)

  const deps =
    overrides?.deps ||
    createChannelDeps({
      dataRoot: api.dataRoot,
      packDir,
      hostCall: (name, args) => api.hostCall(name, args),
      hostRequire: (id) => api.require(id),
      log: (line) => log(line),
      warn: (line) => log(`warn: ${line}`),
    })

  let channelsPromise = null
  const channels = () => {
    if (!channelsPromise) {
      channelsPromise = overrides?.channels
        ? Promise.resolve(overrides.channels)
        : discoverChannels(packDir, { log }).catch((e) => {
            log(`channel discovery failed: ${e instanceof Error ? e.message : String(e)}`)
            return new Map()
          })
    }
    return channelsPromise
  }

  // hooks-only runtimes per channel; createRuntime never starts a listener
  const runtimes = new Map()

  // Per-run memory bookkeeping (closure state; one extension instance per
  // session): seeded at before_agent_start, appended at message_end, consumed by
  // the single learn pass at agent_settled. `null` = "this run is not a channel
  // run" (nothing to remember, nothing to write).
  let memoryRun = null
  // One learn pass at a time for the whole pack: the host caps in-flight LLM
  // calls per pack, and serialising also keeps two runs of the SAME agent from
  // writing its store in the same instant.
  let learnChain = Promise.resolve()
  const learnQueue = (fn) => {
    const next = learnChain.then(fn)
    learnChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** Resolves the owning channel runtime + the records for the current session. */
  async function resolveRuntime() {
    const sid = api.sessionId
    if (!sid) return null
    const session = readSessionContext(api.dataDir, sid)
    if (!session) return null
    const agent = getAgent(api.dataDir, session.agentId)
    if (!agent) return null
    const mods = await channels()
    const mod = mods.get(session.channel)
    if (!mod) return null
    let runtime = runtimes.get(session.channel)
    if (!runtime) {
      try {
        runtime = mod.createRuntime(deps)
      } catch (e) {
        log(`channel '${session.channel}' runtime failed: ${e instanceof Error ? e.message : String(e)}`)
        return null
      }
      runtimes.set(session.channel, runtime)
    }
    return { session, agent, mod, runtime }
  }

  /** Calls one channel hook with the resolved context; never throws. */
  async function route(hookName, event) {
    try {
      const resolved = await resolveRuntime()
      if (!resolved) return undefined
      const hook = resolved.runtime?.hooks?.[hookName]
      if (typeof hook !== 'function') return undefined
      return await hook({ api, session: resolved.session, agent: resolved.agent, event, progress: resolved.agent.replyProgress })
    } catch (e) {
      log(`${hookName} hook failed: ${e instanceof Error ? e.message : String(e)}`)
      return undefined
    }
  }

  /**
   * Registers this pack's hooks. `agent` is the runtime's extension api handed to
   * the hook factory below (on/registerTool/…); `api` above stays the pack api.
   */
  function registerHooks(agent) {
    agent.on('before_agent_start', async (event) => {
      try {
        const resolved = await resolveRuntime()
        // Not a channel session of a live agent: nothing to assemble (the v3
        // creation chat is gone — creation happens on the page in v7).
        if (!resolved) return undefined
        const parts = [String(event?.systemPrompt || '')]
        const persona = typeof resolved.agent.persona === 'string' ? resolved.agent.persona.trim() : ''
        if (persona) parts.push(persona)
        parts.push(progressRules(resolved.agent.replyProgress))
        const hint = skillDirHint(api, resolved.agent.id)
        if (hint) parts.push(hint)
        // This agent's own memory: the policy + the entries stored so far. Keyed
        // by the agent (not the session), so every chat with this agent sees the
        // same memory and no other agent — or desktop session — sees it at all.
        parts.push(memoryAppendix(api, resolved.agent.id))
        // Seed this run's learn bookkeeping (consumed at agent_settled below).
        memoryRun = {
          agentId: resolved.agent.id,
          roomKey: resolved.session.roomKey,
          goal: String(event?.prompt || ''),
          text: '',
        }
        // v7: the onboarding appendix exists ONLY while this agent's onboarding
        // is pending, and it carries ONLY the current step's one question (an
        // expired / answered record never sees it).
        const pending = pendingFor(api.dataDir, resolved.agent.id)
        if (pending) {
          const step = pending.step || 'name'
          const ctx = { name: resolved.agent.name, channel: resolved.session.channel }
          // The question language = the locale recorded when the agent was
          // created (the desktop UI language at that moment). Deliberate: the
          // onboarding voice stays consistent with the app the user created it
          // in; the model may still answer in the user's own language.
          const lang = pending.locale
          const question = step === 'name' ? guidanceText(lang, ctx) : stepQuestion(lang, step, ctx)
          // v13: hand the NEXT step over too, so the reply that records the
          // current answer already asks the following question.
          const si = ONBOARDING_STEPS.indexOf(step)
          const nextStep = si >= 0 && si + 1 < ONBOARDING_STEPS.length ? ONBOARDING_STEPS[si + 1] : ''
          parts.push(
            onboardingAppendix(
              join(String(api.dataDir), 'agents', resolved.agent.id, 'skills'),
              question,
              stepResolutionLines(lang, step, ctx),
              nextStep ? { question: stepQuestion(lang, nextStep, ctx), resolution: stepResolutionLines(lang, nextStep, ctx) } : null,
            ),
          )
        }
        const appendix = resolved.mod.promptAppendix
        if (typeof appendix === 'string' && appendix.trim()) parts.push(appendix.trim())
        let systemPrompt = parts.filter(Boolean).join('\n\n')
        const hook = resolved.runtime?.hooks?.beforeAgentStart
        if (typeof hook === 'function') {
          const res = await hook({ api, session: resolved.session, agent: resolved.agent, event, progress: resolved.agent.replyProgress })
          if (res && typeof res.systemPrompt === 'string' && res.systemPrompt.trim()) systemPrompt = res.systemPrompt
        }
        return { systemPrompt }
      } catch (e) {
        log(`before_agent_start hook failed: ${e instanceof Error ? e.message : String(e)}`)
        return undefined
      }
    })

    agent.on('message_end', (event) => route('messageEnd', event))
    // Memory: same event, separate concern from the channel route above. Only
    // runs that a before_agent_start resolved (memoryRun seeded) accumulate.
    agent.on('message_end', (event) => {
      try {
        if (!memoryRun) return
        const text = assistantMessageText(event?.message)
        if (text) memoryRun.text += (memoryRun.text ? '\n' : '') + text
      } catch (e) {
        log(`memory accumulate failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    })
    // Run end → ONE learn pass (fire-and-forget: the run is over, the pack must
    // not hold it open, and a failure is a skipped pass — never a user-visible
    // error). The next run of this session starts fresh bookkeeping.
    agent.on('tool_execution_start', (event) => route('toolStart', event))
    agent.on('tool_execution_end', (event) => route('toolEnd', event))
    agent.on('tool_result', (event) => route('toolResult', event))
    // Channel routing FIRST (this hook is what flushes the reply to the peer),
    // then the memory learn pass: registration order is delivery order.
    agent.on('agent_settled', (event) => route('agentSettled', event))
    agent.on('agent_settled', () => {
      const state = memoryRun
      memoryRun = null
      if (!state) return
      void learnQueue(() =>
        runLearnPass({
          api,
          log,
          agentId: state.agentId,
          roomKey: state.roomKey,
          transcript: `${state.goal}\n${state.text}`,
        }).catch(() => undefined),
      )
    })
    // Title re-assert (#3), LAST so the channel route / learn pass see the
    // settled event first: the agent NAME always wins after every run, even
    // when something renamed the conversation in between. The titler is the
    // deps-object instance (ONE per process); a non-channel session resolves to
    // null and does nothing. Fire-and-forget: the run is already over, so the
    // try/catch keeps a title failure from ever surfacing to the user.
    agent.on('agent_settled', () => {
      void (async () => {
        try {
          const resolved = await resolveRuntime()
          if (!resolved) return
          await deps.titler?.apply?.(resolved.session)
        } catch (e) {
          log(`title re-assert failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      })()
    })
  }

  return {
    agentHooks: [
      (agent) => {
        try {
          registerHooks(agent)
        } catch (e) {
          log(`registerHooks failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      },
    ],
  }
}
