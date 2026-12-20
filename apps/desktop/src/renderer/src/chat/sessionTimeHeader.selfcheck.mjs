#!/usr/bin/env node
/**
 * sessionTimeHeader.selfcheck — round 2 lane C（spec §C1/C2/C4）。
 *
 * run: node --import tsx apps/desktop/src/renderer/src/chat/sessionTimeHeader.selfcheck.mjs
 *      （本文件只读文本 + 跑纯函数，plain `node` 也能过；`--import tsx` 是仓库惯例）
 *
 * 用户口径（2026-10-27, item #11）：侧栏行只剩标题 —— 没有聊天气泡图标、没有时间行；
 * 会话时间改挂到 transcript 的**第一行**，居中，形如 `Oct 16 at 20:04`，取的是
 * **第一条消息**的时间（不是会话创建时间）。
 *
 * 为什么要有这一闸：这三件事都在 JSX 里，没有纯函数之外的落点 —— 侧栏加回一个
 * className、MessageList 的样式从居中变成右浮、时间改回 `session.createdAt`，
 * 都不会让任何别的门变红。
 *
 * 负向对照（改坏什么 → 哪条断言红，逐条见报告）：
 *   N1. 把 `<MessageOutlined className="ft-session-icon" />` 加回 LeftSidebar 的会话行
 *       → ① 两条红（icon / meta）。
 *   N2. 把 `style={SESSION_STARTED_STYLE}` 里的 `textAlign: 'center'` 删掉 → ③ 红。
 *   N3. 把 `sessionStartedAtTs` 的返回值改成 `session.createdAt`（不看第一条消息）
 *       → ⑤「第一条消息优先」红。
 *   N4. 把 en 的 `chat.sessionStartedAt` 改回 `{date} {time}`（丢掉 at）→ ⑦ 红。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(HERE, rel), 'utf8')

const msgList = read('./MessageList.tsx')
const sidebar = read('../layout/LeftSidebar.tsx')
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

/** 与 activityPageWiring 同一手法：从 i18n.ts 里抠出 zh / en 字典（唯一事实，无第二份名单）。 */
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

// ── ① 侧栏行只剩标题 ───────────────────────────────────────────────────────
{
  check(
    '① 侧栏会话行没有聊天气泡图标（ft-session-icon 在 LeftSidebar 里 0 次）',
    !/ft-session-icon/.test(sidebar),
    (sidebar.match(/.{0,60}ft-session-icon.{0,60}/) ?? [''])[0],
  )
  check(
    '① 侧栏会话行没有时间行（ft-session-meta 在 LeftSidebar 里 0 次）',
    !/ft-session-meta/.test(sidebar),
    (sidebar.match(/.{0,60}ft-session-meta.{0,60}/) ?? [''])[0],
  )
  check('① 标题仍渲染（ft-session-title）', /className="ft-session-title"/.test(sidebar), 'title class missing')
  check('① 重命名 Input / 运行中 spinner / 删除 Popconfirm 都还在', /<Input\b/.test(sidebar) && /ft-session-spinner/.test(sidebar) && /<Popconfirm/.test(sidebar) && /ft-session-delete/.test(sidebar), 'row chrome drifted')
  // 侧栏行里不许再出现「时间」语义的行内元素（ft-session-meta 之外的第二条路）。
  check(
    '① 侧栏行里没有 meta 类名的时间元素（只剩 title / spinner / delete）',
    [...new Set(sidebar.match(/className="ft-session-[a-z-]+"/g) ?? [])].sort().join(',') ===
      'className="ft-session-delete",className="ft-session-spinner",className="ft-session-title"',
    JSON.stringify([...new Set(sidebar.match(/className="ft-session-[a-z-]+"/g) ?? [])].sort()),
  )
}

// ── ② transcript 首行只画一次 ──────────────────────────────────────────────
{
  const hits = msgList.match(/className="ft-session-started-at"/g) ?? []
  check('② 首行时间戳在 MessageList 里恰好出现一次', hits.length === 1, `count=${hits.length}`)
  const at = msgList.indexOf('className="ft-session-started-at"')
  const paintAt = msgList.indexOf('{paintMessages.map(')
  check('② 渲染在 transcript 顶部（第一行消息之前）', at >= 0 && paintAt > at, `startedAt=${at} paintMessages=${paintAt}`)
  check(
    '② 走新 i18n 键 chat.sessionStartedAt（不是硬编码字符串）',
    /t\(\s*(?:\n\s*)?locale,\s*(?:\n\s*)?'chat\.sessionStartedAt',\s*(?:\n\s*)?sessionStartedAtParts\(/.test(msgList),
    (msgList.match(/chat\.sessionStartedAt[\s\S]{0,120}/) ?? [''])[0],
  )
}

// ── ③ 样式：13px / muted / 居中 / 8px 0 4px（Lane B 不碰这个类） ───────────
{
  const at = msgList.indexOf('const SESSION_STARTED_STYLE')
  const style = at >= 0 ? msgList.slice(at, msgList.indexOf('}', at) + 1) : ''
  check('③ 样式常量存在（SESSION_STARTED_STYLE）', style.length > 0, 'no SESSION_STARTED_STYLE')
  check('③ 13px', /fontSize: 13/.test(style), style.replace(/\s+/g, ' '))
  check('③ --ft-text-muted', /--ft-text-muted/.test(style), style.replace(/\s+/g, ' '))
  check("③ 居中（textAlign: 'center'）", /textAlign: 'center'/.test(style), style.replace(/\s+/g, ' '))
  check("③ margin: '8px 0 4px'", /margin: '8px 0 4px'/.test(style), style.replace(/\s+/g, ' '))
}

// ── ④ 纯函数：从源码里抠出来在假数据上跑 ──────────────────────────────────
{
  const start = msgList.indexOf('export function sessionStartedAtTs')
  const end = msgList.indexOf('const SESSION_STARTED_STYLE')
  const src = start >= 0 && end > start ? msgList.slice(start, end) : ''
  check('④ 读到两个导出纯函数（sessionStartedAtTs / sessionStartedAtParts）', /sessionStartedAtTs/.test(src) && /sessionStartedAtParts/.test(src), src.slice(0, 120))
  const js = src
    .replace(/^export function /gm, 'function ')
    .replace(/\(session: [^)]*\): number \{/, '(session) {')
    .replace(/\(ts: number, locale: string\): \{ date: string; time: string \} \{/, '(ts, locale) {')
    .replace(/^const [\s\S]*$/m, '')
  const { sessionStartedAtTs, sessionStartedAtParts } = Function(
    `${js}\nreturn { sessionStartedAtTs, sessionStartedAtParts }`,
  )()

  const OCT16_2004 = new Date(2026, 9, 16, 20, 4, 0, 0).getTime()
  const SESSION_CREATED = new Date(2026, 9, 10, 9, 0, 0, 0).getTime()

  // ⑤ 第一条消息优先（不是会话 createdAt）
  check(
    '⑤ 取第一条消息的时间（不是会话创建时间）',
    sessionStartedAtTs({ createdAt: SESSION_CREATED, messages: [{ createdAt: OCT16_2004 }, { createdAt: OCT16_2004 + 60000 }] }) ===
      OCT16_2004,
    String(sessionStartedAtTs({ createdAt: SESSION_CREATED, messages: [{ createdAt: OCT16_2004 }] })),
  )
  check(
    '⑤ 第一条消息没有时间戳时退回会话 createdAt',
    sessionStartedAtTs({ createdAt: SESSION_CREATED, messages: [{}] }) === SESSION_CREATED,
    String(sessionStartedAtTs({ createdAt: SESSION_CREATED, messages: [{}] })),
  )
  check(
    '⑤ 没有消息时退回会话 createdAt（老盘回灌的空会话不画 1970）',
    sessionStartedAtTs({ createdAt: SESSION_CREATED, messages: [] }) === SESSION_CREATED,
    String(sessionStartedAtTs({ createdAt: SESSION_CREATED, messages: [] })),
  )

  // ⑥ 本地化片段：短日期 + HH:MM
  const partsEn = sessionStartedAtParts(OCT16_2004, 'en')
  const partsZh = sessionStartedAtParts(OCT16_2004, 'zh')
  check('⑥ en 短日期 = Oct 16', partsEn.date === 'Oct 16', JSON.stringify(partsEn))
  check('⑥ zh 短日期 = 10月16日', partsZh.date === '10月16日', JSON.stringify(partsZh))
  // 用户给的例子就是 `Oct 16 at 20:04`：两处 locale 都按 24 小时制渲染（hour12:false）。
  check('⑥ 时间是 24 小时制 时:分（en 也是 20:04，不是 08:04 PM）', partsEn.time === '20:04' && partsZh.time === '20:04', JSON.stringify([partsEn, partsZh]))

  // ⑦ 用新键拼出来就是用户要的那一句
  check('⑦ zh 拼出来 = `10月16日 20:04`', zh['chat.sessionStartedAt'].replace('{date}', partsZh.date).replace('{time}', partsZh.time) === '10月16日 20:04', JSON.stringify(zh['chat.sessionStartedAt']))
  check('⑦ en 拼出来 = `Oct 16 at 20:04`', en['chat.sessionStartedAt'].replace('{date}', partsEn.date).replace('{time}', partsEn.time) === 'Oct 16 at 20:04', JSON.stringify(en['chat.sessionStartedAt'].replace('{date}', partsEn.date).replace('{time}', partsEn.time)))
}

// ── ⑧ i18n：键在 MESSAGE_KEYS + zh + en，措辞与占位符钉死 ──────────────────
{
  check('⑧ 键进了 MESSAGE_KEYS 白名单（语言包才可能覆盖）', /\|\s*'chat\.sessionStartedAt'/.test(i18nSrc), 'not in MessageKey union')
  check("⑧ zh === '{date} {time}'", zh['chat.sessionStartedAt'] === '{date} {time}', JSON.stringify(zh['chat.sessionStartedAt']))
  check("⑧ en === '{date} at {time}'", en['chat.sessionStartedAt'] === '{date} at {time}', JSON.stringify(en['chat.sessionStartedAt']))
  check('⑧ zh 不是裸英文', !/at \{time\}/.test(zh['chat.sessionStartedAt']), JSON.stringify(zh['chat.sessionStartedAt']))
}

// ── ⑨ 7 个 language pack 都带上同名键、占位符与 zh 一致（目录真名单） ──────
{
  const pluginsDir = join(HERE, '..', '..', '..', '..', 'resources', 'plugins')
  const packs = readdirSync(pluginsDir).filter((d) => d.startsWith('locale-'))
  check('⑨ 至少读到 7 个 locale-* 包', packs.length >= 7, packs.join(','))
  for (const dir of packs) {
    const code = dir.slice('locale-'.length)
    let body = {}
    try {
      body = JSON.parse(readFileSync(join(pluginsDir, dir, 'hostLocales.json'), 'utf8'))[code] ?? {}
    } catch {
      body = {}
    }
    const value = body['chat.sessionStartedAt']
    check(`⑨ ${code}: 带 chat.sessionStartedAt 且非空`, typeof value === 'string' && value.length > 0, JSON.stringify(value))
    const tokens = [...String(value ?? '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort()
    check(`⑨ ${code}: 占位符与 zh 一致（date + time）`, tokens.join(',') === 'date,time', tokens.join(','))
  }
}

console.log(`\nchat/sessionTimeHeader.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
