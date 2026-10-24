#!/usr/bin/env node
/**
 * activityPageWiring.selfcheck — 热力图页的门 3 / 门 4（lane B2，spec §4 B2）。
 *
 * run: node apps/desktop/src/renderer/src/activity/activityPageWiring.selfcheck.mjs
 *
 * 打的是**源码文本**（renderer 页面依赖 React + antd，跑不进裸 node）：
 *   - `apps/desktop/src/renderer/src/activity/ActivityPage.tsx`
 *   - `apps/desktop/src/renderer/src/i18n/i18n.ts`
 *   - `apps/desktop/src/preload/index.ts` / `env.d.ts`
 *
 * 覆盖（门 3 + 门 4 + 本 lane 补的）：
 *   ① 门3：`activity.kind.session` / `activity.kind.automation` 在页面里出现 0 次，
 *      在 i18n.ts 里也 0 次（键和引用一起删，不留半拉的键）。
 *   ② 门4：`activity.usageTitle` 的 zh 值 === 「热力图」，en === `Heatmap`。
 *   ③ Segmented 恰好三档：全部 / 使用 / 审批（value = all / usage / approval）。
 *   ④ 「使用」行取 `activity:usage`（preload 的 activityUsage），不再读 store.sessions。
 *   ⑤ 门 B3：整行点击走 `onOpenSession`（AppShell 那侧就是 session/select + 切 chat），
 *      页面自己不 dispatch（渲染端拿不到 dispatch 是这个页面的既有约定）。
 *   ⑥ 审批行用主进程给的 title/detail（页面里不再自己拼 toolName/reason）。
 *
 * 负向对照（改坏什么 → 哪条断言红）：
 *   A. 把 Segmented 的 `{ label: t(locale, 'activity.kind.usage'), value: 'usage' }`
 *      删掉 → ③ 红。
 *   B. 把 `dispatch({type:'session/select', ...})` 直接写进页面（绕过 onOpenSession）
 *      → ⑤ 红（这个页面不该直接拿 dispatch）。
 *   C. 把 `activity.usageTitle` 的 zh 值改回「使用记录」→ ② 红。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join as joinPath, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 去掉注释后的源码（门只查真代码，别被文件头的说明文字误伤）。 */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1')

const pageRaw = readFileSync(joinPath(HERE, 'ActivityPage.tsx'), 'utf8')
const page = pageRaw
const i18nSrc = readFileSync(joinPath(HERE, '..', 'i18n', 'i18n.ts'), 'utf8')
const preload = readFileSync(joinPath(HERE, '..', '..', '..', 'preload', 'index.ts'), 'utf8')
const envD = readFileSync(joinPath(HERE, '..', 'env.d.ts'), 'utf8')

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
check('① 三个 kind 文案键现在是 usage / approval / （只是这两档）', zh['activity.kind.usage'] === '使用' && zh['activity.kind.approval'] === '审批', JSON.stringify([zh['activity.kind.usage'], zh['activity.kind.approval']]))

// ── ② 门4：usageTitle ────────────────────────────────────────────────────
check('② 门4：activity.usageTitle 的 zh 值 === 热力图', zh['activity.usageTitle'] === '热力图', zh['activity.usageTitle'])
check('② activity.usageTitle 的 en 值 === Heatmap', en['activity.usageTitle'] === 'Heatmap', en['activity.usageTitle'])
check('② usageTitle 是 ≤5 个字的产品词（不是「使用记录」）', !/使用记录/.test(zh['activity.usageTitle']), zh['activity.usageTitle'])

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
}

// ── ④ 取数走 activity:usage ──────────────────────────────────────────────
check('④ 页面调了 preload 的 activityUsage()', /api\.activityUsage\(/.test(page), page.match(/.{0,60}activityUsage.{0,60}/)?.[0])
check('④ preload 暴露 activityUsage → activity:usage', /activityUsage:\s*\(payload\?:[^)]*\)[^\n]*\n?\s*ipcRenderer\.invoke\('activity:usage'/.test(preload), preload.match(/.{0,80}activity:usage.{0,40}/)?.[0])
check('④ env.d.ts 声明了 activityUsage', /activityUsage:\s*\(payload\?: \{ limit\?: number \}\) => Promise<unknown>/.test(envD), envD.match(/.{0,40}activityUsage.{0,60}/)?.[0])
check('④ 页面不再读 store.sessions（会话列表不是「使用记录」）', !/store\.sessions/.test(page), page.match(/.{0,60}store\.sessions.{0,60}/)?.[0])
check('④ 审批行按 locale 取（activityApprovals({ locale })）', /activityApprovals\(\s*\{\s*locale\s*\}\s*\)/.test(page), page.match(/.{0,60}activityApprovals.{0,60}/)?.[0])

// ── ⑤ 门 B3：整行点击走 onOpenSession ───────────────────────────────────
check('⑤ 使用行点击调用 onOpenSession(sessionId)', /onOpenSession\?\.\(String\(item\.sessionId\)\)/.test(page), page.match(/.{0,80}onOpenSession.{0,80}/)?.[0])
check('⑤ 只有「使用」行可点', /const openable = item\.kind === 'usage'/.test(page), page.match(/.{0,80}const openable.{0,80}/)?.[0])
{
  const code = stripComments(pageRaw)
  check(
    '⑤ 页面自己不 dispatch（dispatch 在 AppShell 里做）',
    !/dispatch\(/.test(code),
    code.match(/.{0,60}dispatch\(.{0,60}/)?.[0],
  )
}

// ── ⑥ 审批行用主进程给的人话 ─────────────────────────────────────────────
check('⑥ 审批行标题取 row.title（不是自己拼 toolName）', /title: t0 \?\? a\.toolName/.test(page) || /a\.title/.test(page), page.match(/.{0,80}a\.title.{0,60}/)?.[0])
check('⑥ 审批行 detail 取 row.detail（第二行小字灰）', /d0 !== undefined \? \{ detail: d0 \}/.test(page), page.match(/.{0,80}d0.{0,80}/)?.[0])
check('⑥ 右侧 Tag 仍用 activity.approved / activity.denied', /activity\.approved/.test(page) && /activity\.denied/.test(page), 'tag keys missing')
check('⑥ Tag 文案与 title 措辞一致（已允许 / 已拒绝）', zh['activity.approved'] === '已允许' && zh['activity.denied'] === '已拒绝', JSON.stringify([zh['activity.approved'], zh['activity.denied']]))

// ── ⑦ 热力图还在（这是这一页的正身）─────────────────────────────────────
check('⑦ 页面仍然渲染 TaskHeatmap', /<TaskHeatmap locale=\{locale\} \/>/.test(page), 'TaskHeatmap missing')
check('⑦ 标题用 activity.usageTitle 渲染', /t\(locale, 'activity\.usageTitle'\)/.test(page), 'title key missing')

console.log(`\nactivityPageWiring.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
