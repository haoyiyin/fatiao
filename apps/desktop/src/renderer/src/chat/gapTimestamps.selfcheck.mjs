#!/usr/bin/env node
/**
 * gapTimestamps.selfcheck — issue #203 lane A。
 *
 * run: node --import tsx apps/desktop/src/renderer/src/chat/gapTimestamps.selfcheck.mjs
 *      （真模块直接 import；MessageList 只读文本做形态断言，不需要渲染 React）
 *
 * 用户口径：两条消息之间隔得够久（>= 15 分钟）就在后一条之前插一条居中时间条。
 * 短格式：同一天只给时间 / 昨天 `昨天 HH:MM` / 更早 `日期 HH:MM`（跨年才带年份）。
 *
 * 为什么要有这一闸：整件事的落点一半在纯函数、一半在 JSX 里 ——
 * 阈值被改成 `>`、日历日判断被写成「减 24 小时」、分隔条被挪到 map 外面、
 * 或者有人给分隔条另起一个样式对象，都不会让别的门变红。
 *
 * 负向对照（改坏什么 → 哪条断言红；括号里是本轮实测的失败条数）：
 *   N1. `ts - prevTs >= GAP_DIVIDER_MS` 改成 `>` → ① 阈值边界红（1 条）。
 *   N2. 去掉 `prevTs <= 0 || ts <= 0` 的守卫 → ③ 红（2 条：prev=0 / 负数 prev）。
 *   N3. 允许负间隔（`Math.abs(ts - prevTs)`）→ ④「时钟回拨」红（2 条）。
 *   N4. 「昨天」改成 `now - ts < 48h` 之类的时长判断 → ⑨「两天前必须是 older」红（1 条）。
 *   N5. 时间片段改成 `hour12:true` → ⑤/⑥/⑦/⑧/⑨/⑩ 全红（14 条，en 变 `08:04 PM`）。
 *   N6. 年份恒带（或跨年不带）→ ⑦ / ⑧ / ⑩ 红（4 条）。
 *   N7. i18n 文案被写死 / 用错键（yesterday → today）→ ⑩ 红（2 条）。
 *   N8. 守卫从 `i > 0` 改成 `i >= 0`（第一条也画）→ ⑪(b)/(e) 红（3 条）。
 *   N9. `now` 改成在 map 内每次 `Date.now()` → ⑪(f) 红（3 条）。
 *   N10. 分隔条另起一个 style 对象（不复用 SESSION_STARTED_STYLE）→ ⑪(d) 红（3 条）。
 *
 * map 返回的元素必须带 key，所以分隔条与消息包在一层
 * `<React.Fragment key={m.id + '-gap'}>` 里；里面原来的 `<React.Fragment key={m.id}>`
 * 原样不动 —— 这正是 ⑪(a) 断言的「分隔条在 key={m.id} 的 Fragment 之前」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  GAP_DIVIDER_MS,
  gapDividerAbsolute,
  gapDividerParts,
  shouldShowGap,
  shouldShowGapBetween,
} from './gapTimestamps.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(HERE, rel), 'utf8')

const msgList = read('./MessageList.tsx')
const i18nSrc = read('../i18n/i18n.ts')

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

/** 与 activityPageWiring / sessionTimeHeader 同一手法：从 i18n.ts 抠出 zh / en 字典。 */
function extractObj(startMarker) {
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) throw new Error('not found: ' + startMarker)
  const open = i18nSrc.indexOf('{', s)
  let depth = 0
  let i = open
  for (; i < i18nSrc.length; i++) {
    const c = i18nSrc[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        i++
        break
      }
    }
  }
  return Function('return ' + i18nSrc.slice(open, i))()
}
const zh = extractObj('const zh: Record<MessageKey, string> = {')
const en = extractObj('const en: Record<MessageKey, string> = {')

/** i18n.ts#t 的占位符语义（`{k}` 逐个替换），只为在假 locale 上渲染同一条文案。 */
const renderDict = (dict, key, vars) => {
  let str = dict[key]
  if (str === undefined) return `MISSING(${key})`
  for (const [k, v] of Object.entries(vars ?? {})) str = str.replace(`{${k}}`, String(v))
  return str
}

// ── ① 阈值边界：14:59 不画，15:00 画（恰好等于 GAP_DIVIDER_MS 也算） ────────
{
  const NOW = new Date(2026, 9, 16, 20, 4, 0, 0).getTime()
  check('① 常量是 15 分钟', GAP_DIVIDER_MS === 15 * 60 * 1000, String(GAP_DIVIDER_MS))
  check(
    '① 14:59 的间隔不画（14*60+59 分钟）',
    shouldShowGap(NOW, NOW + (14 * 60 + 59) * 1000) === false,
    String(shouldShowGap(NOW, NOW + (14 * 60 + 59) * 1000)),
  )
  check(
    '① 恰好 15:00 的间隔画（边界含等于）',
    shouldShowGap(NOW, NOW + GAP_DIVIDER_MS) === true,
    String(shouldShowGap(NOW, NOW + GAP_DIVIDER_MS)),
  )
  check(
    '① 15:01 的间隔画',
    shouldShowGap(NOW, NOW + GAP_DIVIDER_MS + 1000) === true,
    String(shouldShowGap(NOW, NOW + GAP_DIVIDER_MS + 1000)),
  )
}

// ── ② 相同时间戳（间隔 0）不画 ─────────────────────────────────────────────
{
  const T = new Date(2026, 9, 16, 20, 4).getTime()
  check('② 相同时间戳（gap 0）不画', shouldShowGap(T, T) === false, String(shouldShowGap(T, T)))
}

// ── ③ 0 / NaN / 负数时间戳（任一侧）都不画 ────────────────────────────────
{
  const T = new Date(2026, 9, 16, 20, 4).getTime()
  const BIG = T + 60 * 60 * 1000
  check('③ prev=0 不画', shouldShowGap(0, BIG) === false, String(shouldShowGap(0, BIG)))
  check('③ ts=0 不画', shouldShowGap(T, 0) === false, String(shouldShowGap(T, 0)))
  check('③ prev=NaN 不画', shouldShowGap(NaN, BIG) === false, String(shouldShowGap(NaN, BIG)))
  check('③ ts=NaN 不画', shouldShowGap(T, NaN) === false, String(shouldShowGap(T, NaN)))
  check('③ 负数 prev 不画', shouldShowGap(-1, BIG) === false, String(shouldShowGap(-1, BIG)))
  check('③ 负数 ts 不画', shouldShowGap(T, -1) === false, String(shouldShowGap(T, -1)))
  check('③ Infinity 不画', shouldShowGap(T, Infinity) === false, String(shouldShowGap(T, Infinity)))
  check('③ undefined 不画', shouldShowGap(T, undefined) === false, String(shouldShowGap(T, undefined)))
}

// ── ④ 时钟回拨（prev > ts）：负间隔 => false，永远不画 ─────────────────────
{
  const T = new Date(2026, 9, 16, 20, 4).getTime()
  check('④ 时间戳倒退（prev > ts）不画', shouldShowGap(T, T - 60 * 60 * 1000) === false, String(shouldShowGap(T, T - 60 * 60 * 1000)))
  check('④ 倒退 1 天也不画（不是取绝对值）', shouldShowGap(T, T - 24 * 60 * 60 * 1000) === false, String(shouldShowGap(T, T - 24 * 60 * 60 * 1000)))
}

// 固定 now：2026-10-16 20:04 本地时间 —— 所有分支都钉在这个钟上。
const NOW = new Date(2026, 9, 16, 20, 4, 0, 0).getTime()
const SAME_DAY_2004 = new Date(2026, 9, 16, 20, 4, 0, 0).getTime()
const YESTERDAY_0905 = new Date(2026, 9, 15, 9, 5, 0, 0).getTime()
const OLDER_SAME_YEAR = new Date(2026, 9, 10, 9, 0, 0, 0).getTime()
const OLDER_PREV_YEAR = new Date(2025, 11, 30, 22, 0, 0, 0).getTime()

// ── ⑤ 同一天 => kind 'time'，24 小时制 HH:MM（不是 08:04 PM） ──────────────
{
  const enParts = gapDividerParts(SAME_DAY_2004, NOW, 'en')
  const zhParts = gapDividerParts(SAME_DAY_2004, NOW, 'zh')
  check("⑤ 同一天 => kind 'time'", enParts.kind === 'time', JSON.stringify(enParts))
  check('⑤ en 时间是 24 小时制 20:04（不是 08:04 PM）', enParts.time === '20:04', JSON.stringify(enParts))
  check('⑤ zh 时间同样 20:04', zhParts.time === '20:04', JSON.stringify(zhParts))
  check('⑤ 同一天不带 date 字段（shape 是 {kind,time}）', !('date' in enParts), JSON.stringify(enParts))
  const early = gapDividerParts(new Date(2026, 9, 16, 9, 5).getTime(), NOW, 'en')
  check('⑤ 同一天早上的 09:05 仍是 24 小时制', early.kind === 'time' && early.time === '09:05', JSON.stringify(early))
}

// ── ⑥ 前一天 => kind 'yesterday' ──────────────────────────────────────────
{
  const enParts = gapDividerParts(YESTERDAY_0905, NOW, 'en')
  const zhParts = gapDividerParts(YESTERDAY_0905, NOW, 'zh')
  check("⑥ 前一天 => kind 'yesterday'", enParts.kind === 'yesterday', JSON.stringify(enParts))
  check('⑥ 昨天的 HH:MM 也走 24 小时制', enParts.time === '09:05', JSON.stringify(enParts))
  check('⑥ zh 也是 yesterday 分支', zhParts.kind === 'yesterday', JSON.stringify(zhParts))
  check('⑥ 昨天不带 date 字段', !('date' in enParts), JSON.stringify(enParts))
}

// ── ⑦ 更早 => kind 'older'；同年不带年份 ──────────────────────────────────
{
  const enParts = gapDividerParts(OLDER_SAME_YEAR, NOW, 'en')
  const zhParts = gapDividerParts(OLDER_SAME_YEAR, NOW, 'zh')
  check("⑦ 更早 => kind 'older'", enParts.kind === 'older', JSON.stringify(enParts))
  check('⑦ en 同年短日期 = Oct 10（无年份）', enParts.kind === 'older' && enParts.date === 'Oct 10', JSON.stringify(enParts))
  check('⑦ zh 同年短日期 = 10月10日（无年份）', zhParts.kind === 'older' && zhParts.date === '10月10日', JSON.stringify(zhParts))
  check('⑦ older 的 time 也是 24 小时制 09:00', enParts.kind === 'older' && enParts.time === '09:00', JSON.stringify(enParts))
  check('⑦ 同年日期里没有 4 位年份', enParts.kind === 'older' && !/20\d\d/.test(enParts.date), JSON.stringify(enParts))
}

// ── ⑧ 跨年 => 年份必须渲染出来 ────────────────────────────────────────────
{
  const enParts = gapDividerParts(OLDER_PREV_YEAR, NOW, 'en')
  const zhParts = gapDividerParts(OLDER_PREV_YEAR, NOW, 'zh')
  check("⑧ 跨年仍是 kind 'older'", enParts.kind === 'older', JSON.stringify(enParts))
  check('⑧ en 跨年带年份 = Dec 30, 2025', enParts.kind === 'older' && enParts.date === 'Dec 30, 2025', JSON.stringify(enParts))
  check('⑧ zh 跨年也带年份', zhParts.kind === 'older' && /2025/.test(zhParts.date), JSON.stringify(zhParts))
  check('⑧ 跨年的 time 也正确（22:00）', enParts.kind === 'older' && enParts.time === '22:00', JSON.stringify(enParts))
}

// ── ⑨ 本地日历日边界：23:55 -> 00:05 跨本地午夜 ────────────────────────────
//
// 这一组是「日历日」而不是「减 24 小时」的判别器：00:05 看 23:55 只隔了 10 分钟，
// 但它落在**上一个本地日历日**，所以格式化出来必须是 'yesterday' —— 按
// `now - ts < 24h => today` 写的实现会在这里给出 'time'。反过来，同一对时间戳
// 之间只有 10 分钟，本来就不该画分隔条；分支正确性与是否绘制无关。
{
  const P1 = new Date(2026, 9, 15, 23, 55).getTime() // 昨天的 23:55
  const P2 = new Date(2026, 9, 16, 0, 5).getTime() // 今天的 00:05
  const NOW_0005 = P2
  // 10 分钟的间隔本来就不画分隔条 —— 但分支判断必须仍然正确。
  check('⑨ 23:55 -> 00:05 只隔 10 分钟，不画分隔条', shouldShowGap(P1, P2) === false, String(shouldShowGap(P1, P2)))
  // 对照组：这段「不到 24 小时」的时长，若按 now-ts<24h 实现会判错成 today。
  const hoursApart = (NOW_0005 - P1) / 3600000
  check('⑨ 该例子确实不到 24 小时（时长减法会判错成 today）', hoursApart < 24, String(hoursApart))
  const partsZh = gapDividerParts(P1, NOW_0005, 'zh')
  const partsEn = gapDividerParts(P1, NOW_0005, 'en')
  check("⑨ 23:55 对 now=00:05 解析成 'yesterday'（本地日历日，不是时长）", partsZh.kind === 'yesterday', JSON.stringify(partsZh))
  check('⑨ en 同样是 yesterday（不是 UTC 日）', partsEn.kind === 'yesterday', JSON.stringify(partsEn))
  check('⑨ 跨午夜后时间仍是 24 小时制 23:55', partsZh.kind === 'yesterday' && partsZh.time === '23:55', JSON.stringify(partsZh))
  // 午夜之前（now 也在同一天 23:59）则是 'time' —— 证明判的是日历日不是固定偏移。
  const SAME_LATE = gapDividerParts(P1, new Date(2026, 9, 15, 23, 59).getTime(), 'en')
  check("⑨ 同一天 23:55 对 now=23:59 仍是 'time'", SAME_LATE.kind === 'time', JSON.stringify(SAME_LATE))
  // 判别器：两天前的 23:55 对 now=今天 00:05 —— 只隔了 ~24h10m（< 48h），
  // 但它是**两个**日历日之前，必须是 'older'；任何「时长 < 48h 就算昨天」的实现会红。
  const TWO_DAYS_BACK = new Date(2026, 9, 14, 23, 55).getTime()
  const twoDaysParts = gapDividerParts(TWO_DAYS_BACK, P2, 'en')
  check('⑨ 两天前的 23:55（时长 < 48h）必须是 older，不是 yesterday', twoDaysParts.kind === 'older', JSON.stringify(twoDaysParts))
}

// ── ⑩ 真字典 + 真渲染：zh / en 三种 kind 的完整文案 ───────────────────────
{
  /**
   * 从 MessageList.tsx 里抠出真实的 gapDividerCopy，注入真字典渲染 ——
   * 这样「用哪条键、传哪个占位符」都由出厂代码决定，不是本文件复述一遍。
   */
  const start = msgList.indexOf('function gapDividerCopy(')
  assert.ok(start >= 0, 'gapDividerCopy not found in MessageList.tsx')
  const open = msgList.indexOf('{', start)
  let depth = 0
  let end = open
  for (; end < msgList.length; end++) {
    const c = msgList[end]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        end++
        break
      }
    }
  }
  const body = msgList.slice(start, end)
  check('⑩ 找到 MessageList 里的 gapDividerCopy（文案不是写死在 JSX 里）', body.length > 0, body.slice(0, 80))
  const src = body.replace(
    /\(ts: number, now: number, locale: string\): string/,
    '(ts, now, locale)',
  )
  const make = (dict, localeName) =>
    Function(
      'gapDividerParts',
      't',
      `${src}\nreturn gapDividerCopy`,
    )(
      gapDividerParts,
      (locale, key, vars) => renderDict(dict, key, vars),
    )

  const copyZh = make(zh)
  const copyEn = make(en)

  // zh
  check("⑩ zh today = `20:04`（纯 {time}）", copyZh(SAME_DAY_2004, NOW, 'zh') === '20:04', JSON.stringify(copyZh(SAME_DAY_2004, NOW, 'zh')))
  check('⑩ zh yesterday = `昨天 09:05`', copyZh(YESTERDAY_0905, NOW, 'zh') === '昨天 09:05', JSON.stringify(copyZh(YESTERDAY_0905, NOW, 'zh')))
  check('⑩ zh older = `10月10日 09:00`', copyZh(OLDER_SAME_YEAR, NOW, 'zh') === '10月10日 09:00', JSON.stringify(copyZh(OLDER_SAME_YEAR, NOW, 'zh')))
  check('⑩ zh older 跨年带年份', /2025/.test(copyZh(OLDER_PREV_YEAR, NOW, 'zh')), JSON.stringify(copyZh(OLDER_PREV_YEAR, NOW, 'zh')))
  // en
  check("⑩ en today = `20:04`（不是 08:04 PM）", copyEn(SAME_DAY_2004, NOW, 'en') === '20:04', JSON.stringify(copyEn(SAME_DAY_2004, NOW, 'en')))
  check('⑩ en yesterday = `Yesterday 09:05`', copyEn(YESTERDAY_0905, NOW, 'en') === 'Yesterday 09:05', JSON.stringify(copyEn(YESTERDAY_0905, NOW, 'en')))
  check('⑩ en older = `Oct 10 at 09:00`', copyEn(OLDER_SAME_YEAR, NOW, 'en') === 'Oct 10 at 09:00', JSON.stringify(copyEn(OLDER_SAME_YEAR, NOW, 'en')))
  check('⑩ en older 跨年 = `Dec 30, 2025 at 22:00`', copyEn(OLDER_PREV_YEAR, NOW, 'en') === 'Dec 30, 2025 at 22:00', JSON.stringify(copyEn(OLDER_PREV_YEAR, NOW, 'en')))

  // 三份文案本身：占位符与措辞钉死（键由 Lane B 落 i18n.ts，缺了就是 EXTERNAL）。
  check("⑩ zh today === '{time}'", zh['chat.gapDivider.today'] === '{time}', JSON.stringify(zh['chat.gapDivider.today']))
  check("⑩ zh yesterday === '昨天 {time}'", zh['chat.gapDivider.yesterday'] === '昨天 {time}', JSON.stringify(zh['chat.gapDivider.yesterday']))
  check("⑩ zh older === '{date} {time}'", zh['chat.gapDivider.older'] === '{date} {time}', JSON.stringify(zh['chat.gapDivider.older']))
  check("⑩ en today === '{time}'", en['chat.gapDivider.today'] === '{time}', JSON.stringify(en['chat.gapDivider.today']))
  check("⑩ en yesterday === 'Yesterday {time}'", en['chat.gapDivider.yesterday'] === 'Yesterday {time}', JSON.stringify(en['chat.gapDivider.yesterday']))
  check("⑩ en older === '{date} at {time}'", en['chat.gapDivider.older'] === '{date} at {time}', JSON.stringify(en['chat.gapDivider.older']))
  check('⑩ zh 不是裸英文（older 里没有 ` at `）', !/ at \{time\}/.test(zh['chat.gapDivider.older']), JSON.stringify(zh['chat.gapDivider.older']))
  check('⑩ 三个键都进了 MessageKey 白名单', /\|\s*'chat\.gapDivider\.today'/.test(i18nSrc) && /\|\s*'chat\.gapDivider\.yesterday'/.test(i18nSrc) && /\|\s*'chat\.gapDivider\.older'/.test(i18nSrc), 'union entries missing')

  // title 用的绝对时间：只要不是空/不是 key 本身即可（不钉具体 clDR 措辞）。
  const abs = gapDividerAbsolute(OLDER_SAME_YEAR, 'en')
  check('⑩ title 绝对时间非空且不是键名', typeof abs === 'string' && abs.length > 0 && abs !== 'chat.gapDivider.older', JSON.stringify(abs))
}

// ── ⑪ MessageList 源码形态：分隔条在 map 里、被 i > 0 守住、复用样式 ──────
{
  const mapAt = msgList.indexOf('{paintMessages.map(')
  const dividerAt = msgList.indexOf('className="ft-gap-divider"')
  check('⑪ 存在 paintMessages.map 循环', mapAt >= 0, String(mapAt))
  check('⑪ 存在 ft-gap-divider 元素', dividerAt >= 0, String(dividerAt))
  // (a) 分隔条在 map 体内（map 起点之后、紧邻的 React.Fragment key={m.id} 之前）
  const fragAt = msgList.indexOf('<React.Fragment key={m.id}>', mapAt)
  check(
    '⑪(a) 分隔条画在 paintMessages.map 的循环体里',
    mapAt >= 0 && dividerAt > mapAt && fragAt > dividerAt,
    `map=${mapAt} divider=${dividerAt} fragment=${fragAt}`,
  )
  check(
    '⑪(a) 分隔条在 <React.Fragment key={m.id}> 之前（先时间条，后消息）',
    fragAt > dividerAt,
    `divider=${dividerAt} fragment=${fragAt}`,
  )
  // (b) 守卫表达式：抠出来在假 i 上求值（先按放宽的形状抠，行为断言才能抓住 `i >= 0`）
  const guardLoose = msgList.match(/i\s*>=\s*0 && shouldShowGapBetween\(prevRealMessage\[i\], m\)/)
  const guardExact = msgList.match(/i > 0 && shouldShowGapBetween\(prevRealMessage\[i\], m\)/)
  check('⑪(b) 守卫是 `i > 0 && shouldShowGapBetween(prevRealMessage[i], m)`', guardExact != null, (msgList.match(/i >=? 0 &&[\s\S]{0,90}/) ?? [''])[0].replace(/\s+/g, ' '))
  const guardMatch = guardLoose ?? guardExact
  if (guardMatch) {
    const big = 60 * 60 * 1000
    const evalGuard = Function('i', 'prevRealMessage', 'm', 'shouldShowGapBetween', `return (${guardMatch[0]})`)
    // 上一行是真实时间戳（0 本来就会被 shouldShowGap 否掉，不是本条的对照组）。
    // 数组用 Proxy 兜住 i-1 === -1：守卫被放宽成 `i >= 0` 时不该在这里崩，
    // 而要如实返回 true，让 ⑪(e) 的第一条红出来。
    const row = (ts) => ({ createdAt: ts, role: 'user' })
    const rows = new Proxy([row(1 * big), row(3 * big)], {
      get: (t, k) => (typeof k === 'string' && /^-?\d+$/.test(k) ? row(1 * big) : t[k]),
    })
    const cur = row(5 * big)
    check('⑪(e) i === 0 时守卫为假（第一条永远不画）', evalGuard(0, rows, cur, shouldShowGapBetween) === false, String(evalGuard(0, rows, cur, shouldShowGapBetween)))
    check('⑪(e) i === 1 且间隔够久时守卫为真', evalGuard(1, rows, cur, shouldShowGapBetween) === true, String(evalGuard(1, rows, cur, shouldShowGapBetween)))
    check('⑪(e) 源码里没有 `i >= 0 && …` 这种放宽的守卫', !/i >= 0 &&/.test(msgList), 'loosened guard')
  }
  // (c) 类名 + a11y
  check('⑪(c) className="ft-gap-divider"', msgList.includes('className="ft-gap-divider"'), 'missing class')
  check('⑪(c) role="separator"', /className="ft-gap-divider"[\s\S]{0,120}role="separator"/.test(msgList), 'missing role')
  check('⑪(c) 类名与首行时间戳区分得开（ft-session-started-at 仍然只有一处，且分隔条用它自己的类）', msgList.includes('className="ft-gap-divider"') && (msgList.match(/className="ft-session-started-at"/g) ?? []).length === 1, 'classnames drifted')
  check('⑪(c) title 用绝对时间（gapDividerAbsolute）', /className="ft-gap-divider"[\s\S]{0,200}title=\{gapDividerAbsolute\(/.test(msgList), 'title missing')
  // (d) 复用 SESSION_STARTED_STYLE，不许第二个样式对象
  const styleDefs = msgList.match(/:\s*CSSProperties\s*=\s*\{/g) ?? []
  check('⑪(d) 全文件只有一个 CSSProperties 样式对象', styleDefs.length === 1, `count=${styleDefs.length}`)
  check(
    '⑪(d) 分隔条复用 SESSION_STARTED_STYLE',
    /className="ft-gap-divider"[\s\S]{0,120}style=\{SESSION_STARTED_STYLE\}/.test(msgList),
    (msgList.match(/className="ft-gap-divider"[\s\S]{0,140}/) ?? [''])[0].replace(/\s+/g, ' '),
  )
  check('⑪(d) 没有第二份（gap/dividers）样式常量', !/GAP[A-Z_]*STYLE|DIVIDER_STYLE/.test(msgList), 'second style object')
  // (f) 一次 render 只读一次钟
  const clocks = msgList.match(/Date\.now\(\)/g) ?? []
  const nowAt = msgList.indexOf('const now = Date.now()')
  check('⑪(f) 组件体里只读一次钟（`const now = Date.now()`）', nowAt >= 0, String(nowAt))
  check('⑪(f) 钟的读取在 map 之前（不在循环体里）', nowAt >= 0 && nowAt < mapAt, `now=${nowAt} map=${mapAt}`)
  check('⑪(f) map 体内没有 Date.now()', mapAt >= 0 && msgList.indexOf('Date.now()', mapAt) === -1, 'clock read inside map')
  check('⑪(f) 分隔条用的是 hoist 出来的 now', /gapDividerCopy\(m\.createdAt, now, locale\)/.test(msgList), 'divider does not use hoisted now')
  check('⑪(f) `const now = Date.now()` 全文件只出现一次', (msgList.match(/const now = Date\.now\(\)/g) ?? []).length === 1, `count=${(msgList.match(/const now = Date\.now\(\)/g) ?? []).length}`)
  check('⑪(f) 组件体里没有第二处用来画分隔条的钟', clocks.length - (msgList.match(/const now = Date\.now\(\)/g) ?? []).length <= 1, `Date.now() count=${clocks.length}（插件卡片 id 兜底那处是既有代码）`)
  // 纯模块被真正接线（不是写完就放着）
  check('⑪ 从 ./gapTimestamps 引入 shouldShowGap / gapDividerParts', /import \{[^}]*shouldShowGap[^}]*\} from '\.\/gapTimestamps'/.test(msgList) && /import \{[^}]*gapDividerParts[^}]*\} from '\.\/gapTimestamps'/.test(msgList), (msgList.match(/from '\.\/gapTimestamps'/) ?? [''])[0])
}

// ── ⑫ 真实列表上下文：工具行 / 同一轮对话里不许插分隔条 ──────────────────────
// win-arm64 真机复现：一次 assistant 轮次里 terminal 工具跑了 40 分钟，分隔条被插到
// 两个工具行中间（用户看到「同一句话中间冒出一个时间」）。判 gap 必须跳过工具行，
// 并且同一 turnId / runId 的行之间永远不画。真实消息之间的长间隔仍按 #203 画。
{
  const HOUR = 60 * 60 * 1000
  const u = (ts, extra = {}) => ({ createdAt: ts, role: 'user', ...extra })
  const a = (ts, extra = {}) => ({ createdAt: ts, role: 'assistant', ...extra })
  const tool = (ts, extra = {}) => ({ createdAt: ts, role: 'tool-call', ...extra })

  check('⑫ 普通两行隔够久 -> 画', shouldShowGapBetween(u(0 + 1 * HOUR), u(0 + 3 * HOUR)) === true, 'plain rows')
  check('⑫ 隔得不够久 -> 不画（阈值没被放宽）', shouldShowGapBetween(u(1 * HOUR), u(1 * HOUR + 60000)) === false, 'below threshold')
  check('⑫ 上一行是工具行 -> 不画（工具跑得久不算间隔）', shouldShowGapBetween(tool(1 * HOUR), a(3 * HOUR)) === false, 'prev tool')
  check('⑫ 当前行是工具行 -> 不画', shouldShowGapBetween(a(1 * HOUR), tool(3 * HOUR)) === false, 'cur tool')
  check('⑫ 真实消息之间的长间隔 -> 画（含 assistant 回答前，#203 验收）', shouldShowGapBetween(u(1 * HOUR), a(3 * HOUR)) === true, 'user -> assistant')
  check('⑫ 连续两个 assistant 气泡（同轮被工具打断）-> 不画', shouldShowGapBetween(a(1 * HOUR), a(3 * HOUR)) === false, 'assistant -> assistant')
  check('⑫ 同一 turnId -> 不画', shouldShowGapBetween(a(1 * HOUR, { turnId: 't1' }), u(3 * HOUR, { turnId: 't1' })) === false, 'same turn')
  check('⑫ 同一 runId -> 不画', shouldShowGapBetween(a(1 * HOUR, { runId: 'r1' }), u(3 * HOUR, { runId: 'r1' })) === false, 'same run')
  check('⑫ 不同 turnId -> 仍然按时间画', shouldShowGapBetween(a(1 * HOUR, { turnId: 't1' }), u(3 * HOUR, { turnId: 't2' })) === true, 'different turns')
  check('⑫ 缺行（null / undefined）-> 不画', shouldShowGapBetween(null, u(3 * HOUR)) === false && shouldShowGapBetween(u(1 * HOUR), undefined) === false, 'missing rows')
  check('⑫ 空 turnId / runId 不算同一轮', shouldShowGapBetween(u(1 * HOUR, { turnId: '' }), u(3 * HOUR, { turnId: '' })) === true, 'empty ids')
  // MessageList 必须真的用上这一层（不能只在自检里成立）
  check(
    '⑫ MessageList 用 shouldShowGapBetween(prevRealMessage[i], m)',
    /shouldShowGapBetween\(prevRealMessage\[i\], m\)/.test(msgList),
    (msgList.match(/shouldShowGapBetween\([^)]{0,40}\)/) ?? [''])[0],
  )
  check(
    '⑫ MessageList 的 prevRealMessage 跳过 tool-call 行',
    /role !== 'tool-call'/.test(msgList) && /prevRealMessage/.test(msgList),
    'prevRealMessage build',
  )
}

console.log(`\nchat/gapTimestamps.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
