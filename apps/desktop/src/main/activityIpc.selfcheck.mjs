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
 *   ⓪ 注册的通道名就是 activity:approvals / activity:automation / activity:usage
 *      （渲染端 preload 按这三个名字调，写错一个字母就是静默失效）。lane B2-b 加了
 *      usage 那一路（= 「动态」页的记录，只有会话 + 产物）。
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
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

const { registerActivityIpc } = await import('./activityIpc.ts')
const { appendApprovalAudit, approvalsFilePath } = await import('./activity/approvals.ts')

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
      '⓪ 只注册三个通道，名字精确',
      names.join(',') === 'activity:approvals,activity:automation,activity:usage',
      names.join(','),
    )
    check(
      '⓪ 三个 handler 都是函数',
      typeof h.get('activity:approvals') === 'function' &&
        typeof h.get('activity:automation') === 'function' &&
        typeof h.get('activity:usage') === 'function',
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

    const callA = await h.get('activity:approvals')(trustedEvent, undefined)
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
    const enCall = await h.get('activity:approvals')(trustedEvent, { locale: 'en' })
    check(
      '①b payload.locale=en ⇒ 英文 title（allow 那条是 Allowed …，拒的那条是 Denied …）',
      enCall?.ok === true &&
        enCall.value.items?.[0]?.title === 'Denied File access' &&
        enCall.value.items?.[1]?.title === 'Allowed Run a command',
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

console.log(`\nactivityIpc.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
