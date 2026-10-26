#!/usr/bin/env node
/**
 * eventCopyCache.selfcheck — #177 事件行 LLM 文案的磁盘缓存（spec「Cache」）。
 *
 * run（仓库根）:
 *   node --import tsx apps/desktop/src/main/activity/eventCopyCache.selfcheck.mjs
 *
 * 打的是**真**实现：真 `./eventCopyCache.ts`（真 fs，fixture 落在 mkdtempSync 里）、
 * 真 `settings/store.ts#atomicWriteFileSync`。不 mock、不复制逻辑。
 *
 * 覆盖：
 *   ① 落盘路径 = `<dataRoot>/activity/event-copy.json`，形状逐字段 =
 *      `{ version: 2, at, locale, items:[{id,title,subtitle,emoji,fingerprint}] }`（spec 原样）。
 *   ② 往返：writeEventCopyCache → readEventCopyCache 拿到同一份 payload（深相等）。
 *   ③ 原子写：目录不存在会自己建；写完不留 `.tmp-*` 残留。
 *   ④ 读绝不抛：文件不在 / 坏 JSON / 空文件 / 形状不对（version 不对、at 不是正数、
 *      items 不是数组 / 某行缺 fingerprint / 某行 subtitle 不是字符串 / 某行缺 emoji /
 *      某行 emoji 为空 / 某行 emoji 超 16 字符）/ dataRoot 空 ⇒ 一律 null。
 *   ⑤ 空 items 不落盘：writeEventCopyCache 返回 null，磁盘上原有的缓存**原样保留**。
 *   ⑥ 指纹：sha256 hex（64 位小写十六进制）；同输入两次同值；对象换实例也同值；
 *      messageCount / artifactCount / locale / messages / id 任一变化 ⇒ 指纹变；
 *      脏输入不抛。
 *   ⑦ findEventCopy：只返回**指纹也对得上**的那一行；指纹变了 ⇒ null
 *      （这条就是「内容变了那一行作废」的可执行定义）；没有 emoji 的行 ⇒ null
 *      （画不出来的行不算命中）。
 *   ⑧ `EVENT_COPY_CACHE_VERSION === 2`（#177 addendum 2：v1 → v2 加了 emoji）。
 *   ⑨ upsert：第二次只带一行时旧行还在；同 id 的新行覆盖旧行；空 incoming 不写。
 *
 * 负向对照（改坏什么 → 哪条断言红；parent 会重放）：
 *   A. 把 `findEventCopy` 的 `item.fingerprint === fingerprint` 去掉（只比 id）
 *      → ⑦「指纹变了 ⇒ null」红（旧文案会盖在新内容上）。
 *   B. 把 `eventCopyFingerprint` 的 seed 里的 `messageCount` 去掉
 *      → ⑥「messageCount 变了 ⇒ 指纹变」红。
 *   C. 把 `writeEventCopyCache` 的 `if (!normalized) return null` 改成 `return payload`
 *      → ⑤ 两条红（空 items 也落盘）。
 *   D. 把 `readEventCopyCache` 的 try/catch 拆掉 → ④ 的坏 JSON 那条红（抛出来）。
 *   E. （#177 addendum 2）把 `EVENT_COPY_CACHE_VERSION` 留在 `1` → ①「版本 === 2」红
 *      （老 v1 缓存会被当成命中，旧文案没有 emoji）。
 *   F. 把 `isItemLike` 的 emoji 三条校验删掉 → ④「某行缺 emoji / emoji 空 / emoji 超长 ⇒ null」红
 *      + ⑦「没有 emoji 的行不算命中」红。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'

// `eventCopyCache.ts` → `settings/store.ts` 这条链会 import `@fatiao/shared`
// （workspace 包，普通 node 解析不到包名），并且源码用无扩展名相对 import，
// 所以这里同时补包名与 `.ts` 后缀（与 events.selfcheck 同一手法）。
const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.(ts|mts)$/.test(parent) && !/node_modules/.test(parent)
    if (
      fromSource &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)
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

const root = mkdtempSync(join(tmpdir(), 'fatiao-eventCopyCache-'))

try {
  const {
    EVENT_COPY_CACHE_VERSION,
    eventCopyCachePath,
    eventCopyFingerprint,
    findEventCopy,
    readEventCopyCache,
    upsertEventCopyCache,
    writeEventCopyCache,
  } = await import('./eventCopyCache.ts')

  /** 一行合法的缓存项。 */
  const item = (n = 1, over = {}) => ({
    id: `event:s1:${1000 + n}`,
    title: `生成了第 ${n} 套幻灯片`,
    subtitle: `用户要求做一套幻灯片，产出 ${n} 份`,
    // #177 addendum 2：emoji 是缓存行的必填项（LLM 给的那枚）。
    emoji: n % 2 === 1 ? '📊' : '🎃',
    fingerprint: eventCopyFingerprint({
      id: `event:s1:${1000 + n}`,
      messageCount: 2,
      artifactCount: n,
      locale: 'zh',
      messages: [`做一套幻灯片 ${n}`, '把第 2 页改一下'],
    }),
    ...over,
  })

  const payload = (over = {}) => ({
    version: 2,
    at: 1_700_000_000_000,
    locale: 'zh',
    items: [item(1), item(2)],
    ...over,
  })

  // ── ① 路径 + 形状 ─────────────────────────────────────────────────────
  {
    check('① EVENT_COPY_CACHE_VERSION === 2（spec：v1 加了 emoji）', EVENT_COPY_CACHE_VERSION === 2, String(EVENT_COPY_CACHE_VERSION))
    check(
      '① 落盘路径 = <dataRoot>/activity/event-copy.json',
      eventCopyCachePath('/x/y') === join('/x', 'y', 'activity', 'event-copy.json'),
      eventCopyCachePath('/x/y'),
    )
    const dir = join(root, 'shape')
    const written = writeEventCopyCache(dir, payload())
    check('① writeEventCopyCache 返回真正落盘的那份', written && written.version === 2, JSON.stringify(written))
    const raw = JSON.parse(readFileSync(eventCopyCachePath(dir), 'utf8'))
    check(
      '① 文件里正好四个顶层键（version/at/locale/items）',
      Object.keys(raw).sort().join(',') === 'at,items,locale,version',
      Object.keys(raw).sort().join(','),
    )
    check('① version 落盘为 2', raw.version === 2, String(raw.version))
    check('① at / locale 落盘正确', raw.at === 1_700_000_000_000 && raw.locale === 'zh', JSON.stringify([raw.at, raw.locale]))
    check('① items 是数组且两行', Array.isArray(raw.items) && raw.items.length === 2, JSON.stringify(raw.items))
    check(
      '① 每行正好五个键（id/title/subtitle/emoji/fingerprint）',
      raw.items.every((it) => Object.keys(it).sort().join(',') === 'emoji,fingerprint,id,subtitle,title'),
      JSON.stringify(raw.items.map((it) => Object.keys(it).sort().join(','))),
    )
    check(
      '① emoji 落盘原样（非空，且 <= 16 字符）',
      raw.items.every((it) => typeof it.emoji === 'string' && it.emoji.trim().length > 0 && it.emoji.length <= 16),
      JSON.stringify(raw.items.map((it) => it.emoji)),
    )
    check(
      '① 指纹是 64 位小写 sha256 hex',
      raw.items.every((it) => /^[0-9a-f]{64}$/.test(it.fingerprint)),
      JSON.stringify(raw.items.map((it) => it.fingerprint)),
    )
  }

  // ── ② 往返 ────────────────────────────────────────────────────────────
  {
    const dir = join(root, 'roundtrip')
    const written = writeEventCopyCache(dir, payload())
    const read = readEventCopyCache(dir)
    check('② write → read 拿到同一份 payload（深相等）', JSON.stringify(read) === JSON.stringify(written), JSON.stringify(read))
    check('② 读回来还是两行、文案没被改', read?.items.length === 2 && read.items[0].title === item(1).title, JSON.stringify(read?.items?.[0]))
  }

  // ── ③ 原子写：自建目录 / 无 tmp 残留 ───────────────────────────────────
  {
    const dir = join(root, 'deep', 'nested')
    check('③ 目录一开始不存在', !readdirSync(root).includes('deep'))
    const written = writeEventCopyCache(dir, payload())
    check('③ 目录不存在时 mkdir -p 之后写成功', written !== null && readEventCopyCache(dir) !== null)
    const leftovers = readdirSync(join(dir, 'activity')).filter((f) => f.includes('.tmp-'))
    check('③ 写完不留 .tmp-* 残留（原子 rename 完成）', leftovers.length === 0, leftovers.join(','))
  }

  // ── ④ 读绝不抛 ────────────────────────────────────────────────────────
  {
    const cases = [
      ['文件不存在', (d) => d],
      [
        '坏 JSON',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), '{"version":1,"items":[', 'utf8')
          return d
        },
      ],
      [
        '空文件',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), '', 'utf8')
          return d
        },
      ],
      [
        'version 不对',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), JSON.stringify({ ...payload(), version: 3 }), 'utf8')
          return d
        },
      ],
      [
        'at 不是正数',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), JSON.stringify({ ...payload(), at: 0 }), 'utf8')
          return d
        },
      ],
      [
        'items 不是数组',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), JSON.stringify({ ...payload(), items: 'nope' }), 'utf8')
          return d
        },
      ],
      [
        'items 为空数组',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), JSON.stringify({ ...payload(), items: [] }), 'utf8')
          return d
        },
      ],
      [
        '某行缺 fingerprint',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const bad = payload()
          delete bad.items[0].fingerprint
          writeFileSync(eventCopyCachePath(d), JSON.stringify(bad), 'utf8')
          return d
        },
      ],
      [
        '某行 subtitle 不是字符串',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const bad = payload()
          bad.items[0].subtitle = 42
          writeFileSync(eventCopyCachePath(d), JSON.stringify(bad), 'utf8')
          return d
        },
      ],
      [
        '某行缺 emoji',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const bad = payload()
          delete bad.items[0].emoji
          writeFileSync(eventCopyCachePath(d), JSON.stringify(bad), 'utf8')
          return d
        },
      ],
      [
        '某行 emoji 是空串',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const bad = payload()
          bad.items[0].emoji = ''
          writeFileSync(eventCopyCachePath(d), JSON.stringify(bad), 'utf8')
          return d
        },
      ],
      [
        '某行 emoji 只有空白',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const bad = payload()
          bad.items[0].emoji = '   '
          writeFileSync(eventCopyCachePath(d), JSON.stringify(bad), 'utf8')
          return d
        },
      ],
      [
        '某行 emoji 超过 16 字符',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const bad = payload()
          bad.items[0].emoji = 'x'.repeat(17)
          writeFileSync(eventCopyCachePath(d), JSON.stringify(bad), 'utf8')
          return d
        },
      ],
      [
        'v1 老缓存（整份当没有）',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          const old = payload()
          old.version = 1
          for (const it of old.items) delete it.emoji
          writeFileSync(eventCopyCachePath(d), JSON.stringify(old), 'utf8')
          return d
        },
      ],
      [
        '顶层是数组',
        (d) => {
          mkdirSync(join(d, 'activity'), { recursive: true })
          writeFileSync(eventCopyCachePath(d), '[]', 'utf8')
          return d
        },
      ],
    ]
    let i = 0
    for (const [label, seed] of cases) {
      const dir = seed(join(root, `read-bad-${i++}`))
      let threw = null
      let out
      try {
        out = readEventCopyCache(dir)
      } catch (err) {
        threw = err
      }
      check(`④ ${label} ⇒ null 且不抛`, threw === null && out === null, threw ? String(threw) : JSON.stringify(out))
    }
    for (const bad of ['', '   ', null, undefined, 42]) {
      let threw = null
      let out
      try {
        out = readEventCopyCache(bad)
      } catch (err) {
        threw = err
      }
      check(`④ dataRoot=${JSON.stringify(bad)} ⇒ null 且不抛`, threw === null && out === null, threw ? String(threw) : JSON.stringify(out))
    }
  }

  // ── ⑤ 空 items 不落盘 ──────────────────────────────────────────────────
  {
    const dir = join(root, 'no-write-empty')
    const first = writeEventCopyCache(dir, payload())
    const before = readFileSync(eventCopyCachePath(dir), 'utf8')
    const ret = writeEventCopyCache(dir, payload({ items: [] }))
    check('⑤ 空 items ⇒ writeEventCopyCache 返回 null', ret === null, JSON.stringify(ret))
    const after = readFileSync(eventCopyCachePath(dir), 'utf8')
    check('⑤ 磁盘上原有的缓存原样保留（字节不变）', before === after, 'file changed')
    check('⑤ 读回来还是上一次那两行', readEventCopyCache(dir)?.items.length === 2 && first !== null)
    check('⑤ dataRoot 空串 ⇒ 不写、返回 null', writeEventCopyCache('', payload()) === null)
  }

  // ── ⑥ 指纹 ────────────────────────────────────────────────────────────
  {
    const base = {
      id: 'event:s1:1000',
      messageCount: 2,
      artifactCount: 1,
      locale: 'zh',
      messages: ['做一套幻灯片', '把第 2 页改一下'],
    }
    const h = eventCopyFingerprint(base)
    check('⑥ 指纹是 64 位小写 sha256 hex', /^[0-9a-f]{64}$/.test(h), h)
    check(
      '⑥ 与手算 sha256(id|messageCount|artifactCount|locale|messages.join(\\n)) 一致',
      h ===
        createHash('sha256')
          .update('event:s1:1000|2|1|zh|做一套幻灯片\n把第 2 页改一下', 'utf8')
          .digest('hex'),
      h,
    )
    check('⑥ 同输入跑两次同值', eventCopyFingerprint(base) === h)
    check('⑥ 换个对象实例（同内容）也同值', eventCopyFingerprint({ ...base, messages: [...base.messages] }) === h)

    const diffs = [
      ['messageCount', { ...base, messageCount: 3 }],
      ['artifactCount', { ...base, artifactCount: 2 }],
      ['locale', { ...base, locale: 'en' }],
      ['messages', { ...base, messages: ['做一套幻灯片', '把第 3 页改一下'] }],
      ['id', { ...base, id: 'event:s1:2000' }],
    ]
    for (const [label, next] of diffs) {
      check(`⑥ ${label} 变了 ⇒ 指纹变（内容变了那一行作废）`, eventCopyFingerprint(next) !== h, JSON.stringify(next))
    }
    check(
      '⑥ 脏输入不抛且仍返回 hex',
      [null, undefined, 42, {}, { id: 42, messages: 'nope' }].every((bad) => /^[0-9a-f]{64}$/.test(eventCopyFingerprint(bad))),
      JSON.stringify([null, 42, {}].map((b) => eventCopyFingerprint(b))),
    )
  }

  // ── ⑦ findEventCopy：指纹对得上才命中 ──────────────────────────────────
  {
    const dir = join(root, 'find')
    const ID = 'event:s1:1001'
    const fpA = eventCopyFingerprint({ id: ID, messageCount: 2, artifactCount: 1, locale: 'zh', messages: ['a'] })
    writeEventCopyCache(dir, { version: 2, at: 1_700_000_000_000, locale: 'zh', items: [item(1, { fingerprint: fpA })] })
    const cache = readEventCopyCache(dir)
    const hit = findEventCopy(cache, ID, fpA)
    check('⑦ 指纹对得上 ⇒ 命中该行文案', hit !== null && hit.title === item(1).title, JSON.stringify(hit))
    check(
      '⑦ 指纹变了（内容改了）⇒ null（旧文案不许盖新内容）',
      findEventCopy(cache, ID, 'deadbeef'.repeat(8)) === null,
    )
    check('⑦ id 不存在 ⇒ null', findEventCopy(cache, 'event:missing', fpA) === null)
    check('⑦ cache 为 null / 脏 ⇒ null 且不抛', findEventCopy(null, 'event:s1:1000', fpA) === null && findEventCopy(undefined, 'x', 'y') === null)
    // #177 addendum 2：没有 emoji 的缓存行 = 画不出来 ⇒ 不算命中（宁可重写一次）。
    const noEmoji = {
      version: 2,
      at: 1_700_000_000_000,
      locale: 'zh',
      items: [item(1, { fingerprint: fpA, emoji: '' })],
    }
    check(
      '⑦ 指纹对得上但 emoji 为空 / 缺失 ⇒ null（画不出来的行不算命中）',
      findEventCopy(noEmoji, ID, fpA) === null &&
        findEventCopy({ ...noEmoji, items: [{ ...noEmoji.items[0], emoji: undefined }] }, ID, fpA) === null,
      JSON.stringify(findEventCopy(noEmoji, ID, fpA)),
    )
  }

  // ── ⑧ 版本常量与写盘不合规 ─────────────────────────────────────────────
  {
    const dir = join(root, 'bad-write')
    check('⑧ writeEventCopyCache 不合规 payload（at=0）⇒ null、不落盘', writeEventCopyCache(dir, payload({ at: 0 })) === null)
    check('⑧ 不落盘 ⇒ 读回来也是 null', readEventCopyCache(dir) === null)
  }

  // ── ⑨ upsert：按 id 合并，不全量覆盖 ──────────────────────────────────
  {
    const dir = join(root, 'upsert')
    writeEventCopyCache(dir, payload())
    const beforeIds = (readEventCopyCache(dir)?.items ?? []).map((it) => it.id).sort()
    const newer = item(3)
    const merged = upsertEventCopyCache(dir, {
      version: 2,
      at: 1_700_000_000_100,
      locale: 'zh',
      items: [newer],
    })
    const after = readEventCopyCache(dir)
    const afterIds = (after?.items ?? []).map((it) => it.id).sort()
    check('⑨ upsert 返回真正落盘的那份（含旧行 + 新行）', merged !== null && merged.items.length === 3, JSON.stringify(merged?.items?.map((it) => it.id)))
    check('⑨ 旧两行还在（不全量覆盖）', beforeIds.every((id) => afterIds.includes(id)), JSON.stringify({ beforeIds, afterIds }))
    check('⑨ 新行也在', afterIds.includes(newer.id), JSON.stringify(afterIds))
    const replaced = item(1, { title: '覆盖后的标题', subtitle: '覆盖后的副标题' })
    upsertEventCopyCache(dir, { version: 2, at: 1_700_000_000_200, locale: 'zh', items: [replaced] })
    const hit = (readEventCopyCache(dir)?.items ?? []).find((it) => it.id === replaced.id)
    check('⑨ 同 id 的新行覆盖旧行', hit?.title === '覆盖后的标题' && hit?.subtitle === '覆盖后的副标题', JSON.stringify(hit))
    check('⑨ 覆盖后仍是 3 行（没丢另外两行）', readEventCopyCache(dir)?.items.length === 3)
    const bytes = readFileSync(eventCopyCachePath(dir), 'utf8')
    const empty = upsertEventCopyCache(dir, { version: 2, at: 1_700_000_000_300, locale: 'zh', items: [] })
    check('⑨ 空 incoming ⇒ 不写、返回 null', empty === null)
    check('⑨ 空 incoming 磁盘字节不变', readFileSync(eventCopyCachePath(dir), 'utf8') === bytes)
  }
} finally {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    /* 临时目录清不掉不算失败 */
  }
}

console.log(`\neventCopyCache.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
