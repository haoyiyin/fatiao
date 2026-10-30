#!/usr/bin/env node
/**
 * activityIpc selfcheck — 活动页只读 IPC（lane B1，spec §4 B1.3）。
 *
 * run（两种跑法都吃）:
 *   node apps/desktop/src/main/activityIpc.selfcheck.mjs
 *   node --import tsx apps/desktop/src/main/activityIpc.selfcheck.mjs
 *
 * 打的是**真的** registerActivityIpc：electron 被 virtual stub 换成一个记录
 * handle 的假 ipcMain（照 apps/desktop/src/main/agentIpc.schema.selfcheck.mjs 的
 * stub 机制），其余依赖（isTrustedSender / zod / activity/approvals /
 * activity/automationRuns）全是真的。
 *
 * 覆盖：
 *   ⓪ 注册的通道名就是 activity:approvals / activity:automation / activity:usage /
 *      activity:artifacts（渲染端 preload 按这四个名字调，写错一个字母就是静默失效）。
 *      lane D 把 usage 改成了**事件级**记录，并新增了产物通道 activity:artifacts。
 *   ① 可信 sender + 真有数据 ⇒ ok:true，值形状是 {items:[…]}，审批最新在前、
 *      自动化最新在前（端到端穿过 handler 读临时 dataRoot 里的真文件）。
 *   ①b 审批行自带人话：title/detail 是主进程 approvalCopy() 出的成品（B2-b），
 *      默认 zh，payload.locale=en 出英文 —— 渲染端不重复实现这份文案。
 *   ② 不可信 sender ⇒ ok:false + E_UNTRUSTED_SENDER，两个通道都要拦（null sender、
 *      别人家的 webContents id、别人家的 frame top、主窗口还没建好）。被拦时
 *      dataRoot getter 一次都不调用 —— 闸门确实在读盘之前。
 *   ③ 入参校验：limit 只收 1..200 的整数；0 / 负数 / 1000 / '5' / 数组 / 字符串
 *      一律 ok:false + E_INVALID_PARAMS；不传 / 传 {} ⇒ 默认；limit=2 生效。
 *   ④ dataRoot 取不到（getter 抛 / 返回空串）⇒ ok:false + E_NO_DATAROOT，**不抛**。
 *   ⑤ 坏数据端到端：approvals.jsonl 塞垃圾行、pluginJobs.json 是坏 JSON ⇒
 *      ok:true + items:[]（活动页显空态，不许把错误甩给渲染端）。
 *   ⑥ 返回值能过 structured clone（IPC 的硬要求）：JSON 往返后完全相等。
 *   ⑦ lane D：activity:usage 返回事件行（kind='event' + summary/messageCount/
 *      artifactCount，没有 sessionTitle / kind:'chat'）；activity:artifacts 返回产物行
 *      （artifactId/sessionId/format/status/exists 布尔）。两条通道同样过
 *      isTrustedSender + zod + Result。
 *
 * 负向对照（硬规则：新增自检必须带；「改坏什么 → 哪条断言红」）：
 *   - 把两个 handler 里的 `if (!guard(e)) return guardFailure()` 删掉
 *     → ② 的四条断言全红（越权读盘没人拦）。
 *   - 把 `success({ items: readRecentApprovals(...) })` 改成 `success(rows)`（漏包
 *     items）→ ① 的形状断言 + 渲染端约定变红。
 *   - 把 `ActivityParamsSchema.safeParse` 换成直接透传（不校验）→ ③ 全部变红。
 *   - 把 `currentDataRoot()` 的 try/catch 拆掉 → ④「getter 抛时是 ok:false +
 *      E_NO_DATAROOT」变红：异常落到 handler 外层 catch，错误码被兜成
 *      E_ACTIVITY_READ_FAILED（仍然不抛，但把「dataRoot 没配」误报成「读盘失败」）。
 *
 * #177 addendum（hide until copyReady，⑧）：
 *   - 冷启动那一行 `copyReady === false`（内部仍带模板句 summary，但渲染端不画）。
 *   - 缓存命中 ⇒ `copyReady === true` + LLM 两行文字 + LLM 的 emoji，零额外模型调用。
 *   - #177 addendum 2：写缓存 / 推送 / 覆盖都带 `emoji`（v2 形状）；没有 emoji 的
 *     缓存行不算命中（画不出来），推送里 `emoji` 为空则渲染端不置 copyReady。
 *   - 指纹失配 / 模型失败 / 没有模型 ⇒ `copyReady === false`、不推、不写缓存。
 *   - 负向对照：把 `overlayEventCopy` 里两个 `copyReady: false` 改成 `true`
 *     → ⑧「冷启动那一行 copyReady === false」「指纹失配 ⇒ copyReady === false」
 *       「模型失败 ⇒ copyReady === false」「没有模型 ⇒ copyReady === false」四条红。
 *   - 负向对照：把 ⑧ 的 copyReady 断言删掉、退回旧措辞「冷启动返回的是**模板句**，
 *     不等 LLM」→ ⑧「本段断言钉住 copyReady 门（不许退回旧措辞）」红。
 *
 * QA-1029c #197 addendum（⑨，失败可观测 + 唯一一次重试）：
 *   - 每条后台改写路径都写**一行** `agent-diag.jsonl`（`phase: activity.event_copy`，
 *     固定四个字段 `missed/included/items/reason`）：成功 `reason:null`；没有模型
 *     `no-model`；模型抛 `model-threw`；窗口不在再多一行 `push-skipped-no-window`。
 *   - 首次回非空垃圾 + 重试回合法 JSON ⇒ 条目落地（重试的输入必须**更短**）。
 *   - 负向对照：删掉 `runEventRewrite` 里任何一条 `diag(...)`（或改 phase 名）
 *     ⇒ ⑨ 对应的「一行 diag」断言红；删掉 `eventCopy.ts` 的重试块 ⇒ ⑨(b) 红；
 *     把窗口 null 分支恢复成「写缓存之前 return」⇒ ⑨(a2) 红。
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// electron 换成一个「记录 handle」的临时 stub 文件（照 artifact/ipcExportDialog.selfcheck.mjs
// 的做法：写进临时目录再 resolve 过去）。用 virtual URL 也行，但那样就不能跟
// `--import tsx` 共存（tsx 自己的 load hook 会跟我们的打架），落文件两种跑法都吃得下。
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-activityIpc-stub-'))
const ELECTRON_STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(
  ELECTRON_STUB,
  `export const ipcMain = {
  handle: (channel, fn) => {
    const m = (globalThis.__ipcHandlers ??= new Map())
    m.set(channel, fn)
  },
  on: () => {},
  removeHandler: () => {},
}
export const dialog = {}
export const BrowserWindow = class BrowserWindow {}
export default { ipcMain, dialog, BrowserWindow }
`,
  'utf8',
)

// `@fatiao/shared` 是 workspace 包（activity/usage.ts → artifact/store.ts →
// artifact/schema.ts → officeModel.ts 这条链会拉进来），普通 node 解析不到包名；
// 而且它**自己**的源码也用无扩展名相对 import（`./paths`），所以下面的 .ts 补全
// 规则须同时覆盖 packages/shared/src —— 只覆盖 apps/desktop 的话，plain node 跑法
// 会在 shared 那层 ERR_MODULE_NOT_FOUND（tsx 跑法能吃下，两种跑法必须都绿）。
const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href

/** 需要补 .ts 的两片源码（node_modules 里的包必须原样解析，不能补）。 */
const REWRITE_ROOTS = ['/apps/desktop/', '/packages/shared/src/']

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(ELECTRON_STUB).href, context)
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL ?? ''
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !parent.includes('/node_modules/') &&
      REWRITE_ROOTS.some((root) => parent.includes(root))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { registerActivityIpc, setEventCompleteFactoryForTests, drainEventRewriteQueue } = await import('./activityIpc.ts')
const { eventCopyFingerprint } = await import('./activity/eventCopyCache.ts')
const { collectEventFacts } = await import('./activity/events.ts')
// 第一条断言之前就把「真实模型」这条口子堵上：selfcheck 绝不碰真机 settings / 网络。
// ⑧ 会把这里换成受控的假 completeSimple。
setEventCompleteFactoryForTests(async () => null)
const { appendApprovalAudit, approvalsFilePath } = await import('./activity/approvals.ts')
const { setSessionsDataRoot } = await import('./session/store.ts')
const { setArtifactDataRoot } = await import('./artifact/store.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

/** 假主窗口：webContents.id = 7。可信 sender 必须撞上这个 id。 */
const MAIN_ID = 7
const mainWindow = { webContents: { id: MAIN_ID } }
const trustedEvent = { senderFrame: undefined, sender: { id: MAIN_ID } }
const trustedFrameEvent = {
  senderFrame: { top: { frameTreeNodeId: 11, processId: 1, routingId: 1 } },
  sender: { id: 999 },
}
const mainFrameOfWindow = {
  webContents: { id: MAIN_ID, mainFrame: { frameTreeNodeId: 11, processId: 1, routingId: 1 } },
}

const handlers = () => globalThis.__ipcHandlers ?? new Map()

/** 每个 case 起一个干净的注册（假 ipcMain 是模块级 Map，所以先清掉）。 */
const reRegister = (dataRootGetter, windowGetter = () => mainWindow) => {
  globalThis.__ipcHandlers = new Map()
  registerActivityIpc(windowGetter, dataRootGetter)
  return handlers()
}

const roots = []
const newRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-activityIpc-'))
  roots.push(root)
  return root
}

try {
  // ── ⓪ 通道名 ──────────────────────────────────────────────────────────────
  {
    const h = reRegister(() => newRoot())
    const names = [...h.keys()].sort()
    check(
      '⓪ 只注册四个通道，名字精确',
      names.join(',') === 'activity:approvals,activity:artifacts,activity:automation,activity:usage',
      names.join(','),
    )
    check(
      '⓪ 四个 handler 都是函数',
      typeof h.get('activity:approvals') === 'function' &&
        typeof h.get('activity:automation') === 'function' &&
        typeof h.get('activity:usage') === 'function' &&
        typeof h.get('activity:artifacts') === 'function',
    )
  }

  // ── ① 可信 sender + 真有数据 ⇒ {items:[…]} 最新在前 ──────────────────────
  {
    const root = newRoot()
    appendApprovalAudit(root, { ts: 1000, toolName: 'bash', allow: true, source: 'rules', reason: '旧的', sessionId: 'sess-1' })
    appendApprovalAudit(root, { ts: 2000, toolName: 'write', allow: false, source: 'ask', reason: '新的', sessionId: 'sess-2' })
    mkdirSync(join(root, 'plugins', 'automation'), { recursive: true })
    writeFileSync(
      join(root, 'pluginJobs.json'),
      JSON.stringify({
        version: 1,
        items: [
          { id: 'job-1', runs: [{ at: 500, status: 'ok', sessionId: 'sess-3' }] },
          { id: 'job-2', runs: [{ at: 1500, status: 'fail', sessionId: 'sess-4', message: 'boom' }] },
        ],
      }),
      'utf8',
    )

    const h = reRegister(() => root)

    // QA-174 §3c: `activity:approvals` now collapses one run's decisions into one row by
    // default. These two assertions pin the LEGACY flat shape, so they ask for it explicitly
    // (`grouped: false`); the grouped shape has its own assertions below.
    const callA = await h.get('activity:approvals')(trustedEvent, { grouped: false })
    check('① approvals ok:true', callA?.ok === true, JSON.stringify(callA))
    check('① approvals 的值是 {items:[…]}（不是裸数组）', Array.isArray(callA?.value?.items) && !Array.isArray(callA?.value), JSON.stringify(callA?.value))
    check('① approvals 端到端两条，最新在前（ts=2000 先）', callA?.value?.items?.length === 2 && callA.value.items[0].ts === 2000 && callA.value.items[1].ts === 1000, JSON.stringify(callA?.value?.items))
    check('① approvals 的 sessionId 透传（渲染端靠它回跳）', callA?.value?.items?.every((r) => typeof r.sessionId === 'string' && r.sessionId.startsWith('sess-')) === true, JSON.stringify(callA?.value?.items))
    check('① approvals 不落 args/密钥（白名单端到端）', callA?.value?.items?.every((r) => !('args' in r) && !('apiKey' in r)) === true, JSON.stringify(callA?.value?.items[0]))

    // lane B2-b：审批行自带人话 title/detail（主进程出一份，渲染端不复刻）
    check(
      '①b 审批行带非空 title（人话，不含 plugin_）',
      callA?.value?.items?.every((r) => typeof r.title === 'string' && r.title.length > 0 && !r.title.includes('plugin_')) === true,
      JSON.stringify(callA?.value?.items?.map((r) => r.title)),
    )
    check(
      '①b 审批行带 detail（模式 / 模式 · 原因）',
      callA?.value?.items?.every((r) => typeof r.detail === 'string' && r.detail.length > 0) === true,
      JSON.stringify(callA?.value?.items?.map((r) => r.detail)),
    )
    check(
      "①b 默认 locale=zh（source 'rules' 原样透出）",
      callA?.value?.items?.[1]?.detail?.startsWith('rules') === true,
      JSON.stringify(callA?.value?.items?.[1]?.detail),
    )
    const enCall = await h.get('activity:approvals')(trustedEvent, { locale: 'en', grouped: false })
    // lane D：title 现在是一句自然语句（「Ran the bash command」/「Blocked writing to a file」），
    // 不再是「Allowed File access」。断言改成「成句 + 英文 + 拒绝行以 Blocked 开头」。
    check(
      '①b payload.locale=en ⇒ 英文句子 title（allow 成句，deny 以 Blocked 开头）',
      enCall?.ok === true &&
        typeof enCall.value.items?.[0]?.title === 'string' &&
        enCall.value.items[0].title.startsWith('Blocked') &&
        enCall.value.items?.[1]?.title === 'Ran the bash command',
      JSON.stringify(enCall?.value?.items?.map((r) => r.title)),
    )

    // lane B2-b：记录通道（只有会话 + 产物；automation/审批都不在里面）
    const usageCall = await h.get('activity:usage')(trustedEvent, undefined)
    check('①b usage ok:true 且形状 {items:[…]}', usageCall?.ok === true && Array.isArray(usageCall.value?.items), JSON.stringify(usageCall))
    check(
      '①b usage 里没有 automation 的 jobId / 审批的 toolName',
      usageCall?.value?.items?.every((r) => !('jobId' in r) && !('toolName' in r)) === true,
      JSON.stringify(usageCall?.value?.items?.[0]),
    )

    const callB = await h.get('activity:automation')(trustedEvent, {})
    check('① automation ok:true 且形状 {items:[…]}', callB?.ok === true && Array.isArray(callB.value?.items), JSON.stringify(callB))
    check('① automation 端到端两条，最新在前（1500 → 500）', callB?.value?.items?.length === 2 && callB.value.items[0].ts === 1500 && callB.value.items[1].ts === 500, JSON.stringify(callB?.value?.items))
    check('① automation 带 jobId/status/message', callB?.value?.items?.[0]?.jobId === 'job-2' && callB.value.items[0].status === 'fail' && callB.value.items[0].message === 'boom', JSON.stringify(callB?.value?.items?.[0]))

    const limited = await h.get('activity:approvals')(trustedEvent, { limit: 1 })
    check('① limit=2/1 生效（只要最新那条）', limited?.ok === true && limited.value.items.length === 1 && limited.value.items[0].ts === 2000, JSON.stringify(limited?.value))

    // 走 frame 分支：主窗口的 webContents 带 mainFrame，senderFrame.top 撞得上
    const winWithFrame = {
      webContents: { id: MAIN_ID, mainFrame: { frameTreeNodeId: 11, processId: 1, routingId: 1 } },
    }
    const hf = reRegister(() => root, () => winWithFrame)
    const viaFrame = await hf.get('activity:approvals')(trustedFrameEvent, undefined)
    check('① 走 senderFrame（frame top == 主窗口 mainFrame）也算可信', viaFrame?.ok === true && viaFrame.value.items.length === 2, JSON.stringify(viaFrame))
    const frameRejected = await hf.get('activity:automation')({ senderFrame: { top: { frameTreeNodeId: 12, processId: 1, routingId: 1 } } }, undefined)
    check('① frame id 差一个也照样被拦', frameRejected?.ok === false && frameRejected.fatiaoCode === 'E_UNTRUSTED_SENDER', JSON.stringify(frameRejected))

    const cloned = JSON.parse(JSON.stringify(callA))
    check('⑥ 返回值能过 structured clone（JSON 往返相等）', JSON.stringify(cloned) === JSON.stringify(callA), JSON.stringify(cloned).slice(0, 120))
  }

  // ── ② 不可信 sender ⇒ E_UNTRUSTED_SENDER ─────────────────────────────────
  {
    const root = newRoot()
    appendApprovalAudit(root, { ts: 1, toolName: 'bash', allow: true, source: 'rules', reason: 'x' })
    writeFileSync(join(root, 'pluginJobs.json'), JSON.stringify({ version: 1, items: [{ id: 'j', runs: [{ at: 1, status: 'ok' }] }] }), 'utf8')
    for (const [name, event] of [
      ['空 event', {}],
      ['别人家的 webContents', { sender: { id: MAIN_ID + 1 } }],
      ['sender 是 null', { sender: null }],
      ['别人家的 frame top', { senderFrame: { top: { frameTreeNodeId: 404, processId: 9, routingId: 9 } }, sender: { id: 1 } }],
    ]) {
      const h = reRegister(() => root)
      const a = await h.get('activity:approvals')(event, undefined)
      const b = await h.get('activity:automation')(event, undefined)
      const c = await h.get('activity:usage')(event, undefined)
      check(`② ${name} ⇒ approvals 被拦`, a?.ok === false && a?.fatiaoCode === 'E_UNTRUSTED_SENDER' && a?.value === undefined, JSON.stringify(a))
      check(`② ${name} ⇒ automation 被拦`, b?.ok === false && b?.fatiaoCode === 'E_UNTRUSTED_SENDER' && b?.value === undefined, JSON.stringify(b))
      check(`② ${name} ⇒ usage 被拦`, c?.ok === false && c?.fatiaoCode === 'E_UNTRUSTED_SENDER' && c?.value === undefined, JSON.stringify(c))
    }
    const h2 = reRegister(() => root, () => null)
    const noWin = await h2.get('activity:approvals')(trustedEvent, undefined)
    check('② 主窗口还没建好时同样被拦（不返数据）', noWin?.ok === false && noWin?.fatiaoCode === 'E_UNTRUSTED_SENDER', JSON.stringify(noWin))

    // 闸门在**读盘之前**：dataRoot getter 一次都不该被调用（spec §4 B1.3「failure 且不读盘」）
    let dataRootCalls = 0
    const counting = reRegister(() => {
      dataRootCalls++
      return root
    })
    const spyA = await counting.get('activity:approvals')({ sender: { id: 999 } }, undefined)
    const spyB = await counting.get('activity:automation')({ sender: { id: 999 } }, undefined)
    check('② 被拦时根本没去取 dataRoot（闸门在读盘之前）', dataRootCalls === 0 && spyA?.ok === false && spyB?.ok === false, `dataRootCalls=${dataRootCalls}`)
    const okCall = await counting.get('activity:approvals')(trustedEvent, undefined)
    check('② 对照：可信那次才去取 dataRoot（>0 且 ok:true）', dataRootCalls > 0 && okCall?.ok === true, `dataRootCalls=${dataRootCalls}`)
  }

  // ── ③ 入参校验 ────────────────────────────────────────────────────────────
  {
    const root = newRoot()
    appendApprovalAudit(root, { ts: 1, toolName: 'bash', allow: true, source: 'rules', reason: 'x' })
    for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: 1000 }, { limit: 2.5 }, { limit: '5' }, { limit: null }, [], 'x', 42, { limit: {} }]) {
      const h = reRegister(() => root)
      const a = await h.get('activity:approvals')(trustedEvent, bad)
      const b = await h.get('activity:automation')(trustedEvent, bad)
      const c = await h.get('activity:usage')(trustedEvent, bad)
      check(
        `③ ${JSON.stringify(bad)} ⇒ ok:false + E_INVALID_PARAMS`,
        a?.ok === false && a?.fatiaoCode === 'E_INVALID_PARAMS' && b?.ok === false && b?.fatiaoCode === 'E_INVALID_PARAMS' && c?.ok === false && c?.fatiaoCode === 'E_INVALID_PARAMS',
        JSON.stringify([a, b, c]),
      )
    }
    const h = reRegister(() => root)
    for (const good of [undefined, {}, null, { limit: 200 }, { limit: 1 }]) {
      const res = await h.get('activity:approvals')(trustedEvent, good)
      check(`③ ${JSON.stringify(good) ?? 'undefined'} ⇒ ok:true（不传就用默认 200）`, res?.ok === true && Array.isArray(res?.value?.items), JSON.stringify(res))
    }
  }

  // ── ④ dataRoot 取不到 ────────────────────────────────────────────────────
  {
    const throwing = reRegister(() => {
      throw new Error('dataRoot 没初始化')
    })
    let threw = null
    let res
    try {
      res = await throwing.get('activity:approvals')(trustedEvent, undefined)
    } catch (err) {
      threw = err
    }
    check('④ dataRoot getter 抛 ⇒ handler 不抛（不返 rejected promise）', threw === null, threw && String(threw))
    check('④ getter 抛时是 ok:false + E_NO_DATAROOT', res?.ok === false && res?.fatiaoCode === 'E_NO_DATAROOT', JSON.stringify(res))

    const empty = reRegister(() => '')
    const r2 = await empty.get('activity:automation')(trustedEvent, undefined)
    check('④ dataRoot 是空串时同样 ok:false', r2?.ok === false && r2?.fatiaoCode === 'E_NO_DATAROOT', JSON.stringify(r2))

    const noGetter = reRegister(undefined)
    const r3 = await noGetter.get('activity:approvals')(trustedEvent, undefined)
    check('④ 没注册 dataRoot getter ⇒ ok:false 而不是崩', r3?.ok === false && r3?.fatiaoCode === 'E_NO_DATAROOT', JSON.stringify(r3))
  }

  // ── ⑤ 坏数据端到端 ⇒ 空 items，不报错 ────────────────────────────────────
  {
    const root = newRoot()
    mkdirSync(join(root, 'logs'), { recursive: true })
    writeFileSync(approvalsFilePath(root), 'not json\n{"ts":\n[1,2]\n', 'utf8')
    writeFileSync(join(root, 'pluginJobs.json'), '{"version":1,"items":[{"id":"a",', 'utf8')
    const h = reRegister(() => root)
    const a = await h.get('activity:approvals')(trustedEvent, undefined)
    const b = await h.get('activity:automation')(trustedEvent, undefined)
    check('⑤ approvals.jsonl 全是垃圾行 ⇒ ok:true + items:[]', a?.ok === true && Array.isArray(a.value.items) && a.value.items.length === 0, JSON.stringify(a))
    check('⑤ pluginJobs.json 坏 JSON ⇒ ok:true + items:[]', b?.ok === true && Array.isArray(b.value.items) && b.value.items.length === 0, JSON.stringify(b))

    const missingRoot = newRoot()
    const h2 = reRegister(() => missingRoot)
    const c = await h2.get('activity:approvals')(trustedEvent, undefined)
    const d = await h2.get('activity:automation')(trustedEvent, undefined)
    const e = await h2.get('activity:usage')(trustedEvent, undefined)
    check(
      '⑤ 文件都不存在 ⇒ ok:true + items:[]（活动页显空态）',
      c?.ok === true && c.value.items.length === 0 && d?.ok === true && d.value.items.length === 0 && e?.ok === true && e.value.items.length === 0,
      JSON.stringify([c, d, e]),
    )
  }
} finally {
  rmSync(stubDir, { recursive: true, force: true, maxRetries: 3 })
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      /* 临时目录清不掉不算失败，但别把红变成没有 */
    }
  }
}

  // ── ⑦ lane D：usage = 事件行、artifacts = 产物行 ────────────────────────────
  {
    const root = newRoot()
    // 真会话索引 + 真 transcript（两条用户消息，间隔 1 分钟、同主题 ⇒ 一个事件）
    const relDir = '2026/0001'
    mkdirSync(join(root, 'sessions', ...relDir.split('/'), 'transcripts'), { recursive: true })
    writeFileSync(
      join(root, 'sessions', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          {
            sessionId: 'sess-events',
            relativeDir: relDir,
            createdDate: '2026',
            folderName: '0001',
            createdAt: 1000,
            title: '做幻灯片',
            firstMessageAt: 1000,
          },
        ],
        deleted: [],
      }),
      'utf8',
    )
    const t0 = Date.parse('2026-01-01T00:00:00.000Z')
    const lines = [
      { type: 'session', version: 3, id: 'sess-events', timestamp: new Date(t0).toISOString(), cwd: root },
      {
        type: 'message',
        id: 'u1',
        timestamp: new Date(t0).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: '做一套 3 页的幻灯片' }] },
      },
      {
        type: 'message',
        id: 'u2',
        timestamp: new Date(t0 + 60_000).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: '把幻灯片的第 2 页改一下' }] },
      },
      { type: 'message', id: 'a1', timestamp: new Date(t0 + 61_000).toISOString(), message: { role: 'assistant', content: [] } },
    ]
    writeFileSync(
      join(root, 'sessions', ...relDir.split('/'), 'transcripts', '2026-01-01T00-00-00Z_x.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    )
    // 真产物索引 + 真产物文档（exists=true）；再加一条文件已被删掉的（exists=false）
    const artMeta = (id, updatedAt) => ({
      id,
      sessionId: 'sess-events',
      format: 'document',
      title: `产物 ${id}`,
      status: 'final',
      updatedAt,
      sizeHint: 10,
    })
    mkdirSync(join(root, 'artifacts'), { recursive: true })
    writeFileSync(
      join(root, 'artifacts', 'index.json'),
      JSON.stringify({ version: 1, items: [artMeta('art-live', t0 + 90_000), artMeta('art-gone', t0 + 80_000)] }),
      'utf8',
    )
    const doc = {
      id: 'art-live',
      sessionId: 'sess-events',
      format: 'document',
      title: '产物 art-live',
      status: 'final',
      createdAt: t0 + 85_000,
      updatedAt: t0 + 90_000,
      content: { format: 'document', markdown: '# hi' },
    }
    writeFileSync(join(root, 'artifacts', 'art-live.json'), JSON.stringify(doc), 'utf8')
    setSessionsDataRoot(root)
    setArtifactDataRoot(root)

    const h = reRegister(() => root)
    const usage = await h.get('activity:usage')(trustedEvent, undefined)
    check('⑦ usage ok:true 且是 {items:[…]}', usage?.ok === true && Array.isArray(usage.value?.items), JSON.stringify(usage))
    check('⑦ usage 返回事件行（kind=event）', usage?.value?.items?.length === 1 && usage.value.items[0].kind === 'event', JSON.stringify(usage?.value?.items))
    check(
      '⑦ 事件行的字段齐全（id/ts/sessionId/title/summary/messageCount/artifactCount）',
      (() => {
        const r = usage?.value?.items?.[0]
        return (
          r &&
          typeof r.id === 'string' &&
          typeof r.ts === 'number' &&
          r.sessionId === 'sess-events' &&
          typeof r.title === 'string' &&
          typeof r.summary === 'string' &&
          r.summary.length > 0 &&
          r.messageCount === 2 &&
          typeof r.artifactCount === 'number'
        )
      })(),
      JSON.stringify(usage?.value?.items?.[0]),
    )
    check(
      '⑦ 事件行没有会话列的旧字段（sessionTitle / kind:chat）',
      usage?.value?.items?.every((r) => !('sessionTitle' in r) && r.kind !== 'chat') === true,
      JSON.stringify(usage?.value?.items?.[0]),
    )
    const usageEn = await h.get('activity:usage')(trustedEvent, { locale: 'en' })
    check(
      '⑦ usage 收 locale（en 侧 summary 是英文句子）',
      usageEn?.ok === true && /Asked Fatiao|request/i.test(usageEn.value.items?.[0]?.summary ?? ''),
      JSON.stringify(usageEn?.value?.items?.[0]?.summary),
    )

    const arts = await h.get('activity:artifacts')(trustedEvent, undefined)
    check('⑦ artifacts ok:true 且是 {items:[…]}', arts?.ok === true && Array.isArray(arts.value?.items), JSON.stringify(arts))
    check('⑦ artifacts 两条，最新在前（ts 倒序）', arts?.value?.items?.length === 2 && arts.value.items[0].ts > arts.value.items[1].ts, JSON.stringify(arts?.value?.items?.map((r) => r.ts)))
    const byId = new Map((arts?.value?.items ?? []).map((r) => [r.artifactId, r]))
    check(
      '⑦ 产物行的字段齐全（id/artifactId/sessionId/title/format/status/ts/exists）',
      (() => {
        const r = byId.get('art-live')
        return (
          r &&
          typeof r.id === 'string' &&
          r.sessionId === 'sess-events' &&
          typeof r.title === 'string' &&
          r.format === 'document' &&
          r.status === 'final' &&
          typeof r.ts === 'number' &&
          r.exists === true
        )
      })(),
      JSON.stringify(byId.get('art-live')),
    )
    check('⑦ 文档已被删掉的产物 ⇒ exists=false（渲染端据此渲染死文本）', byId.get('art-gone')?.exists === false, JSON.stringify(byId.get('art-gone')))

    // 闸门 / 校验对两条新通道同样生效
    const blockedUsage = await reRegister(() => root).get('activity:usage')({ sender: { id: 999 } }, undefined)
    const blockedArts = await reRegister(() => root).get('activity:artifacts')({ sender: { id: 999 } }, undefined)
    check('⑦ 不可信 sender ⇒ usage/artifacts 都被拦', blockedUsage?.fatiaoCode === 'E_UNTRUSTED_SENDER' && blockedArts?.fatiaoCode === 'E_UNTRUSTED_SENDER', JSON.stringify([blockedUsage, blockedArts]))
    const h2 = reRegister(() => root)
    const badUsage = await h2.get('activity:usage')(trustedEvent, { limit: 0 })
    const badArts = await h2.get('activity:artifacts')(trustedEvent, { limit: 999 })
    check('⑦ 坏 limit ⇒ usage/artifacts 都 E_INVALID_PARAMS', badUsage?.fatiaoCode === 'E_INVALID_PARAMS' && badArts?.fatiaoCode === 'E_INVALID_PARAMS', JSON.stringify([badUsage, badArts]))
    const noRoot = reRegister(() => '')
    const nrUsage = await noRoot.get('activity:usage')(trustedEvent, undefined)
    const nrArts = await noRoot.get('activity:artifacts')(trustedEvent, undefined)
    check('⑦ 空 dataRoot ⇒ usage/artifacts 都 E_NO_DATAROOT', nrUsage?.fatiaoCode === 'E_NO_DATAROOT' && nrArts?.fatiaoCode === 'E_NO_DATAROOT', JSON.stringify([nrUsage, nrArts]))
  }

  // ── ⑧ #177：事件行的 LLM 文案 —— 缓存覆盖 + 后台改写 + 推送 ────────────────
  //
  // spec「IPC flow」五步 + hide-until-copyReady addendum：
  //   1. 模板行 `copyReady: false`；2. 缓存指纹命中 ⇒ 覆盖 summary/subtitle + `copyReady: true`；
  //   3. 立刻返回整页；4. 有行没命中 ⇒ 后台单飞改写当前页；
  //   5. 成功 ⇒ 写缓存 + `activity:events-updated`；**失败 ⇒ 不推不写，行停在 hidden**。
  // 渲染端只画 `copyReady === true` 的行 —— 所以本段每一条都把 copyReady 一起钉住。
  //
  // 负向对照：
  //   - 把 `overlayEventCopy` 里的 `findEventCopy(cache, row.id, fp)` 换成
  //     `findEventCopy(cache, row.id, fp.replace('a','b'))`（强制失配）→ ⑧「缓存命中」红。
  //   - 把没命中/没事实的那两个 `copyReady: false` 改成 `true`（或删掉该字段）
  //     → ⑧「冷启动 copyReady === false」「指纹失配 copyReady === false」
  //       「模型失败 / 没模型 copyReady === false」红（旧行为 = 模板句立刻上屏）。
  //   - 把命中分支的 `copyReady: true` 删掉 → ⑧「缓存命中 copyReady === true」红。
  //   - 把 `if (result.items.length === 0) return` 删掉 → ⑧「模型失败不写缓存/不推送」红。
  //   - 删掉 `webContents.send('activity:events-updated', …)` → ⑧「推送」红。
  {
    const seedRoot = (messages) => {
      const root = newRoot()
      const relDir = '2026/0002'
      mkdirSync(join(root, 'sessions', ...relDir.split('/'), 'transcripts'), { recursive: true })
      writeFileSync(
        join(root, 'sessions', 'index.json'),
        JSON.stringify({
          version: 1,
          items: [
            {
              sessionId: 'sess-copy',
              relativeDir: relDir,
              createdDate: '2026',
              folderName: '0002',
              createdAt: 1000,
              title: '做幻灯片',
              firstMessageAt: 1000,
            },
          ],
          deleted: [],
        }),
        'utf8',
      )
      const t0 = Date.parse('2026-02-01T00:00:00.000Z')
      const lines = [{ type: 'session', version: 3, id: 'sess-copy', timestamp: new Date(t0).toISOString(), cwd: root }]
      for (const [i, m] of messages.entries()) {
        lines.push({
          type: 'message',
          id: `u${i}`,
          timestamp: new Date(t0 + m.at).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: m.text }] },
        })
      }
      writeFileSync(
        join(root, 'sessions', ...relDir.split('/'), 'transcripts', '2026-02-01T00-00-00Z_y.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )
      mkdirSync(join(root, 'artifacts'), { recursive: true })
      writeFileSync(
        join(root, 'artifacts', 'index.json'),
        JSON.stringify({
          version: 1,
          items: [
            { id: 'c1', sessionId: 'sess-copy', format: 'document', title: '产物 c1', status: 'final', updatedAt: t0 + 90_000, sizeHint: 10 },
          ],
        }),
        'utf8',
      )
      setSessionsDataRoot(root)
      setArtifactDataRoot(root)
      return root
    }

    const MSGS = [
      { at: 0, text: '做一套 3 页的幻灯片' },
      { at: 60_000, text: '把幻灯片的第 2 页改一下' },
    ]
    const pushes = []
    /** 假主窗口：id 撞得上可信闸门，webContents.send 记录推送。 */
    const pushWindow = {
      webContents: {
        id: MAIN_ID,
        send: (channel, payload) => pushes.push({ channel, payload }),
      },
      isDestroyed: () => false,
    }
    /** 受控的假 completeSimple：按剧本回一份合法/非法回答，并计数。 */
    let completeCalls = 0
    let scripted = () => null
    setEventCompleteFactoryForTests(async () => {
      return async (systemPrompt, userMessages) => {
        completeCalls += 1
        return scripted(userMessages)
      }
    })

    const root = seedRoot(MSGS)
    const h = reRegister(() => root, () => pushWindow)

    // (a) 冷启动：模板行 + 后台改写排队（还没跑）。
    scripted = (userMessages) => {
      const sent = JSON.parse(userMessages[0].content)
      return {
        text: JSON.stringify(
          sent.map((it) => ({ id: it.id, title: 'LLM 写的第一行', subtitle: '用户要求 3 页，产出 1 份', emoji: '📊' })),
        ),
      }
    }
    const first = await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
    check('⑧ usage 冷启动 ok:true 且一条事件行', first?.ok === true && first.value.items.length === 1, JSON.stringify(first))
    const r0 = first?.value?.items?.[0] ?? {}
    check(
      '⑧ 冷启动那一行 copyReady === false（布尔：渲染端不画，不闪模板句）',
      r0.copyReady === false,
      JSON.stringify(r0.copyReady),
    )
    check(
      '⑧ 行形状带 subtitle（#177 新字段；模板值是空串）',
      typeof r0.subtitle === 'string' && r0.subtitle === '',
      JSON.stringify(r0),
    )
    check(
      '⑧ 冷启动那一行没有 emoji（模板行 = 空串；渲染端不会画）',
      typeof r0.emoji === 'string' && r0.emoji === '',
      JSON.stringify(r0.emoji),
    )
    check(
      '⑧ 冷启动内部仍带**模板句** summary（不上屏；无计数、无括号），不等 LLM',
      typeof r0.summary === 'string' && r0.summary.startsWith('让 Fatiao ') && !/[（(]/.test(r0.summary),
      JSON.stringify(r0.summary),
    )
    check('⑧ 冷启动那次还一条推送都没有（改写还没跑）', pushes.length === 0, JSON.stringify(pushes))

    // (b) 后台跑完：写缓存 + 推送。
    await drainEventRewriteQueue()
    check('⑧ 后台只调了一次 completeSimple（单飞、不重试）', completeCalls === 1, `calls=${completeCalls}`)
    check("⑧ 后台推送走 activity:events-updated（不是 ideas:updated）", pushes.length === 1 && pushes[0].channel === 'activity:events-updated', JSON.stringify(pushes.map((p) => p.channel)))
    check(
      '⑧ 推送 payload = { items: [{ id, title, subtitle, emoji }] }',
      (() => {
        const p = pushes[0]?.payload
        return (
          p &&
          Array.isArray(p.items) &&
          p.items.length === 1 &&
          Object.keys(p.items[0]).sort().join(',') === 'emoji,id,subtitle,title' &&
          p.items[0].id === r0.id &&
          p.items[0].title === 'LLM 写的第一行' &&
          p.items[0].subtitle === '用户要求 3 页，产出 1 份' &&
          p.items[0].emoji === '📊'
        )
      })(),
      JSON.stringify(pushes[0]?.payload),
    )
    check(
      '⑧ 成功之后磁盘缓存已写（<dataRoot>/activity/event-copy.json）',
      (() => {
        try {
          const raw = JSON.parse(readFileSync(join(root, 'activity', 'event-copy.json'), 'utf8'))
          return (
            raw.version === 2 &&
            typeof raw.at === 'number' &&
            raw.locale === 'zh' &&
            raw.items.length === 1 &&
            raw.items[0].id === r0.id &&
            raw.items[0].title === 'LLM 写的第一行' &&
            raw.items[0].subtitle === '用户要求 3 页，产出 1 份' &&
            raw.items[0].emoji === '📊' &&
            /^[0-9a-f]{64}$/.test(raw.items[0].fingerprint)
          )
        } catch {
          return false
        }
      })(),
      'cache file missing / wrong shape',
    )

    // (c) 第二次打开：缓存命中 ⇒ 立刻是 LLM 文案，一次模型都不问、一条推送都不发。
    const beforePushes = pushes.length
    const second = await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
    check(
      '⑧ 缓存命中 ⇒ 返回的 summary/subtitle/emoji 就是 LLM 给的',
      second?.value?.items?.[0]?.summary === 'LLM 写的第一行' &&
        second.value.items[0].subtitle === '用户要求 3 页，产出 1 份' &&
        second.value.items[0].emoji === '📊',
      JSON.stringify(second?.value?.items?.[0]),
    )
    check(
      '⑧ 缓存命中 ⇒ copyReady === true（立刻上屏）',
      second?.value?.items?.[0]?.copyReady === true,
      JSON.stringify(second?.value?.items?.[0]?.copyReady),
    )
    await drainEventRewriteQueue()
    check('⑧ 缓存命中 ⇒ 一次模型都不调（指纹没变就不重算）', completeCalls === 1, `calls=${completeCalls}`)
    check('⑧ 缓存命中 ⇒ 不再推送（没有漏的行）', pushes.length === beforePushes, `pushes=${pushes.length}`)

    // (d) 内容变了 ⇒ 指纹失配 ⇒ 覆盖不生效（回到模板），并排一次新改写。
    const root2 = seedRoot([...MSGS, { at: 120_000, text: '再给幻灯片的第 3 页补一句说明' }])
    const h2 = reRegister(() => root2, () => pushWindow)
    const third = await h2.get('activity:usage')(trustedEvent, { locale: 'zh' })
    check(
      '⑧ 缓存指纹失配（消息数变了）⇒ 不覆盖，行回到模板句',
      third?.value?.items?.[0]?.summary?.startsWith('让 Fatiao ') === true &&
        third.value.items[0].subtitle === '',
      JSON.stringify(third?.value?.items?.[0]),
    )
    check(
      '⑧ 指纹失配 ⇒ copyReady === false（旧 LLM 文案不许带着上屏）',
      third?.value?.items?.[0]?.copyReady === false,
      JSON.stringify(third?.value?.items?.[0]?.copyReady),
    )
    check('⑧ 指纹失配 ⇒ 行 id 没变（只是内容变了）', third?.value?.items?.[0]?.id?.startsWith('event:sess-copy:') === true, JSON.stringify(third?.value?.items?.[0]?.id))
    await drainEventRewriteQueue()
    check('⑧ 指纹失配的那一行被重新改写了一次', completeCalls === 2, `calls=${completeCalls}`)

    // #177 addendum 2：指纹对得上但缓存行没有 emoji（老形状 / 坏数据）⇒ 不算命中。
    // 这一行画不出来（左列 20px 裸 emoji），必须回到 hidden 并重新改写。
    const root2b = seedRoot(MSGS)
    const fact2b = collectEventFacts(root2b, 100, 'zh')[0]
    const fp2b = (() => {
      // 用真指纹公式重算这一行的指纹（与 activityIpc 内部同一份实现）。
      return eventCopyFingerprint({
        id: fact2b.id,
        messageCount: fact2b.messageCount,
        artifactCount: fact2b.artifactCount,
        locale: 'zh',
        messages: fact2b.messages,
      })
    })()
    mkdirSync(join(root2b, 'activity'), { recursive: true })
    writeFileSync(
      join(root2b, 'activity', 'event-copy.json'),
      JSON.stringify({
        version: 2,
        at: Date.now(),
        locale: 'zh',
        // 指纹对得上，但 emoji 是空串 ⇒ `findEventCopy` 必须判死。
        items: [{ id: fact2b.id, title: '旧文案', subtitle: '', emoji: '', fingerprint: fp2b }],
      }),
      'utf8',
    )
    const h2b = reRegister(() => root2b, () => pushWindow)
    const emojiHit = await h2b.get('activity:usage')(trustedEvent, { locale: 'zh' })
    check(
      '⑧ 指纹对得上但 emoji 为空 ⇒ 不算命中（copyReady === false，旧文案不覆盖）',
      emojiHit?.value?.items?.[0]?.copyReady === false && emojiHit.value.items[0].emoji === '',
      JSON.stringify(emojiHit?.value?.items?.[0]),
    )
    await drainEventRewriteQueue()

    // (e) 模型失败（非 JSON）⇒ 不写缓存、不推送，模板句原样留着。
    const root3 = seedRoot(MSGS)
    const beforeCache = (() => {
      try {
        return readFileSync(join(root3, 'activity', 'event-copy.json'), 'utf8')
      } catch {
        return null
      }
    })()
    const pushesBeforeFail = pushes.length
    scripted = () => ({ text: 'lorem ipsum, definitely not json' })
    const h3 = reRegister(() => root3, () => pushWindow)
    const fourth = await h3.get('activity:usage')(trustedEvent, { locale: 'zh' })
    check('⑧ 模型失败前先给模板行（请求本身仍然 ok:true）', fourth?.ok === true && fourth.value.items[0].subtitle === '')
    check(
      '⑧ 模型失败 ⇒ copyReady === false（行继续 hidden，下次打开重试）',
      fourth?.value?.items?.[0]?.copyReady === false,
      JSON.stringify(fourth?.value?.items?.[0]?.copyReady),
    )
    await drainEventRewriteQueue()
    check('⑧ 模型失败 ⇒ 一条推送都不发', pushes.length === pushesBeforeFail, `pushes=${pushes.length}`)
    check(
      '⑧ 模型失败 ⇒ 不写缓存（磁盘上原本没有就是没有）',
      (() => {
        try {
          const now = readFileSync(join(root3, 'activity', 'event-copy.json'), 'utf8')
          return beforeCache === null ? false : now === beforeCache
        } catch {
          return beforeCache === null
        }
      })(),
      'cache file appeared / changed after a failed rewrite',
    )

    // (f) 没有模型（factory 回 null）⇒ 模板行，不推不写。
    setEventCompleteFactoryForTests(async () => null)
    const root4 = seedRoot(MSGS)
    const pushesBeforeNull = pushes.length
    const h4 = reRegister(() => root4, () => pushWindow)
    const fifth = await h4.get('activity:usage')(trustedEvent, { locale: 'zh' })
    await drainEventRewriteQueue()
    check('⑧ 没有模型 ⇒ 模板行 + 零推送', fifth?.value?.items?.[0]?.subtitle === '' && pushes.length === pushesBeforeNull, JSON.stringify([fifth?.value?.items?.[0], pushes.length]))
    check(
      '⑧ 没有模型 ⇒ copyReady === false（不造一个假就绪的行）',
      fifth?.value?.items?.[0]?.copyReady === false,
      JSON.stringify(fifth?.value?.items?.[0]?.copyReady),
    )
    check(
      '⑧ 没有模型 ⇒ 不写缓存',
      (() => {
        try {
          readFileSync(join(root4, 'activity', 'event-copy.json'), 'utf8')
          return false
        } catch {
          return true
        }
      })(),
      'cache written without a model',
    )

    // (f2) 断言自身的守卫（#177 addendum）：⑧ 这一段的措辞必须钉住 copyReady 门。
    // 负向对照：把 ⑧ 的 copyReady 断言删掉、退回旧措辞「冷启动返回的是**模板句**，
    // 不等 LLM」→ 本行红（旧断言是在钉「模板句立刻上屏」，那正是这次要删掉的行为）。
    check(
      '⑧ 本段断言钉住 copyReady 门（不许退回「模板句立刻上屏」的旧措辞）',
      (() => {
        const src = readFileSync(new URL('./activityIpc.selfcheck.mjs', import.meta.url), 'utf8')
        const at = src.indexOf('// ── ⑧ #177')
        const body = at >= 0 ? src.slice(at) : ''
        return (
          /冷启动那一行 copyReady === false/.test(body) &&
          /缓存命中 ⇒ copyReady === true/.test(body) &&
          /指纹失配 ⇒ copyReady === false/.test(body) &&
          /模型失败 ⇒ copyReady === false/.test(body) &&
          /没有模型 ⇒ copyReady === false/.test(body) &&
          !/冷启动返回的是\*\*模板句\*\*（无计数、无括号），不等 LLM/.test(body)
        )
      })(),
      'the 8 assertions must pin copyReady, not the old painted-template wording',
    )

    // (g) 指纹公式与缓存命中用的是同一份实现（防止两边漂移）。
    check(
      '⑧ activityIpc 的指纹与 eventCopyCache 的指纹公式一致（同一份实现）',
      (() => {
        const src = readFileSync(new URL('./activityIpc.ts', import.meta.url), 'utf8')
        return /eventCopyFingerprint\(\{/.test(src) && !/createHash\(/.test(src)
      })(),
      'fingerprint must come from eventCopyCache.ts',
    )

    setEventCompleteFactoryForTests(null)
  }

  // ── ⑨ QA-1029c #197：改写失败**可观测** + 严格解析器的**唯一一次**重试 ──────────
  //
  // 真机症状：行永远停在 “Putting this record together…”，`activityUsage()` 两次
  // 都是 `ready:0`，而 `dev.log` 里**一条**说明都没有（旧的 `runEventRewrite` 每条
  // 失败路径都是静默 return）。本段钉住：
  //   (a)  合法数组 ⇒ 缓存写 + 推送 + 下一次 `copyReady:true` + 一行成功 diag；
  //   (b)  首次垃圾、重试合法 ⇒ 条目落地（重试的输入**更短**）；
  //   (c)  模型抛 ⇒ 不写缓存、不推送、**一行** diag（reason=model-threw）；
  //   (c2) 拿不到模型 ⇒ 一行 diag（reason=no-model）；
  //   (a2) 推送时主窗口已经没了 ⇒ 缓存照写 + 一行 push-skipped-no-window 诊断。
  //
  // 负向对照：
  //   - 把 `runEventRewrite` 里任何一条 `diag(...)` 删掉 / 把 `phase` 改名 ⇒ 对应的
  //     “一行 diag”断言红（这就是 #197 的可观测性本身）。
  //   - 把 `eventCopy.ts` 的重试块删掉 ⇒ (b)「重试 ⇒ 条目落地」红（只 1 次调用、0 条）。
  //   - 把窗口 null 分支恢复成「写缓存之前就 return」⇒ (a2)「窗口不在也写缓存」红。
  {
    /** 3 个不同事件（间隔 > 15 分钟、主题不共享）⇒ 3 行，每行都要一次改写。 */
    const seedMulti = () => {
      const root = newRoot()
      const relDir = '2026/0003'
      mkdirSync(join(root, 'sessions', ...relDir.split('/'), 'transcripts'), { recursive: true })
      writeFileSync(
        join(root, 'sessions', 'index.json'),
        JSON.stringify({
          version: 1,
          items: [
            {
              sessionId: 'sess-multi',
              relativeDir: relDir,
              createdDate: '2026',
              folderName: '0003',
              createdAt: 1000,
              title: '多事件',
              firstMessageAt: 1000,
            },
          ],
          deleted: [],
        }),
        'utf8',
      )
      const t0 = Date.parse('2026-03-01T00:00:00.000Z')
      const msgs = [
        { at: 0, text: '做一套 3 页的幻灯片' },
        { at: 60 * 60 * 1000, text: '帮我写一个 telegram 机器人' },
        { at: 2 * 60 * 60 * 1000, text: '再写一个 telegram 机器人的欢迎语' },
      ]
      const lines = [{ type: 'session', version: 3, id: 'sess-multi', timestamp: new Date(t0).toISOString(), cwd: root }]
      for (const [i, m] of msgs.entries()) {
        lines.push({
          type: 'message',
          id: `u${i}`,
          timestamp: new Date(t0 + m.at).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: m.text }] },
        })
      }
      writeFileSync(
        join(root, 'sessions', ...relDir.split('/'), 'transcripts', '2026-03-01T00-00-00Z_z.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )
      mkdirSync(join(root, 'artifacts'), { recursive: true })
      writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify({ version: 1, items: [] }), 'utf8')
      setSessionsDataRoot(root)
      setArtifactDataRoot(root)
      return root
    }

    /** 把后台改写队列**跑干净**（重试 + dirty 补跑都可能多排一轮，所以多 drain 几次）。 */
    const settle = async () => {
      for (let i = 0; i < 6; i++) await drainEventRewriteQueue()
    }

    /** `<root>/logs/agent-diag.jsonl` 里 phase=activity.event_copy 的那些行。 */
    const diagRows = (root) => {
      try {
        return readFileSync(join(root, 'logs', 'agent-diag.jsonl'), 'utf8')
          .split('\n')
          .filter((l) => l.trim() !== '')
          .map((l) => JSON.parse(l))
          .filter((r) => r?.phase === 'activity.event_copy')
      } catch {
        return []
      }
    }
    const cacheFileText = (root) => {
      try {
        return readFileSync(join(root, 'activity', 'event-copy.json'), 'utf8')
      } catch {
        return null
      }
    }
    const makeWindow = (pushes) => ({
      webContents: { id: MAIN_ID, send: (channel, payload) => pushes.push({ channel, payload }) },
      isDestroyed: () => false,
    })

    // (a) 合法数组 ⇒ 缓存写 + 推送 + 下一次 copyReady:true + 一行成功 diag
    {
      const pushes = []
      const win = makeWindow(pushes)
      setEventCompleteFactoryForTests(async () => async (systemPrompt, userMessages) => {
        const sent = JSON.parse(userMessages[0].content)
        return {
          text: JSON.stringify(sent.map((it) => ({ id: it.id, title: `改写 ${it.id}`, subtitle: '一句细节', emoji: '🧭' }))),
        }
      })
      const root = seedMulti()
      const h = reRegister(() => root, () => win)
      const cold = await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      check(
        '⑨(a) 冷启动 3 行、全部 copyReady:false',
        cold?.ok === true && cold.value.items.length === 3 && cold.value.items.every((r) => r.copyReady === false),
        JSON.stringify(cold?.value?.items?.map((r) => r.copyReady)),
      )
      await settle()
      check('⑨(a) 合法数组 ⇒ 缓存文件已写', cacheFileText(root) !== null)
      check(
        '⑨(a) 合法数组 ⇒ 推送一次 activity:events-updated + 3 条',
        pushes.length === 1 && pushes[0].channel === 'activity:events-updated' && pushes[0].payload.items.length === 3,
        JSON.stringify(pushes.map((p) => p.channel)),
      )
      check(
        '⑨(a) 推送条目带非空 emoji',
        pushes[0]?.payload?.items?.every((it) => typeof it.emoji === 'string' && it.emoji.length > 0) === true,
        JSON.stringify(pushes[0]?.payload?.items),
      )
      const rows = diagRows(root)
      check(
        '⑨(a) 成功后 **一行** diag：phase/四个字段齐全、reason:null、items:3、missed:0',
        rows.length === 1 &&
          Object.keys(rows[0]).sort().join(',') === 'included,items,missed,phase,reason' &&
          rows[0].items === 3 &&
          rows[0].missed === 0 &&
          rows[0].reason === null &&
          rows[0].included === 3,
        JSON.stringify(rows),
      )
      const warm = await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      check(
        '⑨(a) 一次成功改写之后，fresh activityUsage 就是 copyReady:true + 非空 emoji（spec 的验收）',
        warm?.ok === true &&
          warm.value.items.length === 3 &&
          warm.value.items.every((r) => r.copyReady === true && r.emoji.length > 0 && r.summary.startsWith('改写 ')),
        JSON.stringify(warm?.value?.items?.map((r) => [r.copyReady, r.emoji])),
      )
      await settle()
    }

    // (b) 首次垃圾、重试合法 ⇒ 条目落地（重试的输入更短）
    {
      const pushes = []
      const win = makeWindow(pushes)
      let calls = 0
      const users = []
      setEventCompleteFactoryForTests(async () => async (systemPrompt, userMessages) => {
        calls += 1
        const user = userMessages[0].content
        users.push(user)
        if (calls === 1) return { text: 'Sorry, here are your lines: (not json at all)' }
        const sent = JSON.parse(user)
        return {
          text: JSON.stringify(sent.map((it) => ({ id: it.id, title: `重试 ${it.id}`, subtitle: '', emoji: '🛠' }))),
        }
      })
      const root = seedMulti()
      const h = reRegister(() => root, () => win)
      await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      await settle()
      check('⑨(b) 首次垃圾 ⇒ 只重试一次（总共 2 次调用）', calls === 2, `calls=${calls}`)
      check(
        '⑨(b) 重试的输入严格更短（3 条 ⇒ 1 条，前一半）',
        (() => {
          const first = JSON.parse(users[0] ?? '[]')
          const retry = JSON.parse(users[1] ?? '[]')
          return first.length === 3 && retry.length === 1 && retry[0].id === first[0].id
        })(),
        `first=${users[0]} retry=${users[1]}`,
      )
      check(
        '⑨(b) 重试的条目落地 ⇒ 缓存写 + 推送 1 条',
        cacheFileText(root) !== null && pushes.length === 1 && pushes[0].payload.items.length === 1,
        JSON.stringify(pushes.map((p) => p.payload)),
      )
      check(
        '⑨(b) 推送的就是重试那一批（标题以「重试 」开头）',
        pushes[0]?.payload?.items?.[0]?.title?.startsWith('重试 ') === true,
        JSON.stringify(pushes[0]?.payload?.items?.[0]),
      )
      const after = await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      const ready = after?.value?.items?.filter((r) => r.copyReady === true) ?? []
      check(
        '⑨(b) 只有重试那一批上屏（≥1 ready，行数仍是 3），其余行仍 hidden',
        after?.value?.items?.length === 3 &&
          ready.length >= 1 &&
          ready.every((r) => r.summary.startsWith('重试 ')) &&
          (after?.value?.items?.filter((r) => r.copyReady === false).length ?? 0) >= 1,
        JSON.stringify(after?.value?.items?.map((r) => [r.copyReady, r.summary])),
      )
      await settle()
    }

    // (c) 模型抛 ⇒ 不写缓存、不推送、**一行** diag
    {
      const pushes = []
      const win = makeWindow(pushes)
      setEventCompleteFactoryForTests(async () => async () => {
        throw new Error('provider 502')
      })
      const root = seedMulti()
      const h = reRegister(() => root, () => win)
      await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      await settle()
      check('⑨(c) 模型抛 ⇒ 不写缓存', cacheFileText(root) === null)
      check('⑨(c) 模型抛 ⇒ 不推送', pushes.length === 0, JSON.stringify(pushes))
      const rows = diagRows(root)
      check(
        '⑨(c) 模型抛 ⇒ **一行** diag（reason=model-threw, items:0, included:3, missed:3）',
        rows.length === 1 &&
          rows[0].reason === 'model-threw' &&
          rows[0].items === 0 &&
          rows[0].included === 3 &&
          rows[0].missed === 3,
        JSON.stringify(rows),
      )
    }

    // (c2) 拿不到模型（工厂回 null）⇒ 一行 diag reason=no-model
    {
      const root = seedMulti()
      setEventCompleteFactoryForTests(async () => null)
      const h = reRegister(() => root, () => makeWindow([]))
      await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      await settle()
      const rows = diagRows(root)
      check(
        '⑨(c2) 没有模型 ⇒ 一行 diag（reason=no-model）—— 真机上「模型没拿到」不再是静默',
        rows.length === 1 && rows[0].reason === 'no-model' && rows[0].items === 0,
        JSON.stringify(rows),
      )
    }

    // (a2) 推送时主窗口已经没了 ⇒ 缓存照写（下次 mount 命中），只多一行 push-skipped 诊断
    {
      setEventCompleteFactoryForTests(async () => async (systemPrompt, userMessages) => {
        const sent = JSON.parse(userMessages[0].content)
        return {
          text: JSON.stringify(sent.map((it) => ({ id: it.id, title: `无窗口 ${it.id}`, subtitle: '', emoji: '🌙' }))),
        }
      })
      const root = seedMulti()
      // 窗口句柄先给一个（可信闸门要过），拿完页之后置空 —— 模拟「推送时窗口已销毁」。
      let win = makeWindow([])
      const h = reRegister(() => root, () => win)
      await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      win = null
      await settle()
      check('⑨(a2) 主窗口不在 ⇒ 缓存照样写（行会在下一次 mount 画出来）', cacheFileText(root) !== null)
      const rows = diagRows(root)
      check(
        '⑨(a2) 窗口不在 ⇒ 一行成功证据 + 一行 push-skipped-no-window（不是静默）',
        rows.length === 2 &&
          rows[0].reason === null &&
          rows[0].items === 3 &&
          rows[1].reason === 'push-skipped-no-window',
        JSON.stringify(rows),
      )
      win = makeWindow([])
      const after = await h.get('activity:usage')(trustedEvent, { locale: 'zh' })
      check(
        '⑨(a2) 下一次 activityUsage 直接命中缓存 ⇒ copyReady:true（推送不是必要条件）',
        after?.value?.items?.length === 3 &&
          after.value.items.every((r) => r.copyReady === true && r.emoji === '🌙'),
        JSON.stringify(after?.value?.items?.map((r) => [r.copyReady, r.emoji])),
      )
      await settle()
    }

    setEventCompleteFactoryForTests(null)
  }

console.log(`\nactivityIpc.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
