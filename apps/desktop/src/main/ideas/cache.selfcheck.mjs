#!/usr/bin/env node
/**
 * cache.selfcheck — 灵感页磁盘缓存 + 后台重算单飞队列（QA-1026 §3 Lane C）。
 *
 * run: node --import tsx apps/desktop/src/main/ideas/cache.selfcheck.mjs   （仓库根）
 *
 * 打的是**真**实现：真 `./cache.ts`（真 fs，fixture 落在 mkdtempSync 里）、
 * 真 `./sources.ts#hashIdeaSources`。不 mock、不复制逻辑。
 *
 * 覆盖：
 *   ① 落盘路径 = `<dataRoot>/ideas/cache.json`，形状逐字段 = `{version:2, at,
 *      sourcesHash, locale, items}`（#177 从 1 升到 2：卡语义变了，v1 整份当 miss）。
 *   ② 往返：writeCache → readCache 拿到同一份 payload；items 是**深相等**。
 *   ③ 原子写：目录不存在会自己建；写盘不会留下 `.tmp-*` 残留文件。
 *   ④ 读绝不抛：文件不在 / 坏 JSON / 空文件 / 形状不对（version 不对、at 不是正数、
 *      items 不是数组、卡片缺 id / 缺 icon）/ dataRoot 空串 ⇒ 一律 null。
 *   ⑤ 空 items 不落盘：writeCache 返回 null，磁盘上原有的缓存**原样保留**。
 *   ⑥ `IDEAS_CACHE_TTL_MS` 正好 1 小时（导出值，§3.1 用户口径）。
 *   ⑦ `isFresh` 的 TTL 边界：TTL-1ms 新鲜；正好 TTL 过期；TTL+1ms 过期；
 *      at=0 / null / NaN ⇒ 不新鲜。
 *   ⑧ 指纹（`sources.ts#hashIdeaSources`）：同一份输入跑两遍 / 对象键顺序颠倒 /
 *      换进程内不同的对象实例 ⇒ 同一个 hash；任一字段变了 ⇒ hash 变；输出是
 *      40 位十六进制（sha1）。脏输入不抛。
 *   ⑨ 单飞队列（`createRegenerationQueue`）：同一 tick 连打 5 次 ⇒ 只跑 1 次；
 *      运行中再打 ⇒ 跑完补**一次**（不是 N 次）；run 抛异常 ⇒ 队列不卡死、后续还能跑；
 *      `drain()` / `busy()` 的语义。
 *
 * 负向对照（§0 规则 3，报告贴原文 + sha256）：
 *   - 把 `isFresh` 的 `now - cache.at < ttl` 改成 `<=` → ⑦「正好 TTL ⇒ 过期」红。
 *   - 把 `writeCache` 里的 `if (!normalized) return null` 改成 `return payload`
 *     （空 items 也照写）→ ⑤ 两条红。
 *   - 把 `readCache` 的 try/catch 拆掉 → ④ 的坏 JSON 那条红（抛出来）。
 *   - 把队列的 `again = true` 那行删掉（不做 dirty 补跑）→ ⑨「运行中再打补一次」红。
 *   - **#177**：把 `IDEAS_CACHE_VERSION` 留在 `1` → ① 的第一条（版本 === 2）红；
 *     同时 ① 的落盘/往返断言也跟着红（writeCache 会按旧版本归一化）。
 *   - **#177**：把 `isCardLike` 里的 icon 检查删掉 → ④ 「卡片缺 icon」那条红。
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

// `sources.ts` 那条链会拉进 store 模块（session/artifact/pluginsStore），
// 它们 import `@fatiao/shared`（workspace 包）—— 普通 node 解析不到，指到源文件。
const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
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

const root = mkdtempSync(join(tmpdir(), 'fatiao-ideasCache-'))

try {
  const {
    IDEAS_CACHE_TTL_MS,
    IDEAS_CACHE_VERSION,
    ideasCachePath,
    isFresh,
    readCache,
    writeCache,
    createRegenerationQueue,
  } = await import('./cache.ts')
  const { hashIdeaSources } = await import('./sources.ts')

  /** 一张合法的缓存卡（形状与 rules.ts#IdeaCard 一致）。 */
  const card = (n = 1) => ({
    id: `session.resume:s${n}`,
    icon: '💬',
    title: `建议 ${n}`,
    why: `理由 ${n}`,
    evidence: [{ kind: 'session', id: `s${n}`, label: `会话 ${n}` }],
    prompt: `指令 ${n}`,
    source: 'session',
  })

  const payload = (over = {}) => ({
    version: 2,
    at: 1_700_000_000_000,
    sourcesHash: 'a'.repeat(40),
    locale: 'zh',
    items: [card(1), card(2)],
    ...over,
  })

  // ── ① 路径 + 形状 ─────────────────────────────────────────────────────
  {
    // #177：版本 1 → 2（卡片语义从「规则模板卡」变成「模型生成卡」，icon 由模型给）。
    check('① IDEAS_CACHE_VERSION === 2（#177 升版）', IDEAS_CACHE_VERSION === 2, String(IDEAS_CACHE_VERSION))
    check(
      '① 落盘路径 = <dataRoot>/ideas/cache.json',
      ideasCachePath('/x/y') === join('/x', 'y', 'ideas', 'cache.json'),
      ideasCachePath('/x/y'),
    )
    const dir = join(root, 'shape')
    const written = writeCache(dir, payload())
    check('① writeCache 返回真正落盘的那份（version 2）', written && written.version === 2, JSON.stringify(written))
    const raw = JSON.parse(readFileSync(ideasCachePath(dir), 'utf8'))
    check(
      '① 文件里正好五个键（version/at/sourcesHash/locale/items）',
      Object.keys(raw).sort().join(',') === 'at,items,locale,sourcesHash,version',
      Object.keys(raw).sort().join(','),
    )
    check('① 文件里 version === 2', raw.version === 2, String(raw.version))
    check('① 文件里 at 是数字', typeof raw.at === 'number' && raw.at > 0, String(raw.at))
    check('① 文件里 sourcesHash 是字符串', typeof raw.sourcesHash === 'string' && raw.sourcesHash.length > 0, String(raw.sourcesHash))
    check('① 文件里 locale 是字符串', typeof raw.locale === 'string', String(raw.locale))
    check('① 文件里 items 是数组且非空', Array.isArray(raw.items) && raw.items.length === 2, JSON.stringify(raw.items?.length))
    check('① 数据目录是自动建的（写盘前不存在）', readdirSync(dir).includes('ideas'), readdirSync(dir).join(','))
  }

  // ── ② 往返 ────────────────────────────────────────────────────────────
  {
    const dir = join(root, 'roundtrip')
    writeCache(dir, payload())
    const got = readCache(dir)
    check('② 往返：readCache 拿回非 null', got !== null, String(got))
    check('② 往返：at 相同', got?.at === 1_700_000_000_000, String(got?.at))
    check('② 往返：sourcesHash 相同', got?.sourcesHash === 'a'.repeat(40), String(got?.sourcesHash))
    check('② 往返：locale 相同', got?.locale === 'zh', String(got?.locale))
    check('② 往返：items 深相等（顺序也一样）', JSON.stringify(got?.items) === JSON.stringify([card(1), card(2)]), JSON.stringify(got?.items))
    check('② 往返：version 仍是 2', got?.version === 2, String(got?.version))
    check('② 往返：icon 原样保留（模型自选的 emoji）', got?.items?.every((c) => typeof c.icon === 'string' && c.icon.length > 0), JSON.stringify(got?.items?.map((c) => c.icon)))
  }

  // ── ③ 原子写（不留 tmp 残留） ──────────────────────────────────────────
  {
    const dir = join(root, 'atomic')
    writeCache(dir, payload())
    writeCache(dir, payload({ at: 1_700_000_000_001 }))
    const files = readdirSync(join(dir, 'ideas'))
    check('③ 连写两次后目录里只有 cache.json（没有 .tmp-* 残留）', files.length === 1 && files[0] === 'cache.json', files.join(','))
    check('③ 第二次写的内容生效（不是半写）', readCache(dir)?.at === 1_700_000_000_001, String(readCache(dir)?.at))
    const text = readFileSync(ideasCachePath(dir), 'utf8')
    check('③ 文件内容能整体 JSON.parse（没有截断）', (() => { try { JSON.parse(text); return true } catch { return false } })())
  }

  // ── ④ 读绝不抛 ────────────────────────────────────────────────────────
  {
    const dir = join(root, 'bad')
    check('④ 文件不存在 ⇒ null（不抛）', readCache(join(root, 'nope')) === null)

    mkdirSync(join(dir, 'ideas'), { recursive: true })
    const fp = ideasCachePath(dir)

    writeFileSync(fp, '{ this is not json', 'utf8')
    check('④ 坏 JSON ⇒ null（不抛）', readCache(dir) === null)

    writeFileSync(fp, '', 'utf8')
    check('④ 空文件 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, 'null', 'utf8')
    check('④ 内容是 null ⇒ null', readCache(dir) === null)

    writeFileSync(fp, '[]', 'utf8')
    check('④ 内容是数组 ⇒ null', readCache(dir) === null)

    // #177：v1 文件（老形状：规则 emoji、可能还是模板文案）必须整份 miss ⇒ 重新生成。
    writeFileSync(fp, JSON.stringify(payload({ version: 1 })), 'utf8')
    check('④ version 不对（老的 1）⇒ null（#177：v1 缓存整份当 miss，重新生成）', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ version: 3 })), 'utf8')
    check('④ version 不对（未来的 3）⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ at: 0 })), 'utf8')
    check('④ at=0 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ at: 'x' })), 'utf8')
    check('④ at 不是数字 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: [] })), 'utf8')
    check('④ items 是空数组 ⇒ null（空结果不是可用缓存）', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: 'x' })), 'utf8')
    check('④ items 不是数组 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: [{ id: '', icon: '💬', title: 't', prompt: 'p', evidence: [] }] })), 'utf8')
    check('④ 卡片 id 是空串 ⇒ null（坏行整份作废）', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: [{ id: 'x', icon: '💬', title: 't', prompt: 'p' }] })), 'utf8')
    check('④ 卡片缺 evidence ⇒ null', readCache(dir) === null)

    // #177：icon 是缓存卡的**必填**字段（否则渲染端左列会空一格）。
    writeFileSync(fp, JSON.stringify(payload({ items: [{ id: 'x', title: 't', prompt: 'p', evidence: [] }] })), 'utf8')
    check('④ 卡片缺 icon ⇒ null（#177：没有 emoji 的卡不许进缓存）', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: [{ id: 'x', icon: '', title: 't', prompt: 'p', evidence: [] }] })), 'utf8')
    check('④ 卡片 icon 是空串 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: [{ id: 'x', icon: '   ', title: 't', prompt: 'p', evidence: [] }] })), 'utf8')
    check('④ 卡片 icon 只有空白 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ items: [{ id: 'x', icon: 42, title: 't', prompt: 'p', evidence: [] }] })), 'utf8')
    check('④ 卡片 icon 不是字符串 ⇒ null', readCache(dir) === null)

    writeFileSync(fp, JSON.stringify(payload({ sourcesHash: 42 })), 'utf8')
    check('④ sourcesHash 不是字符串 ⇒ null', readCache(dir) === null)

    check('④ dataRoot 是空串 ⇒ null（一个文件都不读）', readCache('') === null)
    check('④ dataRoot 是 null ⇒ null（不抛）', readCache(null) === null)

    // 目录是个文件（不是目录）：读不到也不能抛
    const fileAsRoot = join(root, 'fileasroot')
    writeFileSync(fileAsRoot, 'x', 'utf8')
    check('④ dataRoot 是文件路径 ⇒ null（不抛）', readCache(fileAsRoot) === null)
  }

  // ── ⑤ 空 items 不落盘（旧缓存原样保留） ────────────────────────────────
  {
    const dir = join(root, 'empty')
    const first = writeCache(dir, payload())
    check('⑤ 先写一份非空缓存', first !== null && readCache(dir)?.items.length === 2, JSON.stringify(readCache(dir)?.items?.length))
    const before = readFileSync(ideasCachePath(dir), 'utf8')

    const empty = writeCache(dir, payload({ items: [] }))
    check('⑤ 空 items ⇒ writeCache 返回 null（明确「没写」）', empty === null, JSON.stringify(empty))
    check('⑤ 空 items ⇒ 磁盘内容一个字节都没变（旧缓存保留）', readFileSync(ideasCachePath(dir), 'utf8') === before, '磁盘缓存被改动了')

    const badRoot = writeCache('', payload())
    check('⑤ dataRoot 空串 ⇒ 不写、返回 null', badRoot === null, JSON.stringify(badRoot))

    const junk = writeCache(dir, { version: 2, at: 1, sourcesHash: 'h', locale: 'zh', items: [{ id: '' }] })
    check('⑤ 卡片不合规（缺 icon / id 空）⇒ 不写、返回 null', junk === null, JSON.stringify(junk))
    check('⑤ 卡片不合规 ⇒ 磁盘内容仍然没变', readFileSync(ideasCachePath(dir), 'utf8') === before, '磁盘缓存被改动了')
  }

  // ── ⑥ TTL 常量 ────────────────────────────────────────────────────────
  {
    check('⑥ IDEAS_CACHE_TTL_MS === 60 * 60 * 1000（正好 1 小时）', IDEAS_CACHE_TTL_MS === 3_600_000, String(IDEAS_CACHE_TTL_MS))
    check('⑥ IDEAS_CACHE_TTL_MS 是有限正数', Number.isFinite(IDEAS_CACHE_TTL_MS) && IDEAS_CACHE_TTL_MS > 0)
  }

  // ── ⑦ isFresh 的 TTL 边界 ────────────────────────────────────────────
  {
    const at = 1_000_000
    const c = payload({ at })
    check('⑦ 刚写完（now === at）⇒ 新鲜', isFresh(c, at, IDEAS_CACHE_TTL_MS) === true)
    check('⑦ TTL-1ms ⇒ 仍然新鲜', isFresh(c, at + IDEAS_CACHE_TTL_MS - 1, IDEAS_CACHE_TTL_MS) === true)
    check('⑦ 正好 TTL ⇒ 过期（用户口径「1 小时算过期」）', isFresh(c, at + IDEAS_CACHE_TTL_MS, IDEAS_CACHE_TTL_MS) === false)
    check('⑦ TTL+1ms ⇒ 过期', isFresh(c, at + IDEAS_CACHE_TTL_MS + 1, IDEAS_CACHE_TTL_MS) === false)
    check('⑦ 缺省 ttl 也按 1 小时算（TTL-1ms 新鲜）', isFresh(c, at + IDEAS_CACHE_TTL_MS - 1) === true)
    check('⑦ 缺省 ttl 也按 1 小时算（正好 TTL 过期）', isFresh(c, at + IDEAS_CACHE_TTL_MS) === false)
    check('⑦ cache 是 null ⇒ 不新鲜', isFresh(null, at, IDEAS_CACHE_TTL_MS) === false)
    check('⑦ cache 是 undefined ⇒ 不新鲜', isFresh(undefined, at, IDEAS_CACHE_TTL_MS) === false)
    check('⑦ at=0 ⇒ 不新鲜', isFresh(payload({ at: 0 }), at, IDEAS_CACHE_TTL_MS) === false)
    check('⑦ now 不是有限数 ⇒ 不新鲜', isFresh(c, Number.NaN, IDEAS_CACHE_TTL_MS) === false)
    check('⑦ 自定义 ttl（10ms）也生效：now=at+9 新鲜', isFresh(c, at + 9, 10) === true)
    check('⑦ 自定义 ttl（10ms）也生效：now=at+10 过期', isFresh(c, at + 10, 10) === false)
    check('⑦ 非法 ttl（0 / NaN / 负数）退回 1 小时', isFresh(c, at + 1000, 0) === true && isFresh(c, at + 1000, Number.NaN) === true && isFresh(c, at + 1000, -5) === true)
  }

  // ── ⑧ 指纹：稳定性 + 敏感性 ───────────────────────────────────────────
  {
    const base = {
      sessions: [{ id: 's1', title: '季度复盘', updatedAt: 2000, artifactCount: 0 }],
      artifacts: [],
      plugins: [{ slug: 'models', name: '模型', enabled: true, toolsCount: 3 }],
      skills: [],
      records: [],
    }
    const h1 = hashIdeaSources(base)
    check('⑧ hash 是 40 位十六进制（sha1）', /^[0-9a-f]{40}$/.test(h1), h1)
    check('⑧ 同一份输入跑两遍 ⇒ 同一个 hash', hashIdeaSources(base) === h1)
    check('⑧ 换一个对象实例（深拷贝）⇒ 同一个 hash', hashIdeaSources(JSON.parse(JSON.stringify(base))) === h1)

    // 对象键顺序颠倒：稳定字符串化必须免疫。
    const reordered = {
      records: [],
      skills: [],
      plugins: [{ toolsCount: 3, enabled: true, name: '模型', slug: 'models' }],
      artifacts: [],
      sessions: [{ artifactCount: 0, updatedAt: 2000, title: '季度复盘', id: 's1' }],
    }
    check('⑧ 对象键顺序颠倒 ⇒ 同一个 hash（稳定字符串化）', hashIdeaSources(reordered) === h1, hashIdeaSources(reordered))

    check('⑧ 会话标题变了 ⇒ hash 变', hashIdeaSources({ ...base, sessions: [{ ...base.sessions[0], title: '别的' }] }) !== h1)
    check('⑧ 多了一条会话 ⇒ hash 变', hashIdeaSources({ ...base, sessions: [...base.sessions, { id: 's2', title: 'x', updatedAt: 1, artifactCount: 0 }] }) !== h1)
    check('⑧ 插件 toolsCount 变了 ⇒ hash 变', hashIdeaSources({ ...base, plugins: [{ ...base.plugins[0], toolsCount: 4 }] }) !== h1)
    check('⑧ 数组顺序颠倒 ⇒ hash **不同**（数组顺序本身是素材的一部分）', hashIdeaSources({ ...base, sessions: [base.sessions[0], { id: 's2', title: 'x', updatedAt: 1, artifactCount: 0 }] }) !== hashIdeaSources({ ...base, sessions: [{ id: 's2', title: 'x', updatedAt: 1, artifactCount: 0 }, base.sessions[0]] }))

    // 脏输入不抛
    const junkHashes = [hashIdeaSources(undefined), hashIdeaSources(null), hashIdeaSources(42), hashIdeaSources('x'), hashIdeaSources([]), hashIdeaSources({ a: undefined })]
    check('⑧ 脏输入不抛且都返回合法 sha1', junkHashes.every((h) => /^[0-9a-f]{40}$/.test(h)), junkHashes.join(','))
    check('⑧ undefined 和 null 的 hash 相同（都不带信息）', junkHashes[0] === junkHashes[1], `${junkHashes[0]} vs ${junkHashes[1]}`)
    check('⑧ 对象上的 undefined 键被忽略（等于没有这个键）', hashIdeaSources({ a: 1, b: undefined }) === hashIdeaSources({ a: 1 }))
  }

  // ── ⑨ 单飞队列：合并 / dirty 补跑 / 失败不卡死 ─────────────────────────
  {
    // 手动调度器：不自己跑，测试显式 flush。
    const makeQueue = (run) => {
      const scheduled = []
      const queue = createRegenerationQueue(run, { schedule: (fn) => scheduled.push(fn) })
      const flush = async () => {
        for (let i = 0; i < 200; i++) {
          if (scheduled.length === 0) {
            await new Promise((r) => setImmediate(r))
            if (scheduled.length === 0) return
            continue
          }
          const fn = scheduled.shift()
          fn()
          for (let k = 0; k < 8; k++) await new Promise((r) => setImmediate(r))
        }
      }
      return { queue, scheduled, flush }
    }

    {
      let runs = 0
      const q = makeQueue(async () => {
        runs++
        await new Promise((r) => setImmediate(r))
      })
      // 同一 tick 连打 5 次：只排 1 个调度任务、只跑 1 次。
      void q.queue.request()
      void q.queue.request()
      void q.queue.request()
      void q.queue.request()
      void q.queue.request()
      check('⑨ 同一 tick 连打 5 次 ⇒ 只排了 1 个后台任务', q.scheduled.length === 1, `scheduled=${q.scheduled.length}`)
      await q.flush()
      check('⑨ 同一 tick 连打 5 次 ⇒ run 只跑了 1 次', runs === 1, `runs=${runs}`)

      // 运行中再打：跑完补**一次**。
      let release
      const gate = new Promise((resolve) => {
        release = resolve
      })
      let runs2 = 0
      const q2 = makeQueue(async () => {
        runs2++
        await gate
      })
      const p = q2.queue.request()
      // 手动把排上的那个调度任务跑起来，让 loop 真正进到 run() 里（run 会卡在 gate 上）。
      q2.scheduled.shift()()
      await new Promise((r) => setImmediate(r))
      check('⑨ 运行中 busy() 是 true', q2.queue.busy() === true)
      void q2.queue.request()
      void q2.queue.request()
      void q2.queue.request()
      check('⑨ 运行中连打 3 次 ⇒ 没有新增调度任务（dirty 位合并）', q2.scheduled.length === 0, `scheduled=${q2.scheduled.length}`)
      release()
      await p
      check('⑨ 运行中连打 3 次 ⇒ 只补跑 1 次（runs=2，不是 4）', runs2 === 2, `runs=${runs2}`)
      check('⑨ 全部跑完 ⇒ busy() 是 false', q2.queue.busy() === false)

      // run 抛异常：不 reject 调用方、队列不卡死、后续还能跑。
      let runs3 = 0
      const q3 = makeQueue(async () => {
        runs3++
        throw new Error('生成炸了')
      })
      const p1 = q3.queue.request()
      await q3.flush()
      let threw = null
      try {
        await p1
      } catch (err) {
        threw = err
      }
      check('⑨ run 抛异常 ⇒ request() 不 reject（后台失败不冒到调用方）', threw === null, threw && String(threw))
      check('⑨ run 抛异常 ⇒ 队列回到空闲', q3.queue.busy() === false)
      const p2 = q3.queue.request()
      await q3.flush()
      await p2
      check('⑨ run 抛异常后队列还能再跑（runs=2）', runs3 === 2, `runs=${runs3}`)

      // drain：空闲时立刻 resolve。
      let resolved = false
      void q3.queue.drain().then(() => {
        resolved = true
      })
      await new Promise((r) => setImmediate(r))
      check('⑨ 空闲时 drain() 立刻 resolve', resolved === true)
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}

console.log(`\nideas/cache.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
