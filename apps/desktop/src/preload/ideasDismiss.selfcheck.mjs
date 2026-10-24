#!/usr/bin/env node
/**
 * ideasDismiss.selfcheck — 灵感卡删除的 preload 接线闸（QA-1024 §4，Lane A）。
 *
 * run: node apps/desktop/src/preload/ideasDismiss.selfcheck.mjs        （仓库根）
 *
 * 为什么要有这一闸：真机 L11-dismiss 点 × 卡片数 4 → 4，根因不是 UI 没按钮，
 * 而是**两层断开**——
 *   1. `preload/index.ts` 只挂了 `ideasCards`，没挂 `ideasDismiss` ⇒ 渲染端
 *      `typeof api?.ideasDismiss === 'function'` 走兜底，`res` 恒为 undefined，
 *      `ok` 恒 false ⇒ 乐观更新必回滚（卡闪一下又回来）。
 *   2. main 的 `parseDismissId`（`src/main/ideas/ipc.ts`）只认对象上的 `id`，
 *      所以 preload **必须**把页面传来的字符串包成 `{ id }`；`invoke('ideas:dismiss', id)`
 *      会被打成 `E_INVALID_PARAMS`，一样删不掉。
 * 旧的 `ideasPageWiring.selfcheck` ⑨ 只 grep 了 IdeasPage 里有 `ideasDismiss(`，**没读
 * preload**，所以全绿、真机红。本闸把「preload 这一环」钉死：纯 node 读源码，
 * 不 import electron、不碰 DOM。
 *
 * 断言都是**切片**而不是全文 grep：只在 `ideasDismiss:` 这个键的函数体里判 channel /
 * 参数形态，避免「别处碰巧也有 ideas:dismiss」造成的假绿。
 *
 * 覆盖：
 *   ① preload 暴露 `ideasDismiss` 键（漏挂 = 本 bug 的直接根因）。
 *   ② `ipcRenderer.invoke` 的 channel 字面量精确 = `'ideas:dismiss'`。
 *   ③ invoke 的入参是对象形态 `{ id }`，**不是**裸 `id`（main 只认 `{id}`）。
 *   ④ preload 不做二次包装：函数体只有一次 invoke，返回值原样透传 main 的 Result 信封。
 *   ⑤ `env.d.ts` 的 `Window.api` 同步声明 `ideasDismiss: (id: string) => Promise<unknown>`。
 *   ⑥ IdeasPage **仍然**按字符串调 `ideasDismiss(id)`（不是 `{ id }`）——本门只读它，不改它。
 *   ⑦ main 那边确实 `ipcMain.handle('ideas:dismiss', …)`，channel 两端对得上。
 *
 * 负向对照（§2 规则 5，报告贴原文）：
 *   - 删掉 preload 的 `ideasDismiss` 整键 → ①「preload 暴露 ideasDismiss」红（连带 ②③④ 红）。
 *   - 把 `{ id }` 改成裸 `id` → ③「invoke 传 `{ id }`」红（④「不是裸字符串」同红）。
 *   - 把 `'ideas:dismiss'` 写错（如 `'ideas:dismissCard'`）→ ② 红。
 *   改完必须还原，`sha256sum` 与改前一致。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')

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

/**
 * 取出 `ideasDismiss:` 这个键的完整定义（键行 + 续行，直到某行以 `,` 收尾）。
 * 对象字面量里每个键都以逗号结尾，按行扫足够稳；截到 12 行防跑飞。
 */
function sliceKey(src, key) {
  const lines = src.split('\n')
  const probe = new RegExp('(^|[^\\w$.])' + key + '\\s*[:(]')
  const at = lines.findIndex((l) => probe.test(l))
  if (at < 0) return ''
  const out = []
  for (let i = at; i < Math.min(lines.length, at + 12); i++) {
    out.push(lines[i])
    if (out[out.length - 1].trimEnd().endsWith(',')) break
  }
  return out.join('\n')
}

// ── preload（本轮唯一要接线的文件） ─────────────────────────────────────────
const preload = read('./index.ts')
const dismissSlice = sliceKey(preload, 'ideasDismiss')

// ① 键本身存在
check('① preload 暴露 ideasDismiss（对象里有 `ideasDismiss:` 键）', dismissSlice.length > 0, 'sliceKey 没找到 ideasDismiss')

// ② channel 字面量
check(
  "② preload ideasDismiss 的 invoke channel 字面量是 'ideas:dismiss'",
  /ipcRenderer\.invoke\(\s*'ideas:dismiss'\s*,/.test(dismissSlice),
  dismissSlice,
)

// ③ 入参形态必须是 `{ id }`：main 的 parseDismissId 只认对象上的 id
check(
  '③ preload ideasDismiss 的 invoke 传 `{ id }`（对象形态，main 只认 {id}）',
  /invoke\(\s*'ideas:dismiss'\s*,\s*\{\s*id\s*\}\s*\)/.test(dismissSlice),
  dismissSlice,
)
// ③ 的负向半边：裸字符串（旧 bug 形态）必须一次都不出现
check(
  '③ preload 不把裸字符串发给 ideas:dismiss（禁止 invoke(…, id)）',
  !/invoke\(\s*'ideas:dismiss'\s*,\s*id\s*\)/.test(dismissSlice) &&
    !/invoke\(\s*'ideas:dismiss'\s*,\s*payload\s*\)/.test(dismissSlice),
  dismissSlice,
)

// ④ 签名 + 不二次包装：函数体只有一次 invoke，没有 .then / 包装 / 再加工
check(
  '④ preload ideasDismiss 签名是 (id: string): Promise<unknown>',
  /^\s*ideasDismiss:\s*\(id:\s*string\)\s*:\s*Promise<unknown>\s*=>/.test(dismissSlice),
  dismissSlice,
)
check(
  '④ preload 只 invoke 一次、原样透传 main 的 Result（不做 .then/包装）',
  (dismissSlice.match(/ipcRenderer\.invoke\(/g) ?? []).length === 1 &&
    !/\.then\(/.test(dismissSlice) &&
    !/\breturn\s+\{\s*ok\b/.test(dismissSlice),
  dismissSlice,
)

// ⑤ env.d.ts 的 Window.api 声明
const envdts = read('../renderer/src/env.d.ts')
check(
  '⑤ env.d.ts 声明 ideasDismiss: (id: string) => Promise<unknown>',
  /^\s*ideasDismiss:\s*\(id:\s*string\)\s*=>\s*Promise<unknown>/m.test(envdts),
  (envdts.split('\n').find((l) => /ideasDismiss/.test(l)) ?? '(缺失)').trim(),
)
check(
  '⑤ env.d.ts 的 ideasDismiss 紧跟 ideasCards（同一节，不散落到别处）',
  envdts.indexOf('ideasDismiss:') > envdts.indexOf('ideasCards:') &&
    envdts.indexOf('ideasDismiss:') - envdts.indexOf('ideasCards:') < 400,
)

// ⑥ 页面侧合同：仍然传字符串，不传 `{ id }`（本门只读 IdeasPage，不改它）
const page = read('../renderer/src/ideas/IdeasPage.tsx')
check('⑥ IdeasPage 仍按字符串调 ideasDismiss(id)', /ideasDismiss\(\s*id\s*\)/.test(page), page.match(/.{0,80}ideasDismiss.{0,80}/)?.[0])
check(
  '⑥ IdeasPage 没有把包对象的责任揽到自己身上（不出现 ideasDismiss({ id })）',
  !/ideasDismiss\(\s*\{/.test(page),
)
// §3：老包没这个键时仍要回滚而不是抛 ⇒ 兜底判断必须留着
check(
  '⑥ IdeasPage 保留 `typeof api?.ideasDismiss === "function"` 兜底（老包不炸）',
  /typeof\s+api\?\.ideasDismiss\s*===\s*['"]function['"]/.test(page),
)

// ⑦ main 侧通道存在（只读，防「preload 接了个没人听的 channel」）
const mainIpc = read('../main/ideas/ipc.ts')
check("⑦ main 确实 ipcMain.handle('ideas:dismiss', …)", /ipcMain\.handle\(\s*'ideas:dismiss'\s*,/.test(mainIpc))
check(
  '⑦ main 的 parseDismissId 只认对象上的 id（spec §0.3 前提仍成立）',
  /function parseDismissId[\s\S]{0,400}params as \{ id\?: unknown \}/.test(mainIpc),
)

console.log(`\npreload/ideasDismiss.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
