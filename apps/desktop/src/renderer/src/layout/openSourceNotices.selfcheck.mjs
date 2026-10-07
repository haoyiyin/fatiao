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

const ALLOWED = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', 'MPL-2.0', '0BSD'])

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

// P1-C4 漂移守卫：kit 本体 + 其 ESM 运行闭包现在随 staged 树一起进包（不再是 app.asar），
// 所以关于页与根声明都必须真实反映这批新组件，且两处不得漂移。
{
  const closure = OPEN_SOURCE_NOTICES.find((i) => i.name === 'LibreOffice engine kit runtime closure')
  ok(!!closure, 'the kit runtime closure has its own notice entry')
  ok(closure.license === 'MIT', `the closure entry carries the majority licence (got ${closure.license})`)
  for (const dep of ['fflate', 'brotli', 'restructure', 'unicode-trie', 'xmlchars', 'pako', 'tiny-inflate']) {
    ok(closure.note.includes(dep), `the closure entry names ${dep}`)
    ok(notices.includes(dep), `THIRD_PARTY_NOTICES names ${dep}`)
  }
  ok(
    OPEN_SOURCE_NOTICES.some((i) => i.name === '@swc/helpers' && i.license === 'Apache-2.0'),
    '@swc/helpers is listed under its real licence (Apache-2.0, not MIT)',
  )
  ok(OPEN_SOURCE_NOTICES.some((i) => i.name === 'tslib' && i.license === '0BSD'), 'tslib is listed as 0BSD')
  ok(notices.includes('0BSD') && notices.includes('Apache-2.0'), 'THIRD_PARTY_NOTICES carries the 0BSD / Apache-2.0 texts')
}

// open-slide (MIT): the embedded Slides workspace engine. The About entry and
// the root notice must agree, and the copyright line must survive.
{
  const os = OPEN_SOURCE_NOTICES.find((i) => i.name === 'open-slide')
  ok(!!os, 'open-slide is listed on the About page')
  ok(os.license === 'MIT', `open-slide carries the MIT licence (got ${os && os.license})`)
  ok(/open-slide/.test(notices), 'THIRD_PARTY_NOTICES names open-slide')
  ok(/Yiwei Ho/.test(notices), 'THIRD_PARTY_NOTICES carries the open-slide copyright line')
  ok(/@open-slide\/cli/.test(os.note) && /@open-slide\/core/.test(os.note), 'the About note names the installed open-slide packages')
}

// 上限守卫：关于页是一屏清单，条目失控增长会挤掉其他设置项
ok(OPEN_SOURCE_NOTICES.length <= 40, `notice list stays bounded (${OPEN_SOURCE_NOTICES.length} <= 40)`)

console.log(`\n${n} passed`)
