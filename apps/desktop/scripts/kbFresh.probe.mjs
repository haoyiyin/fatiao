#!/usr/bin/env node
// kbFresh.probe.mjs — new-device offline probe for the knowledge pack (pure Node).
//
// Temp dataRoot, the repo pack as the only payload, in-process kb-node runtime:
//   1. zero Python, zero non-loopback network
//   2. create a KB, ingest 中文 txt + docx + pdf + png(OCR)
//   3. plugin.knowledge.ask hits the unique sentence
//
//   node apps/desktop/scripts/kbFresh.probe.mjs
//
// FATIAO_KB_FRESH_KEEP=1 leaves the temp root for inspection.

import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(HERE, '..', 'resources', 'plugins', 'knowledge')
const UNIQUE = '发条知识库纯 Node 探针独有句-梧桐雨巷'
const KEEP = process.env.FATIAO_KB_FRESH_KEEP === '1'

// ── network guard: any non-loopback connection is a failure ──────────────────
const netHits = []
function describeTarget(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input && typeof input === 'object') return input.href || input.host || input.hostname || String(input)
  return String(input ?? '')
}
const isLoopback = (raw) => /127\.0\.0\.1|localhost|\[::1\]|^::1$/i.test(describeTarget(raw))
function noteNet(kind, input) {
  if (!isLoopback(input)) netHits.push(`${kind} ${describeTarget(input)}`)
}
for (const [mod, methods] of [[https, ['get', 'request']], [http, ['get', 'request']]]) {
  for (const m of methods) {
    const orig = mod[m]
    mod[m] = function (input, ...rest) { noteNet(`${m}`, input); return orig.call(this, input, ...rest) }
  }
}
if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch
  globalThis.fetch = function (url, ...rest) { noteNet('fetch', url); return origFetch.call(this, url, ...rest) }
}

function fail(msg) {
  console.log(`error: ${msg}`)
  console.log(`network: ${netHits.length ? netHits.join(' | ') : '(none)'}`)
  console.log('RESULT: failed')
}

/** Minimal multi-line text PDF (uncompressed content stream, Helvetica).
 *  Needs > PDF_SPARSE_PAGE_CHARS of real text or the parser treats it as a scan. */
function makePdf(text) {
  const lines = []
  for (let i = 0; i < 8; i++) lines.push(`${text} line ${i} with enough filler text to clear the sparse-page scan heuristic.`)
  let content = 'BT /F1 12 Tf 72 720 Td '
  for (const l of lines) content += `(${l.replace(/[\\()]/g, '\\$&')}) Tj 0 -16 Td `
  content += 'ET'
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((body, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/** Minimal docx (zip + word/document.xml) via jszip. */
async function makeDocx(text, path) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml',
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    `<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`)
  writeFileSync(path, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
}

/** Chinese PNG for OCR via @napi-rs/canvas (host node_modules; probe only). */
async function makePng(text, path) {
  const { createCanvas, GlobalFonts } = await import('@napi-rs/canvas')
  const families = GlobalFonts.families.map((f) => f.family)
  const family = families.find((f) => /Noto Sans CJK|Noto Sans SC|WenQuanYi|Droid Sans Fallback/i.test(f)) || families[0]
  const canvas = createCanvas(900, 160)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 900, 160)
  ctx.fillStyle = '#000000'; ctx.font = `48px "${family}"`
  ctx.fillText(text, 20, 100)
  writeFileSync(path, canvas.toBuffer('image/png'))
  return family
}

const root = mkdtempSync(join(tmpdir(), 'kb-fresh-'))
process.env.FATIAO_DATA_ROOT = root
process.env.HF_HUB_OFFLINE = '1'
process.env.TRANSFORMERS_OFFLINE = '1'
process.env.HF_HUB_DISABLE_TELEMETRY = '1'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let exitCode = 1
let kb = null

try {
  if (!existsSync(join(SOURCE, 'kb-node', 'index.mjs'))) throw new Error('kb-node runtime missing in pack')
  if (existsSync(join(SOURCE, 'kb-service'))) throw new Error('kb-service/ still present — Python must be gone')
  console.log(`pack : ${SOURCE}`)
  console.log(`root : ${root}`)

  const mod = await import(pathToFileURL(join(SOURCE, 'kb-node', 'index.mjs')).href)
  if (typeof mod.createKnowledge !== 'function') throw new Error('kb-node does not export createKnowledge')
  kb = await mod.createKnowledge({ packDir: SOURCE, dataRoot: root, stage: 1 })

  const created = await kb.createKb({ name: 'probe' })
  const kbId = created?.id ?? created?.kbId
  if (!kbId) throw new Error('createKb returned no id: ' + JSON.stringify(created))

  const txt = join(root, 'zh.txt')
  writeFileSync(txt, `${UNIQUE}\n发条是一个桌面 AI agent，可以在任务对话里直接操作电脑。\n`, 'utf8')
  const docx = join(root, 'zh.docx')
  await makeDocx('发条文档探针 docx 正文内容。', docx)
  const pdf = join(root, 'en.pdf')
  writeFileSync(pdf, makePdf('Fatiao knowledge node probe pdf body'))
  const png = join(root, 'zh.png')
  const fontFamily = await makePng('发条图片探针OCR', png)
  console.log(`fixtures: txt + docx + pdf + png (font ${fontFamily})`)

  await kb.addFiles({ kbId, paths: [txt, docx, pdf, png] })

  let files = []
  for (let i = 0; i < 360; i++) {
    files = ((await kb.listFiles({ kbId })) || {}).files || []
    if (files.length >= 4 && files.every((f) => f.status === 'done' || f.status === 'error')) break
    await sleep(500)
  }
  const errored = files.filter((f) => f.status === 'error')
  if (errored.length) throw new Error('ingest errors: ' + JSON.stringify(errored))
  const done = files.filter((f) => f.status === 'done')
  if (done.length !== 4) throw new Error(`expected 4 done files, got ${done.length}: ${JSON.stringify(files)}`)
  console.log('ingest: 4/4 done')

  const res = await kb.ask({ query: '梧桐雨巷', kbIds: [kbId], limit: 8 })
  const items = (res && res.items) || []
  const hit = items.find((it) => String(it.chunk || '').includes('梧桐雨巷'))
  if (!hit) throw new Error('ask miss: ' + JSON.stringify(res).slice(0, 300))
  const score = hit.score
  // score is 1 - cos (Chroma-style cosine distance), so the ceiling is 2, not the retired 2-2cos 4.
  if (!(typeof score === 'number' && score >= 0 && score <= 2)) throw new Error('score out of [0,2]: ' + score)
  console.log(`ask: hit zh.txt (score=${score}, ${items.length} chunks)`)
  console.log('runtime stats: ' + JSON.stringify(kb.stats ? kb.stats() : {}))

  if (netHits.length) throw new Error('non-loopback network used: ' + netHits.join(' | '))
  console.log('network: 0 non-loopback')
  console.log('RESULT: ready — pure Node, offline, txt+docx+pdf+png ingest, ask hit')
  exitCode = 0
} catch (error) {
  fail(error?.stack || String(error))
} finally {
  try { await kb?.dispose?.() } catch { /* probe cleanup */ }
  await sleep(200)
  if (!KEEP) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* probe cleanup */ }
  } else {
    console.log('kept: ' + root)
  }
}

process.exit(exitCode)
