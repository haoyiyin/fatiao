/**
 * Run: node apps/desktop/src/main/artifact/artifactErrorCodes.selfcheck.mjs
 *
 * P0-B 错误码粒度：旧行为把超时/尺寸超限/格式不支持全塌成 E_ARTIFACT_EXPORT_FAILED，
 * 导入失败更是返回裸中文串（无码）。这里断言：
 *   (a) 新增码存在、文案非空且短、死码 E_OFFICE_* 保留；
 *   (b) ipc.ts 的 failure 分支只使用闭集（FatiaoErrorCode）内的码，且语义分派到位；
 *   (c) 直接调用 @fatiao/shared 的纯函数 fatiaoCodeOf 验证错误码透传/拒绝未知码；
 *   (d) export.ts 的“不支持格式/格式不匹配”抛错真的带码，且原中文 message 保留；
 *   (e) artifactImportTools.ts 的每个失败返回都带码，且码在闭集内。
 */
import { readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)

let n = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  n++
  console.log('PASS:', label)
}

const { FatiaoErrorCode, FatiaoErrorMessageZh } = await jiti.import(
  resolve(here, '../../../../../packages/shared/src/errors.ts'),
)
const codeSet = new Set(Object.values(FatiaoErrorCode))

// ── (a) 新码存在 + 文案非空且短 + 死码保留 ──

const NEW_CODES = [
  'ARTIFACT_UNSUPPORTED_FORMAT',
  'ARTIFACT_OUTPUT_TOO_LARGE',
  'ARTIFACT_TIMEOUT',
  'ARTIFACT_UNAVAILABLE',
  'ARTIFACT_SHEET_SELECTION_REQUIRED',
  // issue #154 (b): a second export while a dialog is open is a REFUSAL, not a cancel. Its own code
  // keeps the renderer from reporting "导出已取消" for an export that never started.
  'ARTIFACT_EXPORT_BUSY',
]
for (const key of NEW_CODES) {
  const v = FatiaoErrorCode[key]
  assert(typeof v === 'string' && v.startsWith('E_ARTIFACT_'), `code ${key} exists (got ${v})`)
  const msg = FatiaoErrorMessageZh[v]
  assert(typeof msg === 'string' && msg.trim().length > 0, `zh message for ${v} is non-empty`)
  assert(msg.length <= 40, `zh message for ${v} is short enough to show in UI (${msg.length} chars)`)
}
// 新码今天就必须有真实发射点：E_OFFICE_* 三码当年也是「先加码、后接线」，一放就是死码，
// 于是没人知道它们是「预留」还是「漏接线」。这条守卫把「先接线再加码」变成硬规则。
{
  const { readdirSync } = require('fs')
  const mainDir = resolve(here, '..')
  const files = readdirSync(mainDir, { recursive: true })
    .filter((f) => typeof f === 'string' && f.endsWith('.ts') && !f.endsWith('.d.ts'))
  const mainSrc = files.map((f) => readFileSync(resolve(mainDir, f), 'utf8')).join('\n')
  assert(files.length > 50, `scanned src/main for emitters (${files.length} .ts files)`)
  for (const key of NEW_CODES) {
    const hits = (mainSrc.match(new RegExp(`FatiaoErrorCode\\.${key}\\b`, 'g')) ?? []).length
    assert(hits > 0, `new code ${FatiaoErrorCode[key]} has a real emitter in src/main (${hits})`)
  }
}

for (const dead of ['E_OFFICE_ENGINE', 'E_OFFICE_BINARY_MISSING', 'E_OFFICE_UNSUPPORTED']) {
  assert(codeSet.has(dead), `dead code kept for the next engine batch: ${dead}`)
}
const noMsg = Object.values(FatiaoErrorCode).filter((c) => !FatiaoErrorMessageZh[c])
assert(noMsg.length === 0, `every code has a zh message (missing: ${noMsg.join(',') || 'none'})`)

// ── (b) ipc.ts: failure 分支的码都在闭集内 + 语义分派 ──

const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
const refs = [...ipcSrc.matchAll(/FatiaoErrorCode\.([A-Z0-9_]+)/g)].map((m) => m[1])
assert(refs.length >= 8, `ipc.ts uses FatiaoErrorCode (${refs.length} refs)`)
const unknown = [...new Set(refs)].filter((k) => !(k in FatiaoErrorCode))
assert(unknown.length === 0, `every FatiaoErrorCode.* in ipc.ts is a real code (unknown: ${unknown.join(',') || 'none'})`)
const strCodes = [...new Set([...ipcSrc.matchAll(/'E_[A-Z0-9_]+'/g)].map((m) => m[0].slice(1, -1)))]
const badStrCodes = strCodes.filter((c) => !codeSet.has(c))
assert(badStrCodes.length === 0, `string codes in ipc.ts are in the closed set (bad: ${badStrCodes.join(',') || 'none'})`)

assert(/instanceof ExportTimeoutError/.test(ipcSrc), 'ipc.ts maps a timeout via instanceof ExportTimeoutError')
assert(/ARTIFACT_TIMEOUT/.test(ipcSrc), 'the export catch returns E_ARTIFACT_TIMEOUT on timeout')
assert(
  (ipcSrc.match(/ARTIFACT_OUTPUT_TOO_LARGE/g) ?? []).length >= 3,
  'every size cap returns E_ARTIFACT_OUTPUT_TOO_LARGE (image/pdf/preview, plus any added later)',
)
// 数量不是重点，**覆盖**才是：这三处历史上限必须还在（新增上限，如保真预览，不该把这条打红）。
for (const cap of ['图片过大', 'PDF 文件过大', 'Preview too large']) {
  assert(
    new RegExp(`${cap}[\\s\\S]{0,80}ARTIFACT_OUTPUT_TOO_LARGE`).test(ipcSrc) ||
      new RegExp(`ARTIFACT_OUTPUT_TOO_LARGE[\\s\\S]{0,80}${cap}`).test(ipcSrc),
    `the size cap for「${cap}」still returns E_ARTIFACT_OUTPUT_TOO_LARGE`,
  )
}
assert(/fatiaoCodeOf\(err\)/.test(ipcSrc), 'the export catch falls back to the error-carried code (format/unsupported)')
assert(/ARTIFACT_EXPORT_FAILED/.test(ipcSrc), 'the legacy E_ARTIFACT_EXPORT_FAILED fallback is kept for compatibility')

// ── (c) 直接调用纯函数：错误码透传 ──

const { fatiaoCodeOf } = await jiti.import(resolve(here, '../../../../../packages/shared/src/errors.ts'))
assert(
  fatiaoCodeOf(Object.assign(new Error('x'), { fatiaoCode: FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT })) ===
    FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
  'fatiaoCodeOf reads a valid carried code',
)
assert(fatiaoCodeOf(new Error('x')) === undefined, 'a plain error carries no code')
assert(
  fatiaoCodeOf(Object.assign(new Error('x'), { fatiaoCode: 'E_NOT_A_REAL_CODE' })) === undefined,
  'an unknown code is rejected (closed-set guard, not trusted blindly)',
)
assert(fatiaoCodeOf(null) === undefined && fatiaoCodeOf('boom') === undefined, 'null / non-object are safe')

// ── (d) export.ts 的抛错带码且 message 不变 ──

const ex = await jiti.import(join(here, 'export.ts'))
{
  let e = null
  try {
    ex.resolveExportFormat({ content: { format: 'bogus' }, title: 't' }, false)
  } catch (err) {
    e = err
  }
  assert(
    e && fatiaoCodeOf(e) === FatiaoErrorCode.ARTIFACT_UNSUPPORTED_FORMAT,
    `"Unsupported artifact format" carries E_ARTIFACT_UNSUPPORTED_FORMAT (got ${e && fatiaoCodeOf(e)})`,
  )
  assert(e && /Unsupported artifact format/.test(e.message), 'its message is preserved for old consumers')
}
{
  // exportArtifactFile 的既有契约（实测）：要求的 ext 对该内容类型不可用时，resolveExportFormat 会
  // 退到该内容类型允许的格式（document + csv → md），**不抛错**。这里把这条契约钉住，
  // 免得以后有人误以为“不支持的组合”会抛错而写出与事实不符的错误处理。
  const r = await ex.exportArtifactFile(
    {
      id: 'art_x', sessionId: 'sess', format: 'document', title: 't', status: 'draft', createdAt: 0, updatedAt: 0,
      content: { format: 'document', markdown: '# t' },
    },
    { binary: true, ext: 'csv' },
  )
  assert(r.ext === 'md' && /\.md$/.test(r.filename), `a csv request on a document falls back to md (got ${r.filename})`)
  assert(r.buffer.toString('utf-8') === '# t', 'the fallback still carries the real content')
}

// sheet（全表模型）导 CSV：多表不点名 = 明确要用户选表，不许悄悄只导第一张；单表直接导；空工作簿有明确原因
const sheetDoc = (sheets) => ({
  id: 'art_s', sessionId: 'sess', format: 'sheet', title: '预算', status: 'draft', createdAt: 0, updatedAt: 0,
  content: { format: 'sheet', sheet: { version: 1, sheets } },
})
const tab = (name, rows) => ({
  name,
  cells: rows.flatMap((r, ri) => r.map((v, ci) => ({ ref: `${String.fromCharCode(65 + ci)}${ri + 1}`, row: ri, col: ci, value: { t: 's', v: String(v) } }))),
  maxRow: rows.length - 1,
  maxCol: Math.max(0, ...rows.map((r) => r.length - 1)),
})
{
  let e = null
  try {
    await ex.exportArtifactFile(sheetDoc([tab('概览', [['a']]), tab('明细', [['b']])]), { binary: true, ext: 'csv' })
  } catch (err) {
    e = err
  }
  assert(
    e && fatiaoCodeOf(e) === FatiaoErrorCode.ARTIFACT_SHEET_SELECTION_REQUIRED,
    `multi-sheet CSV without a name asks for a selection (got ${e && fatiaoCodeOf(e)})`,
  )
  assert(e && /概览/.test(e.message) && /明细/.test(e.message), `its message lists the available worksheets (got ${e && e.message})`)
}
{
  // 点名了就导那一张，文件名带表名
  const r = await ex.exportArtifactFile(sheetDoc([tab('概览', [['a']]), tab('明细', [['b', 'c']])]), { binary: true, ext: 'csv', sheetName: '明细' })
  const text = r.buffer.toString('utf-8')
  assert(text.includes('b') && text.includes('c') && !text.includes('a'), `sheetName exports only that worksheet (got ${JSON.stringify(text)})`)
  assert(/明细/.test(r.filename), `the filename carries the worksheet name (got ${r.filename})`)
}
{
  // 单表不需要点名
  const r = await ex.exportArtifactFile(sheetDoc([tab('只有一张', [['z']])]), { binary: true, ext: 'csv' })
  assert(r.buffer.toString('utf-8').includes('z'), 'a single-sheet workbook exports without an explicit name')
}
{
  // 表名不存在：明确报错 + 列出可用表，不许退回第一张
  let e = null
  try {
    await ex.exportArtifactFile(sheetDoc([tab('概览', [['a']])]), { binary: true, ext: 'csv', sheetName: '不存在' })
  } catch (err) {
    e = err
  }
  assert(e && /不存在/.test(e.message) && /概览/.test(e.message), `an unknown worksheet name reports it with the available list (got ${e && e.message})`)
}

// ── (e) artifactImportTools.ts: 每个失败返回都带码 ──

const impSrc = readFileSync(resolve(here, '../tools/artifactImportTools.ts'), 'utf8')
const rets = [...impSrc.matchAll(/return \{\s*ok: false/g)]
assert(rets.length >= 4, `artifactImportTools has failure returns (${rets.length} found)`)
const missingCode = rets.filter((m) => !/fatiaoCode:/.test(impSrc.slice(m.index, m.index + 320)))
assert(missingCode.length === 0, `every import failure return carries fatiaoCode (${rets.length} checked)`)
const impRefs = [...new Set([...impSrc.matchAll(/FatiaoErrorCode\.([A-Z0-9_]+)/g)].map((m) => m[1]))]
assert(impRefs.length >= 4, `artifactImportTools uses FatiaoErrorCode (${impRefs.join(',')})`)
assert(impRefs.every((k) => k in FatiaoErrorCode), 'every import failure code is a real code')
assert(
  impRefs.includes('ARTIFACT_UNSUPPORTED_FORMAT'),
  'an unrecognized/parse-failed import returns E_ARTIFACT_UNSUPPORTED_FORMAT',
)

console.log(`\n${n} assertions passed`)
