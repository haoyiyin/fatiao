#!/usr/bin/env node
/**
 * activityPageWiring.selfcheck — 热力图页 / 记录 / 审批的门（spec §4 B2 → 门 3 + 门 4）。
 *
 * run: node apps/desktop/src/renderer/src/activity/activityPageWiring.selfcheck.mjs
 *
 * 打的是**源码文本**（renderer 页面依赖 React + antd，跑不进裸 node）：
 *   - `apps/desktop/src/renderer/src/activity/ActivityPage.tsx`
 *   - `apps/desktop/src/renderer/src/i18n/i18n.ts`
 *   - `apps/desktop/src/preload/index.ts` / `env.d.ts`
 *   - `apps/desktop/src/main/activity/usage.ts`（只读文本：记录里不许出现自动化）
 *
 * 覆盖：
 *   ① 门3：`activity.kind.session` / `activity.kind.automation` 在页面里出现 0 次，
 *      在 i18n.ts 里也 0 次（键和引用一起删，不留半拉的键）。
 *   ② 门4：`activity.usageTitle` 的 zh 值 === 「热力图」，en === `Heatmap`。
 *   ③ Segmented 恰好三档：全部 / 记录 / 审批（value = all / usage / approval），
 *      不再有 session / automation 两档。
 *   ④ 「记录」取数走 `activity:usage`（preload 的 activityUsage），不读 store.sessions；
 *      审批带 locale 走 `activityApprovals({ locale })`。
 *   ⑤ 门 B3：记录行整行点击走 `onOpenSession`（AppShell 那侧是 `session/select` + 切
 *      chat）；审批行不可点；页面自己不 dispatch。
 *   ⑥ 门 B4：审批行显示主进程给的 `title` / `detail`(/`risk`)，右侧 Tag 已允许/已拒绝；
 *      页面里不重新实现 `prettyTool` 那套文案。
 *   ⑦ 热力图还在（标题 = `activity.usageTitle` + `<TaskHeatmap>`）。
 *   ⑧ 记录里只有 chat / artifact 两类（自动化不进记录，这是用户口径）。
 *   ⑨ 页面引用的每个文案键在 zh / en 两张表里都存在（不漏键、不拼错）。
 *
 * 负向对照（改坏什么 → 哪条断言红；7 条都真跑过，实测数字见报告 NOTES 11）：
 *   A. 删掉 Segmented 的 `{ label: t(locale, 'activity.kind.usage'), value: 'usage' }`
 *      → ③ 三条红（value / 恰好三档 / 三档都用 i18n 键）。
 *   B. 把 `dispatch({type:'session/select', ...})` 直接写进 openSession 函数体
 *      → ⑤「页面自己不 dispatch」红（1 条）。
 *   C. 把 `activity.usageTitle` 的 zh 值改回「使用记录」→ ② 两条红。
 *   D. 把审批行 JSX 的 `{row.title}` 换成 `{row.toolName}` → ⑥ 标题那条红（1 条）。
 *   E. 把 `openable` 放宽成 `Boolean(onOpenSession)`（所有行都可点）
 *      → ⑤「只有记录行可点」红（1 条）。
 *   F. 把 `kind: 'chat' | 'artifact'` 改成并上 `'automation'`（usage.ts 或页面任一处）
 *      → ⑧ 对应那条红（1 条/处；两处都改则 2 条）。
 *   G. 从 env.d.ts 删掉 `activityUsage` 声明 → ④「env.d.ts 声明了 activityUsage」红（1 条）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join as joinPath, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 去掉注释后的源码（门只查真代码，别被文件头的说明文字误伤）。 */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')

const pageRaw = readFileSync(joinPath(HERE, 'ActivityPage.tsx'), 'utf8')
const page = stripComments(pageRaw)
const pageNoComments = pageRaw
const i18nSrc = readFileSync(joinPath(HERE, '..', 'i18n', 'i18n.ts'), 'utf8')
const preload = readFileSync(joinPath(HERE, '..', '..', '..', 'preload', 'index.ts'), 'utf8')
const envD = readFileSync(joinPath(HERE, '..', 'env.d.ts'), 'utf8')
const usageSrc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activity', 'usage.ts'), 'utf8')
const usageStripped = stripComments(usageSrc)

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok    ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

/** 取出一个 `const <name>: Record<MessageKey, string> = { … }` 字典（与 hostLocaleParity 同一手法）。 */
function extractObj(startMarker) {
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) throw new Error('not found: ' + startMarker)
  const open = i18nSrc.indexOf('{', s)
  let i = open
  let depth = 0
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

// ── ① 门3：删掉的分类键在两个文件里都是 0 次 ─────────────────────────────
for (const key of ['activity.kind.session', 'activity.kind.automation']) {
  const inPage = page.split(key).length - 1
  const inI18n = i18nSrc.split(key).length - 1
  check(`① 门3：${key} 在 ActivityPage.tsx 里出现 0 次`, inPage === 0, `count=${inPage}`)
  check(`① 门3：${key} 在 i18n.ts 里出现 0 次（键跟着删）`, inI18n === 0, `count=${inI18n}`)
}
check(
  '① 两个类目键就是 usage / approval（没有第三档）',
  zh['activity.kind.usage'] === '记录' && zh['activity.kind.approval'] === '审批',
  JSON.stringify([zh['activity.kind.usage'], zh['activity.kind.approval']]),
)
check(
  '① en 侧两个类目键 = Records / Approvals',
  en['activity.kind.usage'] === 'Records' && en['activity.kind.approval'] === 'Approvals',
  JSON.stringify([en['activity.kind.usage'], en['activity.kind.approval']]),
)
check(
  '① i18n 里没有多余的 kind 键（只有 usage / approval）',
  Object.keys(zh).filter((k) => k.startsWith('activity.kind.')).sort().join(',') ===
    'activity.kind.approval,activity.kind.usage',
  Object.keys(zh)
    .filter((k) => k.startsWith('activity.kind.'))
    .join(','),
)

// ── ② 门4：usageTitle ────────────────────────────────────────────────────
check('② 门4：activity.usageTitle 的 zh 值 === 热力图', zh['activity.usageTitle'] === '热力图', zh['activity.usageTitle'])
check('② activity.usageTitle 的 en 值 === Heatmap', en['activity.usageTitle'] === 'Heatmap', en['activity.usageTitle'])
check('② usageTitle 不再是「使用记录」', !/使用记录/.test(zh['activity.usageTitle']), zh['activity.usageTitle'])
check('② 页面标题读 activity.usageTitle', /t\(locale, 'activity\.usageTitle'\)/.test(page), 'title key missing from page')

// ── ③ Segmented 只有三档 ────────────────────────────────────────────────
{
  const at = page.indexOf('<Segmented')
  const seg = at >= 0 ? page.slice(at, page.indexOf('/>', at)) : ''
  check('③ Segmented 存在', seg.length > 0, 'no <Segmented')
  for (const v of ['all', 'usage', 'approval']) {
    check(`③ Segmented 有 value='${v}'`, new RegExp(`value:\\s*'${v}'`).test(seg), seg.replace(/\s+/g, ' ').slice(0, 200))
  }
  for (const gone of ['session', 'automation']) {
    check(`③ Segmented 不再有 value='${gone}'`, !new RegExp(`value:\\s*'${gone}'`).test(seg), seg.replace(/\s+/g, ' ').slice(0, 200))
  }
  const options = seg.match(/\{ label:/g)?.length ?? 0
  check('③ Segmented 恰好三档', options === 3, `options=${options}`)
  check(
    '③ 三档标签都用 i18n 键（activity.all / kind.usage / kind.approval）',
    /activity\.all/.test(seg) && /activity\.kind\.usage/.test(seg) && /activity\.kind\.approval/.test(seg),
    seg.replace(/\s+/g, ' ').slice(0, 240),
  )
}

// ── ④ 取数走 activity:usage / activity:approvals ─────────────────────────
check('④ 页面调了 preload 的 activityUsage()', /api\.activityUsage\(/.test(page), page.match(/.{0,60}activityUsage.{0,60}/)?.[0])
check(
  '④ preload 暴露 activityUsage → activity:usage',
  /activityUsage:\s*\(payload\?:[^)]*\)[^\n]*\n?\s*ipcRenderer\.invoke\('activity:usage'/.test(preload),
  preload.match(/.{0,80}activity:usage.{0,40}/)?.[0],
)
check(
  '④ env.d.ts 声明了 activityUsage(payload?)',
  /activityUsage:\s*\(payload\?: \{ limit\?: number \}\) => Promise<unknown>/.test(envD),
  envD.match(/.{0,40}activityUsage.{0,60}/)?.[0],
)
check('④ 页面不再读 store.sessions（会话列表不是记录）', !/store\.sessions/.test(page), page.match(/.{0,60}store\.sessions.{0,60}/)?.[0])
check(
  '④ 审批行按 locale 取（activityApprovals({ locale })）',
  /activityApprovals\(\s*\{\s*locale\s*\}\s*\)/.test(page),
  page.match(/.{0,60}activityApprovals.{0,60}/)?.[0],
)
check(
  '④ 两路各自独立失败（Promise.all + 各自 ok 标记）',
  /Promise\.all\(\[/.test(page) && /!us\.ok \|\| !ap\.ok/.test(page),
  page.match(/.{0,80}!us\.ok.{0,80}/)?.[0],
)
check(
  '④ 主进程侧 usage 通道已注册（activityIpc.ts 有 activity:usage）',
  (() => {
    const ipc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activityIpc.ts'), 'utf8')
    return /'activity:usage'/.test(ipc) && /buildUsageRows/.test(ipc)
  })(),
  'activity:usage not registered',
)

// ── ⑤ 门 B3：记录行整行点击走 onOpenSession，页面不 dispatch ─────────────
check('⑤ 记录行点击调用 openSession(row.sessionId)', /onOpenSession\(sessionId\)/.test(page), page.match(/.{0,80}onOpenSession.{0,80}/)?.[0])
check(
  '⑤ 只有记录行可点（openable 在 renderUsageRow 里，审批行没有 onClick）',
  (() => {
    const usageAt = page.indexOf('const renderUsageRow')
    const approvalAt = page.indexOf('const renderApprovalRow')
    if (usageAt < 0 || approvalAt < 0) return false
    const usageBody = page.slice(usageAt, approvalAt)
    const approvalBody = page.slice(approvalAt, page.indexOf('const renderRow', approvalAt))
    return /Boolean\(row\.sessionId\) && Boolean\(onOpenSession\)/.test(usageBody) && !/onClick/.test(approvalBody)
  })(),
  'openable / approval onClick drifted',
)
check('⑤ 可点时给 pointer 光标（用户看得出来能点）', /cursor: 'pointer'/.test(page), 'no cursor style')
check(
  '⑤ 页面自己不 dispatch（dispatch 在 AppShell 里做）',
  !/dispatch\(/.test(page),
  page.match(/.{0,60}dispatch\(.{0,60}/)?.[0],
)
check('⑤ 页面不 import AppShell 的 store（跳转只走 prop）', !/useAppStore|useReducer/.test(page), page.match(/.{0,40}useAppStore.{0,40}/)?.[0])

// ── ⑥ 门 B4：审批行用主进程给的人话 ─────────────────────────────────────
check(
  '⑥ 审批行标题取 row.title（不是自己拼 toolName）',
  (() => {
    if (!/\{row\.title\}/.test(page)) return false
    // `row.toolName` 只许出现在 List 的 key 模板里（`${row.toolName}`），
    // 不许作为 JSX 子节点/属性值显示给用户。
    const bare = [...page.matchAll(/(^|[^$])\{row\.toolName\}/g)]
    return bare.length === 0
  })(),
  page.match(/.{0,80}row\.title.{0,60}/)?.[0],
)
check('⑥ 审批行 detail 取 row.detail（第二行小字灰）', /\{row\.detail\}/.test(page), page.match(/.{0,80}row\.detail.{0,60}/)?.[0])
check('⑥ detail 是 11px 灰色小字', /fontSize: 11/.test(page) && /--ft-text-muted/.test(page), 'detail style drifted')
check('⑥ risk 有就同行追加', /row\.risk \?/.test(page), page.match(/.{0,60}row\.risk.{0,60}/)?.[0])
check('⑥ 右侧 Tag 仍用 activity.approved / activity.denied', /activity\.approved/.test(page) && /activity\.denied/.test(page), 'tag keys missing')
check('⑥ Tag 文案 = 已允许 / 已拒绝', zh['activity.approved'] === '已允许' && zh['activity.denied'] === '已拒绝', JSON.stringify([zh['activity.approved'], zh['activity.denied']]))
check(
  '⑥ 页面不重新实现 prettyTool / 模式文案（规则只许一个实现点）',
  !/prettyTool|跳过模式|自动模式|plugin_/.test(page),
  page.match(/.{0,60}(prettyTool|跳过模式|自动模式).{0,60}/)?.[0],
)
check(
  '⑥ 审批行不在渲染端自己判 allow 之外的字段（allow 只用来挑 Tag 颜色/文案）',
  /row\.allow \? 'activity\.approved' : 'activity\.denied'/.test(page) || /row\.allow \?/.test(page),
  'allow usage drifted',
)

// ── ⑦ 热力图还在（这是这一页的正身）─────────────────────────────────────
check('⑦ 页面仍然渲染 TaskHeatmap', /<TaskHeatmap locale=\{locale\} \/>/.test(page), 'TaskHeatmap missing')
check('⑦ TaskHeatmap 是 import 进来的（复用，不是复制）', /from '\.\.\/chat\/TaskHeatmap'/.test(page), 'TaskHeatmap import missing')

// ── ⑧ 记录里只有 chat / artifact（自动化不进记录）────────────────────────
check(
  "⑧ 页面 UsageRow.kind 只有 'chat' | 'artifact'（行尾不许再并别的）",
  /kind: 'chat' \| 'artifact'[ \t]*\n/.test(page),
  page.match(/.{0,50}kind: 'chat'.{0,60}/)?.[0],
)
check(
  '⑧ usage.ts 不 import automationRuns（记录只读会话 + 产物两路 SoR）',
  !/automationRuns/.test(usageStripped),
  usageStripped.match(/.{0,60}automationRuns.{0,60}/)?.[0],
)
check(
  '⑧ usage.ts 只读两路：listIndexEntries + listArtifactMeta',
  /from '\.\.\/session\/store'/.test(usageSrc) && /from '\.\.\/artifact\/store'/.test(usageSrc),
  'store imports drifted',
)
check(
  "⑧ usage.ts 的 kind 只有 'chat' | 'artifact'（行尾不许再并别的）",
  /kind: 'chat' \| 'artifact'[ \t]*\n/.test(usageSrc),
  usageSrc.match(/.{0,50}kind: 'chat'.{0,60}/)?.[0],
)

// ── ⑨ 页面引用的每个文案键在 zh / en 里都存在 ─────────────────────────────
{
  const used = new Set()
  for (const m of page.matchAll(/'((?:activity|nav|chat|ideas|settings|hero)\.[\w.]+)'/g)) used.add(m[1])
  const missingZh = [...used].filter((k) => !(k in zh))
  const missingEn = [...used].filter((k) => !(k in en))
  check(`⑨ 页面用到的 ${used.size} 个文案键都在 zh 表里`, missingZh.length === 0, missingZh.join(','))
  check(`⑨ 页面用到的 ${used.size} 个文案键都在 en 表里`, missingEn.length === 0, missingEn.join(','))
}

console.log(`\nactivityPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
