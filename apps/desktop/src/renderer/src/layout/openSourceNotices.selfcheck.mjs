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

// Plugin-owned components must never reappear on the About page.
{
  const FORBIDDEN_PLUGIN_OWNED = ['onnxruntime-node', 'tokenizers', 'Knowledge pack audio codecs (vendored)', 'Knowledge pack model files']
  for (const name of FORBIDDEN_PLUGIN_OWNED) {
    ok(!names.includes(name), `plugin-owned component is not listed (${name})`)
  }
}

// Host-only guard: every About entry must have a host-side reference (host = src/**,
// package.json, scripts/**, THIRD_PARTY_NOTICES, or a payload the installer ships).
// Plugin-owned OSS is out of About scope.
{
  const repoRoot = join(here, '../../../../../../')
  const HOST_EVIDENCE = [
    ['@mozilla/readability', 'apps/desktop/src/main/tools/webTools.ts', '@mozilla/readability'],
    ['pdfjs-dist (PDF.js)', 'apps/desktop/src/renderer/src/output/pdf/PdfViewer.tsx', 'pdfjs-dist'],
    ['linkedom', 'apps/desktop/src/main/artifact/exportFormats.ts', "require('linkedom')"],
    ['Electron', 'apps/desktop/package.json', '"electron"'],
    ['React', 'apps/desktop/package.json', '"react":'],
    ['Ant Design', 'apps/desktop/package.json', '"antd":'],
    ['@ant-design/icons', 'apps/desktop/package.json', '@ant-design/icons'],
    ['Zod', 'apps/desktop/package.json', '"zod":'],
    ['better-sqlite3', 'apps/desktop/src/main/plugins/hostBridge.ts', "'better-sqlite3'"],
    ['koffi', 'apps/desktop/src/main/agent/sandbox/winJob.ts', "from 'koffi'"],
    ['steamworks.js', 'apps/desktop/src/main/workshop/steamClient.ts', "'steamworks.js'"],
    ['@earendil-works/pi-coding-agent', 'apps/desktop/package.json', '@earendil-works/pi-coding-agent'],
    ['typebox', 'apps/desktop/src/main/agent/toolTypebox.ts', "from 'typebox'"],
    ['jszip', 'apps/desktop/src/main/artifact/export.ts', "import('jszip')"],
    ['@ff-labs/fff-node', 'apps/desktop/src/main/tools/fileSearch.ts', "'@ff-labs/fff-node'"],
    ['exceljs', 'apps/desktop/src/main/artifact/officeHtmlSanitize.ts', "import('exceljs')"],
    ['turndown', 'apps/desktop/src/main/tools/webTools.ts', "import('turndown')"],
    ['react-markdown', 'apps/desktop/src/renderer/src/chat/Markdown.tsx', "from 'react-markdown'"],
    ['remark-gfm', 'apps/desktop/src/renderer/src/chat/Markdown.tsx', "from 'remark-gfm'"],
    ['@electron-toolkit/utils', 'apps/desktop/src/main/index.ts', "from '@electron-toolkit/utils'"],
    ['DeepSeek Harness ui-slots (vendored)', 'apps/desktop/src/renderer/src/slots/vendor/index.ts', 'Vendored from deepseek-harness'],
    ['@deepseek-ai/libreoffice-kit', 'apps/desktop/src/main/artifact/officeEngine.ts', 'libreoffice-kit'],
    ['LibreOffice (bundled engine payload)', 'apps/desktop/scripts/stage-office-engine.mjs', 'LibreOffice'],
    ['fontkit', 'THIRD_PARTY_NOTICES', 'fontkit'],
    ['saxes', 'THIRD_PARTY_NOTICES', 'saxes'],
    ['@swc/helpers', 'THIRD_PARTY_NOTICES', '@swc/helpers'],
    ['tslib', 'THIRD_PARTY_NOTICES', 'tslib'],
    ['LibreOffice engine kit runtime closure', 'apps/desktop/scripts/stage-office-engine.mjs', 'collectRuntimeClosure'],
    ['open-slide', 'apps/desktop/src/main/artifact/tools.ts', '@open-slide/core'],
  ]
  const evidenceNames = new Set(HOST_EVIDENCE.map(([name]) => name))
  for (const name of names) {
    ok(evidenceNames.has(name), `host evidence covers About entry (${name})`)
  }
  for (const [name] of HOST_EVIDENCE) {
    ok(names.includes(name), `host evidence row is not stale (${name})`)
  }
  for (const [name, file, needle] of HOST_EVIDENCE) {
    const content = readFileSync(join(repoRoot, file), 'utf8')
    ok(content.includes(needle), `host references ${name} (${file} contains ${JSON.stringify(needle)})`)
  }
}

// 上限守卫：关于页是一屏清单，条目失控增长会挤掉其他设置项
ok(OPEN_SOURCE_NOTICES.length <= 40, `notice list stays bounded (${OPEN_SOURCE_NOTICES.length} <= 40)`)

console.log(`\n${n} passed`)
