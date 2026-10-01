/** Run: node apps/desktop/src/renderer/src/layout/openSourceNotices.selfcheck.mjs
 *
 * 为什么有这个自检：关于页的开源声明是**发布合规面**（Apache-2.0/MPL-2.0 的声明保留义务），
 * 但它没有任何编译期约束 —— 漏一条、写错 license、或随包组件与 THIRD_PARTY_NOTICES 漂移，
 * 都能过 typecheck 与构建。这里把几条硬规则钉住。
 */
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { readFileSync } from 'fs'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(import.meta.filename ?? fileURLToPath(import.meta.url))
const { OPEN_SOURCE_NOTICES } = await jiti.import('./openSourceNotices.ts')

let n = 0
function ok(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  n++; console.log('PASS:', label)
}

const ALLOWED = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', 'MPL-2.0'])

// 每条都必须有非空 name/license，且 license 在闭集内（渲染层的 Tag 直接显示，拼错就是用户可见的错字）
for (const item of OPEN_SOURCE_NOTICES) {
  ok(typeof item.name === 'string' && item.name.trim().length > 0, `entry has a name (${JSON.stringify(item.name)})`)
  ok(ALLOWED.has(item.license), `license ${item.license} is in the allowed set (${item.name})`)
  if (item.note !== undefined) ok(typeof item.note === 'string' && item.note.length > 0, `optional note is non-empty (${item.name})`)
}

// 同一组件出现两次会让合规审查无法判断以哪条为准
const names = OPEN_SOURCE_NOTICES.map((i) => i.name)
ok(new Set(names).size === names.length, `component names are unique (${names.length} entries)`)

// 引擎相关条目：MPL-2.0 必须出现在许可列里（不是只写在 note）
const mpl = OPEN_SOURCE_NOTICES.filter((i) => i.license === 'MPL-2.0').map((i) => i.name)
ok(mpl.some((n2) => n2.includes('libreoffice-kit')), `engine kit is listed as MPL-2.0 (got ${JSON.stringify(mpl)})`)
ok(mpl.some((n2) => n2.toLowerCase().includes('libreoffice') && n2 !== '@deepseek-ai/libreoffice-kit'), `LibreOffice payload is listed separately as MPL-2.0 (got ${JSON.stringify(mpl)})`)

// 跨文件漂移守卫：随包声明的每个第三方组件，都必须在仓库根 THIRD_PARTY_NOTICES 里有对应段落
const noticesPath = join(here, '../../../../../../THIRD_PARTY_NOTICES')
const notices = readFileSync(noticesPath, 'utf8')
ok(notices.includes('@deepseek-ai/libreoffice-kit'), 'THIRD_PARTY_NOTICES names the engine kit')
ok(/MPL-2\.0/.test(notices), 'THIRD_PARTY_NOTICES carries the MPL-2.0 section')
ok(notices.includes('sources/'), 'THIRD_PARTY_NOTICES documents the bundled source obligation')
ok(notices.includes('licenses/'), 'THIRD_PARTY_NOTICES documents the bundled notice obligation')

// 上限守卫：关于页是一屏清单，条目失控增长会挤掉其他设置项
ok(OPEN_SOURCE_NOTICES.length <= 40, `notice list stays bounded (${OPEN_SOURCE_NOTICES.length} <= 40)`)

console.log(`\n${n} passed`)
