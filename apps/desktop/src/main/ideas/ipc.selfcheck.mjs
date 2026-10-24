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
  const { createIdeasCardsService, createIdeasCache, registerIdeasIpc, IDEAS_CACHE_TTL_MS } = await import('./ipc.ts')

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
    check('⓪ 只注册这一个通道', h.size === 1, [...h.keys()].join(','))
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
} finally {
  rmSync(stubDir, { recursive: true, force: true, maxRetries: 3 })
}

console.log(`\nideas/ipc.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
