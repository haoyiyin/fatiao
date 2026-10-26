#!/usr/bin/env node
/**
 * ipc.selfcheck — `ideas:cards` 的纯函数层（#169 spec §4 Lane C + QA-1026 §3）。
 *
 * run:
 *   node apps/desktop/src/main/ideas/ipc.selfcheck.mjs
 *   node --import tsx apps/desktop/src/main/ideas/ipc.selfcheck.mjs   （两种都吃）
 *
 * 打的是**真** `createIdeasCardsService` + 真 `registerIdeasIpc`（通道名 + 闸门），
 * 只有「electron」被换成记录 handle 的假 ipcMain（照 activityIpc.selfcheck.mjs 的
 * 做法落一个临时 stub 文件 + registerHooks，两种跑法都能解析）。采集/派生/改写
 * 三条能力是注入的假实现 —— 本门只关心**调用次序与次数**，不重复打已由
 * rules/rewrite/cache 三门覆盖的内容。
 *
 * QA-1026 §3 改了 `ideas:cards` 的语义（打开秒开 + 后台增量更新），所以本门在原有
 * 覆盖之上补了「stale-while-revalidate」「ideas:updated 只推一次」「指纹没变 ⇒ 零
 * 模型调用」「单飞合并」「失败不动旧缓存」五组断言。**原有断言一条都没删**：
 * 被新语义取代的那几条按新语义改写（名字和覆盖点保留，注释写明迁移原因）。
 *
 * 覆盖：
 *   ⓪ 通道名精确 = `ideas:cards`（preload 按这个名字调，写错一个字母就是静默失效）。
 *   ① 不可信 sender ⇒ ok:false + E_UNTRUSTED_SENDER，且**一次采集都没发生**
 *      （闸门在读盘之前：collect/derive/rewrite/completeSimple 计数全 0）。
 *   ② 可信 sender ⇒ ok:true + `{items:[…]}`；**指纹没变**的第二次调用（QA-1026 迁移：
 *      冷启动后、还没过期）⇒ 只重采一次素材算指纹、**一次模型都不问**，items 还是
 *      上一次那份。（#177 迁移：冷启动那一次**不再同步生成** —— 第一响应是
 *      `{items:[], pending:true}` 且模型计数为 0，后台跑完才推 `ideas:updated`。）
 *   ③ `refresh:true` 不再阻塞等模型（#177）：响应立刻回来（盘上有旧卡就给旧卡，
 *      没有就 pending 空白），重算排后台，`settle()` 之后模型计数才涨。
 *   ④ 超过 1 小时 ⇒ 同一响应先回旧卡（stale:true），后台再重算（QA-1026 迁移：
 *      原来是「TTL 过期 ⇒ 同步重算」）。
 *   ⑤ 空结果不写缓存（否则会缓存一小时的空屏）：第一次空、第二次还得再生成一次。
 *   ⑥ 入参校验：`{refresh:'yes'}` / `{refresh:1}` / `[]` / `'x'` ⇒ E_INVALID_PARAMS；
 *      undefined / null / {} / {refresh:false} / {refresh:true} 都合法。
 *   ⑦ dataRoot 取不到（getter 抛 / 返回空串）⇒ E_NO_DATAROOT，不抛、不采集。
 *   ⑧ 采集抛异常 ⇒ ok:false + E_IDEAS_FAILED（信封，不是 rejected promise）。
 *      **改写**抛（#177）：冷启动那一次仍然 ok:true + pending，异常被后台队列吞掉
 *      （页面不会因为一次后台失败就永远停在空白 —— 下一次调用会再来一次）。
 *   ⑨ completeSimple 抛 / 返回 null / 回非 JSON ⇒ 第一次响应 pending 空白，settle 之后
 *      推的也是 `{items: []}`、缓存不写 —— #177 fail-closed：**绝不**把规则模板卡
 *      画到屏幕上（QA-1026 时期的「回退模板卡，不空屏」被反过来了）。
 *   ⑩ 返回值能过 structured clone（JSON 往返相等）—— IPC 的硬要求。
 *   ⑪ dismissed 过滤：卡片生成那一步就把删掉的 id 滤掉。
 *   ⑫ `ideas:dismiss`：闸门 / 入参 / dataRoot / 写盘失败。
 *   ⑬ **stale-while-revalidate**（QA-1026 §3.3）：指纹一变，同一响应立刻回旧卡 +
 *      `stale:true`，不等模型。
 *   ⑭ **ideas:updated 只推一次**：两次连打的调用合并成一次后台重算、只推一次。
 *   ⑮ **指纹没变 ⇒ 零 LLM 调用**（不 refresh 的重复调用 rewrite/complete 计数不动）。
 *   ⑯ 后台失败 ⇒ 旧缓存原样保留、不推；后台**空结果** ⇒ 仍然不写缓存，但 #177 起
 *      **会**推一次 `{items: []}`（让本来就空白的首屏能落到 Empty；有卡的页面忽略它）。
 *   ⑰ **接线**：main 的 `ideas:updated` ⇄ preload 的 `onIdeasUpdated` ⇄ 页面的订阅
 *      （坏 payload 忽略、5 分钟定时器走 refresh:false）—— 这一段读源码切片断言。
 *
 * 负向对照（§0 规则 3，报告贴原文）：
 *   - 把 `if (!hashMoved && !localeMoved && fresh)` 改成 `if (false)`（每次都后台重算）
 *     → ⑮ 红（rewrite/complete 计数涨了）。
 *   - 删掉 `scheduleRegeneration()`（变了也不重算）→ ⑬ 的后台断言 / ⑭ 红。
 *   - 把 `isFresh(disk, now, IDEAS_CACHE_TTL_MS)` 的 `fresh` 反过来（> 而不是 <）
 *     → ④ / ⑮ 红。
 *   - 把闸门 `if (!deps.isTrusted(event))` 删掉 → ① 六条断言全红。
 *   - **#177 负向对照**：把 `!disk` 分支改回 `await generate(...)`（冷启动同步生成）
 *     → ② 「第一响应 pending、settle 前模型计数为 0」两条红。
 *   - 把后台 `publish` 前面加回 `if (result.items.length === 0) return` → ⑯
 *     「空结果也推一次 {items: []}」红。
 *   - **#177 负向对照（fail-closed）**：把 `rewrite.ts#rewriteIdeas` 的失败路径改回
 *     `return raw.map(toIdeaCard)`（返回模板卡）→ ⑨ 四条（抛 / null / 非 JSON /
 *     不动旧缓存）全红。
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

  check('⑬ IDEAS_CACHE_TTL_MS 正好是 1 小时（QA-1026 §3.1）', IDEAS_CACHE_TTL_MS === 60 * 60 * 1000, String(IDEAS_CACHE_TTL_MS))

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

  /** 假指纹：素材里那个 session id 变了 hash 才变（模拟 sources.ts#hashIdeaSources）。 */
  const fakeHash = (sources) => JSON.stringify((sources?.sessions ?? []).map((s) => s.id))

  /**
   * 造一套计数依赖 + 可控时钟 + 可控「磁盘缓存」。
   *
   * `state.sourcesVersion` 是「素材当前版本」：测试用 `bumpSources()` 改动它来模拟
   * 「工作区变了」。`collect` 每次返回**当前版本**的素材，`derive` 用版本号造卡 ——
   * 所以「指纹没变」和「拿到的 items 是旧的」都能精确断言。
   *
   * `schedule` 是**手动**调度器：后台重算不会自己跑，测试显式 `await h.settle()`
   * 才执行，这样「同一响应先回旧卡」和「后台跑完推 ideas:updated」可以分开断言。
   */
  function harness(overrides = {}) {
    const calls = { collect: 0, derive: 0, rewrite: 0, complete: 0 }
    const state = { clock: 1_000_000, sourcesVersion: 1, dismissed: [], concurrentRewrites: 0, peakConcurrentRewrites: 0 }
    const disk = new Map() // dataRoot -> IdeasCachePayload（模拟 <dataRoot>/ideas/cache.json）
    const published = []
    const pending = []
    const deps = {
      isTrusted: () => true,
      getDataRoot: () => DATA_ROOT,
      getLocale: () => 'zh',
      collect: () => {
        calls.collect++
        return { ...EMPTY_SOURCES, sessions: [{ id: `s${state.sourcesVersion}`, title: `会话${state.sourcesVersion}`, updatedAt: 1, artifactCount: 0 }] }
      },
      derive: (sources) => {
        calls.derive++
        const n = Number(String(sources?.sessions?.[0]?.id ?? 's1').replace(/^s/, '')) || 1
        return [rawCard(n)]
      },
      rewrite: async (raw) => {
        calls.rewrite++
        state.concurrentRewrites++
        state.peakConcurrentRewrites = Math.max(state.peakConcurrentRewrites, state.concurrentRewrites)
        try {
          // 让后台重算真的跨几个 tick，这样「并发」才可能被观察到。
          await new Promise((resolve) => setImmediate(resolve))
          return raw.map((r) => ({
            id: r.id,
            icon: '💬',
            title: `改写 ${r.title}`,
            why: r.why,
            evidence: r.evidence,
            prompt: r.prompt,
            source: r.source,
          }))
        } finally {
          state.concurrentRewrites--
        }
      },
      completeSimple: async () => {
        calls.complete++
        return async () => ({ text: '[]' })
      },
      listDismissed: () => state.dismissed,
      now: () => state.clock,
      // ── QA-1026 §3：磁盘缓存 / 指纹 / 推送 / 调度器 全部注入 ──
      readCache: (dataRoot) => disk.get(dataRoot) ?? null,
      writeCache: (dataRoot, payload) => {
        if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) return null
        disk.set(dataRoot, payload)
        return payload
      },
      hashSources: (sources) => fakeHash(sources),
      publish: (payload) => {
        published.push(payload)
      },
      schedule: (fn) => {
        pending.push(fn)
      },
      ...overrides,
    }
    const cache = createIdeasCache()
    const service = createIdeasCardsService(deps, cache)
    const h = {
      calls,
      deps,
      cache,
      service,
      state,
      disk,
      published,
      setDismissed: (ids) => {
        state.dismissed = Array.isArray(ids) ? ids : []
      },
      getDismissed: () => state.dismissed,
      advance: (ms) => {
        state.clock += ms
      },
      now: () => state.clock,
      /** 改素材版本（= 工作区真的变了）。 */
      bumpSources: () => {
        state.sourcesVersion++
      },
      /**
       * 把手动调度器里排着的后台任务跑完（直到不再产生新的）。
       * 每个排上的 `fn()` 都是「启动一个 async loop」—— `fn()` 立刻返回，真正的
       * 生成要跨好几个 macrotask（假 rewrite 里有一次 setImmediate），所以每跑一个
       * 就空转几圈，等它落地再继续。
       */
      settle: async () => {
        const spin = async (n) => {
          for (let k = 0; k < n; k++) await new Promise((resolve) => setImmediate(resolve))
        }
        for (let i = 0; i < 200; i++) {
          if (pending.length === 0) {
            await spin(2)
            if (pending.length === 0) return
            continue
          }
          const fn = pending.shift()
          try {
            fn()
          } catch {
            /* 后台任务自己吞异常，这里只是兜底 */
          }
          await spin(8)
        }
      },
      pendingCount: () => pending.length,
    }
    /**
     * #177：冷启动是「先回 pending 空白 + 后台生成」，所以想要「盘上已经有一批卡」
     * 必须先等后台跑完。`prime()` = 第一枪 + settle，返回第一枪的响应。
     */
    h.prime = async () => {
      const res = await service(trusted, undefined)
      await h.settle()
      return res
    }
    return h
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

  // ── ② 可信 + 冷启动不阻塞，指纹没变 ⇒ 读缓存、不问模型 ────────────────────
  {
    const h = harness()
    const first = await h.service(trusted, undefined)
    check('② 可信 sender ⇒ ok:true', first?.ok === true, JSON.stringify(first))
    check('② 值是 {items:[…]}（不是裸数组）', Array.isArray(first?.value?.items) && !Array.isArray(first?.value), JSON.stringify(first?.value))
    // #177：冷启动**不**同步生成 —— 首屏立刻拿到空白 + pending，模型一枪都没开。
    check(
      '② 冷启动第一响应 = {items: [], pending: true}（#177 先不画）',
      Array.isArray(first?.value?.items) && first.value.items.length === 0 && first.value.pending === true,
      JSON.stringify(first?.value),
    )
    check(
      '② 冷启动 settle 前：采集了素材（算指纹）但派生/改写/模型计数全 0',
      h.calls.collect === 1 && h.calls.derive === 0 && h.calls.rewrite === 0 && h.calls.complete === 0,
      JSON.stringify(h.calls),
    )
    check('② 冷启动时排了且只排了一次后台重算（pending=1）', h.pendingCount() === 1, `pending=${h.pendingCount()}`)
    check('② 冷启动时还一张卡都没推（要等生成真的跑完）', h.published.length === 0, JSON.stringify(h.published))
    check('② 冷启动时磁盘上还没有缓存', !h.disk.has(DATA_ROOT), JSON.stringify([...h.disk.keys()]))

    // 后台重算跑完：一问模型、一张卡落盘、推一次 ideas:updated。
    await h.settle()
    check(
      '② 后台 settle 后：派生/改写/模型各跑了一次',
      h.calls.derive === 1 && h.calls.rewrite === 1 && h.calls.complete === 1,
      JSON.stringify(h.calls),
    )
    check('② 后台生成完写了一张卡进磁盘缓存', h.disk.has(DATA_ROOT) && h.disk.get(DATA_ROOT).items.length === 1, JSON.stringify([...h.disk.keys()]))
    check(
      '② 后台生成完推了一次 ideas:updated（页面靠它换卡）',
      h.published.length === 1 && h.published[0]?.items?.length === 1,
      JSON.stringify(h.published),
    )
    const snapshot = JSON.stringify(h.published[0].items)

    // 指纹没变、还没过期 ⇒ 秒回缓存（只重采一次素材算指纹，零模型调用）。
    h.advance(60_000)
    const second = await h.service(trusted, {})
    check('② 指纹没变 ⇒ 只重采一次素材算指纹（collect 2 → 3）', h.calls.collect === 3, JSON.stringify(h.calls))
    check('② 指纹没变 ⇒ 零模型调用（rewrite/complete 仍是 1；QA-1026 §3.3）', h.calls.rewrite === 1 && h.calls.complete === 1, JSON.stringify(h.calls))
    check('② 指纹没变 ⇒ 也不重新派生（derive 仍是 1）', h.calls.derive === 1, JSON.stringify(h.calls))
    check('② 指纹没变 ⇒ 返回的是上一次那份 items', JSON.stringify(second?.value?.items) === snapshot, JSON.stringify(second?.value?.items))
    check('② 指纹没变 ⇒ 不标 stale（这就是最新的一批）', !second?.value?.stale, JSON.stringify(second?.value))
    check('② 指纹没变 ⇒ 也不标 pending（真的有卡了，不是“还在生成”）', !second?.value?.pending, JSON.stringify(second?.value))
    check('② 指纹没变仍然 ok:true', second?.ok === true, JSON.stringify(second))
    check('② 指纹没变 ⇒ 没有任何后台任务被排上（pending=0）', h.pendingCount() === 0, `pending=${h.pendingCount()}`)

    // 边界：刚好 TTL-1ms 仍然命中（不再问模型）
    h.advance(IDEAS_CACHE_TTL_MS - 60_001 - 1)
    const edge = await h.service(trusted, undefined)
    check('② TTL 边界内（TTL-1ms）仍然命中', h.calls.rewrite === 1 && edge?.ok === true, `${JSON.stringify(h.calls)}`)
    check('② TTL 边界内也不标 stale', !edge?.value?.stale, JSON.stringify(edge?.value))
  }

  // ── ③ refresh:true 不再阻塞等模型（#177 迁移） ─────────────────────────────
  {
    const h = harness()
    const a = await h.service(trusted, undefined)
    check('③ 首刷（冷启动）collect=1：只采集算指纹', h.calls.collect === 1, JSON.stringify(h.calls))
    check('③ 首刷是 pending 空白（不等模型）', a?.value?.pending === true && a.value.items.length === 0, JSON.stringify(a?.value))

    // refresh:true（重试）：立刻回来 —— 盘上还没卡，所以是 pending 空白；模型计数不动。
    const b = await h.service(trusted, { refresh: true })
    check('③ refresh:true 响应立刻回来，不阻塞等模型（complete 仍是 0）', h.calls.complete === 0 && h.calls.rewrite === 0, JSON.stringify(h.calls))
    check('③ refresh:true 没有盘上旧卡 ⇒ pending 空白', b?.value?.pending === true && b.value.items.length === 0, JSON.stringify(b?.value))
    check('③ refresh:true 仍然是 ok:true（不是错误信封）', b?.ok === true, JSON.stringify(b))
    check('③ refresh:true 排了一次后台重算', h.pendingCount() === 1, `pending=${h.pendingCount()}`)

    // 后台跑完：模型真的问了一次，推了新卡。
    await h.settle()
    check('③ settle 之后模型才真的问了一次（complete=1）', h.calls.complete === 1 && h.calls.rewrite === 1, JSON.stringify(h.calls))
    check('③ settle 之后推了新卡', h.published.length === 1 && h.published[0].items.length > 0, JSON.stringify(h.published))

    // 盘上已经有卡了：refresh:true 仍然不阻塞，且立刻回旧卡（而不是空白）。
    h.bumpSources() // 让新的一批和旧的不一样，才能断言不是缓存那份
    const c = await h.service(trusted, { refresh: true })
    check('③ 有旧卡时 refresh:true 立刻回旧卡（不等待）', c?.value?.items?.length > 0 && !c?.value?.pending, JSON.stringify(c?.value))
    check('③ 有旧卡时 refresh:true 也没有同步问模型（complete 仍是 1）', h.calls.complete === 1, JSON.stringify(h.calls))
    const before = JSON.stringify(c.value.items)
    await h.settle()
    check('③ 后台重算完拿到的是新 items（不是缓存那份）', h.published.length === 2 && JSON.stringify(h.published[1].items) !== before, JSON.stringify(h.published.map((p) => p.items?.[0]?.id)))

    // refresh:false 等价于不刷：紧接着再刷一次后，false 那次命中缓存（零模型调用）
    const d = await h.service(trusted, { refresh: false })
    check('③ refresh:false ⇒ 走缓存（模型计数仍是 2）', h.calls.complete === 2, JSON.stringify(h.calls))
    check('③ refresh:false 返回的是最新一批（和后台推的一致）', JSON.stringify(d.value.items) === JSON.stringify(h.published[1].items), JSON.stringify(d.value.items?.map((x) => x.id)))
  }

  // ── ④ 超过 1 小时 ⇒ stale-while-revalidate（QA-1026 迁移） ───────────────
  {
    const h = harness()
    await h.prime() // 冷启动那一枪已经是 pending 空白，这里等后台把卡生成出来
    check('④ 后台首刷跑完（rewrite=1），盘上有卡了', h.calls.rewrite === 1 && h.disk.get(DATA_ROOT)?.items?.length === 1, JSON.stringify(h.calls))
    const first = await h.service(trusted, undefined)
    check('④ 紧接着命中缓存（只重采一次素材，模型计数不涨）', h.calls.collect === 3 && h.calls.rewrite === 1, JSON.stringify(h.calls))
    check('④ 命中缓存就不标 stale / pending', !first?.value?.stale && !first?.value?.pending, JSON.stringify(first?.value))

    h.advance(IDEAS_CACHE_TTL_MS + 1)
    const stale = await h.service(trusted, undefined)
    check('④ 过期 +1ms ⇒ 只重采一次素材算指纹（collect=4）', h.calls.collect === 4, JSON.stringify(h.calls))
    check('④ 过期 ⇒ 同一响应里先回旧的 items（不阻塞）', JSON.stringify(stale?.value?.items) === JSON.stringify(first.value.items), JSON.stringify(stale?.value?.items))
    check('④ 过期 ⇒ payload 带 stale:true', stale?.value?.stale === true, JSON.stringify(stale?.value))
    check('④ 过期 ⇒ 这一枪**没有**同步问模型（rewrite 仍是 1）', h.calls.rewrite === 1, JSON.stringify(h.calls))
    check('④ 过期 ⇒ 后台排了一次重算（pending=1）', h.pendingCount() === 1, `pending=${h.pendingCount()}`)

    await h.settle()
    check('④ 后台重算跑完了（rewrite 1 → 2）', h.calls.rewrite === 2, JSON.stringify(h.calls))
    const lastPush = h.published[h.published.length - 1]
    check('④ 后台重算完又推了一次 ideas:updated（现在共 2 次：首刷 + TTL）', h.published.length === 2 && Array.isArray(lastPush?.items), JSON.stringify(h.published.map((p) => p.items?.length)))
    // 新缓存落盘后，再打开就是「指纹没变 ⇒ 零模型调用」
    const after = await h.service(trusted, undefined)
    check('④ 重算后磁盘缓存已更新（不带 stale）', after?.value?.stale !== true && h.calls.rewrite === 2, JSON.stringify(after?.value))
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
    // #177：冷启动不阻塞 —— 两枪都是 pending 空白，后台各排一次（合并成一轮）。
    const a = await g.service(trusted, undefined)
    check('⑤ 冷启动（空结果）仍然 ok:true + pending 空白（信封正常）', a?.ok === true && a.value.items.length === 0 && a.value.pending === true, JSON.stringify(a))
    await g.settle()
    const b = await g.service(trusted, undefined)
    check('⑤ 空结果不写缓存 ⇒ 第二次还要再生成一次（不会缓存一小时空屏）', calls.collect === 3, `collect=${calls.collect}`)
    check('⑤ 空结果一张都没落盘', g.disk.size === 0, JSON.stringify([...g.disk.keys()]))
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
    // #177：改写抛发生在**后台队列**里，冷启动那一枪早就返回了 —— 队列吞掉异常，
    // 页面不会因为一次后台失败就收到 E_IDEAS_FAILED（也不会永远停在空白：下次再排）。
    const r2 = await rewriteThrows.service(trusted, undefined)
    check('⑧ 冷启动（rewrite 抛）⇒ 第一响应仍然 ok:true + pending 空白', r2?.ok === true && r2?.value?.pending === true, JSON.stringify(r2))
    let settledThrew = null
    try {
      await rewriteThrows.settle()
    } catch (err) {
      settledThrew = err
    }
    check('⑧ 后台改写抛 ⇒ 队列自己吞掉（settle 不抛）', settledThrew === null, settledThrew && String(settledThrew))
    check('⑧ 后台改写抛 ⇒ 真的试着生成了一次（rewrite=1）', rewriteThrows.calls.rewrite === 1, JSON.stringify(rewriteThrows.calls))
    check('⑧ 后台改写抛 ⇒ 一张卡都没推、也没落盘', rewriteThrows.published.length === 0 && rewriteThrows.disk.size === 0, JSON.stringify(rewriteThrows.published))
    check('⑧ 后台改写抛后队列没卡死（还能再排一次）', rewriteThrows.pendingCount() === 0, `pending=${rewriteThrows.pendingCount()}`)
  }

  // ── ⑨ completeSimple 失败 ⇒ 后台 settle 之后**什么都不画**（#177 fail-closed） ──
  //
  // QA-1026 时期这里断言的是「回退模板卡，不空屏」。**#177 把它反过来**：用户要求
  // 「只用 llm 生成文案，生成好了才画出来」，所以没模型 / 模型抛异常 / 返回非 JSON
  // 时必须 `rewriteIdeas → []`，后台那一轮 publish({items: []})，缓存也**不写**。
  //
  // 关键：本段用**真** `rewriteIdeas`（不是 harness 里那个假 rewrite），否则「失败
  // 路径返回模板卡」这种回归在 ipc 这一层根本看不见 —— 负向对照就是把
  // `rewrite.ts` 的 fail 路径改回 `return fallback()`，这一段会立刻红。
  {
    const { rewriteIdeas } = await import('./rewrite.ts')
    const realRewrite = (raw, complete, opts) => rewriteIdeas(raw, complete, opts)

    const h = harness({
      rewrite: (raw, complete, opts) => {
        h.calls.rewrite++
        return realRewrite(raw, complete, opts)
      },
      completeSimple: async () => {
        h.calls.complete++
        throw new Error('模型没配')
      },
    })
    const r = await h.service(trusted, undefined)
    check('⑨ completeSimple 抛 ⇒ 第一响应仍然 ok:true + pending 空白', r?.ok === true && r?.value?.pending === true, JSON.stringify(r))
    await h.settle()
    check('⑨ completeSimple 抛 ⇒ settle 之后 payload 是 {items: []}（推了空，不推模板卡）', h.published.length === 1 && Array.isArray(h.published[0].items) && h.published[0].items.length === 0, JSON.stringify(h.published))
    check('⑨ completeSimple 抛 ⇒ rewrite 仍然被调用（传 null）', h.calls.rewrite === 1, JSON.stringify(h.calls))
    check('⑨ completeSimple 抛 ⇒ 缓存文件仍然不存在（空结果不落盘）', !h.disk.has(DATA_ROOT), JSON.stringify([...h.disk.keys()]))

    // 返回 null（= 没配模型）走同一条 fail-closed 路径。
    const g = harness({
      rewrite: (raw, complete, opts) => {
        g.calls.rewrite++
        return realRewrite(raw, complete, opts)
      },
      completeSimple: async () => null,
    })
    const r2 = await g.service(trusted, undefined)
    check('⑨ completeSimple 返回 null ⇒ 第一响应 ok:true + pending 空白', r2?.ok === true && r2?.value?.pending === true, JSON.stringify(r2))
    await g.settle()
    check('⑨ completeSimple 返回 null ⇒ settle 之后也是 {items: []}（不是模板卡）', g.published.length === 1 && Array.isArray(g.published[0].items) && g.published[0].items.length === 0, JSON.stringify(g.published))
    check('⑨ completeSimple 返回 null ⇒ 缓存没被写（下次打开还会重试）', !g.disk.has(DATA_ROOT), JSON.stringify([...g.disk.keys()]))

    // 模型回了非 JSON（最典型的「生成失败」）：同样 [] —— 半个都没有。
    const k = harness({
      rewrite: (raw, complete, opts) => {
        k.calls.rewrite++
        return realRewrite(raw, complete, opts)
      },
      completeSimple: async () => async () => ({ text: '好的，这是结果：' }),
    })
    await k.service(trusted, undefined)
    await k.settle()
    check('⑨ 模型回非 JSON ⇒ settle 之后仍是 {items: []}（不把模板卡画出来）', k.published.length === 1 && k.published[0].items.length === 0, JSON.stringify(k.published))
    check('⑨ 模型回非 JSON ⇒ 缓存仍然是空的', !k.disk.has(DATA_ROOT), JSON.stringify([...k.disk.keys()]))

    // 已有旧缓存时：失败的这一轮**不许**把旧缓存改掉/清掉。
    const m = harness()
    await m.prime() // 先正常生成一份（假 rewrite 成功）
    const diskBefore = JSON.stringify(m.disk.get(DATA_ROOT))
    m.deps.rewrite = (raw, complete, opts) => {
      m.calls.rewrite++
      return realRewrite(raw, complete, opts)
    }
    m.deps.completeSimple = async () => null
    m.bumpSources()
    await m.service(trusted, {})
    await m.settle()
    check('⑨ 失败那一轮不改动磁盘缓存（旧的好卡原样留着）', JSON.stringify(m.disk.get(DATA_ROOT)) === diskBefore, '缓存被改动了')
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
    // 注意：用固定 id 的 derive，这样「删掉之后还在不在」是可断言的。
    const h = harness({ derive: () => [rawCard(1), rawCard(2), rawCard(3)] })
    // #177：冷启动首响应是 pending 空白；等后台生成完再读，才有卡可断言。
    await h.prime()
    const first = await h.service(trusted, undefined)
    const all = first.value.items
    check('⑪ 未删除时 3 张卡都在', all.length === 3, JSON.stringify(all.map((c) => c.id)))
    check('⑪ 未删除时 items 里有 session.resume:s1', all.some((c) => c.id === 'session.resume:s1'), JSON.stringify(all.map((c) => c.id)))

    h.setDismissed(['session.resume:s1'])
    const refreshed = await h.service(trusted, { refresh: true })
    const visible = refreshed.value.items
    check('⑪ 删掉之后该 id 不在结果里（refresh:true 立刻回的旧卡已经滤过）', !visible.some((c) => c.id === 'session.resume:s1'), JSON.stringify(visible.map((c) => c.id)))
    check('⑪ 其它卡还在（3 张 → 2 张，不是整页空）', visible.length === 2, JSON.stringify(visible.map((c) => c.id)))
    // #177：refresh:true 不阻塞 —— 后台真的重算一次，落盘/镜像才是过滤后的结果。
    await h.settle()
    check('⑪ 后台重算也过滤了（rewrite 1 → 2）', h.calls.rewrite === 2, JSON.stringify(h.calls))
    check('⑪ 缓存槽里存的也是过滤后的（命中缓存不会把删掉的卡吐回来）', !h.cache.items.some((c) => c.id === 'session.resume:s1'), JSON.stringify(h.cache.items.map((c) => c.id)))
    check('⑪ 磁盘缓存也是过滤后的', !(h.disk.get(DATA_ROOT)?.items ?? []).some((c) => c.id === 'session.resume:s1'), JSON.stringify(h.disk.get(DATA_ROOT)?.items?.map((c) => c.id)))
    const cached = await h.service(trusted, undefined)
    check('⑪ 紧接着命中缓存 ⇒ 仍然看不到已删的卡', !cached.value.items.some((c) => c.id === 'session.resume:s1'), JSON.stringify(cached.value.items.map((c) => c.id)))

    // QA-1026 §3：缓存活一小时，所以「删了卡 → 重新打开页面」必须立刻看不到它。
    // 命中磁盘缓存的路径也要再过一遍 dismissed（缓存里存的是生成那一刻的过滤结果）。
    {
      const g = harness({ derive: () => [rawCard(1), rawCard(2), rawCard(3)] })
      await g.prime()
      check('⑪ 缓存命中前：3 张卡都在', g.disk.get(DATA_ROOT)?.items?.length === 3, JSON.stringify(g.disk.get(DATA_ROOT)?.items?.map((c) => c.id)))
      g.setDismissed(['session.resume:s2'])
      const hit = await g.service(trusted, {}) // 指纹没变 ⇒ 直接命中缓存（零模型调用）
      check('⑪ 删卡后命中缓存 ⇒ 已删的那张不出现（缓存一小时也不会复活）', !hit.value.items.some((c) => c.id === 'session.resume:s2'), JSON.stringify(hit.value.items.map((c) => c.id)))
      check('⑪ 删卡后命中缓存 ⇒ 另外两张还在', hit.value.items.length === 2, JSON.stringify(hit.value.items.map((c) => c.id)))
      check('⑪ 删卡不触发重算（仍然是零模型调用）', g.calls.rewrite === 1, JSON.stringify(g.calls))
      check('⑪ 删卡不清缓存文件（下一次重算仍以它为 recentIds 来源）', g.disk.get(DATA_ROOT)?.items?.length === 3, JSON.stringify(g.disk.get(DATA_ROOT)?.items?.length))
    }

    // 读 dismissed 抛 ⇒ 当成空（多显示一张卡，不整页失败）
    const throwing = harness({
      listDismissed: () => {
        throw new Error('dismissed.json 坏了')
      },
    })
    await throwing.prime()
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

  // ── ⑬ stale-while-revalidate：指纹一变，同一响应立刻回旧卡 ───────────────
  {
    const h = harness()
    await h.prime()
    const first = await h.service(trusted, undefined)
    check('⑬ 基线：盘上已经是 v1 的卡', h.calls.rewrite === 1 && first.value.items[0]?.id === 'session.resume:s1', JSON.stringify(first.value.items.map((c) => c.id)))

    h.bumpSources() // 工作区变了（素材指纹会变）
    const stale = await h.service(trusted, {})
    check('⑬ 指纹变了 ⇒ 同一响应里仍然是**旧** items（不阻塞等模型）', JSON.stringify(stale?.value?.items) === JSON.stringify(first.value.items), JSON.stringify(stale?.value?.items))
    check('⑬ 指纹变了 ⇒ payload 带 stale:true', stale?.value?.stale === true, JSON.stringify(stale?.value))
    check('⑬ 指纹变了 ⇒ 这一枪没有同步问模型（rewrite 仍是 1）', h.calls.rewrite === 1, JSON.stringify(h.calls))
    check('⑬ 指纹变了 ⇒ 后台排了一次重算（pending=1，单飞）', h.pendingCount() === 1, `pending=${h.pendingCount()}`)

    await h.settle()
    const lastPush = h.published[h.published.length - 1]
    check('⑬ 后台重算完成 ⇒ 新卡是 v2 的', h.published.length === 2 && lastPush.items[0]?.id === 'session.resume:s2', JSON.stringify(h.published.map((p) => p.items?.[0]?.id)))
    check('⑬ 后台重算完成 ⇒ 磁盘缓存已经是新的一批', h.disk.get(DATA_ROOT)?.items?.[0]?.id === 'session.resume:s2', JSON.stringify(h.disk.get(DATA_ROOT)?.items?.map((c) => c.id)))
    const next = await h.service(trusted, {})
    check('⑬ 下次打开是新的那批（不带 stale，也不问模型）', JSON.stringify(next?.value?.items) === JSON.stringify(lastPush.items) && !next?.value?.stale, JSON.stringify(next?.value))
  }

  // ── ⑭ ideas:updated 只推一次（两次连打合并成一次重算） ───────────────────
  {
    const h = harness()
    await h.prime() // 建立缓存（首刷本身也会推一次）
    const publishedBefore = h.published.length
    h.bumpSources()

    // 两次「几乎同时」的 refresh:false —— 都看到 stale，都排后台
    const a = await h.service(trusted, {})
    const b = await h.service(trusted, {})
    check('⑭ 两次连打都拿到 stale:true（都不阻塞）', a?.value?.stale === true && b?.value?.stale === true, JSON.stringify([a?.value?.stale, b?.value?.stale]))
    check('⑭ 两次连打只排了一个后台任务（不并发）', h.pendingCount() === 1, `pending=${h.pendingCount()}`)

    await h.settle()
    // collect：首刷 1 + 后台首刷 1 + 两次 stale 调用各 1 + 合并后后台重算 1 = 5。
    check('⑭ 合并后只重算了一次（derive 1 → 2，collect=5）', h.calls.derive === 2 && h.calls.collect === 5, JSON.stringify(h.calls))
    check('⑭ 合并后的这一轮只推了一次 ideas:updated', h.published.length === publishedBefore + 1, `published=${h.published.length}`)
    const last = h.published[h.published.length - 1]
    check('⑭ 推的 payload 是 {items:[…]}（不是裸数组）', last && !Array.isArray(last) && Array.isArray(last.items), JSON.stringify(last))
    check('⑭ 峰值并发重算数 = 1（单飞）', h.state.peakConcurrentRewrites === 1, `peak=${h.state.peakConcurrentRewrites}`)
  }

  // ── ⑮ 指纹没变 ⇒ 零 LLM 调用（连打 N 次也一样） ─────────────────────────
  {
    const h = harness()
    await h.prime()
    const baseline = { ...h.calls }
    const publishedBefore = h.published.length
    for (let i = 0; i < 5; i++) {
      h.advance(1000)
      await h.service(trusted, {})
    }
    check('⑮ 指纹没变的 5 次调用 ⇒ rewrite 计数一次都没涨', h.calls.rewrite === baseline.rewrite, `${JSON.stringify(baseline)} → ${JSON.stringify(h.calls)}`)
    check('⑮ 指纹没变的 5 次调用 ⇒ completeSimple 计数一次都没涨', h.calls.complete === baseline.complete, `${JSON.stringify(baseline)} → ${JSON.stringify(h.calls)}`)
    check('⑮ 指纹没变的 5 次调用 ⇒ derive 计数一次都没涨', h.calls.derive === baseline.derive, `${JSON.stringify(baseline)} → ${JSON.stringify(h.calls)}`)
    check('⑮ 指纹没变的 5 次调用 ⇒ 一次后台任务都没排', h.pendingCount() === 0 && h.published.length === publishedBefore, `pending=${h.pendingCount()} published=${h.published.length}`)
    check('⑮ 每次调用仍然只采一次素材算指纹（5 次 ⇒ collect=7）', h.calls.collect === 7, JSON.stringify(h.calls))
  }

  // ── ⑯ 后台失败 / 空结果 ⇒ 旧缓存原样保留；空结果会推一次 {items: []} ─────
  {
    const h = harness()
    await h.prime()
    const diskBefore = JSON.stringify(h.disk.get(DATA_ROOT))
    const publishedBefore = h.published.length
    const seeded = await h.service(trusted, {})
    check('⑯ 基线：盘上有一张好卡', seeded.value.items.length === 1, JSON.stringify(seeded.value))

    // 让后台重算炸（改写抛）：旧缓存必须原样保留。
    h.deps.rewrite = async () => {
      h.calls.rewrite++
      throw new Error('后台改写炸了')
    }
    h.bumpSources()
    const stale = await h.service(trusted, {})
    check('⑯ 后台即将失败时仍然先把旧卡回给用户（stale:true）', stale?.value?.stale === true && JSON.stringify(stale.value.items) === JSON.stringify(seeded.value.items), JSON.stringify(stale?.value))
    await h.settle()
    check('⑯ 后台重算抛异常 ⇒ 磁盘缓存一个字节都没变', JSON.stringify(h.disk.get(DATA_ROOT)) === diskBefore, '磁盘缓存被改动了')
    check('⑯ 后台重算抛异常 ⇒ 一张卡都没推给渲染端（页面留着旧的）', h.published.length === publishedBefore, JSON.stringify(h.published))
    check('⑯ 后台抛异常后队列没卡死（还能再排一次）', h.pendingCount() === 0, `pending=${h.pendingCount()}`)

    // 让后台重算返回空（全被过滤）：缓存不能清空；#177 起会推一次 {items: []} ——
    // 本来就空白的首屏靠它落到 Empty，有卡的页面会忽略它（见 ideasPageWiring）。
    h.deps.rewrite = async () => []
    h.bumpSources()
    await h.service(trusted, {})
    await h.settle()
    check('⑯ 后台重算返回空 ⇒ 磁盘缓存仍然是好的那份（空结果不落盘）', JSON.stringify(h.disk.get(DATA_ROOT)) === diskBefore, '磁盘缓存被清空/改写了')
    check('⑯ 后台重算返回空 ⇒ 推了一次 {items: []}（#177：空白首屏要能落到 Empty）', h.published.length === publishedBefore + 1 && Array.isArray(h.published[h.published.length - 1]?.items) && h.published[h.published.length - 1].items.length === 0, JSON.stringify(h.published[h.published.length - 1]))
    const again = await h.service(trusted, {})
    check('⑯ 之后打开仍然能拿到上一批好卡（不会白屏）', Array.isArray(again?.value?.items) && again.value.items.length === 1, JSON.stringify(again?.value))
  }
// ── ⑰ 接线：main 推 `ideas:updated` → preload 暴露 → 页面订阅并忽略坏 payload ────
//
// 这一段只能读源码（渲染端/预加载脚本跑不进普通 node），做法照
// `renderer/src/ideas/ideasPageWiring.selfcheck.mjs` 的既有路子：**切片**而不是全文
// grep —— 只在 `onIdeasUpdated` 这一键的函数体 / 页面里那个 effect 里断言。
{
  const { readFileSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const here = dirname(fileURLToPath(import.meta.url))
  const preload = readFileSync(join(here, '../../preload/index.ts'), 'utf8')
  const envDts = readFileSync(join(here, '../../renderer/src/env.d.ts'), 'utf8')
  const page = readFileSync(join(here, '../../renderer/src/ideas/IdeasPage.tsx'), 'utf8')

  /** 取 `key:` 这个对象键的定义（键行 + 后续缩进更深的行）。 */
  const entryOf = (src, key) => {
    const lines = src.split('\n')
    const re = new RegExp('^(\\s*)' + key + '\\s*:')
    let start = -1
    let indent = 0
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim()
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue
      const m = re.exec(lines[i])
      if (m) {
        start = i
        indent = m[1].length
        break
      }
    }
    if (start < 0) return ''
    let end = start
    for (let j = start + 1; j < lines.length; j++) {
      const line = lines[j]
      if (line.trim() === '') continue
      if (line.length - line.trimStart().length <= indent) break
      end = j
    }
    return lines.slice(start, end + 1).join('\n')
  }

  const preloadEntry = entryOf(preload, 'onIdeasUpdated')
  check('⑰ preload 暴露 onIdeasUpdated 键（不是注释）', preloadEntry.length > 0, '没找到未注释的 onIdeasUpdated: 键')
  check("⑰ preload 订阅的 channel 精确是 'ideas:updated'", /ipcRenderer\.on\(\s*'ideas:updated'/.test(preloadEntry), preloadEntry.slice(0, 300))
  check('⑰ preload 返回取消订阅函数（removeListener 同一 channel）', /ipcRenderer\.removeListener\(\s*'ideas:updated'/.test(preloadEntry), preloadEntry.slice(0, 300))
  check('⑰ preload 把 payload 原样交给回调（不二次包装）', /cb\(payload\)/.test(preloadEntry), preloadEntry.slice(0, 300))

  check(
    '⑰ env.d.ts 的 Window.api 声明了 onIdeasUpdated',
    /onIdeasUpdated:\s*\(cb:\s*\(payload:\s*unknown\)\s*=>\s*void\)\s*=>\s*\(\)\s*=>\s*void/.test(envDts),
    (envDts.match(/onIdeasUpdated[^\n]*/) ?? ['(缺)'])[0],
  )

  // 页面：订阅 + 只接受「卡片数组」形态的 payload
  check('⑰ IdeasPage 调用了 window.api.onIdeasUpdated', /onIdeasUpdated/.test(page))
  check('⑰ IdeasPage 在 cleanup 里取消订阅（不泄漏 listener）', /const off = api\.onIdeasUpdated\(/.test(page) && /\boff\(\)/.test(page), (page.match(/.{0,60}onIdeasUpdated.{0,120}/) ?? [''])[0])
  const unwrapAt = page.indexOf('function unwrapUpdated')
  const unwrapBody = unwrapAt >= 0 ? page.slice(unwrapAt, unwrapAt + 900) : ''
  check('⑰ 页面有「payload ⇒ 卡片数组」的校验函数', unwrapAt >= 0, '没有 unwrapUpdated')
  check('⑰ 非数组 payload ⇒ 返回 null（忽略，不清空页面）', /if \(!Array\.isArray\(raw\)\) return null/.test(unwrapBody), unwrapBody.slice(0, 300))
  check('⑰ 数组里混入非对象元素 ⇒ 也返回 null（不是「尽量收下」）', /return null/.test(unwrapBody) && /typeof it !== 'object'/.test(unwrapBody), unwrapBody.slice(0, 300))
  const applyAt = page.indexOf('const applyUpdated')
  const applyBody = applyAt >= 0 ? page.slice(applyAt, page.indexOf('}, [])', applyAt) + 20) : ''
  check('⑰ 收到 null（坏 payload）⇒ 直接 return，不动卡片', /const items = unwrapUpdated\(payload\)\s*\n\s*if \(!items\) return/.test(applyBody), applyBody.slice(0, 300))
  check('⑰ 收到合法 payload ⇒ setCards + 同步 cardsRef（删除回滚用的是新一批）', /setCards\(items\)/.test(applyBody) && /cardsRef\.current = items/.test(applyBody), applyBody.slice(0, 300))

  // 5 分钟定时器必须走 refresh:false（指纹闸门），不是每次都强制重算。
  check('⑰ 5 分钟定时器调的是 load(false)（不是 load(true)）', /setInterval\(\(\) => void load\(false\)/.test(page), (page.match(/setInterval\([^)]*\)[^\n]*/) ?? ['(缺)'])[0])
  check('⑰ mount 仍然是 load(false)（暖缓存秒开）', /void load\(false\)/.test(page))
  check('⑰ 焦点/可见性刷新也是 load(false)', /if \(Date\.now\(\) - lastLoadedAtRef\.current < IDEAS_AUTO_REFRESH_MS\) return[\s\S]{0,200}?void load\(false\)/.test(page), (page.match(/lastLoadedAtRef\.current < IDEAS_AUTO_REFRESH_MS[\s\S]{0,120}/) ?? ['(缺)'])[0])
}
} finally {
  rmSync(stubDir, { recursive: true, force: true, maxRetries: 3 })
}

console.log(`\nideas/ipc.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
