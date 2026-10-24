#!/usr/bin/env node
/**
 * ipc.selfcheck — `ideas:cards` 的纯函数层（#169，spec §4 Lane C）。
 *
 * run:
 *   node apps/desktop/src/main/ideas/ipc.selfcheck.mjs
 *   node --import tsx apps/desktop/src/main/ideas/ipc.selfcheck.mjs   （两种都吃）
 *
 * 打的是**真** `createIdeasCardsService` + 真 `registerIdeasIpc`（通道名 + 闸门），
 * 只有「electron」被换成记录 handle 的假 ipcMain（照 activityIpc.selfcheck.mjs 的
 * 做法落一个临时 stub 文件 + registerHooks，两种跑法都能解析）。采集/派生/改写
 * 三条能力是注入的假实现 —— 本门只关心**调用次序与次数**，不重复打已由
 * rules/rewrite 两门覆盖的内容。
 *
 * 覆盖：
 *   ⓪ 通道名精确 = `ideas:cards`（preload 按这个名字调，写错一个字母就是静默失效）。
 *   ① 不可信 sender ⇒ ok:false + E_UNTRUSTED_SENDER，且**一次采集都没发生**
 *      （闸门在读盘之前：collect/derive/rewrite/completeSimple 计数全 0）。
 *   ② 可信 sender ⇒ ok:true + `{items:[…]}`；缓存命中（5 分钟内第二次）**不二次取
 *      sources**、不二次问模型，items 是上一次那份。
 *   ③ `refresh:true` 一定重算（collect 多跑一次，即使还在 TTL 内）。
 *   ④ TTL 过期（把 now 推过 5 分钟）⇒ 自动重算。
 *   ⑤ 空结果不写缓存（否则会缓存 5 分钟的空屏）：第一次空、第二次还得再取一次。
 *   ⑥ 入参校验：`{refresh:'yes'}` / `{refresh:1}` / `[]` / `'x'` ⇒ E_INVALID_PARAMS；
 *      undefined / null / {} / {refresh:false} / {refresh:true} 都合法。
 *   ⑦ dataRoot 取不到（getter 抛 / 返回空串）⇒ E_NO_DATAROOT，不抛、不采集。
 *   ⑧ 采集或改写抛异常 ⇒ ok:false + E_IDEAS_FAILED（信封，不是 rejected promise）。
 *   ⑨ completeSimple 抛 / 返回 null ⇒ 仍然 ok:true（回退到模板卡，不空屏）。
 *   ⑩ 返回值能过 structured clone（JSON 往返相等）—— IPC 的硬要求。
 *
 * 负向对照（§0 规则 3）：
 *   - 把 `if (!parsed.refresh && cache.at > 0 && now - cache.at < TTL …)` 这一行删掉
 *     → ② 的「缓存命中不二次取 sources」立刻红（每次调用都重采）。
 *   - 把 `if (parsed.refresh)` 当成 `if (false)`（`refresh` 不再绕过缓存）
 *     → ③ 红（refresh:true 拿到的是旧 items / collect 只跑了 1 次）。
 *   - 把闸门 `if (!deps.isTrusted(event))` 删掉 → ① 四条断言全红。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// electron 换成一个记录 handle 的临时 stub（写进临时目录再 resolve 过去）。
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-ideasIpc-stub-'))
const ELECTRON_STUB = join(stubDir, 'electronStub.mjs')
const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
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

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(ELECTRON_STUB).href, context)
    // `@fatiao/shared` 是 workspace 包（pluginsStore / hostBridge 那条链会拉进来），
    // 普通 node 解析不到它 —— 照 agentIpc.schema.selfcheck.mjs:31 的写法指到源文件。
    if (specifier === '@fatiao/shared') return nextResolve(SHARED_INDEX, context)
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') || context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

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

try {
  const { createIdeasCardsService, createIdeasCache, registerIdeasIpc, IDEAS_CACHE_TTL_MS, createIdeasDismissService } =
    await import('./ipc.ts')

  const DATA_ROOT = '/tmp/fatiao-ideas-ipc-fixture'

  /** 一张「模板卡」的假 RawIdea（够真到能被 rewrite 假实现吃）。 */
  const rawCard = (n) => ({
    id: `session.resume:s${n}`,
    title: `建议 ${n}`,
    why: `理由 ${n}`,
    evidence: [{ kind: 'session', id: `s${n}`, label: `会话 ${n}` }],
    prompt: `指令 ${n}`,
    source: 'session',
    templateId: 'session.resume',
    priority: 0,
    sortTs: 1000 - n,
  })

  const EMPTY_SOURCES = {
    sessions: [],
    artifacts: [],
    plugins: [],
    skills: [],
    runs: [],
    approvals: [],
    knowledgeBases: [],
  }

  /**
   * 造一套计数依赖 + 可控时钟。`nextTag` 让每次采集产出**不同**的 items，
   * 这样「缓存命中返回的是旧的」才可断言。
   */
  function harness(overrides = {}) {
    const calls = { collect: 0, derive: 0, rewrite: 0, complete: 0 }
    let clock = 1_000_000
    let tag = 0
    /** 「已删除」的 id；测试可改（`h.setDismissed([...])`）。 */
    let dismissed = []
    const deps = {
      isTrusted: () => true,
      getDataRoot: () => DATA_ROOT,
      getLocale: () => 'zh',
      collect: () => {
        calls.collect++
        tag++
        return { ...EMPTY_SOURCES, sessions: [{ id: `s${tag}`, title: `会话${tag}`, updatedAt: 1, artifactCount: 0 }] }
      },
      derive: () => {
        calls.derive++
        return [rawCard(tag)]
      },
      rewrite: async (raw) => {
        calls.rewrite++
        return raw.map((r) => ({
          id: r.id,
          title: `改写 ${r.title}`,
          why: r.why,
          evidence: r.evidence,
          prompt: r.prompt,
          source: r.source,
        }))
      },
      completeSimple: async () => {
        calls.complete++
        return async () => ({ text: '[]' })
      },
      listDismissed: () => dismissed,
      now: () => clock,
      ...overrides,
    }
    const cache = createIdeasCache()
    const service = createIdeasCardsService(deps, cache)
    return {
      calls,
      deps,
      cache,
      service,
      setDismissed: (ids) => {
        dismissed = Array.isArray(ids) ? ids : []
      },
      getDismissed: () => dismissed,
      advance: (ms) => {
        clock += ms
      },
      now: () => clock,
    }
  }

  const trusted = { sender: { id: 7 } }

  // ── ⓪ 通道名 + 闸门接线 ────────────────────────────────────────────────
  {
    globalThis.__ipcHandlers = new Map()
    registerIdeasIpc(() => ({ webContents: { id: 7 } }), () => DATA_ROOT)
    const h = globalThis.__ipcHandlers
    check('⓪ 注册的通道名精确是 ideas:cards', h.has('ideas:cards'), [...h.keys()].join(','))
    // batch2 §4（C2）：第二个通道是「删掉这条灵感」。
    check('⓪ 注册了 ideas:dismiss', h.has('ideas:dismiss'), [...h.keys()].join(','))
    check('⓪ 只注册这两个通道（不许偷偷多开）', h.size === 2, [...h.keys()].join(','))
    check('⓪ handler 是函数', typeof h.get('ideas:cards') === 'function')
    // 不可信 sender 走真 handler：必须被闸门挡住（不会去 import 模型链路）。
    const denied = await h.get('ideas:cards')({ sender: { id: 999 } }, undefined)
    check(
      '⓪ 真 handler 的不可信 sender ⇒ E_UNTRUSTED_SENDER',
      denied?.ok === false && denied?.fatiaoCode === 'E_UNTRUSTED_SENDER',
      JSON.stringify(denied),
    )
  }

  // ── ① 不可信 sender ⇒ 拦，且不采集 ─────────────────────────────────────
  {
    const noTrust = harness({ isTrusted: () => false })
    const res = await noTrust.service(trusted, undefined)
    check('① 不可信 sender ⇒ ok:false + E_UNTRUSTED_SENDER', res?.ok === false && res?.fatiaoCode === 'E_UNTRUSTED_SENDER', JSON.stringify(res))
    check('① 被拦时 value 不存在', res?.value === undefined, JSON.stringify(res))
    check(
      '① 被拦时一次采集/派生/改写/模型都没发生（闸门在读盘之前）',
      noTrust.calls.collect === 0 && noTrust.calls.derive === 0 && noTrust.calls.rewrite === 0 && noTrust.calls.complete === 0,
      JSON.stringify(noTrust.calls),
    )

    for (const [name, ev] of [
      ['空 event', {}],
      ['sender 是 null', { sender: null }],
      ['undefined', undefined],
    ]) {
      const h = harness({ isTrusted: (e) => Boolean(e && e.sender) })
      const r = await h.service(ev, undefined)
      check(`① ${name} ⇒ 仍被拦`, r?.ok === false && r?.fatiaoCode === 'E_UNTRUSTED_SENDER', JSON.stringify(r))
    }
  }

  // ── ② 可信 + 缓存命中 ─────────────────────────────────────────────────
  {
    const h = harness()
    const first = await h.service(trusted, undefined)
    check('② 可信 sender ⇒ ok:true', first?.ok === true, JSON.stringify(first))
    check('② 值是 {items:[…]}（不是裸数组）', Array.isArray(first?.value?.items) && !Array.isArray(first?.value), JSON.stringify(first?.value))
    check('② 第一次真的取了 sources 并问了模型', h.calls.collect === 1 && h.calls.rewrite === 1 && h.calls.complete === 1, JSON.stringify(h.calls))

    const snapshot = JSON.stringify(first.value.items)

    // TTL 内第二次（不 refresh）
    h.advance(60_000)
    const second = await h.service(trusted, {})
    check('② 缓存命中 ⇒ 不二次取 sources', h.calls.collect === 1, JSON.stringify(h.calls))
    check('② 缓存命中 ⇒ 不二次问模型', h.calls.complete === 1 && h.calls.rewrite === 1, JSON.stringify(h.calls))
    check('② 缓存命中 ⇒ 返回的是上一次那份 items', JSON.stringify(second?.value?.items) === snapshot, JSON.stringify(second?.value?.items))
    check('② 缓存命中仍然 ok:true', second?.ok === true, JSON.stringify(second))

    // 边界：刚好 TTL-1ms 仍然命中
    h.advance(IDEAS_CACHE_TTL_MS - 60_001 - 1)
    const edge = await h.service(trusted, undefined)
    check('② TTL 边界内（TTL-1ms）仍然命中', h.calls.collect === 1 && edge?.ok === true, `${JSON.stringify(h.calls)}`)
  }

  // ── ③ refresh:true 必刷 ────────────────────────────────────────────────
  {
    const h = harness()
    const a = await h.service(trusted, undefined)
    check('③ 首刷 collect=1', h.calls.collect === 1, JSON.stringify(h.calls))
    const before = JSON.stringify(a.value.items)

    const b = await h.service(trusted, { refresh: true })
    check('③ refresh:true ⇒ 重采 sources（collect=2）', h.calls.collect === 2, JSON.stringify(h.calls))
    check('③ refresh:true ⇒ 重新问模型', h.calls.complete === 2, JSON.stringify(h.calls))
    check('③ refresh:true ⇒ 拿到的是新 items（不是缓存那份）', JSON.stringify(b.value.items) !== before, JSON.stringify(b.value.items))
    check('③ refresh:true 时 ok:true 且 items 非空', b?.ok === true && b.value.items.length > 0)

    // refresh:false 等价于不刷：紧接着再刷一次后，false 那次命中缓存
    const c = await h.service(trusted, { refresh: false })
    check('③ refresh:false ⇒ 走缓存（collect 仍是 2）', h.calls.collect === 2, JSON.stringify(h.calls))
    check('③ refresh:false 返回的是 refresh 那次的结果', JSON.stringify(c.value.items) === JSON.stringify(b.value.items))
  }

  // ── ④ TTL 过期自动重算 ─────────────────────────────────────────────────
  {
    const h = harness()
    await h.service(trusted, undefined)
    h.advance(IDEAS_CACHE_TTL_MS + 1)
    await h.service(trusted, undefined)
    check('④ TTL 过期（+1ms）⇒ 自动重采（collect=2）', h.calls.collect === 2, JSON.stringify(h.calls))
  }

  // ── ⑤ 空结果不进缓存 ───────────────────────────────────────────────────
  {
    const calls = { collect: 0 }
    const g = harness({
      derive: () => [],
      rewrite: async () => [],
      collect: () => {
        calls.collect++
        return EMPTY_SOURCES
      },
    })
    const a = await g.service(trusted, undefined)
    const b = await g.service(trusted, undefined)
    check('⑤ 空结果仍然 ok:true（信封正常，渲染端显空态）', a?.ok === true && a.value.items.length === 0, JSON.stringify(a))
    check('⑤ 空结果不写缓存 ⇒ 第二次还要再取一次（不会缓存 5 分钟空屏）', calls.collect === 2, `collect=${calls.collect}`)
    check('⑤ 两次都空、都不抛', b?.ok === true && b.value.items.length === 0, JSON.stringify(b))
  }

  // ── ⑥ 入参校验 ─────────────────────────────────────────────────────────
  {
    const bad = [{ refresh: 'yes' }, { refresh: 1 }, { refresh: null }, [], 'x', 42, true]
    for (const p of bad) {
      const h = harness()
      const r = await h.service(trusted, p)
      check(`⑥ ${JSON.stringify(p)} ⇒ ok:false + E_INVALID_PARAMS`, r?.ok === false && r?.fatiaoCode === 'E_INVALID_PARAMS', JSON.stringify(r))
      check(`⑥ ${JSON.stringify(p)} ⇒ 没去采集`, h.calls.collect === 0, JSON.stringify(h.calls))
    }
    for (const good of [undefined, null, {}, { refresh: undefined }, { refresh: false }, { refresh: true }]) {
      const h = harness()
      const r = await h.service(trusted, good)
      check(`⑥ ${JSON.stringify(good) ?? 'undefined'} ⇒ ok:true（合法入参）`, r?.ok === true, JSON.stringify(r))
    }
  }

  // ── ⑦ dataRoot 取不到 ──────────────────────────────────────────────────
  {
    const throwing = harness({
      getDataRoot: () => {
        throw new Error('dataRoot 没初始化')
      },
    })
    let threw = null
    let res
    try {
      res = await throwing.service(trusted, undefined)
    } catch (err) {
      threw = err
    }
    check('⑦ getter 抛 ⇒ handler 不抛（不返 rejected promise）', threw === null, threw && String(threw))
    check('⑦ getter 抛 ⇒ ok:false + E_NO_DATAROOT', res?.ok === false && res?.fatiaoCode === 'E_NO_DATAROOT', JSON.stringify(res))
    check('⑦ getter 抛 ⇒ 没去采集', throwing.calls.collect === 0, JSON.stringify(throwing.calls))

    const empty = harness({ getDataRoot: () => '' })
    const r2 = await empty.service(trusted, undefined)
    check('⑦ dataRoot 是空串 ⇒ ok:false + E_NO_DATAROOT', r2?.ok === false && r2?.fatiaoCode === 'E_NO_DATAROOT', JSON.stringify(r2))
  }

  // ── ⑧ 采集 / 派生 / 改写抛 ⇒ 信封兜住 ─────────────────────────────────
  {
    const collectThrows = harness({
      collect: () => {
        collectThrows.calls.collect++
        throw new Error('索引文件炸了')
      },
    })
    const r1 = await collectThrows.service(trusted, undefined)
    check('⑧ collect 抛 ⇒ ok:false + E_IDEAS_FAILED（不抛给渲染端）', r1?.ok === false && r1?.fatiaoCode === 'E_IDEAS_FAILED', JSON.stringify(r1))
    check('⑧ collect 抛 ⇒ 错误信息透传', typeof r1?.message === 'string' && r1.message.includes('索引文件炸了'), JSON.stringify(r1))

    const rewriteThrows = harness({
      rewrite: async () => {
        rewriteThrows.calls.rewrite++
        throw new Error('改写炸了')
      },
    })
    const r2 = await rewriteThrows.service(trusted, undefined)
    check('⑧ rewrite 抛 ⇒ ok:false + E_IDEAS_FAILED', r2?.ok === false && r2?.fatiaoCode === 'E_IDEAS_FAILED', JSON.stringify(r2))
  }

  // ── ⑨ completeSimple 失败 ⇒ 仍然 ok:true（回退模板卡） ─────────────────
  {
    const h = harness({
      completeSimple: async () => {
        h.calls.complete++
        throw new Error('模型没配')
      },
    })
    const r = await h.service(trusted, undefined)
    check('⑨ completeSimple 抛 ⇒ 仍然 ok:true', r?.ok === true, JSON.stringify(r))
    check('⑨ completeSimple 抛 ⇒ items 非空（回退模板卡，不空屏）', r?.value?.items?.length > 0, JSON.stringify(r?.value?.items))
    check('⑨ completeSimple 抛 ⇒ rewrite 仍然被调用（传 null）', h.calls.rewrite === 1, JSON.stringify(h.calls))

    const g = harness({ completeSimple: async () => null })
    const r2 = await g.service(trusted, undefined)
    check('⑨ completeSimple 返回 null ⇒ 仍然 ok:true 且 items 非空', r2?.ok === true && r2.value.items.length > 0, JSON.stringify(r2))
  }

  // ── ⑩ structured clone ───────────────────────────────────────────────
  {
    const h = harness()
    const res = await h.service(trusted, undefined)
    const cloned = JSON.parse(JSON.stringify(res))
    check('⑩ 返回值能过 structured clone（JSON 往返相等）', JSON.stringify(cloned) === JSON.stringify(res), JSON.stringify(cloned).slice(0, 200))
  }

  // ── ⑪ dismissed 过滤：卡片生成那一步就把删掉的 id 滤掉（C2） ───────────
  {
    // 注意：harness 每次 collect 都换 tag（id 会变），所以这里先刷新拿到**本次**的 id 再删，
    // 否则断言会因为"id 本来就不在"而假绿。
    const h = harness({ derive: (sources, opts) => [rawCard(1), rawCard(2), rawCard(3)] })
    const first = await h.service(trusted, undefined)
    const all = first.value.items
    check('⑪ 未删除时 3 张卡都在', all.length === 3, JSON.stringify(all.map((c) => c.id)))
    check('⑪ 未删除时 items 里有 session.resume:s1', all.some((c) => c.id === 'session.resume:s1'), JSON.stringify(all.map((c) => c.id)))

    h.setDismissed(['session.resume:s1'])
    await h.service(trusted, { refresh: true })
    const visible = h.cache.items
    check('⑪ 删掉之后该 id 不在结果里', !visible.some((c) => c.id === 'session.resume:s1'), JSON.stringify(visible.map((c) => c.id)))
    check('⑪ 其它卡还在（3 张 → 2 张，不是整页空）', visible.length === 2, JSON.stringify(visible.map((c) => c.id)))
    check('⑪ 缓存槽里存的也是过滤后的（命中缓存不会把删掉的卡吐回来）', !h.cache.items.some((c) => c.id === 'session.resume:s1'))
    const cached = await h.service(trusted, undefined)
    check('⑪ 紧接着命中缓存 ⇒ 仍然看不到已删的卡', !cached.value.items.some((c) => c.id === 'session.resume:s1'), JSON.stringify(cached.value.items.map((c) => c.id)))

    // 读 dismissed 抛 ⇒ 当成空（多显示一张卡，不整页失败）
    const throwing = harness({
      listDismissed: () => {
        throw new Error('dismissed.json 坏了')
      },
    })
    const r = await throwing.service(trusted, undefined)
    check('⑪ listDismissed 抛 ⇒ 仍然 ok:true（卡片照常出，不白屏）', r?.ok === true && r.value.items.length > 0, JSON.stringify(r))
  }

  // ── ⑫ `ideas:dismiss`：闸门 / 入参 / dataRoot / 写盘失败 ────────────────
  {
    const makeDismiss = (overrides = {}) => {
      const writes = []
      const svc = createIdeasDismissService({
        isTrusted: () => true,
        getDataRoot: () => DATA_ROOT,
        dismiss: (root, id) => {
          writes.push({ root, id })
        },
        ...overrides,
      })
      return { svc, writes }
    }

    const ok = makeDismiss()
    const res = await ok.svc(trusted, { id: 'session.resume:s1' })
    check('⑫ 可信 + 合法 id ⇒ ok:true + {ok:true}', res?.ok === true && res.value.ok === true, JSON.stringify(res))
    check('⑫ 只写了一枪，id 原样传下去', ok.writes.length === 1 && ok.writes[0].id === 'session.resume:s1', JSON.stringify(ok.writes))
    check('⑫ 写进的是注入的 dataRoot', ok.writes[0].root === DATA_ROOT, JSON.stringify(ok.writes))

    const trimmed = makeDismiss()
    await trimmed.svc(trusted, { id: '  padded  ' })
    check('⑫ id 两侧空白被 trim（不会写出两个"不一样"的 id）', trimmed.writes[0]?.id === 'padded', JSON.stringify(trimmed.writes))

    for (const bad of [undefined, null, {}, [], 'x', 42, { id: '' }, { id: '   ' }, { id: 1 }, { id: null }]) {
      const g = makeDismiss()
      const r = await g.svc(trusted, bad)
      check(`⑫ 坏入参 ${JSON.stringify(bad) ?? 'undefined'} ⇒ E_INVALID_PARAMS`, r?.ok === false && r?.fatiaoCode === 'E_INVALID_PARAMS', JSON.stringify(r))
      check(`⑫ 坏入参 ${JSON.stringify(bad) ?? 'undefined'} ⇒ 一次盘都没写`, g.writes.length === 0)
    }

    const untrusted = makeDismiss({ isTrusted: () => false })
    const denied = await untrusted.svc({ sender: { id: 999 } }, { id: 'a' })
    check('⑫ 不可信 sender ⇒ E_UNTRUSTED_SENDER + 不写盘', denied?.ok === false && denied?.fatiaoCode === 'E_UNTRUSTED_SENDER' && untrusted.writes.length === 0, JSON.stringify(denied))

    const noRoot = makeDismiss({ getDataRoot: () => '' })
    const r2 = await noRoot.svc(trusted, { id: 'a' })
    check('⑫ dataRoot 空串 ⇒ E_NO_DATAROOT + 不写盘', r2?.ok === false && r2?.fatiaoCode === 'E_NO_DATAROOT' && noRoot.writes.length === 0, JSON.stringify(r2))

    const rootThrows = makeDismiss({
      getDataRoot: () => {
        throw new Error('没初始化')
      },
    })
    let threw = null
    let r3
    try {
      r3 = await rootThrows.svc(trusted, { id: 'a' })
    } catch (err) {
      threw = err
    }
    check('⑫ getDataRoot 抛 ⇒ handler 不抛（回 E_NO_DATAROOT 信封）', threw === null && r3?.ok === false && r3?.fatiaoCode === 'E_NO_DATAROOT', threw ? String(threw) : JSON.stringify(r3))

    const writeThrows = makeDismiss({
      dismiss: () => {
        throw new Error('磁盘满了')
      },
    })
    let threw2 = null
    let r4
    try {
      r4 = await writeThrows.svc(trusted, { id: 'a' })
    } catch (err) {
      threw2 = err
    }
    check('⑫ 写盘抛 ⇒ 不抛给渲染端（ok:false，渲染端据此回滚）', threw2 === null && r4?.ok === false, threw2 ? String(threw2) : JSON.stringify(r4))
    check('⑫ 写盘抛 ⇒ 错误信息透传', typeof r4?.message === 'string' && r4.message.includes('磁盘满了'), JSON.stringify(r4))
    check('⑫ 写盘抛 ⇒ fatiaoCode = E_IDEAS_DISMISS_FAILED', r4?.fatiaoCode === 'E_IDEAS_DISMISS_FAILED', JSON.stringify(r4))
  }
} finally {
  rmSync(stubDir, { recursive: true, force: true, maxRetries: 3 })
}

console.log(`\nideas/ipc.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
