#!/usr/bin/env node
/**
 * ideasDismissA11y.selfcheck — QA-1101 B6：灵感行右侧的删除 `×` 必须键盘可达。
 *
 * run: node --import tsx apps/desktop/src/renderer/src/ideas/ideasDismissA11y.selfcheck.mjs
 *
 * 缺陷（PLAN-QA1101.md §B6 的记述）：`×` 的 style 里
 *   `opacity: hovered ? 1 : 0` + `pointerEvents: hovered ? 'auto' : 'none'`，
 * 于是「`pointer-events:none` 把按钮从焦点序里摘掉 ⇒ keyboard 到不了」。
 *
 * ⚠ 实测更正（本 lane 在本地 headless Chrome 156 上量的，见报告 §B6「spec premise
 * check」）：上面那条**机制不成立** —— `pointer-events:none` 只影响指针命中测试，
 * **不会**把原生 <button> 摘出 Tab 序；Chromium 的 AX 树也照样把它报成
 * role=button/focusable=true。真正的实测差异只有**指针**那一个点：
 * `elementFromPoint(×中心)` 在 pre-fix 形态下返回外层 DIV（= PLAN 里 `hit: DIV.` 那条
 * 证据的真正含义），fix 形态下返回按钮本身。键盘路径在两种形态下都能 Tab 到、
 * 聚焦后行级 onFocus 把 opacity 变 1、Enter 能删。
 *
 * 所以这个闸钉的是 spec 要求的**结构不变量**（永远成立、与浏览器实现细节无关）：
 *   - 删除**任何** `pointerEvents` 门控（文件里 `pointerEvents` 应该出现 0 次）——
 *     不去赌「它到底会不会摘出焦点序」，而是不许把可达性/命中测试折叠进样式；
 *   - 保留 `opacity` 做 hover 外观（看不见但仍在焦点序里）；
 *   - 真正的 <button>（antd Button → `<button type="button">`）+ `aria-label`；
 *   - 行上的 onFocus/onBlur 继续把 hoverKey 置上 ⇒ 聚焦即变可见；
 *   - onClick 仍走同一个 `dismiss(card, index)`（乐观删除 + 失败回滚）。
 *
 * 这个闸是 **DOM-less** 的结构闸（dom-less 环境量不了真 Tab 顺序）：
 *   ① 读源码切片断言（只在删除按钮的 `<Button …/>` 那一段、以及文件全文的
 *      `pointerEvents` 计数上断言，避免「别处碰巧也有」的假绿）；
 *   ② 用真实的 `react-dom/server` 渲染**同一组 antd props**，证明它落到一个真正的
 *      `<button type="button">` 上（原生 button 的 Enter/Space 激活是浏览器行为，
 *      不是这个闸能模拟的）。
 * 真机 Tab 顺序 / Enter 真的删掉一行 = 父级真机验收（报告里写清楚，不假装跑过）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Button } from 'antd'
import { CloseOutlined } from '@ant-design/icons'

const here = dirname(fileURLToPath(import.meta.url))
const page = readFileSync(join(here, 'IdeasPage.tsx'), 'utf8')

/** 剥掉注释（行注释 / 块注释 / JSX 注释），否定式断言只看真代码。 */
const code = page
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*(\/\/|\*)/.test(line))
  .join('\n')

let pass = 0
let fail = 0
const check = (name, cond, detail) => {
  if (cond) {
    pass++
    console.log(`  ok    ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

/** 从 `from` 处的 `{` 起配平花括号，返回整段（含花括号）。找不到返回 ''。 */
function sliceBraces(src, fromIndex) {
  const start = src.indexOf('{', fromIndex)
  if (start < 0) return ''
  let depth = 0
  for (let i = start; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

// ── ① 切片：找到「删除 ×」那个 <Button …/> 开标签 ─────────────────────────
//
// 锚点是它的 aria-label（i18n 键 ideas.dismiss）。往上找最近的 `<Button`，从 icon
// 表达式之后找自闭合 `/>`（`icon={<CloseOutlined />}` 里自己就有一个 `/>`）。
const anchorAt = code.indexOf("aria-label={t(locale, 'ideas.dismiss')}")
const openAt = anchorAt >= 0 ? code.lastIndexOf('<Button', anchorAt) : -1
const iconEnd = anchorAt >= 0 ? code.indexOf('/>', anchorAt) : -1
const closeAt = iconEnd >= 0 ? code.indexOf('/>', iconEnd + 2) : -1
const tag = openAt >= 0 && closeAt > openAt ? code.slice(openAt, closeAt + 2) : ''
const shown = tag.replace(/\s+/g, ' ').slice(0, 320)

check('① 找到删除 × 那个 <Button …/> 开标签', tag.length > 0, `anchor=${anchorAt} open=${openAt} close=${closeAt}`)

// ── ② 可达性不再挂在 pointerEvents 上 ─────────────────────────────────────
{
  // 整个文件一次都不许再出现 pointerEvents —— 这是根因的形态（门控只是它的写法之
  // 一），钉「0 次」比钉某个具体表达式更宽、更难被换写法绕过。
  const hits = (code.match(/pointerEvents/g) ?? []).length
  check('② 源码里 pointerEvents 出现 0 次（可达性不靠 pointer-events 门控）', hits === 0, `${hits} 次`)
  check("② 旧的 pointerEvents: hovered ? 'auto' : 'none' 已消失", !/pointerEvents\s*:\s*hovered\s*\?\s*'auto'\s*:\s*'none'/.test(code), (code.match(/pointerEvents.{0,80}/) ?? [''])[0])
  // 也不许换皮成 visibility/display 门控：那同样会把按钮摘出焦点序。
  const styleBlock = tag.slice(tag.indexOf('style={{'))
  check(
    '② 按钮的 style 里没有 visibility / display 门控（那也会摘出焦点序）',
    styleBlock.length > 0 && !/\bvisibility\s*:/.test(styleBlock) && !/\bdisplay\s*:/.test(styleBlock),
    styleBlock.slice(0, 200),
  )
}

// ── ③ hover 外观保留：只由 opacity 控制 ───────────────────────────────────
{
  check('③ 仍用 opacity 做 hover 外观（hovered ? 1 : 0）', /opacity:\s*hovered\s*\?\s*1\s*:\s*0/.test(tag), shown)
  check('③ opacity 有过渡（观感没变）', /transition:\s*'opacity\s+\.12s\s+ease'/.test(tag), shown)
}

// ── ④ 控件本身：真 button + 可访问名 + 走同一个 dismiss ───────────────────
{
  check('④ 控件是 antd <Button（→ 原生 <button type="button">）', /^<Button\b/.test(tag), shown)
  check('④ 带 aria-label（可访问名 = ideas.dismiss）', /aria-label=\{t\(locale, 'ideas\.dismiss'\)\}/.test(tag), shown)
  check('④ 带 title（悬浮 tooltip）', /title=\{t\(locale, 'ideas\.dismiss'\)\}/.test(tag), shown)
  check('④ 没有被 disabled（键盘用户必须能按下）', !/\bdisabled\b/.test(tag), shown)
  check('④ 没有 tabIndex={-1}（不能被摘出 Tab 序）', !/\btabIndex\b/.test(tag), shown)
  check('④ onClick 仍走同一个 dismiss(card, index)', /onClick=\{\(\)\s*=>\s*void\s+dismiss\(card,\s*index\)\}/.test(tag), shown)
  check('④ 图标仍是 CloseOutlined', /icon=\{<CloseOutlined \/>\}/.test(tag), shown)

  // 真实的 antd Button 渲染成什么？用同一组 props 在 react-dom/server 里跑一遍。
  const html = renderToStaticMarkup(
    createElement(Button, {
      type: 'text',
      size: 'small',
      'aria-label': 'dismiss',
      title: 'dismiss',
      icon: createElement(CloseOutlined),
    }),
  )
  check('④ 真渲染：antd Button 落到 <button type="button">（原生 Enter/Space 激活）', /^<button\b[^>]*\btype="button"/.test(html), html.slice(0, 200))
  check('④ 真渲染：aria-label 落到原生 button 上', /^<button\b[^>]*\baria-label="dismiss"/.test(html), html.slice(0, 200))
  check('④ 真渲染：没有 disabled 属性', !/^<button\b[^>]*\bdisabled\b/.test(html), html.slice(0, 200))
  check('④ 真渲染：没有 tabindex="-1"', !/^<button\b[^>]*\btabindex="-1"/.test(html), html.slice(0, 200))
}

// ── ⑤ 行级 onFocus/onBlur 仍然在，且 onFocus 把 hoverKey 置上（聚焦即可见）─
{
  const rowAt = code.indexOf('onMouseEnter={() => setHoverKey(rowKey)}')
  const rowBlock = rowAt >= 0 ? code.slice(Math.max(0, rowAt - 200), rowAt + 600) : ''
  check('⑤ 行上有 onMouseEnter（hover 显示，鼠标路径不变）', /onMouseEnter=\{\(\)\s*=>\s*setHoverKey\(rowKey\)\}/.test(code), rowBlock.slice(0, 240))
  check('⑤ 行上有 onMouseLeave', /onMouseLeave=\{\(\)\s*=>\s*setHoverKey\(/.test(code), rowBlock.slice(0, 240))
  check('⑤ 行上有 onFocus（键盘聚焦走这一条）', /onFocus=\{\(\)\s*=>\s*setHoverKey\(rowKey\)\}/.test(code), rowBlock.slice(0, 240))
  check('⑤ 行上有 onBlur（离开时收起来）', /onBlur=\{\(\)\s*=>\s*setHoverKey\(/.test(code), rowBlock.slice(0, 240))
  // onFocus 必须真的让这一行的 hoverKey === rowKey（否则聚焦了也不可见）。
  const hoverAt = code.indexOf('const hovered = hoverKey === rowKey')
  check('⑤ hovered 由 hoverKey === rowKey 决定（opacity 的输入）', hoverAt >= 0)
}

// ── ⑥ dismiss 处理器仍然真删（结构侧再钉一遍链路的终点） ──────────────────
{
  const dismissAt = page.indexOf('const dismiss = useCallback')
  check('⑥ 有 dismiss handler', dismissAt >= 0)
  const body = dismissAt >= 0 ? sliceBraces(page, page.indexOf('=>', dismissAt)) : ''
  check('⑥ dismiss 调 preload 的 ideasDismiss(id)', /ideasDismiss\(id\)/.test(body), body.slice(0, 200))
  check('⑥ 没有稳定 id 就不删（不猜）', /if\s*\(!id\)\s*return/.test(body), body.slice(0, 200))
  check('⑥ 先本地移除（乐观更新）再调 IPC', body.indexOf('setCards(after)') >= 0 && body.indexOf('setCards(after)') < body.indexOf('ideasDismiss(id)'), body.slice(0, 200))
}

console.log(`\nideas/ideasDismissA11y.selfcheck: ${pass} ok, ${fail} failed`)
if (fail > 0) process.exit(1)
