// extension.selfcheck.mjs — PORT B routing + prompt assembly, fail-closed.
//
// The channel module is injected (overrides.channels), so no real transport is
// involved: the point here is sessionId → agent → channel → hook routing and the
// system-prompt order. The telegram channel itself is covered by
// channels/telegram/hooks.selfcheck.mjs.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addAgent, removeAgent } from './agents.js'
import { bind } from './bindings.js'
import { ONBOARDING_TTL_MS, guidanceText, markOnboardingSteps, startOnboarding, stepQuestion, stepResolutionLines } from './onboarding.js'
import { createExtensions, PROGRESS_RULES, memoryAppendix, onboardingAppendix, progressRules, runLearnPass } from './extension.js'
import { addAgentMemory, readAgentMemory } from './memory.js'
import { newSessionId, rememberSessionContext, roomKeyFor } from './sessionmap-core.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-ext-'))
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const dataDir = join(packDir, 'data')
mkdirSync(dataDir, { recursive: true })

const agent = addAgent(dataDir, { name: 'A', persona: '你是小发。', replyProgress: 'chat' })
bind(dataDir, { agentId: agent.id, channel: 'fake', botId: 'b1' })
const skillHint = `Skill directory (write new skills here): ${join(dataDir, 'agents', agent.id, 'skills')}`

const f = 'chat:7'
const roomKey = roomKeyFor(agent.id, 'fake', 'b1', f)
const sessionId = newSessionId(roomKey)
rememberSessionContext(dataDir, { sessionId, roomKey, agentId: agent.id, channel: 'fake', botId: 'b1', peerKey: f, chatId: '7', chatType: 'private' })

// Title re-assert (lane E): the titler resolves the channel module through the
// titler's OWN `discoverChannels(packDir)`, which reads `channels/<id>/index.js`
// FROM DISK (overrides.channels is only a routing seam for createExtensions).
// A real fake module in the pack dir lets the composed label come from a module,
// exactly as a shipped channel does.
mkdirSync(join(packDir, 'channels', 'fake'), { recursive: true })
writeFileSync(
  join(packDir, 'channels', 'fake', 'index.js'),
  "export const id = 'fake'\nexport const label = { zh: '假', en: 'Fake' }\nexport const caps = { multiAccount: true }\nexport function createRuntime() { return {} }\n",
)

const hits = []
function makeChannelModule() {
  return {
    id: 'fake',
    label: { zh: '假', en: 'Fake' },
    caps: { bots: true, pair: false, brands: false },
    promptAppendix: 'APPENDIX',
    createRuntime() {
      return {
        start() {},
        stop() {},
        status: () => ({ enabled: true, bots: [] }),
        service: () => null,
        agentIdForBot: () => agent.id,
        hooks: {
          beforeAgentStart: (ctx) => {
            hits.push(['beforeAgentStart', ctx.session.sessionId])
            return undefined
          },
          messageEnd: (ctx) => hits.push(['messageEnd', ctx.session.sessionId, ctx.event.message.content[0].text]),
          agentSettled: () => hits.push(['agentSettled']),
          toolResult: () => hits.push(['toolResult']),
        },
        tools: {},
      }
    },
  }
}

let channelsMap = new Map([['fake', makeChannelModule()]])

function hooksFor(sid, extra) {
  // pi allows MANY handlers per event for one extension (runner.js: "A single
  // extension may register multiple handlers for the same event") — the channel
  // route and the memory bookkeeping both listen on `message_end`, so the stub
  // keeps a LIST per event exactly like pi and `get(name)` invokes them in
  // registration order (the last defined return value wins, as in pi).
  const handlers = new Map()
  const pi = {
    on: (name, fn) => {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
    },
  }
  const api = {
    slug: 'agent-bot',
    sessionId: sid,
    dataRoot: root,
    dataDir,
    cwd: root,
    hostCall: async () => ({ enabled: true }),
    require: async () => ({}),
    log: () => {},
    ...(extra || {}),
  }
  createExtensions(api, { packDir, channels: channelsMap }).agentHooks[0](pi)
  const hooks = new Map()
  for (const [name, list] of handlers) {
    hooks.set(name, async (event, ctx) => {
      let out
      for (const fn of list) {
        const res = await fn(event, ctx)
        if (res !== undefined) out = res
      }
      return out
    })
  }
  return hooks
}

await check('before_agent_start assembles base + persona + progress + skill dir + memory + appendix', async () => {
  hits.length = 0
  const out = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  const memory = memoryAppendix({ dataDir }, agent.id)
  assert.equal(out.systemPrompt, ['BASE', '你是小发。', PROGRESS_RULES.chat, skillHint, memory, 'APPENDIX'].join('\n\n'))
  // The memory block is the agent's OWN: policy + the stored entries (none yet).
  assert.ok(memory.includes('plugin_agent-bot_agent-memory'), 'the memory tools are named')
  assert.ok(memory.includes('this agent'), 'the block is about this agent only')
  assert.ok(memory.includes('nothing yet'), 'an empty store says so explicitly')
  assert.deepEqual(hits, [['beforeAgentStart', sessionId]])
})

await check('the onboarding appendix carries EXACTLY ONE question and follows the step machine', async () => {
  // No record: the normal session of an agent that never onboarded (or already
  // answered, or expired) must not carry the guidance instructions.
  const baseline = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(!baseline.systemPrompt.includes('agent-update'), 'no appendix without a record')
  const skillDir = join(dataDir, 'agents', agent.id, 'skills')
  startOnboarding(dataDir, { agentId: agent.id, channel: 'fake', locale: 'zh' })
  const ctx = { name: agent.name, channel: 'fake' }
  const q1 = stepQuestion('zh', 'name', ctx)
  const q2 = stepQuestion('zh', 'persona', ctx)
  const q3 = stepQuestion('zh', 'reuse', ctx)
  const pending = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  // Step 1 is special: its question rides with the short greeting.
  const expectedWithPending = [
    'BASE',
    '你是小发。',
    PROGRESS_RULES.chat,
    skillHint,
    memoryAppendix({ dataDir }, agent.id),
    onboardingAppendix(skillDir, guidanceText('zh', ctx), stepResolutionLines('zh', 'name', ctx), {
      question: q2,
      resolution: stepResolutionLines('zh', 'persona', ctx),
    }),
    'APPENDIX',
  ].join('\n\n')
  // The no-leak / contract checks come BEFORE the whole-prompt equality so a
  // broken mapping or a leaked question names its own assertion (not "some
  // string differs").
  assert.ok(pending.systemPrompt.includes(q2), 'v13: the NEXT question rides along so one reply can chain')
  assert.ok(!pending.systemPrompt.includes(q3), 'but never the one after that')
  assert.ok(pending.systemPrompt.includes('【当前问题】') && pending.systemPrompt.includes('【下一题】'), 'both questions are labelled')
  // v8 guided answers: the mapping the model resolves a digit through, and the
  // two no-mapping rules (wait for option 4 / re-ask on anything outside).
  assert.ok(pending.systemPrompt.includes(`1 → name = "${agent.name}"`), 'the digit mapping resolves the default name')
  assert.ok(pending.systemPrompt.includes('2 → name = "阿发"'), 'the digit mapping carries every option')
  assert.ok(!pending.systemPrompt.includes('reuseFatiaoSkills'), 'no other step\'s mapping leaks in')
  assert.ok(pending.systemPrompt.includes('4 → 不要调用 agent-update'), 'the wait option records nothing on the digit turn')
  assert.ok(pending.systemPrompt.includes('自己起一个 / 自己描述'), 'the wait shapes are spelled out generically (no hardcoded 序号 4)')
  assert.ok(pending.systemPrompt.includes('再问一遍') && pending.systemPrompt.includes('不要猜'), 'an out-of-range digit re-asks the same question')
  assert.equal(pending.systemPrompt, expectedWithPending, 'pending → appendix (with the agent\'s own skill dir)')
  assert.ok(pending.systemPrompt.includes('plugin_agent-bot_agent-update'), 'the tool name is in the appendix')
  assert.ok(pending.systemPrompt.includes(q1), 'step 1 asks the name only')
  assert.ok(pending.systemPrompt.includes('这一轮最多问一个问题'), 'one question per REPLY is spelled out')
  assert.ok(
    pending.systemPrompt.includes('在同一条回复里直接问【下一题】') && pending.systemPrompt.includes('不要等用户再发消息催'),
    'v13: the answer turn must already ask the next question (no 然后呢)',
  )
  assert.ok(pending.systemPrompt.includes('把【当前问题】再问一遍'), 'a non-answer re-asks the current question instead of chaining')
  // The advertised directory must be THIS agent's own tree — never the global
  // fatiao skill set (writing there is forbidden for a channel agent).
  assert.ok(pending.systemPrompt.includes(skillDir), 'its own skill dir is advertised')
  assert.ok(!pending.systemPrompt.includes(join(root, 'agent', 'skills')), 'the global skill root is not advertised')
  assert.ok(pending.systemPrompt.includes('不要写发条的全局技能目录'), 'the prohibition is spelled out')
  // The next turn moves on to step 2, then 3, exactly one question each time —
  // and each appendix carries only THAT step's options/mapping.
  markOnboardingSteps(dataDir, agent.id, ['name'])
  const step2 = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(step2.systemPrompt.includes(q2), 'answer → next step question')
  assert.ok(!step2.systemPrompt.includes(q1), 'the answered step is gone')
  assert.ok(step2.systemPrompt.includes(q3), 'v13: step 3 rides along as the next question')
  assert.ok(step2.systemPrompt.includes('2 → reuseFatiaoSkills = false'), 'step 3’s mapping comes with it')
  assert.ok(step2.systemPrompt.includes('现编 3-4 个'), 'step 2 tells the model to invent the options for THIS agent')
  assert.ok(step2.systemPrompt.includes('名字「A」') && step2.systemPrompt.includes('来自「fake」'), 'step 2 knows the agent facts it must build on')
  assert.ok(step2.systemPrompt.includes('你上一轮列给用户的第几个候选'), 'a step-2 digit resolves against the options the model listed')
  assert.ok(step2.systemPrompt.includes('润色') && step2.systemPrompt.includes('一到两句'), 'the model must polish a 1-2 sentence identity before storing')
  assert.ok(step2.systemPrompt.includes('persona=""'), 'an explicitly empty identity still stores the empty string')
  assert.ok(!step2.systemPrompt.includes('1 → persona ='), 'step 2 must not carry a fixed digit table')
  assert.ok(step2.systemPrompt.includes('身份') && !step2.systemPrompt.includes('人设'), 'the appendix says 身份, never 人设')
  assert.ok(!step2.systemPrompt.includes(`1 → name`), 'step 1’s mapping is gone')
  assert.ok(step2.systemPrompt.includes('在同一条回复里直接问【下一题】'), 'step 2 chains into step 3 as well')
  markOnboardingSteps(dataDir, agent.id, ['persona'])
  const step3 = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(step3.systemPrompt.includes(q3) && !step3.systemPrompt.includes(q2), 'step 3 asks the global-skills question')
  assert.ok(!step3.systemPrompt.includes('【下一题】'), 'the last step carries no next question')
  assert.ok(step3.systemPrompt.includes('这是最后一题'), 'and says so, so the model stops asking')
  assert.ok(step3.systemPrompt.includes('2 → reuseFatiaoSkills = false'), 'step 3 maps its own options')
  assert.ok(!step3.systemPrompt.includes('persona ='), 'no earlier mapping leaks into step 3')
  // Answered → gone again.
  markOnboardingSteps(dataDir, agent.id, ['reuse'])
  const done = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(!done.systemPrompt.includes('agent-update'), 'done → no appendix')
  // Expired → gone too.
  startOnboarding(dataDir, { agentId: agent.id, channel: 'fake', locale: 'zh', now: Date.now() - ONBOARDING_TTL_MS - 1 })
  const expired = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(!expired.systemPrompt.includes('agent-update'), 'expired → no appendix')
})

await check('the question language is the locale recorded at creation (desktop UI), not the message', async () => {
  // Deliberate product decision (v12 reverted): the onboarding voice follows the
  // app the agent was created in. The model may still ANSWER in the user's
  // language — only the pack's own question template is fixed.
  const a = addAgent(dataDir, { name: 'LangA' })
  const room = roomKeyFor(a.id, 'fake', 'b1', 'u-lang')
  const sid = newSessionId(room)
  rememberSessionContext(dataDir, { sessionId: sid, roomKey: room, agentId: a.id, channel: 'fake', botId: 'b1', peerKey: 'u-lang', chatId: '9' })
  startOnboarding(dataDir, { agentId: a.id, channel: 'fake', locale: 'zh' })
  const ctxA = { name: a.name, channel: 'fake' }
  const enMsg = await hooksFor(sid).get('before_agent_start')({ systemPrompt: 'BASE', prompt: 'hi, what can you do?' })
  assert.ok(enMsg.systemPrompt.includes(stepQuestion('zh', 'name', ctxA)), 'a zh record asks in Chinese even for an English message')
  assert.ok(!enMsg.systemPrompt.includes(stepQuestion('en', 'name', ctxA)), 'the pack never switches template on its own')
  markOnboardingSteps(dataDir, a.id, ['name', 'persona', 'reuse'])
})

await check('an en record asks in English even for a Chinese message; no event field may switch it', async () => {
  const b = addAgent(dataDir, { name: 'LangB' })
  const room = roomKeyFor(b.id, 'fake', 'b1', 'u-lang-en')
  const sid = newSessionId(room)
  rememberSessionContext(dataDir, { sessionId: sid, roomKey: room, agentId: b.id, channel: 'fake', botId: 'b1', peerKey: 'u-lang-en', chatId: '10' })
  startOnboarding(dataDir, { agentId: b.id, channel: 'fake', locale: 'en' })
  const ctxB = { name: b.name, channel: 'fake' }
  const zhMsg = await hooksFor(sid).get('before_agent_start')({ systemPrompt: 'BASE', prompt: '你好，你能做什么？' })
  assert.ok(zhMsg.systemPrompt.includes(stepQuestion('en', 'name', ctxB)), 'an en record asks in English even for a Chinese message')
  assert.ok(!zhMsg.systemPrompt.includes(stepQuestion('zh', 'name', ctxB)), 'the zh template must not appear for an en record')
  // Same record, any message language (and any stray locale field) → same template.
  for (const noise of [{ prompt: 'hello' }, { prompt: '你好', locale: 'zh' }, { prompt: '', locale: 'en' }]) {
    const out = await hooksFor(sid).get('before_agent_start')({ systemPrompt: 'BASE', ...noise })
    assert.ok(out.systemPrompt.includes(stepQuestion('en', 'name', ctxB)), `event ${JSON.stringify(noise)} switched the template`)
  }
  // The template language may only ever come from the stored record.
  const src = readFileSync(new URL('./extension.js', import.meta.url), 'utf8')
  assert.ok(src.includes('const lang = pending.locale'), 'the appendix must read the language from the pending record')
  markOnboardingSteps(dataDir, b.id, ['name', 'persona', 'reuse'])
})

await check('a pending record of ANOTHER agent never leaks into this session', async () => {
  // Independent of whether the previous check ran to completion: close THIS
  // agent's record first so only `other` is pending.
  markOnboardingSteps(dataDir, agent.id, ['name', 'persona', 'reuse'])
  const other = addAgent(dataDir, { name: 'B', persona: 'p' })
  startOnboarding(dataDir, { agentId: other.id, channel: 'fake', locale: 'zh' })
  try {
    const out = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
    assert.ok(!out.systemPrompt.includes('agent-update'), 'the appendix is per-agent, not global')
  } finally {
    markOnboardingSteps(dataDir, other.id, ['name', 'persona', 'reuse'])
  }
})

await check('progressRules maps unknown levels to verbose', () => {
  assert.equal(progressRules('nope'), PROGRESS_RULES.verbose)
  assert.equal(progressRules('off'), PROGRESS_RULES.off)
})

await check('message_end / tool_result / agent_settled route to the channel', async () => {
  hits.length = 0
  const hooks = hooksFor(sessionId)
  await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
  await hooks.get('tool_result')({ toolName: 'x' })
  await hooks.get('agent_settled')({})
  assert.deepEqual(hits, [
    ['messageEnd', sessionId, 'hi'],
    ['toolResult'],
    ['agentSettled'],
  ])
})

await check('worker seat (sandbox PORT B): hooks still resolve and the reply is spooled', async () => {
  // The v9 seat guard lives in backend.js ONLY — the sandbox load of the same
  // pack must keep routing channel hooks, or the final reply never reaches the
  // channel outbox and the user gets no answer at all.
  hits.length = 0
  const hooks = hooksFor(sessionId, { seat: 'worker' })
  await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: 'spooled in worker' }] } })
  await hooks.get('agent_settled')({})
  assert.deepEqual(hits, [['messageEnd', sessionId, 'spooled in worker'], ['agentSettled']], 'the worker seat must keep routing channel hooks')
})

await check('an unknown session routes nothing', async () => {
  hits.length = 0
  const hooks = hooksFor('plugin_sess_bot_unknown0000000')
  assert.equal(await hooks.get('before_agent_start')({ systemPrompt: 'BASE' }), undefined)
  await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } })
  await hooks.get('agent_settled')({})
  assert.deepEqual(hits, [])
})

await check('a deleted agent routes nothing (fail-closed)', async () => {
  hits.length = 0
  const temp = addAgent(dataDir, { name: 'gone', persona: 'p' })
  const rk = roomKeyFor(temp.id, 'fake', 'b1', f)
  const sid = newSessionId(rk)
  rememberSessionContext(dataDir, { sessionId: sid, roomKey: rk, agentId: temp.id, channel: 'fake', botId: 'b1', peerKey: f, chatId: '7', chatType: 'private' })
  removeAgent(dataDir, temp.id)
  const hooks = hooksFor(sid)
  assert.equal(await hooks.get('before_agent_start')({ systemPrompt: 'BASE' }), undefined)
  await hooks.get('agent_settled')({})
  assert.deepEqual(hits, [])
})

await check('a channel that is not installed routes nothing', async () => {
  hits.length = 0
  const saved = channelsMap
  channelsMap = new Map()
  try {
    const rk = roomKeyFor(agent.id, 'ghost', 'b1', f)
    const sid = newSessionId(rk)
    rememberSessionContext(dataDir, { sessionId: sid, roomKey: rk, agentId: agent.id, channel: 'ghost', botId: 'b1', peerKey: f, chatId: '7', chatType: 'private' })
    assert.equal(await hooksFor(sid).get('before_agent_start')({ systemPrompt: 'BASE' }), undefined)
  } finally {
    channelsMap = saved
  }
})

await check('a channel hook that throws never breaks the run', async () => {
  hits.length = 0
  const saved = channelsMap
  const mod = makeChannelModule()
  mod.createRuntime = () => ({
    hooks: {
      messageEnd: () => {
        throw new Error('boom')
      },
    },
  })
  channelsMap = new Map([['fake', mod]])
  try {
    const hooks = hooksFor(sessionId)
    await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } })
    assert.ok(true, 'the throw was swallowed')
  } finally {
    channelsMap = saved
  }
})

await check('a channel hook may override the assembled prompt', async () => {
  const saved = channelsMap
  const mod = makeChannelModule()
  mod.createRuntime = () => ({ hooks: { beforeAgentStart: () => ({ systemPrompt: 'CUSTOM' }) } })
  channelsMap = new Map([['fake', mod]])
  try {
    const out = await hooksFor(sessionId).get('before_agent_start')({ systemPrompt: 'BASE' })
    assert.equal(out.systemPrompt, 'CUSTOM')
  } finally {
    channelsMap = saved
  }
})

await check('the memory block carries THIS agent\u2019s entries and never another agent\u2019s', async () => {
  addAgentMemory(dataDir, agent.id, { target: 'user', content: '对方叫小发，喜欢直接给结论。', category: 'preference' })
  const other = addAgent(dataDir, { name: 'B' })
  addAgentMemory(dataDir, other.id, { target: 'memory', content: 'B 的秘密：只在别处出现。' })
  const mine = memoryAppendix({ dataDir }, agent.id)
  const theirs = memoryAppendix({ dataDir }, other.id)
  assert.ok(mine.includes('对方叫小发'), 'own entries are injected')
  assert.ok(mine.includes('[preference]'), 'the category rides along')
  assert.ok(!mine.includes('B 的秘密'), 'another agent\u2019s memory never leaks in')
  assert.ok(theirs.includes('B 的秘密'), 'and each agent sees its own')
  assert.ok(!theirs.includes('对方叫小发'), 'the isolation is symmetric')
  removeAgent(dataDir, other.id)
})

await check('a settled run learns through the host LLM port (auto-learn writes this agent only)', async () => {
  const long = '我们聊了很久：用户说以后所有表格都要先给他 CSV，不要 xlsx。'.repeat(20)
  let calls = 0
  const hooks = hooksFor(sessionId, {
    hostCall: async (name) => {
      if (name !== 'completeOnce') return { enabled: true }
      calls++
      return { ok: true, text: '```json\n[{"action":"add","target":"user","content":"对方要表格时先给 CSV，不要 xlsx。"}]\n```' }
    },
  })
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE', prompt: '记录一下' })
  await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: long }] } })
  await hooks.get('agent_settled')({})
  // The learn pass is fire-and-forget (the run is over): give the queue a turn.
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(calls, 1, 'exactly one learn pass per settled run')
  const stored = readAgentMemory(dataDir, agent.id).entries.map((e) => e.content)
  assert.ok(stored.some((c) => c.includes('先给 CSV')), 'the parsed op landed in the store')
})

await check('a short run never spends an LLM call on learning', async () => {
  let calls = 0
  const hooks = hooksFor(sessionId, {
    hostCall: async (name) => {
      if (name === 'completeOnce') calls++
      return { ok: true, text: '[]' }
    },
  })
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE', prompt: '在吗' })
  await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: '在' }] } })
  await hooks.get('agent_settled')({})
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(calls, 0, 'below the length gate nothing is sent')
})

await check('a failed / empty learn pass is soft and never breaks the run', async () => {
  const before = readAgentMemory(dataDir, agent.id).entries.length
  const boom = hooksFor(sessionId, {
    hostCall: async (name) => {
      if (name === 'completeOnce') throw new Error('host LLM port busy')
      return { enabled: true }
    },
  })
  await boom.get('before_agent_start')({ systemPrompt: 'BASE', prompt: 'x'.repeat(400) })
  await boom.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(400) }] } })
  await boom.get('agent_settled')({}) // must not reject
  const empty = hooksFor(sessionId, { hostCall: async (name) => (name === 'completeOnce' ? { ok: false, message: 'busy' } : {}) })
  await empty.get('before_agent_start')({ systemPrompt: 'BASE', prompt: 'x'.repeat(400) })
  await empty.get('agent_settled')({})
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(readAgentMemory(dataDir, agent.id).entries.length, before, 'nothing was written on a failed pass')
})

await check('runLearnPass: agent-less and too-short inputs write nothing', async () => {
  const api = { dataDir, hostCall: async () => ({ ok: true, text: '[{"action":"add","target":"user","content":"nope"}]' }) }
  const noAgent = await runLearnPass({ api, agentId: '', transcript: 'z'.repeat(500) })
  assert.equal(noAgent.ok, false)
  const short = await runLearnPass({ api, agentId: agent.id, transcript: 'too short' })
  assert.equal(short.reason, 'too-short')
  assert.ok(!readAgentMemory(dataDir, agent.id).entries.some((e) => e.content === 'nope'))
})

await check('a settled channel run re-asserts the session title (exactly ONE setSessionTitle)', async () => {
  const calls = []
  const hooks = hooksFor(sessionId, {
    hostCall: async (name, args) => {
      calls.push([name, args])
      if (name === 'setSessionTitle') return { ok: true, value: { changed: true, title: args.title } }
      // The learn pass rides the same settled event; keep it soft + irrelevant here.
      return { ok: true, text: '[]' }
    },
  })
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE', prompt: 'hi' })
  await hooks.get('agent_settled')({})
  // The title write is fire-and-forget (the run is over): let it flush.
  await new Promise((resolve) => setTimeout(resolve, 30))
  const titles = calls.filter((c) => c[0] === 'setSessionTitle')
  assert.equal(titles.length, 1, 'exactly one title re-assert per settled run')
  // <agent name> · <channel module label> — the agent locale is zh (the default).
  assert.deepEqual(titles[0][1], { sessionId, title: `${agent.name} · 假` })
})

await check('a settled run of a session with no context record titles nothing', async () => {
  const calls = []
  const hooks = hooksFor('plugin_sess_bot_titleunknown001', {
    hostCall: async (name, args) => {
      calls.push([name, args])
      return { ok: true, value: { changed: true, title: args?.title } }
    },
  })
  await hooks.get('agent_settled')({})
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(calls.filter((c) => c[0] === 'setSessionTitle'), [], 'no context record → no title call')
})

rmSync(root, { recursive: true, force: true })
console.log(`\nextension.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
