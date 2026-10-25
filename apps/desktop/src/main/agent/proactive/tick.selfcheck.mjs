#!/usr/bin/env node
/**
 * proactive/tick.selfcheck.mjs — #165 **主门**：一次 proactive 节拍的完整副作用面。
 *
 * run（仓库根）：node apps/desktop/src/main/agent/proactive/tick.selfcheck.mjs
 *
 * 为什么这是主门：产品决定是「值得就发 1 条（主 chat + 系统通知），不值得就
 * **一个字节都不发**」。发不发唯独由 `proactive_decide` 工具调用决定（用户定稿：
 * 文本约定已删除）。plan §3 的门要求写死了三件事，这一条门全打：
 *
 *   ① 模型**不调工具**（或调了 `send:false`）⇒ **零 ui-event、零 IPC、零通知**
 *      （三个 spy 计数器全是 0），且 lastJudgeAt 推进、sentCount 不动；
 *   ② 模型调工具且 `send:true` ⇒ **恰好 1 条**（三个计数器全是 1）；
 *   ③ **负向对照**：把 `canSend` 短路成 `true` ⇒ 60 分钟间隔内的第二次 tick 必须
 *      真的发出去 ⇒ 本门变红。这个变异是**真的做过**的（报告 §3 有 revert 命令 +
 *      原始红输出 + 恢复后的 sha256），不是嘴上说说。
 *
 * QA-1026 §5（用户：删掉「每天最多一条」，保留 60 分钟间隔）之后本门新增：
 *   ④ **同一天的第二条**在间隔之外必须真的走到投递（三个 spy 各 +1，state 的
 *      sentCount 涨到 2）—— 旧断言 `after the daily quota is spent ... throttled`
 *      钉的是已删除的每日上限，按 §0 规则 3 迁移成反方向，并保留「间隔闸仍挡人」。
 *
 * 另外钉住 plan §3.6 的每一条：
 *   · 开关关着 ⇒ 不投递、**不调模型**、不写 state；
 *   · 节流闸先于模型（60 分钟内第二次 tick 不调模型）；
 *   · 不发（没调工具 / send:false）**也**推进 `lastJudgeAt`（否则 15s 一跳会每跳问模型）；
 *   · 模型抛错 / 没有模型 / digest 失败 / 通知不可用 / state 写失败 —— 全部不抛；
 *   · `MIN_JUDGE_GAP_MS` 是 60 分钟；
 *   · 投递的 payload 是 §1 的形状（sessionId='main'、uuid id、reason 在五类里）。
 *
 * Mutation：本文件没有夹具层开关（每日上限已不在 tick 里，无法从夹具短路）。
 *   报告 §3 的证明是**改源码**版本：在 tick.ts 的 canSend 之后插回
 *   `if (sentCountToday(state, now) >= 1) return {status:'throttled',...}` ⇒ ④ 组
 *   的 5 条断言 + I 组的源码契约一起变红（原始输出 + 还原后的 sha256 见报告）。
 */
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const tickMod = await import('./tick.ts')
const { proactiveTick, createProactiveTick, MIN_JUDGE_GAP_MS, collectLocalDigestInputs } = tickMod
const { emptyState } = await import('./state.ts')
const { PROACTIVE_REASONS } = await import('./judgePrompt.ts')
const { JUDGE_GUARDRAIL_MAX_MODEL_CALLS } = await import('./judge.ts')

const MINUTE = 60_000
const HOUR = 3_600_000
const NOW0 = new Date(2026, 4, 20, 14, 30, 0).getTime()

/**
 * 一个完整的 spy 装配：投递三件套各记一次数，state 走内存（不碰磁盘），
 * 模型走可注入的假函数。`advance(ms)` 让同一套 state 跑第二次 tick ——
 * 「同一天第二条被放行 / 间隔闸仍然挡人」（QA-1026 §5）这两组断言就靠它。
 */
function makeHarness(opts = {}) {
  const spies = {
    uiEvents: [],
    ipcSends: [],
    notifications: [],
    modelCalls: 0,
    stateWrites: [],
    warns: [],
    converseArgs: [],
    searches: [],
    extracts: [],
  }
  let clock = opts.now ?? NOW0
  let state = opts.state ?? emptyState()
  // 默认：模型什么都没调（= 不发）。这是最常见的结局，也是 fail-closed 的默认。
  const judgeReply = opts.judgeReply ?? { text: '', toolCalls: [] }
  const completeThrows = opts.completeThrows ?? false
  // QA-1026 §5：设置投影里已经没有 proactiveDailyMax 了（每日上限已删除）。
  const settings = opts.settings ?? { proactiveEnabled: true }
  const noModel = opts.noModel ?? false
  const collectThrows = opts.collectThrows ?? false
  const notifyThrows = opts.notifyThrows ?? false
  const stateWriteThrows = opts.stateWriteThrows ?? false
  // #165 联网查证：`webTools` 未传 = 搜索端口未注入（纯本地判断）；
  // `webToolsThrows` = 取端口那一步炸了（必须降级，不能打挂 tick）。
  const webTools = opts.webTools
  const webToolsThrows = opts.webToolsThrows ?? false

  const deps = {
    getSettings: () => settings,
    getDataRoot: () => '/tmp/fatiao-proactive-tick-fixture',
    getConverse: async () => {
      if (noModel) return null
      return async ({ messages, tools }) => {
        spies.modelCalls += 1
        spies.converseArgs.push({ messages, tools: (tools ?? []).map((t) => t.name) })
        if (completeThrows) throw new Error('provider blew up')
        // `judgeReply` 可以是单条回复，也可以是按轮次脚本化的数组。
        const step = Array.isArray(judgeReply) ? judgeReply[Math.min(spies.modelCalls - 1, judgeReply.length - 1)] : judgeReply
        if (typeof step === 'function') return await step(spies.modelCalls)
        return step
      }
    },
    getWebTools: () => {
      if (webToolsThrows) throw new Error('ddgs plugin not ready')
      return webTools ?? null
    },
    collectDigestInputs: () => {
      if (collectThrows) throw new Error('session index unreadable')
      return {
        sessions: [{ id: 'sess-1', title: 'Write the launch email', at: clock - HOUR }],
        artifacts: [{ id: 'art-1', title: 'Launch deck', at: clock - 30 * MINUTE, format: 'deck', status: 'final' }],
        runs: [{ jobId: 'job-1', status: 'ok', at: clock - 10 * MINUTE }],
        approvals: [{ toolName: 'bash', allow: true, at: clock - 5 * MINUTE, reason: 'safe' }],
        memorySummary: 'user prefers short answers',
      }
    },
    getDeliverDeps: () => ({
      appendUiEvent: (sessionId, kind, id, patch) => {
        spies.uiEvents.push({ sessionId, kind, id, patch })
        return { ok: true }
      },
      send: (channel, payload) => {
        spies.ipcSends.push({ channel, payload })
      },
      notify: ({ title, body, onClick }) => {
        if (notifyThrows) throw new Error('no notification service')
        spies.notifications.push({ title, body, onClick })
      },
      warn: (message, detail) => {
        spies.warns.push(`${message} ${detail ?? ''}`.trim())
      },
    }),
    readState: () => state,
    writeState: (_root, next) => {
      if (stateWriteThrows) throw new Error('disk full')
      spies.stateWrites.push(next)
      state = next
    },
    now: () => clock,
    warn: (message, detail) => {
      spies.warns.push(`${message} ${detail ?? ''}`.trim())
    },
    newId: () => 'uuid-fixed-0001',
  }

  return {
    deps,
    spies,
    advance: (ms) => {
      clock += ms
    },
    getState: () => state,
  }
}

// ════════════════════════════════════════════════════════════════════════════
// ① 模型不调工具（/ 调了 send:false）⇒ 一个字节都不发
// ════════════════════════════════════════════════════════════════════════════
{
  const h = makeHarness({}) // 默认：模型只回空文本，没有 toolCall
  const report = await proactiveTick(h.deps)
  check('no tool call → status=silent', report.status === 'silent', JSON.stringify(report))
  check('no tool call → why is no-tool-call', report.judgeWhy === 'no-tool-call', report.judgeWhy)
  check('no tool call → ZERO ui-events (nothing lands in the main chat)', h.spies.uiEvents.length === 0, h.spies.uiEvents.length)
  check('no tool call → ZERO IPC sends (renderer never hears about it)', h.spies.ipcSends.length === 0, JSON.stringify(h.spies.ipcSends))
  check('no tool call → ZERO notifications (no interruption at all)', h.spies.notifications.length === 0, h.spies.notifications.length)
  check('no tool call → the model WAS asked exactly once', h.spies.modelCalls === 1, h.spies.modelCalls)
  check('no tool call → still advances lastJudgeAt (else 15s ticks would spam the model)', h.getState().lastJudgeAt === NOW0, JSON.stringify(h.getState()))
  check('no tool call → sentCount stays 0 (only a real send writes it)', h.getState().sentCount === 0, h.getState().sentCount)
  check('no tool call → writes state exactly once', h.spies.stateWrites.length === 1, h.spies.stateWrites.length)

  // 60 分钟内的第二次 tick：闸挡住，**模型都不问**
  h.advance(5 * MINUTE)
  const second = await proactiveTick(h.deps)
  check('a second tick inside MIN_JUDGE_GAP_MS is throttled', second.status === 'throttled', JSON.stringify(second))
  check('the throttled tick does NOT call the model again', h.spies.modelCalls === 1, h.spies.modelCalls)
  check('still zero side effects after the throttled tick', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
}

// ①b. 旧文本约定的泄露样本：模型说了一堆话但没调工具 ⇒ 依然一个字都不发
//     （用户实测 8/8 泄露的那四行原样喂进真 tick，不许有一条消息落地）
{
  const LEAKS = [
    '静默\n\n今天没有新进展，也没有到期的事。',
    'Nothing to report.\n\nAll runs succeeded; no approvals are waiting.',
    '无需打扰\n\n当前没有需要你决定的事。',
    'I will stay silent.\n\nNothing in the digest clears the bar today.',
  ]
  for (const text of LEAKS) {
    const h = makeHarness({ judgeReply: { text, toolCalls: [] } })
    const report = await proactiveTick(h.deps)
    check(`leaked prose ${JSON.stringify(text.slice(0, 18))} → status=silent`, report.status === 'silent', JSON.stringify(report))
    check(`leaked prose ${JSON.stringify(text.slice(0, 18))} → zero side effects`, h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0, `ui=${h.spies.uiEvents.length} ipc=${h.spies.ipcSends.length} notif=${h.spies.notifications.length}`)
    check(`leaked prose ${JSON.stringify(text.slice(0, 18))} → next beat is not re-asked immediately`, h.getState().lastJudgeAt === NOW0, JSON.stringify(h.getState()))
  }
}

// ①c. 模型调了工具但说 send:false（还顺手塞了标题正文）⇒ 仍然不发
{
  const h = makeHarness({
    judgeReply: {
      text: '静默\n\n今天没有新进展。',
      toolCalls: [{ name: 'proactive_decide', input: { send: false, title: '静默', body: '今天没有新进展。' } }],
    },
  })
  const report = await proactiveTick(h.deps)
  check('send:false tool call → status=silent', report.status === 'silent', JSON.stringify(report))
  check('send:false tool call → why is send-false', report.judgeWhy === 'send-false', report.judgeWhy)
  check('send:false tool call → zero side effects even with a title/body present', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0, `ui=${h.spies.uiEvents.length} ipc=${h.spies.ipcSends.length} notif=${h.spies.notifications.length}`)
  check('send:false tool call → sentCount untouched', h.getState().sentCount === 0, h.getState().sentCount)
}

// ════════════════════════════════════════════════════════════════════════════
// ② 真正文 ⇒ 恰好 1 条（+ §1 payload 形状）
// ════════════════════════════════════════════════════════════════════════════
{
  // 决定完全来自工具调用：send:true + title + body + reason + evidence。
  const body = 'Your launch deck is finished.'
  const h = makeHarness({
    judgeReply: {
      text: '',
      toolCalls: [
        {
          name: 'proactive_decide',
          input: { send: true, title: 'Launch deck is ready', body, reason: 'changed', evidence: [{ kind: 'artifact', id: 'art-1' }] },
        },
      ],
    },
  })
  const report = await proactiveTick(h.deps)
  check('a real body reports status=sent', report.status === 'sent', JSON.stringify(report))
  check('exactly ONE ui-event lands in the main chat', h.spies.uiEvents.length === 1, h.spies.uiEvents.length)
  check('exactly ONE IPC send reaches the renderer', h.spies.ipcSends.length === 1, h.spies.ipcSends.length)
  check('exactly ONE OS notification', h.spies.notifications.length === 1, h.spies.notifications.length)

  const ui = h.spies.uiEvents[0]
  check('ui-event targets the MAIN chat', ui?.sessionId === 'main', ui?.sessionId)
  check('ui-event kind is msg', ui?.kind === 'msg', ui?.kind)
  check('ui-event marks the row proactive (renderer card label depends on it)', ui?.patch?.proactive === true, JSON.stringify(ui?.patch))
  check('ui-event row is an assistant message', ui?.patch?.role === 'assistant', ui?.patch?.role)
  check('ui-event carries the body as content', ui?.patch?.content === body, ui?.patch?.content)

  const ipc = h.spies.ipcSends[0]
  check('IPC channel is agent:proactive', ipc?.channel === 'agent:proactive', ipc?.channel)
  const msg = ipc?.payload ?? {}
  check('payload has a non-empty id (uuid)', typeof msg.id === 'string' && msg.id.length > 0, msg.id)
  check('payload sessionId is main', msg.sessionId === 'main', msg.sessionId)
  check('payload title is the judge title', msg.title === 'Launch deck is ready', msg.title)
  check('payload body is the judge body', msg.body === body, msg.body)
  check('payload reason is one of the five §1 values', PROACTIVE_REASONS.includes(msg.reason), msg.reason)
  check('payload carries evidence with the §1 kinds', Array.isArray(msg.evidence) && msg.evidence.length > 0 && msg.evidence.every((e) => ['session', 'artifact', 'run', 'kb', 'plugin'].includes(e.kind)), JSON.stringify(msg.evidence))
  check('evidence comes from the tool-call field (artifact art-1 first)', msg.evidence?.[0]?.kind === 'artifact' && msg.evidence?.[0]?.id === 'art-1', JSON.stringify(msg.evidence))
  check('the artifact label is resolved from the digest inputs', msg.evidence?.[0]?.label === 'Launch deck', JSON.stringify(msg.evidence?.[0]))
  check('payload has an `at` timestamp', typeof msg.at === 'number' && msg.at > 0, msg.at)

  check('the notification title is the judge title', h.spies.notifications[0]?.title === 'Launch deck is ready', h.spies.notifications[0]?.title)
  check('the notification body is the judge body', h.spies.notifications[0]?.body === body, h.spies.notifications[0]?.body)

  // 通知点击 → open 事件（切主 chat）
  h.spies.notifications[0]?.onClick?.()
  const open = h.spies.ipcSends.find((s) => s.channel === 'agent:proactive:open')
  check('clicking the notification sends agent:proactive:open', !!open, JSON.stringify(h.spies.ipcSends.map((s) => s.channel)))
  check('the open payload carries the message id', open?.payload?.id === msg.id, JSON.stringify(open?.payload))

  check('sending records the id', h.getState().sentIds.includes(msg.id), JSON.stringify(h.getState().sentIds))
  // QA-1026 §5 迁移：旧的 `sending consumes one daily slot` 断言把 sentCount 当成
  // 配额；现在它只是诊断值，所以断言改成「sentCount 仍然被写」（tick 的 sentCountToday
  // 要喂裁判 prompt），而不是「消耗了今天的额度」。
  check('sending still records sentCount (diagnostics: the judge prompt reads it)', h.getState().sentCount === 1, h.getState().sentCount)

  // ★ ④ 同一天的第二条（QA-1026 §5 的核心行为）：61 分钟 > MIN_JUDGE_GAP_MS（60
  //   分钟）⇒ 间隔闸放行；每日上限已删除 ⇒ 第二条**必须真的投递**。
  //   旧断言（`after the daily quota is spent the next tick is throttled` +
  //   `STILL exactly ONE message`）钉的是被删掉的产品行为，按 §0 规则 3 迁移成反方向。
  h.advance(61 * MINUTE)
  const second = await proactiveTick(h.deps)
  check('a same-day second send 61 min later is NOT throttled (daily cap is gone)', second.status === 'sent', JSON.stringify(second))
  check('the same-day second send really reaches delivery (2 ui-events / 2 IPC / 2 notifications)', h.spies.uiEvents.length === 2 && h.spies.ipcSends.filter((s) => s.channel === 'agent:proactive').length === 2 && h.spies.notifications.length === 2, `ui=${h.spies.uiEvents.length} ipc=${h.spies.ipcSends.length} notif=${h.spies.notifications.length}`)
  check('the same-day second send asked the model again', h.spies.modelCalls === 2, h.spies.modelCalls)
  check('the same-day second send grew sentCount to 2 (diagnostics still written)', h.getState().sentCount === 2, h.getState().sentCount)
  check('the same-day second send recorded a second id', h.getState().sentIds.length === 2, JSON.stringify(h.getState().sentIds))

  // ★ 间隔闸必须仍然在（60 分钟是唯一的硬闸）：再推进 5 分钟（= 距上次 5 分钟）⇒ throttled。
  h.advance(5 * MINUTE)
  const inside = await proactiveTick(h.deps)
  check('the 60-minute gap still throttles a same-day third tick', inside.status === 'throttled' && inside.detail === 'gap', JSON.stringify(inside))
  check('the gapped tick did not call the model', h.spies.modelCalls === 2, h.spies.modelCalls)
  check('the gapped tick did not deliver anything extra', h.spies.uiEvents.length === 2 && h.spies.notifications.length === 2, `ui=${h.spies.uiEvents.length} notif=${h.spies.notifications.length}`)
}

// ════════════════════════════════════════════════════════════════════════════
// ③ 开关关着 ⇒ 不投递、不问模型、不写 state
// ════════════════════════════════════════════════════════════════════════════
{
  const h = makeHarness({
    settings: { proactiveEnabled: false },
    judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: true, title: 'Title', body: 'Body.', reason: 'changed' } }] },
  })
  const report = await proactiveTick(h.deps)
  check('disabled → status=disabled', report.status === 'disabled', JSON.stringify(report))
  check('disabled → zero side effects', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
  check('disabled → the model is NEVER called (user pays for no tokens)', h.spies.modelCalls === 0, h.spies.modelCalls)
  check('disabled → state is not written', h.spies.stateWrites.length === 0, h.spies.stateWrites.length)
}

// ════════════════════════════════════════════════════════════════════════════
// ④ fail-closed：模型抛错 / 无模型 / digest 失败 / 通知不可用 / state 写失败
// ════════════════════════════════════════════════════════════════════════════
{
  const h = makeHarness({ completeThrows: true })
  const report = await proactiveTick(h.deps)
  check('a throwing model → status=silent (fail-closed, no throw)', report.status === 'silent', JSON.stringify(report))
  check('a throwing model → zero side effects', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
  check('a throwing model still advances lastJudgeAt', h.getState().lastJudgeAt === NOW0, JSON.stringify(h.getState()))
}
{
  const h = makeHarness({ noModel: true })
  const report = await proactiveTick(h.deps)
  check('no model configured → status=silent', report.status === 'silent', JSON.stringify(report))
  check('no model → zero side effects', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
}
{
  const h = makeHarness({ collectThrows: true })
  const report = await proactiveTick(h.deps)
  check('digest collection failure → status=error (not a crash)', report.status === 'error', JSON.stringify(report))
  check('digest failure → zero side effects', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
  check('digest failure → the model is not asked with garbage', h.spies.modelCalls === 0, h.spies.modelCalls)
  check('digest failure → lastJudgeAt is NOT advanced (retry next beat)', h.getState().lastJudgeAt === 0, JSON.stringify(h.getState()))
}
{
  const h = makeHarness({
    judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: true, title: 'Title', body: 'Body.', reason: 'changed' } }] },
    notifyThrows: true,
  })
  const report = await proactiveTick(h.deps)
  check('notification unavailable → still delivers the chat + IPC (silent degrade)', h.spies.uiEvents.length === 1 && h.spies.ipcSends.length === 1, `ui=${h.spies.uiEvents.length} ipc=${h.spies.ipcSends.length}`)
  check('notification unavailable → status is still sent', report.status === 'sent', JSON.stringify(report))
  check('notification unavailable → the failure is warned, not thrown', h.spies.warns.some((w) => /notification unavailable/.test(w)), JSON.stringify(h.spies.warns))
  check('notification unavailable → sentCount is still recorded (diagnostics)', h.getState().sentCount === 1, h.getState().sentCount)
}
{
  const h = makeHarness({
    judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: true, title: 'Title', body: 'Body.', reason: 'changed' } }] },
    stateWriteThrows: true,
  })
  let threw = null
  let report = null
  try {
    report = await proactiveTick(h.deps)
  } catch (err) {
    threw = err
  }
  check('a state write failure does not throw out of the tick', threw === null, threw)
  check('a state write failure still reports the message as sent', report?.status === 'sent', JSON.stringify(report))
  check('a state write failure still delivers the message exactly once', h.spies.uiEvents.length === 1 && h.spies.notifications.length === 1)
  check('a state write failure is warned', h.spies.warns.some((w) => /state write failed/.test(w)), JSON.stringify(h.spies.warns))
}
{
  // getSettings / getDataRoot 抛错也必须只降级
  const h = makeHarness({})
  const report = await proactiveTick({ ...h.deps, getSettings: () => { throw new Error('settings not ready') } })
  check('a throwing getSettings → status=error, no throw', report.status === 'error', JSON.stringify(report))
  const report2 = await proactiveTick({ ...h.deps, getDataRoot: () => { throw new Error('no dataRoot') } })
  check('a throwing getDataRoot → status=error, no throw', report2.status === 'error', JSON.stringify(report2))
}
{
  // deliver deps 本身取不到 ⇒ 也不能抛，且状态照常推进
  const h = makeHarness({
    judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: true, title: 'Title', body: 'Body.', reason: 'changed' } }] },
  })
  const report = await proactiveTick({
    ...h.deps,
    getDeliverDeps: () => {
      throw new Error('electron not ready')
    },
  })
  check('a failing deliver-deps getter does not throw', report.status === 'sent', JSON.stringify(report))
  check('a failing deliver-deps getter still records sentCount', h.getState().sentCount === 1, h.getState().sentCount)
}

// ════════════════════════════════════════════════════════════════════════════
// ⑤ 常量 + 父侧接线面
// ════════════════════════════════════════════════════════════════════════════
check('MIN_JUDGE_GAP_MS is 60 minutes (§3.6)', MIN_JUDGE_GAP_MS === 60 * 60 * 1000, MIN_JUDGE_GAP_MS)
// Literal form as well: the 30 → 60 change must be visible as a plain number, not only
// as an expression that a lazy refactor could "fix" back to a different spelling.
check('MIN_JUDGE_GAP_MS is literally 3600000 ms', MIN_JUDGE_GAP_MS === 3_600_000, MIN_JUDGE_GAP_MS)
check('MIN_JUDGE_GAP_MS is no longer the old 30-minute value', MIN_JUDGE_GAP_MS !== 1_800_000, MIN_JUDGE_GAP_MS)
{
  // 边界行为：59 分钟仍在间隔闸内（不调模型），61 分钟才放行。这条与上面的常量断言
  // 互补 —— 常量改了但 tick 没把 MIN_JUDGE_GAP_MS 传给 canSend 的话，这条会红。
  const h = makeHarness({})
  const first = await proactiveTick(h.deps) // 不发，但推进 lastJudgeAt
  check('the 60-minute gap case: first tick is silent', first.status === 'silent', JSON.stringify(first))
  h.advance(59 * MINUTE)
  const inside = await proactiveTick(h.deps)
  check('a tick 59 minutes later is still throttled (gap gate = 60 min)', inside.status === 'throttled' && inside.detail === 'gap', JSON.stringify(inside))
  check('the 59-minute tick did not ask the model', h.spies.modelCalls === 1, h.spies.modelCalls)
  h.advance(2 * MINUTE) // 累计 61 分钟 > 60 分钟
  const outside = await proactiveTick(h.deps)
  check('a tick 61 minutes later clears the gap gate (asks the model again)', outside.status === 'silent' && h.spies.modelCalls === 2, `${JSON.stringify(outside)} modelCalls=${h.spies.modelCalls}`)
}
{
  const h = makeHarness({})
  const tick = createProactiveTick(h.deps)
  check('createProactiveTick returns a zero-arg host-service function', typeof tick === 'function')
  const report = await tick({ ignored: true })
  check('the host-service wrapper resolves a report (never rejects)', report?.status === 'silent', JSON.stringify(report))
}
{
  // tick.ts 必须真的把 canSend 挂在投递前面（源码级契约：禁止「先发再判」）
  const src = (await import('node:fs')).readFileSync(join(here, 'tick.ts'), 'utf8')
  const canSendAt = src.indexOf('canSend(')
  const deliverAt = src.indexOf('deliverProactive(')
  check('tick.ts calls canSend before it can deliver', canSendAt > 0 && deliverAt > 0 && canSendAt < deliverAt, `canSend@${canSendAt} deliver@${deliverAt}`)
  check('tick.ts reads the master switch before throttling', src.indexOf('proactiveEnabled') < canSendAt)
  check('tick.ts never awaits a second model call', (src.match(/await judge\(/g) ?? []).length === 1)
}

// ── I. 每日上限真的从 tick 里消失了（QA-1026 §5 变异靶子）──────────────────
// ④ 组证明的是行为；这组证明的是**源码形状** —— 有人把 `dailyMax` 参数 / 一个
// sentCount 闸重新加回 tick.ts 时，上面那些行为断言可能被一个「顺手也改了夹具」
// 的人救回来，但这组会立刻红。报告 §3 的 mutation 就是打这里的。
{
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(here, 'tick.ts'), 'utf8')
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  check('tick.ts has no dailyMax left in code', !/dailyMax/.test(codeOnly), (codeOnly.match(/.*dailyMax.*/) ?? [''])[0].slice(0, 200))
  const canSendCalls = codeOnly.match(/canSend\([^)]*\)/g) ?? []
  check(
    'tick.ts calls canSend with exactly (state, now, MIN_JUDGE_GAP_MS)',
    canSendCalls.length === 1 && /^canSend\(\s*state,\s*now,\s*MIN_JUDGE_GAP_MS\s*\)$/.test(canSendCalls[0]),
    JSON.stringify(canSendCalls),
  )
  // 每日上限的输入（sentCount）不许参与闸判定：它只允许出现在裁判 prompt 那一行。
  const lines = codeOnly.split('\n')
  // 只忽略 `import { sentCountToday }` 那一行（多行 import 的末尾逗号行）。
  const sentCountLines = lines.filter((l) => /sentCount/.test(l) && !/^\s*sentCountToday,$/.test(l))
  check('tick.ts only reads sentCount for the judge prompt, never for a gate', sentCountLines.length === 1 && /sentToday: sentCountToday\(state, now\)/.test(sentCountLines[0]), JSON.stringify(sentCountLines))
  check('tick.ts never returns a daily-max throttle reason', !/daily-max/.test(codeOnly))
  check('the ProactiveSettings projection has no daily cap field', !/proactiveDailyMax/.test(codeOnly))
}

// ── 生产 SoR 采集：collectLocalDigestInputs 打真模块（唯一一条 selfcheck 之外
//    的路径 —— 它跑在真 app 里，之前没有门）───────────────────────────────
{
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'fatiao-proactive-sor-'))
  try {
    // 四个既有 SoR 的真实落盘形状（照各 store 的 loadIndex / read* 约定写）。
    mkdirSync(join(root, 'sessions', '2026-01-02-s1'), { recursive: true })
    writeFileSync(
      join(root, 'sessions', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          { sessionId: 's1', relativeDir: '2026-01-02-s1', title: 'Deck review', createdAt: 1000, firstMessageAt: 2000 },
          // 有标题才不会在 setSessionsDataRoot 的 pruneEmptySessions 里被清掉；
          // 没有 firstMessageAt ⇒ 采集端必须回落到 createdAt。
          { sessionId: 's2', relativeDir: '2026-01-02-s2', title: 'Bare session', createdAt: 900 },
        ],
        deleted: [],
      }),
    )
    mkdirSync(join(root, 'sessions', '2026-01-02-s2'), { recursive: true })
    mkdirSync(join(root, 'artifacts'), { recursive: true })
    writeFileSync(
      join(root, 'artifacts', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          { id: 'a1', sessionId: 's1', format: 'slides', title: 'Launch deck', status: 'ready', updatedAt: 3000, sizeHint: 10 },
          { id: 'a2', sessionId: 's1', format: 'doc', title: 'Spec', status: 'ready', updatedAt: 2500, sizeHint: 5 },
        ],
      }),
    )
    writeFileSync(
      join(root, 'pluginJobs.json'),
      JSON.stringify({ items: [{ id: 'job1', runs: [{ at: 4000, status: 'ok', tool: 'bash', message: 'done' }] }] }),
    )
    mkdirSync(join(root, 'logs'), { recursive: true })
    writeFileSync(
      join(root, 'logs', 'approvals.jsonl'),
      JSON.stringify({ ts: 5000, toolName: 'bash', allow: true, source: 'user', reason: 'ok' }) + '\n',
    )

    const { setSessionsDataRoot } = await import('../../session/store.ts')
    const { setArtifactDataRoot } = await import('../../artifact/store.ts')
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const got = await collectLocalDigestInputs(root)
    check('prod collector reads sessions from the real session index', got.sessions?.length === 2, JSON.stringify(got.sessions))
    check('prod collector keeps the session title', got.sessions?.[0]?.title === 'Deck review', JSON.stringify(got.sessions))
    check('prod collector falls back to createdAt when firstMessageAt is absent', got.sessions?.[1]?.at === 900, JSON.stringify(got.sessions?.[1]))
    check('prod collector reads artifacts from the real artifact index', got.artifacts?.length === 2, JSON.stringify(got.artifacts))
    check('prod collector keeps the artifact format/status', got.artifacts?.[0]?.format === 'slides' && got.artifacts?.[0]?.status === 'ready', JSON.stringify(got.artifacts?.[0]))
    check('prod collector reads automation runs from pluginJobs.json', got.runs?.length === 1 && got.runs?.[0]?.jobId === 'job1', JSON.stringify(got.runs))
    check('prod collector reads the approvals audit tail', got.approvals?.length === 1 && got.approvals?.[0]?.toolName === 'bash', JSON.stringify(got.approvals))
    check('prod collector never throws when the memory pack is absent', got.memorySummary === '', JSON.stringify(got.memorySummary))

    // 整条链：真实采集 → 真实 digest → 真实 judgePrompt，不许在中间抛。
    const { buildDigest } = await import('./digest.ts')
    const { buildJudgePrompt } = await import('./judgePrompt.ts')
    const digest = buildDigest(got)
    check('the real collected facts produce a digest mentioning the deck', digest.includes('Launch deck'), digest.slice(0, 200))
    check('the real collected facts produce a digest mentioning the session', digest.includes('Deck review'), digest.slice(0, 200))
    const prompt = buildJudgePrompt(digest, 0)
    check('the real digest fits a judge prompt', prompt.system.length + prompt.user.length <= 20_000)

    // 空 dataRoot（什么都不存在）⇒ 四块都是空数组，绝不抛。
    const emptyRoot = mkdtempSync(join(tmpdir(), 'fatiao-proactive-empty-'))
    try {
      setSessionsDataRoot(emptyRoot)
      setArtifactDataRoot(emptyRoot)
      const nothing = await collectLocalDigestInputs(emptyRoot)
      check('an empty dataRoot yields empty sections (no throw)', Array.isArray(nothing.sessions) && Array.isArray(nothing.artifacts) && Array.isArray(nothing.runs) && Array.isArray(nothing.approvals), JSON.stringify(nothing))
      const emptyDigest = buildDigest(nothing)
      check('an empty dataRoot still builds a digest', typeof emptyDigest === 'string', emptyDigest)
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── #165 联网查证：搜索端口的接线 / 降级 ─────────────────────────────────
//  用户定稿：裁判判决前可以主动联网。但**搜索能力是可选依赖**（ddgs 是工坊包，
//  用户可能没装、可能被禁、可能首次使用正在装 Python 运行时）。所以这里钉的
//  是不变式：**没有搜索端口 / 端口取不到 / 端口回空 ⇒ tick 照常工作**（降级成
//  纯本地判断），绝不能因为「搜不了」就不判了或者抛出去。
{
  // (a) 端口未注入（deps 里根本没有 getWebTools）：模型只看到 proactive_decide。
  const h = makeHarness({ judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: false } }] } })
  const deps = { ...h.deps }
  delete deps.getWebTools
  const report = await proactiveTick(deps)
  check('no search port wired → the tick still judges (silent here)', report.status === 'silent' && report.judgeWhy === 'send-false', JSON.stringify(report))
  check('no search port wired → exactly one model call, one tool offered', h.spies.modelCalls === 1 && JSON.stringify(h.spies.converseArgs[0]?.tools) === JSON.stringify(['proactive_decide']), JSON.stringify(h.spies.converseArgs[0]?.tools))
  check('no search port wired → zero side effects', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
}
{
  // (b) 取端口那一步抛错 ⇒ 降级 + warn，不抛。
  const h = makeHarness({ webToolsThrows: true, judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: false } }] } })
  let threw = null
  let report = null
  try {
    report = await proactiveTick(h.deps)
  } catch (err) {
    threw = err
  }
  check('a throwing getWebTools does not throw out of the tick', threw === null, threw)
  check('a throwing getWebTools still produces a judgment (degraded to local)', report?.status === 'silent' && report?.judgeWhy === 'send-false', JSON.stringify(report))
  check('a throwing getWebTools is warned about', h.spies.warns.some((w) => /web tools unavailable/.test(w)), JSON.stringify(h.spies.warns))
  check('a throwing getWebTools leaves the model without web tools', JSON.stringify(h.spies.converseArgs[0]?.tools) === JSON.stringify(['proactive_decide']), JSON.stringify(h.spies.converseArgs[0]?.tools))
}
{
  // (c) 端口在但返回空（null）⇒ 同样降级。
  const h = makeHarness({ webTools: null, judgeReply: { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: false } }] } })
  const report = await proactiveTick(h.deps)
  check('a null search port degrades to local judgment', report.status === 'silent' && report.judgeWhy === 'send-false', JSON.stringify(report))
  check('a null search port offers no web tools', JSON.stringify(h.spies.converseArgs[0]?.tools) === JSON.stringify(['proactive_decide']), JSON.stringify(h.spies.converseArgs[0]?.tools))
}
{
  // (d) 端口正常工作 + 模型先搜后判 ⇒ tick 真把搜索执行的 query 传下去，并且只发一条。
  const body = 'The visa lottery closes tomorrow at noon.'
  const h = makeHarness({
    webTools: {
      search: async (args) => {
        h.spies.searches.push(args)
        return { ok: true, text: `result for ${args.query}` }
      },
      extract: async (args) => {
        h.spies.extracts.push(args)
        return { ok: true, text: 'page text' }
      },
    },
    judgeReply: [
      { text: '', toolCalls: [{ id: 'q1', name: 'web_search', input: { query: 'visa lottery deadline' } }] },
      { text: '', toolCalls: [{ name: 'proactive_decide', input: { send: true, title: 'Lottery closes tomorrow', body, reason: 'time_sensitive' } }] },
    ],
  })
  const report = await proactiveTick(h.deps)
  check('search-then-decide in a real tick → status=sent', report.status === 'sent', JSON.stringify(report))
  check('search-then-decide → exactly ONE message lands', h.spies.uiEvents.length === 1 && h.spies.ipcSends.filter((s) => s.channel === 'agent:proactive').length === 1 && h.spies.notifications.length === 1, `ui=${h.spies.uiEvents.length} ipc=${h.spies.ipcSends.length} notif=${h.spies.notifications.length}`)
  check('the tick really executed the search with the model query', h.spies.searches.length === 1 && h.spies.searches[0]?.query === 'visa lottery deadline', JSON.stringify(h.spies.searches))
  check('the tick exposed both web tools to the model', JSON.stringify(h.spies.converseArgs[0]?.tools) === JSON.stringify(['proactive_decide', 'web_search', 'web_extract']), JSON.stringify(h.spies.converseArgs[0]?.tools))
  check('the second model call carried the search result as history', (h.spies.converseArgs[1]?.messages ?? []).some((m) => m.role === 'toolResult' && String(m.content).includes('result for visa lottery deadline')), JSON.stringify(h.spies.converseArgs[1]?.messages?.map?.((m) => m.role)))
}
{
  // (e) 搜索执行一直抛错 ⇒ tick 不挂；撞护栏 = 不发 + lastJudgeAt 照常推进。
  const h = makeHarness({
    webTools: {
      search: async () => {
        throw new Error('network down')
      },
    },
    // 模型永远重试搜索（没有护栏就会永远转）。
    judgeReply: { text: '', toolCalls: [{ id: 'z', name: 'web_search', input: { query: 'again' } }] },
  })
  let threw = null
  let report = null
  try {
    report = await proactiveTick(h.deps)
  } catch (err) {
    threw = err
  }
  check('an endlessly failing search does not throw out of the tick', threw === null, threw)
  check('an endlessly failing search fails closed (silent + why=budget)', report?.status === 'silent' && report?.judgeWhy === 'budget', JSON.stringify(report))
  check('an endlessly failing search sends NOTHING', h.spies.uiEvents.length + h.spies.ipcSends.length + h.spies.notifications.length === 0)
  check('an endlessly failing search still advances lastJudgeAt', h.getState().lastJudgeAt === NOW0, JSON.stringify(h.getState()))
  check('the guardrail is visible in the diagnostic warns', h.spies.warns.some((w) => /guardrail/.test(w)), JSON.stringify(h.spies.warns))
  check('the tick stops at the model-call guardrail', h.spies.modelCalls === JUDGE_GUARDRAIL_MAX_MODEL_CALLS, h.spies.modelCalls)
}

// ── 结果 ───────────────────────────────────────────────────────────────────
if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
