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
  '④ 主进程侧 usage 通道已注册（activityIpc.ts 有 activity:usage + buildEventRows）',
  (() => {
    const ipc = readFileSync(joinPath(HERE, '..', '..', '..', 'main', 'activityIpc.ts'), 'utf8')
    return /'activity:usage'/.test(ipc) && /buildEventRows/.test(ipc)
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
check('⑤ 审批行不可点（没有 onClick）', (() => {
  const at = page.indexOf('const renderApprovalRow')
  const next = page.indexOf('const renderArtifactRow', at)
  if (at < 0 || next < 0) return false
  return !/onClick/.test(page.slice(at, next))
})(), 'approval row gained an onClick')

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
check(
  '⑧ 页面读到事件行的 messageCount / artifactCount（两行行体的暗色元信息）',
  /messageCount/.test(page) && /activity\.event\.requests/.test(page) && /activity\.event\.artifacts/.test(page),
  page.match(/.{0,60}messageCount.{0,60}/)?.[0],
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
  '⑩ exists=false ⇒ 整行死文本（onClick 只在 clickable 时挂，TwoLine 同一条规则）',
  /onClick=\{props\.clickable \? props\.onClick : undefined\}/.test(page),
  page.match(/.{0,80}props\.clickable.{0,80}/)?.[0],
)
check(
  '⑩ 死链有专门的说明文案（activity.artifact.missing），不装成可点',
  /activity\.artifact\.missing/.test(page) && /row\.exists\s*\?/.test(page),
  page.match(/.{0,60}artifact\.missing.{0,60}/)?.[0],
)
check(
  '⑩ 只有产物行给 pointer 光标（事件/审批行没有）',
  (() => {
    const at = page.indexOf('const renderArtifactRow')
    const body = page.slice(at, page.indexOf('const renderRow', at))
    return /cursor: 'pointer'/.test(body)
  })(),
  'artifact row lost the pointer cursor',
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

console.log(`\nactivityPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
