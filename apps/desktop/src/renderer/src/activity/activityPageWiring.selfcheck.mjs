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
 * lane D（spec §4 Lane D-8/10）把这一页改成了：四档（全部 / 记录 / 审批 / 产物）、
 * **没有会话列、没有会话点击**、产物行只在 `exists` 时可用。本文件随之改写：
 * 旧断言里「三档 / onOpenSession / kind: chat|artifact」三条**已按 spec 重写**
 * （不是删掉），其余全部保留并只做加法（见文件末尾 ⑩⑪⑫）。
 *
 * 覆盖：
 *   ① 门3：`activity.kind.session` / `activity.kind.automation` 在页面里出现 0 次，
 *      在 i18n.ts 里也 0 次（键和引用一起删，不留半拉的键）。
 *   ② 门4：`activity.usageTitle` 的 zh 值 === 「热力图」，en === `Heatmap`。
 *   ③ Segmented 恰好**四档**：全部 / 记录 / 审批 / 产物（value = all / usage /
 *      approval / artifact），不再有 session / automation 两档。
 *   ④ 「记录」取数走 `activity:usage`（preload 的 activityUsage），不读 store.sessions；
 *      审批带 locale 走 `activityApprovals({ locale })`；产物走 `activityArtifacts()`。
 *   ⑤ **没有会话列、没有会话点击**：页面不出现 `onOpenSession` / `sessionTitle` /
 *      `row.sessionId` 之外的回跳，也不 dispatch（lane D 明确删掉了这条路）。
 *   ⑥ 门 B4：审批行显示主进程给的 `title` / `detail`(/`risk`)，右侧 Tag 已允许/已拒绝；
 *      页面里不重新实现 `prettyTool` 那套文案。
 *   ⑦ 热力图还在（标题 = `activity.usageTitle` + `<TaskHeatmap>`）。
 *   ⑧ 记录是**事件**行（kind 'event'），不是「会话 + 产物计数」；产物单列。
 *      同时钉住 `usage.ts` 的归宿：活动页这条链不再消费它（IPC 走 events、页面
 *      无 UsageRow），它只为 lane 外消费者（ideas/sources.ts）保留。
 *   ⑨ 页面引用的每个文案键在 zh / en 两张表里都存在（不漏键、不拼错）。
 *   ⑩ lane D：产物行 clickable 只取决于 `row.exists === true`，点击调
 *      `onOpenArtifact(artifactId, sessionId)`；exists=false 时是死文本（无 onClick）。
 *   ⑪ lane D：AppShell 的 ActivityPage 只用 `onOpenArtifact`，出口做
 *      `session/select` + `ui/selectArtifact`。
 *   ⑫ lane D：四档标签都在 zh 表里，且 `activity.kind.event` / `activity.kind.artifact`
 *      两条新键真的存在；「产物还是事件」文案分得开。
 *   ⑬ wave2 R2 (a)：产物行的 `status` 不再是 raw（'final' / 'draft'）—— 页面走
 *      `statusLabel(row.status, locale)`，zh 是「定稿」/「草稿」，en 是 Final/Draft；
 *      且这两枚 zh 值不是裸英文。
 *   ⑭ wave2 R2 (b)：页面 FORMAT_LABEL 覆盖 `main/artifact/schema.ts` 的 `ArtifactFormat`
 *      **全 12 个成员**（从 schema.ts 文本里读真名单，不靠记忆），每一枚映射出的键在
 *      zh / en 两张表里都真实存在；`html→网页`、`deck→演示文稿`（不是「文档」），
 *      兜底键也必须是真键；每一枚 zh 值不是裸英文（PDF 按专有名词放行）。
 *   ⑮ wave2 R2 (c)：`resources/plugins/locale-*` 的**每一个**包（按目录真名单枚举，
 *      不写死 7 个）都带上了这几条新键，值非空、不是照抄 en、占位符与 zh 一致。
 *
 * 负向对照（改坏什么 → 哪条断言红）：
 *   A. 删掉 Segmented 的 `{ label: t(locale, 'activity.kind.usage'), value: 'usage' }`
 *      → ③ 三条红（value / 恰好四档 / 四档都用 i18n 键）。
 *   B. 把 `dispatch({type:'session/select', ...})` 直接写进页面 → ⑤「页面自己不 dispatch」红。
 *   C. 把 `activity.usageTitle` 的 zh 值改回「使用记录」→ ② 两条红。
 *   D. 把审批行 JSX 的 `{row.title}` 换成 `{row.toolName}` → ⑥ 标题那条红。
 *   E. 把 `clickable` 放宽成 `Boolean(onOpenArtifact)`（所有产物行都可点，不看 exists）
 *      → ⑩「exists=false ⇒ 不可点」红。
 *   F. 把 `kind: 'chat' | 'artifact'` 改回 UsageRow 形状（事件行没了）
 *      → ⑧「页面 EventRow.kind 是 'event'」红。
 *   F2. 让 activityIpc.ts 重新 import buildUsageRows / 页面加回 UsageRow
 *      → ⑧「活动页这条链不再消费 usage.ts」红。
 *   F3. 删掉 ideas/sources.ts 的 buildUsageRows 依赖（消费者没了）
 *      → ⑧「保留理由」红（该按 spec 删模块了）。
 *   G. 从 env.d.ts 删掉 `activityUsage` 声明 → ④「env.d.ts 声明了 activityUsage」红。
 *   H. 把 `onOpenArtifact?.(row.artifactId, row.sessionId)` 换成只传 artifactId
 *      → ⑩「点击带 (artifactId, sessionId)」红。
 *   I. 给产物行加回 `onOpenSession` / 会话列 → ⑤ 两条红。
 *   J. 把产物行 meta 改回 `${formatLabel(…)} · ${row.status}`（raw 状态）→ ⑬ 两条红。
 *   K. 把 `activity.artifact.status.final` 的 zh 改回「完成」→ ⑬ 那条精确值得红。
 *   L. 把 `deck` 映射回 `activity.artifact.format.doc`（演示文稿又变「文档」）
 *      → ⑭「deck 是演示文稿」红。
 *   M. 删掉 `html` 映射（回落「文件」）→ ⑭ 两条红（全成员覆盖 + html 精确值）。
 *   N. 从某个 locale 包里删掉 `activity.artifact.format.html`（漏翻一个包）→ ⑮ 红。
 *   O. 把某包的 `activity.artifact.format.image` 直接写成 en 的 Image → ⑮「不是照抄 en」红。
 *   P. schema.ts 未来新增一個格式成员但页面没映射 → ⑭「全成员覆盖」红。
 *   Q. QA-1027 L6：删掉 pending 过渡那一支（或去掉 `pendingCount > 0`）
 *      → ㉓ 前四条红（全 pending 时又是整页空白）。
 */
import { readFileSync, readdirSync } from 'node:fs'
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
const ipcSrc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activityIpc.ts'), 'utf8')
const eventsSrc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activity', 'events.ts'), 'utf8')
const ideasSrc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'ideas', 'sources.ts'), 'utf8')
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

/** 同一手法，但可指定源文件（读页面的 FORMAT_LABEL / STATUS_LABEL 用）。 */
function extractObjFrom(src, startMarker) {
  const s = src.indexOf(startMarker)
  if (s < 0) throw new Error('not found: ' + startMarker)
  const open = src.indexOf('{', s)
  let i = open
  let depth = 0
  for (; i < src.length; i++) {
    const c = src[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        i++
        break
      }
    }
  }
  return Function('return ' + src.slice(open, i))()
}

/**
 * 「裸英文/未翻译」判定（只用于 zh）：值若全是 ASCII 拉丁字符（无任何非 ASCII 字母）就算漏翻。
 * 唯一放行的是真正的专有名词/缩写（PDF 在 zh 和每一门外语里都写 PDF）。
 * 为什么**只**用于 zh：es / vi 本身就用拉丁字母写，用「非 ASCII」判它们会误伤（见
 * 下面 NON_LATIN_SCRIPT）。
 * 负向对照：把 zh 的 html 值写成 'Web page' → ⑭ / ⑬ 的非 ASCII 断言红。
 */
const PROPER_NOUN_VALUES = new Set(['PDF'])
function isUntranslated(value) {
  const s = String(value ?? '').trim()
  if (s.length === 0) return true
  if (PROPER_NOUN_VALUES.has(s)) return false
  return !/[^\x00-\x7F]/.test(s)
}

/**
 * 非拉丁字母的语种：「值必须含非 ASCII 字符」对它们成立（中文/日文/韩文/俄文/阿文）。
 * es / vi 用拉丁字母，它们靠「不许与 en 逐字相同」证明译过 —— 两者合起来就没有包
 * 能静默照抄英文。
 */
const NON_LATIN_SCRIPT = new Set(['zh', 'zh-hant', 'zh-hans', 'ja', 'ko', 'ru', 'ar', 'he', 'fa', 'ur', 'th'])

/**
 * 跨语同形的**合法**项（`<code>|<key>`）：不是漏译，而是那个语言里本来就这么写。
 *   - es 的 status.final：西班牙语说「Final」就是 Final，和英语同形但不是抄的。
 *   - PDF：所有语言都写 PDF（缩略词），已在 PROPER_NOUN_VALUES 里放行。
 * 只许在这些已核过的点上放行，别拿它当兑充口。
 */
const LEGIT_SAME_AS_EN = new Set(['es|activity.artifact.status.final'])

/**
 * zh-hant 与 zh 同形是正常的（同为中文的两种字形：表格 / 網頁…，字形选字不同但
 * 有时完全相同），所以 zh-hant 不参 «照抄 zh» 那条断言。
 */
const ZH_VARIANT_CODES = new Set(['zh-hant', 'zh-hans'])

// ── ① 门3：删掉的分类键在两个文件里都是 0 次 ─────────────────────────────
for (const key of ['activity.kind.session', 'activity.kind.automation']) {
  const inPage = page.split(key).length - 1
  const inI18n = i18nSrc.split(key).length - 1
  check(`① 门3：${key} 在 ActivityPage.tsx 里出现 0 次`, inPage === 0, `count=${inPage}`)
  check(`① 门3：${key} 在 i18n.ts 里出现 0 次（键跟着删）`, inI18n === 0, `count=${inI18n}`)
}
// QA-174 §3a 文案：usage 这一档叫「事件 / Events」（不再是「记录 / Records」），
// approval 仍是「审批 / Approvals」。**enum key 与 filter value 不动**（value 还是
// 'usage'，③ 会把这一点再钉一次）。
check(
  '① 两个类目键 = 事件 / 审批（QA-174 §3a：usage 改名）',
  zh['activity.kind.usage'] === '事件' && zh['activity.kind.approval'] === '审批',
  JSON.stringify([zh['activity.kind.usage'], zh['activity.kind.approval']]),
)
check(
  '① en 侧两个类目键 = Events / Approvals（QA-174 §3a）',
  en['activity.kind.usage'] === 'Events' && en['activity.kind.approval'] === 'Approvals',
  JSON.stringify([en['activity.kind.usage'], en['activity.kind.approval']]),
)
check(
  '① usage 不再叫「记录」/ Records（旧文案不许回来）',
  zh['activity.kind.usage'] !== '记录' && en['activity.kind.usage'] !== 'Records',
  JSON.stringify([zh['activity.kind.usage'], en['activity.kind.usage']]),
)
check(
  "① Segmented 的 usage 档位 value 仍是 'usage'（只改文案，不改枚举值）",
  /value:\s*'usage'/.test(page),
  page.match(/.{0,60}value: 'usage'.{0,60}/)?.[0],
)
check(
  '① i18n 里的 kind 键正好是四档（usage / approval / event / artifact）',
  Object.keys(zh).filter((k) => k.startsWith('activity.kind.')).sort().join(',') ===
    'activity.kind.approval,activity.kind.artifact,activity.kind.event,activity.kind.usage',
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
  for (const v of ['all', 'usage', 'approval', 'artifact']) {
    check(`③ Segmented 有 value='${v}'`, new RegExp(`value:\\s*'${v}'`).test(seg), seg.replace(/\s+/g, ' ').slice(0, 200))
  }
  for (const gone of ['session', 'automation']) {
    check(`③ Segmented 不再有 value='${gone}'`, !new RegExp(`value:\\s*'${gone}'`).test(seg), seg.replace(/\s+/g, ' ').slice(0, 200))
  }
  const options = seg.match(/\{ label:/g)?.length ?? 0
  check('③ Segmented 恰好四档（全部 / 记录 / 审批 / 产物）', options === 4, `options=${options}`)
  check(
    '③ 四档标签都用 i18n 键（activity.all / kind.usage / kind.approval / kind.artifact）',
    /activity\.all/.test(seg) &&
      /activity\.kind\.usage/.test(seg) &&
      /activity\.kind\.approval/.test(seg) &&
      /activity\.kind\.artifact/.test(seg),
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
  /activityUsage:\s*\(payload\?: \{ limit\?: number(?:; locale\?: string)? \}\) => Promise<unknown>/.test(envD),
  envD.match(/.{0,40}activityUsage.{0,60}/)?.[0],
)
check(
  '④ env.d.ts 声明了 activityArtifacts(payload?)',
  /activityArtifacts:\s*\(payload\?: \{ limit\?: number \}\) => Promise<unknown>/.test(envD),
  envD.match(/.{0,40}activityArtifacts.{0,60}/)?.[0],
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
  '④ 主进程侧 usage 通道已注册（activityIpc.ts 有 activity:usage + 事件行构建）',
  (() => {
    const ipc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activityIpc.ts'), 'utf8')
    // #177：通道里改调 buildEventPage（同一页同时拿行 + 改写用 facts）；buildEventRows
    // 仍是那条读盘路径的公开包装，两者都算「事件级」。
    return /'activity:usage'/.test(ipc) && /buildEvent(?:Page|Rows)/.test(ipc)
  })(),
  'activity:usage not registered',
)
check(
  '④ 主进程侧产物通道已注册（activityIpc.ts 有 activity:artifacts + buildArtifactRows）',
  (() => {
    const ipc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activityIpc.ts'), 'utf8')
    return /'activity:artifacts'/.test(ipc) && /buildArtifactRows/.test(ipc)
  })(),
  'activity:artifacts not registered',
)
check(
  '④ 页面调了 preload 的 activityArtifacts()',
  /api\.activityArtifacts\(/.test(page),
  page.match(/.{0,60}activityArtifacts.{0,60}/)?.[0],
)
check(
  '④ preload 暴露 activityArtifacts → activity:artifacts',
  /activityArtifacts:\s*\(payload\?:[^)]*\)[^\n]*\n?\s*ipcRenderer\.invoke\('activity:artifacts'/.test(preload),
  preload.match(/.{0,80}activity:artifacts.{0,40}/)?.[0],
)

// ── ⑤ lane D：没有会话列、没有会话点击，页面不 dispatch ─────────────────
check('⑤ 页面不再有 onOpenSession（lane D 明确删掉这条出口）', !/onOpenSession/.test(page), page.match(/.{0,80}onOpenSession.{0,80}/)?.[0])
check('⑤ 页面不再渲染会话标题（没有会话列）', !/sessionTitle/.test(page), page.match(/.{0,60}sessionTitle.{0,60}/)?.[0])
check(
  '⑤ 页面不把 sessionId 当可见文案/标题（只作为产物行的参数传出去）',
  !/title=\{row\.sessionId\}|>\{row\.sessionId\}</.test(page),
  page.match(/.{0,60}row\.sessionId.{0,60}/)?.[0],
)
check('⑤ 页面自己不 dispatch（dispatch 在 AppShell 里做）', !/dispatch\(/.test(page), page.match(/.{0,60}dispatch\(.{0,60}/)?.[0])
check('⑤ 页面不 import AppShell 的 store（跳转只走 prop）', !/useAppStore|useReducer/.test(page), page.match(/.{0,40}useAppStore.{0,40}/)?.[0])
check('⑤ 记录行不可点（事件行没有 onClick，只有产物行有）', (() => {
  const at = page.indexOf('const renderEventRow')
  const next = page.indexOf('const renderApprovalRow', at)
  if (at < 0 || next < 0) return false
  return !/onClick/.test(page.slice(at, next))
})(), 'event row gained an onClick')
// QA-174 §3c：审批行**可以**点开（disclosure 展开决策清单），但点击只切换本地
// 展开状态，绝不发 IPC、绝不跳转。⑥ 与 ⑯ 把「只切展开」这一点钉死。
check(
  '⑤ 审批行的 onClick 只切换展开状态（toggleExpanded，没有新 IPC / 没有跳转）',
  (() => {
    const at = page.indexOf('const renderApprovalRow')
    const next = page.indexOf('const renderArtifactRow', at)
    if (at < 0 || next < 0) return false
    const body = page.slice(at, next)
    return /onClick=\{expandable \? \(\) => toggleExpanded\(key\) : undefined\}/.test(body) &&
      !/onOpenArtifact|dispatch\(|ipcRenderer|window\.api/.test(body)
  })(),
  page.slice(page.indexOf('const renderApprovalRow'), page.indexOf('const renderArtifactRow')).replace(/\s+/g, ' ').slice(0, 300),
)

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
// QA-174 §3b → round 2（user item #12「活动/灵感的字号要降到 Skill/Plugin 那一档」）：
// 标题 13 / 副标题 13 / 时间 13，日期分节 13（round 2 二次下调：与技能/插件页正文同为 13）。
// 三段必须**切片**看（全文 grep 会被
// EVENT_EMOJI_STYLE / ICON_TILE_STYLE 的 `fontSize: 20` 蒙混过去）。
const styleConst = (name) => {
  const at = page.indexOf(`const ${name}: CSSProperties = {`)
  return at >= 0 ? page.slice(at, page.indexOf('}', at) + 1) : ''
}
const TITLE_STYLE_SRC = styleConst('TITLE_STYLE')
const SUBTITLE_STYLE_SRC = styleConst('SUBTITLE_STYLE')
const TS_STYLE_SRC = styleConst('TS_STYLE')
check(
  '⑥ 副标题是 13px 次要色（detail 在第 2 行）',
  /fontSize: 13/.test(SUBTITLE_STYLE_SRC) && /--ft-text-secondary/.test(SUBTITLE_STYLE_SRC),
  SUBTITLE_STYLE_SRC.replace(/\s+/g, ' '),
)
check(
  '⑥ 三段字号 = Skill/Plugin 那一档（标题 13 / 副标题 13 / 时间 13）',
  /fontSize: 13/.test(TITLE_STYLE_SRC) && /fontSize: 13/.test(SUBTITLE_STYLE_SRC) && /fontSize: 13/.test(TS_STYLE_SRC),
  [TITLE_STYLE_SRC, SUBTITLE_STYLE_SRC, TS_STYLE_SRC].map((s) => s.replace(/\s+/g, ' ')).join(' | '),
)
check(
  '⑥ 旧的 17 / 15 字号已不在三段里（round 2 降档）',
  !/fontSize: 17/.test(TITLE_STYLE_SRC) && !/fontSize: 15/.test(SUBTITLE_STYLE_SRC),
  [TITLE_STYLE_SRC, SUBTITLE_STYLE_SRC].map((s) => s.replace(/\s+/g, ' ')).join(' | '),
)
check('⑥ risk 有就同行追加', /row\.risk \?/.test(page), page.match(/.{0,60}row\.risk.{0,60}/)?.[0])
check('⑥ 右侧 Tag 仍用 activity.approved / activity.denied', /activity\.approved/.test(page) && /activity\.denied/.test(page), 'tag keys missing')
check('⑥ Tag 文案 = 已允许 / 已拒绝', zh['activity.approved'] === '已允许' && zh['activity.denied'] === '已拒绝', JSON.stringify([zh['activity.approved'], zh['activity.denied']]))
check(
  '⑥ 页面不重新实现 prettyTool / 模式文案（规则只许一个实现点）',
  !/prettyTool|跳过模式|自动模式|plugin_/.test(page),
  page.match(/.{0,60}(prettyTool|跳过模式|自动模式).{0,60}/)?.[0],
)
check(
  '⑥ 页面只用 decisions[] 里的 allow 挑「已允许 / 已拒绝」（不自己判审批结论）',
  /t\(locale, d\.allow \? 'activity\.approved' : 'activity\.denied'\)/.test(page),
  page.match(/.{0,80}d\.allow.{0,80}/)?.[0],
)

// ── ⑦ 热力图还在（这是这一页的正身）─────────────────────────────────────
check('⑦ 页面仍然渲染 TaskHeatmap', /<TaskHeatmap locale=\{locale\} \/>/.test(page), 'TaskHeatmap missing')
check('⑦ TaskHeatmap 是 import 进来的（复用，不是复制）', /from '\.\.\/chat\/TaskHeatmap'/.test(page), 'TaskHeatmap import missing')

// ── ⑧ 记录是事件行（lane D），automation 不进记录 ─────────────────────────
check(
  "⑧ 页面 EventRow.kind 只有 'event'（事件级，不是「会话 + 产物计数」）",
  /kind: 'event'[ \t]*\n/.test(page),
  page.match(/.{0,50}kind: 'event'.{0,60}/)?.[0],
)
check(
  '⑧ 页面不再有 UsageRow / usage.artifacts / usage.browsed 的旧句子',
  !/interface UsageRow/.test(page) && !/activity\.usage\.artifacts/.test(page) && !/activity\.usage\.browsed/.test(page),
  page.match(/.{0,60}UsageRow.{0,60}/)?.[0],
)
// #177 改写（spec「Renderer」）：页面**不再**自己拼「N 次请求 · M 份产物」。
// 两行文字都由主进程出（`summary` / `subtitle`），计数只剩**字段**（`toEventRow` 仍读
// 它们以保持行形状）；`activity.event.requests` / `.artifacts` 两条键仍住在 i18n.ts
// （spec：「Keep requestCountKey in i18n.ts … Delete the call site」）。
check(
  '⑧ 事件行的计数仍是字段（messageCount / artifactCount 仍被解析进行）',
  /messageCount: count\(row\.messageCount\)/.test(page) && /artifactCount: count\(row\.artifactCount\)/.test(page),
  page.match(/.{0,60}messageCount.{0,60}/)?.[0],
)
check(
  '⑧ #177：事件行的调用点不再拼计数键（activity.event.requests / .artifacts 不再出现在页面）',
  !/activity\.event\.requests/.test(page) && !/activity\.event\.artifacts/.test(page),
  page.match(/.{0,60}activity\.event\.(?:requests|artifacts).{0,60}/)?.[0],
)
check(
  '⑧ #177：两条计数键仍住在 i18n.ts（只删调用点，不删键）',
  typeof zh['activity.event.requests'] === 'string' &&
    typeof zh['activity.event.requestOne'] === 'string' &&
    typeof en['activity.event.requests'] === 'string',
  JSON.stringify([zh['activity.event.requests'], zh['activity.event.requestOne'], en['activity.event.requests']]),
)
check(
  '⑧ usage.ts 不 import automationRuns（记录只读会话 transcript + 产物两路 SoR）',
  !/automationRuns/.test(usageStripped),
  usageStripped.match(/.{0,60}automationRuns.{0,60}/)?.[0],
)
// lane D 定稿：spec §4 Lane D-5 说「usage.ts 整个掏空，只有 lane 外还有消费者时
// 才保留」。实际 grep 的结果是**有**一个 lane 外消费者 —— `main/ideas/sources.ts`
// 的 `IdeaSourceDeps.buildUsageRows`（灵感规则靠 artifactCount 判断「哪个会话产出
// 过东西」）。所以本模块保留原语义（会话一行 + 产物计数），被掏空的是**活动页这条
// 消费链**：activityIpc.ts 走 buildEventRows、ActivityPage 里没有 UsageRow。
// 下面两条把「谁用 / 谁不用」钉死 —— 哪天 ideas/sources.ts 也不用了，就该按 spec
// 删掉整个模块（那时这两条会红，提醒收摊）。
check(
  '⑧ 活动页这条链不再消费 usage.ts（IPC 走 events、页面无 UsageRow）',
  !/from '\.\/usage'/.test(ipcSrc) && !/buildUsageRows/.test(ipcSrc) && !/UsageRow/.test(page),
  [ipcSrc.match(/.{0,50}usage.{0,50}/)?.[0], page.match(/.{0,50}UsageRow.{0,50}/)?.[0]].join(' | '),
)
check(
  '⑧ usage.ts 的保留理由是 lane 外消费者 ideas/sources.ts（buildUsageRows + artifactCount）',
  /from '\.\.\/activity\/usage'/.test(ideasSrc) && /buildUsageRows/.test(ideasSrc) && /artifactCount/.test(usageSrc),
  ideasSrc.match(/.{0,60}activity\/usage.{0,60}/)?.[0],
)
check(
  "⑧ usage.ts 的 kind 仍然只有 'chat' | 'artifact'（旧消费者形状不变）",
  /kind: 'chat' \| 'artifact'/.test(usageSrc),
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

// ── ⑩ lane D：产物行 clickable 只取决于 row.exists ---------��────────────────
check(
  '⑩ 产物行 clickable = exists === true 且拿到出口',
  /const clickable = row\.exists === true && Boolean\(onOpenArtifact\)/.test(page),
  page.match(/.{0,80}clickable.{0,80}/)?.[0],
)
check(
  '⑩ 点击带 (artifactId, sessionId) —— 不是只传 artifactId',
  /onOpenArtifact\?\.\(row\.artifactId, row\.sessionId\)/.test(page),
  page.match(/.{0,80}onOpenArtifact\?\.\(.{0,80}/)?.[0],
)
check(
  '⑩ exists=false ⇒ 整行死文本（onClick 只在 clickable 时挂，FeedRow 同一条规则）',
  /const clickable = typeof props\.onClick === 'function'/.test(page) &&
    /onClick=\{clickable \? props\.onClick : undefined\}/.test(page) &&
    /role=\{clickable \? 'button' : undefined\}/.test(page),
  page.match(/.{0,80}props\.clickable.{0,80}/)?.[0],
)
check(
  '⑩ 死链有专门的说明文案（activity.artifact.missing），不装成可点',
  /activity\.artifact\.missing/.test(page) && /row\.exists\s*\?/.test(page),
  page.match(/.{0,60}artifact\.missing.{0,60}/)?.[0],
)
check(
  '⑩ 可点/可展开的行才给 pointer 光标（FEED_ROW_CLICKABLE_STYLE，只挂给 clickable 的 FeedRow）',
  /const FEED_ROW_CLICKABLE_STYLE: CSSProperties = \{\s*cursor: 'pointer'/.test(page) &&
    /style=\{clickable \? \{ \.\.\.FEED_ROW_STYLE, \.\.\.FEED_ROW_CLICKABLE_STYLE \} : FEED_ROW_STYLE\}/.test(page),
  page.match(/.{0,80}FEED_ROW_CLICKABLE_STYLE.{0,80}/)?.[0],
)
check(
  '⑩ 页面的 props 只有 onOpenArtifact（可选）',
  /interface ActivityPageProps \{[\s\S]*?onOpenArtifact\?: \(artifactId: string, sessionId: string\) => void[\s\S]*?\}/.test(page),
  page.match(/.{0,60}interface ActivityPageProps.{0,200}/)?.[0],
)

// ── ⑪ lane D：AppShell 只用 onOpenArtifact，出口 = select + selectArtifact ──
{
  const shell = readFileSync(joinPath(HERE, '..', 'layout', 'AppShell.tsx'), 'utf8')
  check('⑪ AppShell 给 ActivityPage 传 onOpenArtifact', /<ActivityPage onOpenArtifact=\{handleOpenActivityArtifact\} \/>/.test(shell), shell.match(/.{0,80}ActivityPage.{0,80}/)?.[0])
  check('⑪ AppShell 不再给 ActivityPage 传 onOpenSession', !/<ActivityPage[^>]{0,400}onOpenSession/.test(shell), shell.match(/.{0,80}<ActivityPage.{0,200}/)?.[0])
  check(
    '⑪ 出口做 session/select + ui/selectArtifact',
    /handleOpenActivityArtifact[\s\S]{0,700}session\/select[\s\S]{0,200}ui\/selectArtifact/.test(shell),
    shell.match(/.{0,60}handleOpenActivityArtifact.{0,200}/)?.[0],
  )
}

// ── ⑫ lane D：新键真的存在且四档都在 zh/en 里 ────────────────────────────
for (const k of [
  'activity.kind.event',
  'activity.kind.artifact',
  'activity.event.requests',
  'activity.event.artifacts',
  'activity.artifact.missing',
  'activity.artifact.format.file',
  'activity.noTarget',
  'activity.openArtifact',
]) {
  check(`⑫ 新键 ${k} 在 zh 表里`, typeof zh[k] === 'string' && zh[k].length > 0, JSON.stringify(zh[k]))
  check(`⑫ 新键 ${k} 在 en 表里`, typeof en[k] === 'string' && en[k].length > 0, JSON.stringify(en[k]))
}
check(
  '⑫ 事件/产物两条类目文案分得开（不是同一个词）',
  zh['activity.kind.event'] !== zh['activity.kind.artifact'] && en['activity.kind.event'] !== en['activity.kind.artifact'],
  JSON.stringify([zh['activity.kind.event'], zh['activity.kind.artifact']]),
)

// ── ⑬ wave2 R2(a)：产物行 status 不再 raw（'final' / 'draft'）─────────────
{
  const STATUS_LABEL = extractObjFrom(page, 'const STATUS_LABEL: Record<string, string> = {')

  check(
    '⑬ 产物行 meta 走 statusLabel(row.status, locale)（不再插 raw row.status）',
    /statusLabel\(row\.status, locale\)/.test(page),
    page.match(/.{0,80}statusLabel.{0,60}/)?.[0],
  )
  check(
    "⑬ 页面不再把 `${row.status}` 直接拼进可见文案（raw 'final'/'draft' 泄漏口）",
    !/\$\{row\.status\}/.test(page),
    page.match(/.{0,80}row\.status.{0,60}/)?.[0],
  )
  check(
    '⑬ STATUS_LABEL 只有 draft / final 两枚（store 的真实枚举）',
    JSON.stringify(Object.keys(STATUS_LABEL).sort()) === JSON.stringify(['draft', 'final']),
    JSON.stringify(Object.keys(STATUS_LABEL)),
  )
  check(
    '⑬ draft / final 分别映射到 activity.artifact.status.{draft,final}',
    STATUS_LABEL.draft === 'activity.artifact.status.draft' &&
      STATUS_LABEL.final === 'activity.artifact.status.final',
    JSON.stringify(STATUS_LABEL),
  )
  check(
    '⑬ statusLabel 对未知值不把 raw 值吐给用户（兜底到 status.draft 键）',
    /function statusLabel\(status: string, locale: string\): string/.test(page) &&
      /hasOwnProperty\.call\(STATUS_LABEL, status\)/.test(page) &&
      /'activity\.artifact\.status\.draft'/.test(page),
    page.match(/.{0,60}function statusLabel.{0,220}/)?.[0],
  )
  // 需求硬值：final = 定稿（不是「完成」），draft = 草稿；en = Final / Draft。
  check('⑬ zh activity.artifact.status.final === 定稿', zh['activity.artifact.status.final'] === '定稿', JSON.stringify(zh['activity.artifact.status.final']))
  check('⑬ zh activity.artifact.status.draft === 草稿', zh['activity.artifact.status.draft'] === '草稿', JSON.stringify(zh['activity.artifact.status.draft']))
  check('⑬ en activity.artifact.status.final === Final', en['activity.artifact.status.final'] === 'Final', JSON.stringify(en['activity.artifact.status.final']))
  check('⑬ en activity.artifact.status.draft === Draft', en['activity.artifact.status.draft'] === 'Draft', JSON.stringify(en['activity.artifact.status.draft']))
  check(
    '⑬ zh status 文案都不是裸英文（定稿 / 草稿）',
    !isUntranslated(zh['activity.artifact.status.final']) && !isUntranslated(zh['activity.artifact.status.draft']),
    JSON.stringify([zh['activity.artifact.status.final'], zh['activity.artifact.status.draft']]),
  )
  check(
    '⑬ en status 文案都不为空',
    String(en['activity.artifact.status.final'] ?? '').length > 0 &&
      String(en['activity.artifact.status.draft'] ?? '').length > 0,
    JSON.stringify([en['activity.artifact.status.final'], en['activity.artifact.status.draft']]),
  )
}

// ── ⑭ wave2 R2(b)：FORMAT_LABEL 覆盖 ArtifactFormat 全成员 + 每条都落到真键 ──
{
  const FORMAT_LABEL = extractObjFrom(page, 'const FORMAT_LABEL: Record<string, string> = {')
  // 真名单从 schema.ts 读（不靠硬编码；schema 加成员而页面没跟 → 下面那条红）。
  const schemaSrc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'artifact', 'schema.ts'), 'utf8')
  const enumMatch = schemaSrc.match(/export const ArtifactFormat = z\.enum\(\[([^\]]*)\]\)/)
  const members = enumMatch
    ? [...enumMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
    : []
  check(
    '⑭ 从 schema.ts 读到 ArtifactFormat 的成员名单（12 个）',
    members.length === 12,
    JSON.stringify(members),
  )
  const unmapped = members.filter((m) => typeof FORMAT_LABEL[m] !== 'string' || FORMAT_LABEL[m].length === 0)
  check(
    '⑭ ArtifactFormat 每个成员都有 FORMAT_LABEL 映射（不会静默回落「文件」）',
    members.length > 0 && unmapped.length === 0,
    `unmapped=${JSON.stringify(unmapped)}`,
  )

  const fallbackKey = (page.match(/const FORMAT_LABEL_FALLBACK = '([^']+)'/) ?? [])[1]
  check("⑭ 兜底键存在（FORMAT_LABEL_FALLBACK）", typeof fallbackKey === 'string' && fallbackKey.length > 0, String(fallbackKey))
  check(
    '⑭ formatLabel 只走 FORMAT_LABEL / 兜底键两条路（不再裸传 format）',
    /function formatLabel\(format: string, locale: string\): string/.test(page) &&
      /hasOwnProperty\.call\(FORMAT_LABEL, format\)/.test(page) &&
      /return t\(locale, key\)/.test(page),
    page.match(/.{0,60}function formatLabel.{0,260}/)?.[0],
  )

  check(
    '⑭ 每个 FORMAT_LABEL 值（含兜底）都是 zh / en 里真实存在且非空的键',
    Object.values(FORMAT_LABEL).every(
      (k) => typeof zh[k] === 'string' && zh[k].length > 0 && typeof en[k] === 'string' && en[k].length > 0,
    ) &&
      typeof zh[fallbackKey] === 'string' &&
      typeof en[fallbackKey] === 'string',
    JSON.stringify(Object.values(FORMAT_LABEL).filter((k) => typeof zh[k] !== 'string' || zh[k].length === 0)),
  )

  // 需求硬值（zh）：html→网页、image→图片、pdf→PDF、doc/word/document/office→文档、
  // sheet/spreadsheet→表格、deck→演示文稿（**不是**文档）、app→应用、其余→文件。
  const wantZh = {
    html: '网页',
    image: '图片',
    pdf: 'PDF',
    document: '文档',
    word: '文档',
    doc: '文档',
    office: '文档',
    spreadsheet: '表格',
    sheet: '表格',
    deck: '演示文稿',
    app: '应用',
    file: '文件',
  }
  for (const [member, want] of Object.entries(wantZh)) {
    const key = FORMAT_LABEL[member]
    check(
      `⑭ ${member} → zh「${want}」`,
      typeof key === 'string' && zh[key] === want,
      `key=${String(key)} zh=${JSON.stringify(key === undefined ? undefined : zh[key])}`,
    )
  }
  check(
    '⑭ deck 有自己的键（不再复用 doc —— 演示文稿渲染成「文档」是错的）',
    FORMAT_LABEL.deck !== FORMAT_LABEL.doc && FORMAT_LABEL.deck === 'activity.artifact.format.deck',
    JSON.stringify({ deck: FORMAT_LABEL.deck, doc: FORMAT_LABEL.doc }),
  )
  check(
    '⑭ html / image / pdf 各有自己的键（这三枚以前都叫「文件」）',
    new Set([FORMAT_LABEL.html, FORMAT_LABEL.image, FORMAT_LABEL.pdf, FORMAT_LABEL.file]).size === 4,
    JSON.stringify([FORMAT_LABEL.html, FORMAT_LABEL.image, FORMAT_LABEL.pdf, FORMAT_LABEL.file]),
  )
  check(
    '⑭ zh 格式文案都不是裸英文（PDF 是真专有名词，放行）',
    Object.keys(wantZh).every((m) => !isUntranslated(zh[FORMAT_LABEL[m]])),
    JSON.stringify(Object.keys(wantZh).filter((m) => isUntranslated(zh[FORMAT_LABEL[m]]))),
  )
  check(
    '⑭ en 格式文案都不为空',
    Object.keys(wantZh).every((m) => String(en[FORMAT_LABEL[m]] ?? '').length > 0),
    JSON.stringify(Object.keys(wantZh).filter((m) => String(en[FORMAT_LABEL[m]] ?? '').length === 0)),
  )
}

// ── ⑮ wave2 R2(c)：每个 locale-* 包都带上新键（目录真名单，不写死 7）────
{
  const pluginsDir = joinPath(HERE, '..', '..', '..', '..', 'resources', 'plugins')
  const packDirs = readdirSync(pluginsDir).filter((d) => d.startsWith('locale-'))
  check('⑮ 至少读到 7 个 locale-* 包（目录真名单）', packDirs.length >= 7, packDirs.join(','))

  const NEW_KEYS = [
    'activity.artifact.format.file',
    'activity.artifact.format.html',
    'activity.artifact.format.image',
    'activity.artifact.format.pdf',
    'activity.artifact.format.doc',
    'activity.artifact.format.sheet',
    'activity.artifact.format.deck',
    'activity.artifact.format.app',
    'activity.artifact.status.draft',
    'activity.artifact.status.final',
  ]

  for (const dir of packDirs) {
    const code = dir.slice('locale-'.length)
    let body = null
    try {
      const pack = JSON.parse(readFileSync(joinPath(pluginsDir, dir, 'hostLocales.json'), 'utf8'))
      body = pack[code] ?? Object.values(pack)[0] ?? null
    } catch (err) {
      body = null
    }
    check(`⑮ ${code}: 包能解析出 ${code} 这一层字典`, body !== null && typeof body === 'object', String(body))
    if (body === null || typeof body !== 'object') continue

    const missing = NEW_KEYS.filter((k) => typeof body[k] !== 'string' || body[k].length === 0)
    check(`⑮ ${code}: 新键全部存在且非空（${NEW_KEYS.length} 条）`, missing.length === 0, missing.join(','))

    // 占位符与 zh 完全一致（防译丢/多造）
    const phBad = NEW_KEYS.filter((k) => {
      const p = JSON.stringify([...String(body[k] ?? '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
      const z = JSON.stringify([...String(zh[k] ?? '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
      return p !== z
    })
    check(`⑮ ${code}: 新键占位符与 zh 一致`, phBad.length === 0, phBad.join(','))

    // 不许把英文照抄进任何包（逐字相同 = 没译）。PDF 缩略词 + 已核过的同形词放行。
    // 负向对照：把 ja 的 html 直接改成 en 的 'Web page' → 这条红。
    const copied = NEW_KEYS.filter(
      (k) =>
        !PROPER_NOUN_VALUES.has(String(body[k])) &&
        !LEGIT_SAME_AS_EN.has(`${code}|${k}`) &&
        (String(body[k]) === String(en[k]) || String(body[k]).toLowerCase() === String(en[k]).toLowerCase()),
    )
    check(`⑮ ${code}: 新键不是照抄 en（PDF / 已核同形词除外）`, copied.length === 0, copied.join(','))

    // 也不许把 zh 原文照拷进别的包（那等于没译）；zh-hant 是中文变体，同形正常。
    const copiedZh = NEW_KEYS.filter(
      (k) =>
        !PROPER_NOUN_VALUES.has(String(body[k])) &&
        !ZH_VARIANT_CODES.has(code) &&
        String(body[k]) === String(zh[k]),
    )
    check(`⑮ ${code}: 新键不是照抄 zh`, copiedZh.length === 0, copiedZh.join(','))

    // 非拉丁字母的语种：值里必须真的有该语言的字符（否则是没译的英文）。
    // es / vi 本身就是拉丁字母，跳过这条，由上面的「不是照抄 en」覆盖。
    // 负向对照：把 ar 的 deck 写成 'Presentation' → 这条红。
    if (NON_LATIN_SCRIPT.has(code)) {
      const untranslated = NEW_KEYS.filter((k) => isUntranslated(body[k]))
      check(`⑮ ${code}: 新键文案都是真译文（含该语言字符，PDF 除外）`, untranslated.length === 0, untranslated.join(','))
    } else {
      check(`⑮ ${code}: 拉丁字母语种 —— 新键已由「不是照抄 en/zh」证明译过（无需非 ASCII）`, true)
    }
  }
}

// ── ⑯ QA-174 §3a：两条文案改动的**字面**断言（zh + en + 每一个 pack）───────
{
  check(
    "⑯ activity.kind.usage 的 zh === 事件（不再是 记录）",
    zh['activity.kind.usage'] === '事件',
    JSON.stringify(zh['activity.kind.usage']),
  )
  check(
    "⑯ activity.kind.usage 的 en === Events（不再是 Records）",
    en['activity.kind.usage'] === 'Events',
    JSON.stringify(en['activity.kind.usage']),
  )
  check(
    "⑯ activity.artifact.missing 的 zh === 已失效（不再带括号解释）",
    zh['activity.artifact.missing'] === '已失效' && !/[（(]/.test(zh['activity.artifact.missing']),
    JSON.stringify(zh['activity.artifact.missing']),
  )
  check(
    "⑯ activity.artifact.missing 的 en === Unavailable（不再带括号解释）",
    en['activity.artifact.missing'] === 'Unavailable' && !/[（(]/.test(en['activity.artifact.missing']),
    JSON.stringify(en['activity.artifact.missing']),
  )
  check(
    '⑯ 两处「旧文案的语义后缀」在 i18n.ts 里彻底消失（文件/会话不在了 / the file or chat is gone）',
    !/文件或会话不在了|the file or chat is gone/.test(i18nSrc),
    i18nSrc.match(/.{0,60}文件或会话不在了.{0,60}/)?.[0],
  )
  // 每个 pack 也带上这两条的对应译法（parity 门只看键存在 + 占位符，不看语义；
  // 这里按目录真名单再钉一次「不是照抄 en / 不是空」）。
  const pluginsDir2 = joinPath(HERE, '..', '..', '..', '..', 'resources', 'plugins')
  for (const dir of readdirSync(pluginsDir2).filter((d) => d.startsWith('locale-'))) {
    const code = dir.slice('locale-'.length)
    const body = JSON.parse(readFileSync(joinPath(pluginsDir2, dir, 'hostLocales.json'), 'utf8'))[code] ?? {}
    check(
      `⑯ ${code}: activity.kind.usage 与 activity.artifact.missing 都已译、非空、不是照抄 en`,
      typeof body['activity.kind.usage'] === 'string' &&
        body['activity.kind.usage'].length > 0 &&
        body['activity.kind.usage'] !== en['activity.kind.usage'] &&
        typeof body['activity.artifact.missing'] === 'string' &&
        body['activity.artifact.missing'].length > 0 &&
        !String(body['activity.artifact.missing']).includes('(') &&
        !String(body['activity.artifact.missing']).includes('（'),
      JSON.stringify([body['activity.kind.usage'], body['activity.artifact.missing']]),
    )
  }
}

// ── ⑰ QA-174 §3b：Muse 式信息流的行解剖 ────────────────────────────────────
{
  // (a) 不再用 antd List：没有 List / List.Item / divider / card / 行背景。
  const listImports = (page.match(/\bList\b/g) ?? []).length
  check('⑰ 页面里不再出现 antd List（List / List.Item 全删）', listImports === 0, `count=${listImports}`)
  check('⑰ import 里没有 List', !/import \{[^}]*\bList\b[^}]*\} from 'antd'/.test(page), page.match(/import \{[^}]*\} from 'antd'/)?.[0])
  check(
    '⑰ 没有 antd Divider / Card（没有分割线与卡片）',
    !/\bDivider\b|\bCard\b/.test(page),
    page.match(/.{0,40}(Divider|Card).{0,40}/)?.[0],
  )
  check(
    '⑰ 行本身没有背景填充（唯一的 background 是图标块的 subtle fill，行是 none）',
    (page.match(/background: '(?!none)/g) ?? []).length === 1 &&
      /const ICON_TILE_STYLE[\s\S]{0,400}background: 'var\(--ft-accent-muted\)'/.test(page),
    JSON.stringify((page.match(/.{0,30}background: '[^']*'/g) ?? []).slice(0, 5)),
  )
  check('⑰ 没有 onOpenSession / dispatch / 新 IPC', !/onOpenSession|dispatch\(|ipcRenderer|window\.api\[/.test(page))

  // (b) 图标块：44×44、radius 12、per-category glyph。
  const tileAt = page.indexOf('const ICON_TILE_STYLE')
  const tile = tileAt >= 0 ? page.slice(tileAt, page.indexOf('}', tileAt) + 1) : ''
  check('⑰ 图标块 ICON_TILE_STYLE 存在', tile.length > 0, 'no ICON_TILE_STYLE')
  check('⑰ 图标块 44×44', /flex: '0 0 44px'/.test(tile) && /width: 44/.test(tile) && /height: 44/.test(tile), tile.replace(/\s+/g, ' '))
  check('⑰ 图标块 borderRadius: 12', /borderRadius: 12/.test(tile), tile.replace(/\s+/g, ' '))
  check('⑰ 图标块有 subtle fill（--ft-accent-muted）', /--ft-accent-muted/.test(tile), tile.replace(/\s+/g, ' '))
  // #177 addendum 2（门 ⑰ 反转）：事件行的左列改成 **LLM 给的 emoji**（20px 裸 emoji），
  // 不再有固定的 <ThunderboltOutlined /> 类别图标。审批 / 产物保持既有 glyph + 44 tile。
  // 负向对照：
  //   · 把 `<ThunderboltOutlined />` 放回 `renderEventRow` → 「事件行没有 Thunderbolt」红；
  //   · 把事件 emoji span 的 `fontSize` 改成 36 → 「事件 emoji 20px」+「不裹 tile」两条红；
  //   · 把事件 emoji 包进 `ICON_TILE_STYLE` → 「事件 emoji 不裹 ICON_TILE_STYLE」红；
  //   · 把 `SafetyCertificateOutlined` / `FileTextOutlined` 删掉 → 「审批/产物 glyph 还在」红。
  check(
    '⑰ 审批 / 产物的 glyph 还在（SafetyCertificate / FileText）',
    /<SafetyCertificateOutlined \/>/.test(page) && /<FileTextOutlined \/>/.test(page),
    'approval/artifact glyphs missing',
  )
  check(
    '⑰ 事件行没有 ThunderboltOutlined（#177：左列是 LLM emoji，不是固定类别图标）',
    !/ThunderboltOutlined/.test(page),
    page.match(/.{0,80}ThunderboltOutlined.{0,80}/)?.[0],
  )
  check(
    '⑰ renderEventRow 传的是 row.emoji（字符串 ⇒ 裸 emoji 分支）',
    (() => {
      const at = page.indexOf('const renderEventRow')
      const end = page.indexOf('const renderApprovalRow')
      const body = at >= 0 && end > at ? page.slice(at, end) : ''
      return /icon=\{row\.emoji\}/.test(body) && !/icon=\{</.test(body)
    })(),
    page.match(/.{0,80}const renderEventRow.{0,400}/)?.[0],
  )
  check('⑰ glyph 都从 @ant-design/icons 来', /from '@ant-design\/icons'/.test(page), page.match(/from '@ant-design\/icons'/)?.[0])

  // #177 addendum 2：事件 emoji 的左列 = **20px 裸 emoji**，与 IdeasPage 事件可比列逐字相同。
  const emojiAt = page.indexOf('const EVENT_EMOJI_STYLE')
  const emojiStyle = emojiAt >= 0 ? page.slice(emojiAt, page.indexOf('}', emojiAt) + 1) : ''
  check('⑰ 事件 emoji 的样式常量存在（EVENT_EMOJI_STYLE）', emojiStyle.length > 0, 'no EVENT_EMOJI_STYLE')
  check(
    '⑰ 事件 emoji 是 20px（flex 0 0 20px / fontSize 20 / lineHeight 1）',
    /flex: '0 0 20px'/.test(emojiStyle) && /fontSize: 20/.test(emojiStyle) && /lineHeight: 1/.test(emojiStyle),
    emojiStyle.replace(/\s+/g, ' '),
  )
  check('⑰ 事件 emoji 不是 36px（灵感页那档太大，用户点名要缩小对齐）', !/fontSize: 36/.test(page), page.match(/.{0,40}fontSize: 36.{0,40}/)?.[0])
  check(
    '⑰ 事件 emoji 不裹 ICON_TILE_STYLE（没有 44×44 / radius 12 / accent 底色）',
    (() => {
      const at = page.indexOf('{typeof props.icon === \'string\' ? (')
      const body = at >= 0 ? page.slice(at, page.indexOf(') : (', at)) : ''
      return body.length > 0 && /EVENT_EMOJI_STYLE/.test(body) && !/ICON_TILE_STYLE/.test(body)
    })(),
    page.match(/.{0,60}typeof props\.icon === 'string'.{0,200}/)?.[0],
  )
  check(
    '⑰ 事件 emoji span 是装饰性的（aria-hidden，读屏只读 title）',
    /<span aria-hidden="true" style=\{EVENT_EMOJI_STYLE\}>/.test(page),
    page.match(/.{0,60}EVENT_EMOJI_STYLE\}>/)?.[0],
  )
  check(
    '⑰ FeedRow 的 icon 允许 string（事件）与 JSX.Element（审批/产物）两态',
    /icon: JSX\.Element \| string/.test(page),
    page.match(/.{0,40}icon: JSX\.Element.{0,40}/)?.[0],
  )

  // (c) 三行同左对齐，时间戳不右浮（没有 marginLeft:'auto' / float / textAlign right）。
  check('⑰ 三行是 title / subtitle / timestamp 的顺序', /TITLE_STYLE[\s\S]{0,400}SUBTITLE_STYLE[\s\S]{0,400}TS_STYLE/.test(page), 'three-line order drifted')
  const tsAt = page.indexOf('const TS_STYLE')
  const tsStyle = tsAt >= 0 ? page.slice(tsAt, page.indexOf('}', tsAt) + 1) : ''
  check('⑰ 时间戳 13px 更暗（--ft-text-muted）', /fontSize: 13/.test(tsStyle) && /--ft-text-muted/.test(tsStyle), tsStyle.replace(/\s+/g, ' '))
  check('⑰ 时间戳左对齐在文字列里（textAlign: start / left）', /textAlign: '(?:start|left)'/.test(tsStyle), tsStyle.replace(/\s+/g, ' '))
  check('⑰ 时间戳不再右浮（无 marginLeft auto / float right）', !/marginLeft: 'auto'|float: 'right'|marginInlineStart: 'auto'/.test(page), page.match(/.{0,60}marginLeft: 'auto'.{0,60}/)?.[0])
  check('⑰ 时间戳渲染在文字列内（不在行尾 sibling）', /<div style=\{TS_STYLE\}>/.test(page), 'timestamp left the text column')
  check('⑰ 行与行 ~24px 垂直间隔（FEED_ROW_STYLE margin bottom 24）', /const FEED_ROW_STYLE[\s\S]{0,500}margin: '0 0 24px 0'/.test(page), 'row gap drifted')
  check('⑰ 行外框没有背景 / 边框（background none / border none）', /background: 'none'/.test(page) && /border: 'none'/.test(page), 'row gained a card look')
  check('⑰ 副标题最多两行（WebkitLineClamp: 2）', /WebkitLineClamp: 2/.test(page), page.match(/.{0,40}WebkitLineClamp.{0,40}/)?.[0])

  // (d) 日期分节：今天 / 昨天 / date，粗体 20px、左对齐、距首行 ~24px。
  check('⑰ 页面有日期分节（FeedSection + sections 分组）', /interface FeedSection/.test(page) && /const sections = useMemo/.test(page), 'no day sections')
  check('⑰ 分节用 activity.day.today / activity.day.yesterday 两条键', /activity\.day\.today/.test(page) && /activity\.day\.yesterday/.test(page), 'day keys missing from page')
  check('⑰ 其余日期走本地化 toLocaleDateString', /toLocaleDateString/.test(page), 'date fallback missing')
  const dhAt = page.indexOf('const DAY_HEADER_STYLE')
  const dhStyle = dhAt >= 0 ? page.slice(dhAt, page.indexOf('}', dhAt) + 1) : ''
  check('⑰ 分节标题粗体 13px（round 2 二次下调：20 → 13）', /fontSize: 13/.test(dhStyle) && /fontWeight: 700/.test(dhStyle), dhStyle.replace(/\s+/g, ' '))
  check('⑰ 分节标题左对齐（textAlign: start / left）', /textAlign: '(?:start|left)'/.test(dhStyle), dhStyle.replace(/\s+/g, ' '))
  check('⑰ 分节标题上方留白 ~24px', /margin: '24px 0 12px'/.test(dhStyle), dhStyle.replace(/\s+/g, ' '))
  check('⑰ 分节标题真的渲染出来（{section.label}）', /\{section\.label\}/.test(page), 'section label not rendered')
  check('⑰ 整条流是一个滚动组（ft-auto-body 单容器，没有每行自己的滚动）', /ft-auto-body/.test(page) && !/overflow: 'auto'/.test(page), 'feed scroll drifted')

  // (e) 四个 textual 分段还在（全部 / 事件 / 审批 / 产物）。
  for (const [v, key] of [
    ['all', 'activity.all'],
    ['usage', 'activity.kind.usage'],
    ['approval', 'activity.kind.approval'],
    ['artifact', 'activity.kind.artifact'],
  ]) {
    check(`⑰ Segmented 的 ${v} 档仍是文字（${key}）`, new RegExp(`label: t\\(locale, '${key.replace(/\./g, '\\.')}'\\),\\s*value: '${v}'`).test(page), page.match(new RegExp(`.{0,60}value: '${v}'.{0,40}`))?.[0])
  }
  check('⑰ Segmented 每档都不是 icon（没有 icon: 属性）', !/<Segmented[\s\S]{0,900}?icon:/.test(page), 'segments gained icons')

  // (f) 日期分组的两个纯函数真的会算（从源码里抠出来在假「现在」上跑）。
  // 纯函数直接从源码里抠出来跑（注释已被 stripComments 去掉，所以按函数名切片）。
  const pureStart = page.indexOf('function feedDayStart')
  const pureEnd = page.indexOf('function daySectionLabel')
  const pure =
    pureStart >= 0 && pureEnd > pureStart ? page.slice(pureStart, pureEnd) : ''
  check('⑰ 从源码里读到 feedDayStart / feedDayOffset / feedDayKey 三个纯函数', /function feedDayKey/.test(pure), pure.slice(0, 120))
  // 纯函数体是 TS（有类型标注）：把这几处标注剥掉再喂给 Function（只剥标注，不改逻辑）。
  const pureJs = pure
    .replace(/\(ts: number, now: number\)/g, '(ts, now)')
    .replace(/\(ts: number\)/g, '(ts)')
    .replace(/\): number \{/g, ') {')
    .replace(/\): string \{/g, ') {')
  const { feedDayKey, feedDayOffset } = Function(`${pureJs}\nreturn { feedDayKey, feedDayOffset }`)()
  const NOW = new Date(2026, 4, 20, 12, 0, 0, 0).getTime()
  const TODAY = new Date(2026, 4, 20, 9, 30, 0, 0).getTime()
  const YESTERDAY = new Date(2026, 4, 19, 23, 59, 0, 0).getTime()
  const OLDER = new Date(2026, 4, 18, 8, 0, 0, 0).getTime()
  check('⑰ feedDayOffset: 今天 = 0', feedDayOffset(TODAY, NOW) === 0, String(feedDayOffset(TODAY, NOW)))
  check('⑰ feedDayOffset: 昨天 = 1（23:59 也算昨天）', feedDayOffset(YESTERDAY, NOW) === 1, String(feedDayOffset(YESTERDAY, NOW)))
  check('⑰ feedDayOffset: 前天 = 2', feedDayOffset(OLDER, NOW) === 2, String(feedDayOffset(OLDER, NOW)))
  check('⑰ feedDayOffset: 未来（时钟偏差）按今天 = 0', feedDayOffset(NOW + 3600 * 1000, NOW) === 0, String(feedDayOffset(NOW + 3600 * 1000, NOW)))
  check(
    '⑰ feedDayKey: 同一天同一键、跨天不同键',
    feedDayKey(TODAY) === feedDayKey(new Date(2026, 4, 20, 0, 0, 1).getTime()) &&
      feedDayKey(TODAY) !== feedDayKey(YESTERDAY),
    JSON.stringify([feedDayKey(TODAY), feedDayKey(YESTERDAY)]),
  )
}

// ── ⑱ QA-174 §3c：审批行是可展开的（disclosure，无新 IPC）──────────────────
{
  check('⑱ ApprovalRow 带 decisions[]（组行的形状）', /interface ApprovalDecisionRow/.test(page) && /decisions: ApprovalDecisionRow\[\]/.test(page), 'decisions[] missing')
  check('⑱ 组行的 allowCount / denyCount / detail 都读了', /allowCount/.test(page) && /denyCount/.test(page) && /row\.detail/.test(page), 'group counts missing')
  check('⑱ 展开状态是本地 state（expandedKeys 一个 Set）', /const \[expandedKeys, setExpandedKeys\] = useState<ReadonlySet<string>>/.test(page), 'no expandedKeys state')
  check('⑱ 点击切换（toggleExpanded 里 has ⇒ delete / else ⇒ add）', /const toggleExpanded = \(key: string\)/.test(page) && /next\.has\(key\)\) next\.delete\(key\)/.test(page), 'toggle missing')
  check('⑱ 默认收起（初始 Set 为空）', /useState<ReadonlySet<string>>\(\(\) => new Set<string>\(\)\)/.test(page), 'not collapsed by default')
  check('⑱ 展开后逐条渲染 decisions[]（d.title 是主进程原文）', /\{row\.decisions\.map\(/.test(page) && /\{d\.title\}/.test(page), 'decision list not rendered')
  check('⑱ 展开清单只在展开时渲染（expanded && expandable）', /expanded && expandable \?/.test(page), 'disclosure not guarded')
  check('⑱ chevron 有开/合两态（DownOutlined / RightOutlined）', /<DownOutlined \/>/.test(page) && /<RightOutlined \/>/.test(page), 'chevron missing')
  check(
    '⑱ 键盘可访问（role=button + tabIndex=0 + onKeyDown 真的挂上 + Enter/Space 触发 toggle）',
    /role=\{clickable \? 'button' : undefined\}/.test(page) &&
      /tabIndex=\{clickable \? 0 : undefined\}/.test(page) &&
      /onKeyDown=\{clickable \? onKeyDown : undefined\}/.test(page) &&
      /e\.key === 'Enter'/.test(page) &&
      /e\.key === ' '/.test(page) &&
      /\.preventDefault\(\)\s*\n?\s*props\.onClick\?\.\(\)/.test(page),
    'keyboard path missing',
  )
  check('⑱ 读屏拿得到展开状态（aria-expanded）', /aria-expanded=\{props\.expandable \? props\.expanded === true : undefined\}/.test(page), 'aria-expanded missing')
  check('⑱ 展开/收起的读屏文案走 i18n 键（不写死字符串）', /activity\.approval\.expand/.test(page) && /activity\.approval\.collapse/.test(page), 'disclosure copy hardcoded')
  check('⑱ 审批行没有新增 IPC（页面只调已有的三个取数方法）', (page.match(/api\.activity[A-Z]\w*\(/g) ?? []).sort().join(',') === 'api.activityApprovals(,api.activityArtifacts(,api.activityUsage(', (page.match(/api\.activity[A-Z]\w*\(/g) ?? []).join(','))
  check(
    '⑱ 旧形状（grouped:false，无 decisions）也吃得下（toDecisions 兜成一条）',
    /function toDecisions\(/.test(page) &&
      /if \(!Array\.isArray\(raw\)\) return \[\{ ts: fallbackTs, title: fallbackTitle, allow: fallbackAllow \}\]/.test(page),
    page.match(/.{0,60}function toDecisions.{0,220}/)?.[0],
  )
}

// ── ⑲ QA-174 §3b/§3c 新键：zh + en + 7 个 pack 都齐、占位符与 zh 一致 ───────
{
  const NEW_KEYS_174 = [
    'activity.day.today',
    'activity.day.yesterday',
    'activity.approval.expand',
    'activity.approval.collapse',
    'activity.approval.allowed',
    'activity.approval.denied',
    'activity.approval.groupTitle',
    'activity.approval.groupTitleMixed',
  ]
  for (const k of NEW_KEYS_174) {
    check(`⑲ 新键 ${k} 在 zh 表里且非空`, typeof zh[k] === 'string' && zh[k].length > 0, JSON.stringify(zh[k]))
    check(`⑲ 新键 ${k} 在 en 表里且非空`, typeof en[k] === 'string' && en[k].length > 0, JSON.stringify(en[k]))
    check(`⑲ 新键 ${k} 的 zh 不是裸英文`, !isUntranslated(zh[k]), JSON.stringify(zh[k]))
    check(`⑲ 新键 ${k} 进了 MESSAGE_KEYS 白名单（pack 才可能覆盖）`, i18nSrc.includes(`'${k}'`), k)
  }
  // 占位符：两条 disclosure 文案在 zh/en 里都只带 {n}，7 个包逐字对齐。
  check(
    '⑲ activity.approval.expand / collapse 的占位符就是 {n}（zh 与 en 一致）',
    /\{n\}/.test(zh['activity.approval.expand']) &&
      /\{n\}/.test(zh['activity.approval.collapse']) &&
      /\{n\}/.test(en['activity.approval.expand']) &&
      /\{n\}/.test(en['activity.approval.collapse']),
    JSON.stringify([zh['activity.approval.expand'], en['activity.approval.expand']]),
  )
  // 主进程的中性标题 / 计数措辞必须与 zh 键**同一份**措辞（组行的句子在主进程出，
  // 渲染端不重算；抄错一个字就是「主进程说批准、i18n 说处理」）。负向对照：
  // 把 approvalGroups.ts 的 neutralTitle 改成别的词 → 这三条红。
  const groupSrcZh = stripComments(
    readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activity', 'approvalGroups.ts'), 'utf8'),
  )
  check(
    "⑲ 主进程中性标题与 zh 键同措辞（批准了 {n} 项操作 / 处理了 {n} 项操作）",
    groupSrcZh.includes('`批准了 ${n} 项操作`') && groupSrcZh.includes('`处理了 ${n} 项操作`'),
    groupSrcZh.match(/.{0,40}项操作.{0,20}/g)?.join(' | '),
  )
  check(
    "⑲ zh 键的措辞把 {n} 换成数字后与主进程输出逐字相同",
    zh['activity.approval.groupTitle'].replace('{n}', '3') === '批准了 3 项操作' &&
      zh['activity.approval.groupTitleMixed'].replace('{n}', '4') === '处理了 4 项操作',
    JSON.stringify([zh['activity.approval.groupTitle'], zh['activity.approval.groupTitleMixed']]),
  )
  check(
    "⑲ zh 计数模板拼起来正好是主进程的 detail 措辞（允许 3 项 · 拒绝 1 项）",
    [zh['activity.approval.allowed'].replace('{n}', '3'), zh['activity.approval.denied'].replace('{n}', '1')].join(' · ') ===
      '允许 3 项 · 拒绝 1 项',
    JSON.stringify([zh['activity.approval.allowed'], zh['activity.approval.denied']]),
  )
  const pluginsDir3 = joinPath(HERE, '..', '..', '..', '..', 'resources', 'plugins')
  const packs174 = readdirSync(pluginsDir3).filter((d) => d.startsWith('locale-'))
  check('⑲ 至少 7 个 locale-* 包', packs174.length >= 7, packs174.join(','))
  for (const dir of packs174) {
    const code = dir.slice('locale-'.length)
    const body = JSON.parse(readFileSync(joinPath(pluginsDir3, dir, 'hostLocales.json'), 'utf8'))[code] ?? {}
    const missing = NEW_KEYS_174.filter((k) => typeof body[k] !== 'string' || body[k].length === 0)
    check(`⑲ ${code}: ${NEW_KEYS_174.length} 条新键都存在且非空`, missing.length === 0, missing.join(','))
    const phBad = NEW_KEYS_174.filter((k) => {
      const p = JSON.stringify([...String(body[k] ?? '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
      const z = JSON.stringify([...String(zh[k] ?? '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
      return p !== z
    })
    check(`⑲ ${code}: 新键占位符与 zh 完全一致`, phBad.length === 0, phBad.join(','))
    const copied = NEW_KEYS_174.filter(
      (k) => String(body[k]) === String(en[k]) || String(body[k]).toLowerCase() === String(en[k]).toLowerCase(),
    )
    // zh-hant 与 zh 同形是正常的（同为中文）；英文同形一律不算译过。
    check(`⑲ ${code}: 新键不是照抄 en`, copied.length === 0, copied.join(','))
    if (NON_LATIN_SCRIPT.has(code)) {
      check(
        `⑲ ${code}: 新键是真译文（含该语言字符）`,
        NEW_KEYS_174.every((k) => !isUntranslated(body[k])),
        NEW_KEYS_174.filter((k) => isUntranslated(body[k])).join(','),
      )
    }
  }
}

// ── ⑳ QA-174 §3c：主进程侧真的聚合了（IPC 走 groupApprovalRows）────────────
{
  const groupSrcRaw = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activity', 'approvalGroups.ts'), 'utf8')
  const groupSrc = stripComments(groupSrcRaw)
  check(
    '⑳ approvalGroups.ts 导出 APPROVAL_GROUP_GAP_MS = 10 分钟（600000）',
    /export const APPROVAL_GROUP_GAP_MS = 10 \* 60 \* 1000/.test(groupSrc) ||
      /export const APPROVAL_GROUP_GAP_MS = 600000/.test(groupSrc),
    groupSrc.match(/.{0,50}APPROVAL_GROUP_GAP_MS.{0,50}/)?.[0],
  )
  check('⑳ approvalGroups.ts 导出 groupApprovalRows', /export function groupApprovalRows/.test(groupSrc))
  check(
    '⑳ activityIpc.ts 真的调 groupApprovalRows（不是渲染端重算，也不只是 import 挂着）',
    /return success\(\{ items: groupApprovalRows\(scoped, \{ locale \}\) as ApprovalItem\[\] \}\)/.test(ipcSrc),
    ipcSrc.match(/.{0,80}return success.{0,100}/g)?.join(' | '),
  )
  check('⑳ activity:approvals 的 zod 参数收了 grouped?: boolean', /grouped: z\.boolean\(\)\.optional\(\)/.test(ipcSrc), ipcSrc.match(/.{0,60}grouped:.{0,60}/)?.[0])
  check('⑳ grouped 默认 true（只有显式 false 才退回逐条）', /if \(parsed\.data\.grouped === false\) return success\(\{ items: scoped as ApprovalItem\[\] \}\)/.test(ipcSrc), ipcSrc.match(/.{0,80}grouped === false.{0,80}/)?.[0])
  check('⑳ 信封没变（仍是 success({ items })）', /return success\(\{ items: .*groupApprovalRows/.test(ipcSrc), ipcSrc.match(/.{0,60}return success.{0,80}/)?.[0])
  check('⑳ 闸门没变（handler 里仍有 if (!guard(e)) return guardFailure()）', /if \(!guard\(e\)\) return guardFailure\(\)/.test(ipcSrc))
  check('⑳ approvals.ts 没被放宽（白名单那三个函数还在）', /function pick\(input: unknown\)/.test(readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activity', 'approvals.ts'), 'utf8')))
}

// ── ㉑ #177：事件行的 LLM 文案后台推送链路 ─────────────────────────────────
//
// spec「Preload / env.d.ts」+「Renderer」：主进程改写成功后 `webContents.send(
// 'activity:events-updated', { items: [{ id, title, subtitle }] })`；preload 暴露
// `onActivityEventsUpdated(cb) => off`；页面订阅、按 id merge、卸载时 off()。
// 负向对照：删掉 preload 的 `onActivityEventsUpdated`（或页面里的订阅 effect）
// → 本段三条红。
{
  // (a) preload：通道名 + off() 一对一移除同一个 handler（与 onIdeasUpdated 同形）。
  const preloadAt = preload.indexOf('onActivityEventsUpdated')
  const preloadBody = preloadAt >= 0 ? preload.slice(preloadAt, preload.indexOf('\n  },', preloadAt) + 4) : ''
  check('㉑ preload 暴露 onActivityEventsUpdated', preloadAt >= 0 && preloadBody.length > 0, 'preload has no onActivityEventsUpdated')
  check(
    '㉑ preload 监听 activity:events-updated 并返回 off()',
    /ipcRenderer\.on\('activity:events-updated'/.test(preloadBody) &&
      /return \(\) => \{ ipcRenderer\.removeListener\('activity:events-updated', handler\) \}/.test(preloadBody),
    preloadBody.replace(/\s+/g, ' ').slice(0, 300),
  )
  check(
    '㉑ env.d.ts 声明了 onActivityEventsUpdated(cb) => () => void',
    /onActivityEventsUpdated:\s*\(cb: \(payload: unknown\) => void\) => \(\) => void/.test(envD),
    envD.match(/.{0,40}onActivityEventsUpdated.{0,80}/)?.[0],
  )

  // (b) 页面：订阅 + 按 id merge + 卸载 off()。
  check(
    '㉑ 页面订阅 onActivityEventsUpdated（缺失时静默跳过，不崩）',
    /typeof api\?\.onActivityEventsUpdated !== 'function'/.test(page) &&
      /api\.onActivityEventsUpdated\(\(payload\) => \{/.test(page),
    page.match(/.{0,80}onActivityEventsUpdated.{0,80}/)?.[0],
  )
  check(
    '㉑ 页面按 id 合并（setEvents(prev => mergeEventCopy(prev, items))）',
    /setEvents\(\(prev\) => mergeEventCopy\(prev, items\)\)/.test(page),
    page.match(/.{0,80}mergeEventCopy.{0,80}/)?.[0],
  )
  check('㉑ 页面卸载时清理订阅（off()）', /if \(typeof off === 'function'\) off\(\)/.test(page), 'no off() cleanup')
  check(
    '㉑ 页面不重拉整页（推送路径里没有 activityUsage 调用）',
    (() => {
      const at = page.indexOf('onActivityEventsUpdated')
      const body = at >= 0 ? page.slice(at, page.indexOf('}, [])', at)) : ''
      return body.length > 0 && !/activityUsage\(/.test(body)
    })(),
    'the push handler must not refetch the page',
  )

  // (c) 主进程：推送通道名 + 只在成功后才推 + 写缓存。
  check("㉑ 主进程 send('activity:events-updated', …) 只在改写成功后", (() => {
    // 只看**真的那一行 send**（文件头注释里也提到了通道名）。
    const at = ipcSrc.indexOf("webContents.send('activity:events-updated'")
    if (at < 0) return false
    const before = ipcSrc.slice(0, at)
    // QA-1029c #197: the empty-result early return now carries a diagnostic row
    // (`appendDiag`) so a failed rewrite stops being silent. Same intent — the
    // push must sit behind "there are items" — so allow the guarded block form
    // as well as the bare one-liner.
    const guarded =
      /if \(result\.items\.length === 0\) return/.test(before) ||
      /if \(result\.items\.length === 0\) \{[\s\S]{0,400}?return\b/.test(before)
    return guarded && /upsertEventCopyCache\(/.test(before)
  })(), ipcSrc.match(/.{0,80}webContents\.send\('activity:events-updated'.{0,80}/)?.[0])
  check(
    '㉑ 主进程 payload 形状 = { items: [{ id, title, subtitle, emoji }] }',
    /send\('activity:events-updated', \{\s*\n\s*items: result\.items\.map\(\(it\) => \(\{ id: it\.id, title: it\.title, subtitle: it\.subtitle, emoji: it\.emoji \}\)\)/.test(ipcSrc),
    ipcSrc.match(/.{0,120}activity:events-updated.{0,220}/)?.[0],
  )
  check(
    "㉑ activityIpc 不再直连 buildEventRows（改走 buildEventPage：行 + 改写用 facts 一次读盘）",
    /buildEventPage\(dataRoot, parsed\.data\.limit, locale\)/.test(ipcSrc) && !/buildEventRows\(dataRoot/.test(ipcSrc),
    ipcSrc.match(/.{0,80}buildEventPage.{0,80}/)?.[0],
  )
  check(
    '㉑ activityIpc 覆盖缓存命中行（summary/subtitle 换文案，行数与顺序不变）',
    /findEventCopy\(cache, row\.id, fp\)/.test(ipcSrc) && /summary: hit\.title, subtitle: hit\.subtitle/.test(ipcSrc),
    ipcSrc.match(/.{0,80}findEventCopy.{0,80}/)?.[0],
  )
  check(
    '㉑ activityIpc 单飞（复用 ideas/cache.ts 的 createRegenerationQueue）',
    /from '\.\/ideas\/cache'/.test(ipcSrc) && /createRegenerationQueue\(/.test(ipcSrc),
    ipcSrc.match(/.{0,80}createRegenerationQueue.{0,80}/)?.[0],
  )
  check(
    '㉑ activityIpc 有行没命中才排后台改写（missed.length > 0）',
    /if \(missed\.length > 0\) scheduleEventRewrite\(/.test(ipcSrc),
    ipcSrc.match(/.{0,80}missed\.length.{0,80}/)?.[0],
  )

  // (d) #177 addendum：hide-until-copyReady（不闪模板句、没有 spinner）。
  //     负向对照：
  //       - 把 `toEventRow` 的 `copyReady: row.copyReady === true` 删掉 / 放宽成 Boolean(...)
  //         → 「toEventRow 读 copyReady」红；
  //       - 删掉 `visible` 里的 `.filter((row) => row.copyReady === true)`
  //         → 「visible 过滤掉未就绪的 usage 行」红（模板句会闪）；
  //       - 把空态的条件改回 `visible.length === 0`
  //         → 「空态用三路长度和，不是 visible.length」红（等待时会闪空态）；
  //       - 把 `<Spin size="small" />` 加回页面
  //         → 「页面里没有 Spin」红。
  check(
    '㉑ toEventRow 读 copyReady（只有布尔 true 算就绪，缺失 ⇒ false）',
    /copyReady: row\.copyReady === true/.test(page),
    page.match(/.{0,60}copyReady.{0,60}/)?.[0],
  )
  check(
    '㉑ visible 过滤掉未就绪 / 无 emoji 的 usage 行（真过滤，不是注释）',
    /\.filter\(\(row\) => row\.copyReady === true && row\.emoji\.length > 0\)/.test(page),
    page.match(/.{0,80}copyReady === true.{0,80}/)?.[0],
  )
  check(
    '㉑ mergeEventCopy 把命中的行置 copyReady: true',
    /copyReady: true/.test(page) && /setEvents\(\(prev\) => mergeEventCopy\(prev, items\)\)/.test(page),
    page.match(/.{0,60}copyReady: true.{0,60}/)?.[0],
  )
  // QA-1027 L6 起「visible.length === 0」合法出现了 —— 空态与 pending 过渡两支
  // 都按当前档位过滤后的 visible 判定；空态要求 pendingCount === 0（pending 事件
  // 算「有数据」，不许闪空态），并且空态那一支排在最前面（pending 不吞真空态）。
  const emptyCondIdx = page.indexOf('visible.length === 0 && pendingCount === 0')
  const pendingCondIdx = page.indexOf('visible.length === 0 && pendingCount > 0')
  check(
    '㉑ 空态用过滤后的 visible.length 且 pendingCount === 0（pending 时不闪空态）',
    emptyCondIdx >= 0 && (pendingCondIdx < 0 || pendingCondIdx > emptyCondIdx),
    `empty@${emptyCondIdx} pending@${pendingCondIdx}`,
  )
  check(
    '㉑ 页面里没有 <Spin（等候时是空白，不是 spinner）',
    !/<Spin/.test(page) && !/import \{[^}]*\bSpin\b/.test(page),
    page.match(/.{0,60}Spin.{0,60}/)?.[0],
  )
  check(
    '㉑ 主进程：未命中的行 copyReady === false 且无 emoji（紧接着 missed.push）',
    /out\.push\(\{ \.\.\.row, emoji: '', copyReady: false \}\)\s*\n\s*missed\.push\(fact\)/.test(ipcSrc),
    ipcSrc.match(/.{0,80}copyReady: false.{0,80}/)?.[0],
  )
  check(
    '㉑ 主进程：缓存命中才置 copyReady === true（连带 LLM 两行文字 + emoji）',
    /out\.push\(\{ \.\.\.row, summary: hit\.title, subtitle: hit\.subtitle, emoji: hit\.emoji, copyReady: true \}\)/.test(ipcSrc),
    ipcSrc.match(/.{0,80}copyReady: true.{0,80}/)?.[0],
  )
  check(
    '㉑ 主进程模板行 copyReady: false（events.ts）',
    /copyReady: false/.test(eventsSrc),
    eventsSrc.match(/.{0,60}copyReady.{0,60}/)?.[0],
  )
}

// ── ㉒ round 2 lane C：空态是一行字，不是 antd <Empty> ───────────────────────
//
// 用户口径（item #6/#8）：不要再出现 antd 的大插画空态。Lane B 在 App.css 里把
// `.ant-empty-image` 全局隐藏当兜底，但这一页自己的 `<Empty>` 必须真删 —— 留着它
// 只是“插画被藏起来的 Empty”，不是“一行字”。
// 负向对照：把 `<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(locale,
// 'activity.empty')} />` 加回空态分支 → ㉒ 前两条红。
{
  check('㉒ 页面不再渲染 <Empty>（空态是一行字）', !/<Empty/.test(pageNoComments), pageNoComments.match(/.{0,60}<Empty.{0,60}/)?.[0])
  check(
    "㉒ antd import 里没有 Empty（删干净，不留死 import）",
    !/import \{[^}]*\bEmpty\b[^}]*\} from 'antd'/.test(pageNoComments),
    pageNoComments.match(/import \{[^}]*\} from 'antd'/)?.[0],
  )
  check(
    '㉒ 空态渲染成 ft-empty-line 一行字（文案仍是 activity.empty）',
    /<div className="ft-empty-line">\{t\(locale, 'activity\.empty'\)\}<\/div>/.test(page),
    page.match(/.{0,80}ft-empty-line.{0,80}/)?.[0],
  )
}


// ── ㉓ QA-1027 L6：全 pending 时渲染一行过渡文案，不是空白、不是空态 ──────────
//
// 缺陷（三机实测）：`activity:usage` 只回 4 条 `copyReady:false` 时，三路长度和 = 4
// ⇒ 不走空态；visible = 0 ⇒ 分节为空 ⇒ Events 页 body 整块空白（无行 / 无空态 / 无 spinner）。
// 修法：可见行 0 且有 pending 行 ⇒ 一行 `activity.eventsPending`；空态文案不复用。
{
  const emptyCondIdx = page.indexOf('visible.length === 0 && pendingCount === 0')
  const pendingCondIdx = page.indexOf('visible.length === 0 && pendingCount > 0')
  const pendingCond = page.match(/visible\.length === 0 && pendingCount > 0/)?.[0]
  check('㉓ 页面有 pending 过渡分支（visible 0 且 pendingCount > 0）', pendingCond !== undefined, pendingCond)

  // (a) 两个过滤谓词从页面源码里抠出来跑（不复制一份，避免门自己漂移）。
  const readyPred = page.match(/\.filter\(\(row\) => (row\.copyReady === true && row\.emoji\.length > 0)\)/)?.[1]
  const pendingPred = page.match(/\.filter\(\(row\) => !\((row\.copyReady === true && row\.emoji\.length > 0)\)\)/)?.[1]
  const ready = readyPred === undefined ? undefined : Function(`return (row) => ${readyPred}`)()
  const isPending = pendingPred === undefined ? undefined : Function(`return (row) => !(${pendingPred})`)()
  check(
    '㉓ 页面从源码里读得到 visible / pending 两个谓词',
    typeof ready === 'function' && typeof isPending === 'function',
    `${readyPred} | ${pendingPred}`,
  )
  const safeFilter = (rows, fn) => (typeof fn === 'function' ? rows.filter(fn) : [null])

  const allPending = [
    { copyReady: false, emoji: '' },
    { copyReady: false, emoji: '' },
    { copyReady: false, emoji: '' },
    { copyReady: false, emoji: '' },
  ]
  const mixed = [...allPending, { copyReady: true, emoji: '📄' }]
  check(
    '㉓ 4 条全 pending ⇒ visible = 0、pending = 4（就是当年整页空白的场景）',
    safeFilter(allPending, ready).length === 0 && safeFilter(allPending, isPending).length === 4,
    `visible=${safeFilter(allPending, ready).length} pending=${safeFilter(allPending, isPending).length}`,
  )
  check(
    '㉓ 混一行就绪 ⇒ visible = 1、pending = 4（两数不互相吞）',
    safeFilter(mixed, ready).length === 1 && safeFilter(mixed, isPending).length === 4,
    `visible=${safeFilter(mixed, ready).length} pending=${safeFilter(mixed, isPending).length}`,
  )
  check(
    '㉓ copyReady:true 但没 emoji 仍算 pending（emoji 一空行照样画不出来）',
    isPending({ copyReady: true, emoji: '' }) === true &&
      isPending({ copyReady: true, emoji: '📄' }) === false,
    `${isPending({ copyReady: true, emoji: '' })} / ${isPending({ copyReady: true, emoji: '📄' })}`,
  )

  // (b) 三个分支的次序：空态（visible 0 且 pendingCount 0）→ pending 过渡 → 行流。
  const emptyCopyIdx = page.indexOf("t(locale, 'activity.empty')")
  const pendingCopyIdx = page.indexOf("t(locale, 'activity.eventsPending')")
  check(
    '㉓ 过渡行排在空态之后（真空态优先，pending 不吞空态）',
    emptyCondIdx >= 0 &&
      pendingCondIdx > emptyCondIdx &&
      emptyCopyIdx >= 0 &&
      pendingCopyIdx > emptyCopyIdx,
    `emptyCond@${emptyCondIdx} pendingCond@${pendingCondIdx} empty@${emptyCopyIdx} pending@${pendingCopyIdx}`,
  )
  check(
    '㉓ 过渡行自己一根 div（ft-pending-line），文案是 activity.eventsPending',
    /<div\s+className="ft-pending-line"[^>]*>\s*\{t\(locale, 'activity\.eventsPending'\)\}\s*<\/div>/.test(page),
    page.match(/.{0,80}ft-pending-line.{0,80}/)?.[0],
  )
  const blockStart = page.indexOf('visible.length === 0 && pendingCount > 0')
  const blockEnd = page.indexOf("flexDirection: 'column'", blockStart)
  const pendingBlock = blockStart >= 0 && blockEnd > blockStart ? page.slice(blockStart, blockEnd) : ''
  check(
    '㉓ 过渡分支里不复用空态文案 / class（activity.empty 与 ft-empty-line 都不出现）',
    pendingBlock.length > 0 &&
      !pendingBlock.includes("'activity.empty'") &&
      !pendingBlock.includes('ft-empty-line'),
    pendingBlock.replace(/\s+/g, ' ').trim().slice(0, 160) || 'block not found',
  )
  check(
    '㉓ pendingCount 只在「全部 / 事件」档位计数（审批 / 产物档位不画过渡行）',
    /if \(filter !== 'all' && filter !== 'usage'\) return 0/.test(page),
    page.match(/pendingCount = useMemo[\s\S]{0,200}/)?.[0]?.replace(/\s+/g, ' '),
  )

  // (c) 两句话真的不一样（过渡不是空态换了件衣服）。
  check(
    '㉓ activity.eventsPending 在 zh / en 表里都有值',
    typeof zh['activity.eventsPending'] === 'string' &&
      zh['activity.eventsPending'].length > 0 &&
      typeof en['activity.eventsPending'] === 'string' &&
      en['activity.eventsPending'].length > 0,
    JSON.stringify([zh['activity.eventsPending'], en['activity.eventsPending']]),
  )
  check(
    '㉓ 过渡文案 ≠ 空态文案（两种状态说不同的话）',
    zh['activity.eventsPending'] !== zh['activity.empty'] &&
      en['activity.eventsPending'] !== en['activity.empty'],
    JSON.stringify([zh['activity.empty'], zh['activity.eventsPending']]),
  )
}

console.log(`\nactivityPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
