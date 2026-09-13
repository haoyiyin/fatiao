#!/usr/bin/env node
/**
 * pptxSkeleton gate + mutation test.
 *
 * F1 (pptx skeleton): Apple's importer rejected decks built on a master/layout whose spTree held no
 * shapes and whose master had no theme relationship. This gate pins the four structural must-haves —
 * (1) master carries >=1 <p:ph> placeholder, (2) master rels link the theme, (3) master carries
 * <p:txStyles>, (4) layout carries >=1 shape (decor shapes or the invisible fallback — an empty layout
 * spTree is the shape macOS rejected in an earlier round) — and then proves the gate is real by
 * mutating each one away and asserting the corresponding check flips to FAIL (a gate that can't see a
 * stripped placeholder is a gate that isn't actually testing anything).
 *
 * Run: node apps/desktop/src/main/artifact/pptxSkeleton.selfcheck.mjs
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { inflateRawSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url)) // apps/desktop/src/main/artifact
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { deckToPptx } = await jiti.import('./pptxOoxml.ts')
const { default: JSZip } = await import('jszip')

let failures = 0
function check(cond, label) {
  if (cond) console.log('PASS', label)
  else {
    console.error('FAIL', label)
    failures += 1
  }
}

// minimal central-directory reader (no deps) — same shape as opcPackageConventions.selfcheck.mjs
function readZip(buf) {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('no EOCD record — not a zip')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const entries = []
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error(`bad central directory header at ${off}`)
    const method = buf.readUInt16LE(off + 10)
    const compressedSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOffset = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    entries.push({ name, method, compressedSize, dataOffset: localOffset + 30 + localNameLen + localExtraLen })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}
function part(buf, entries, name) {
  const e = entries.find((x) => x.name === name)
  if (!e) return null
  const raw = buf.subarray(e.dataOffset, e.dataOffset + e.compressedSize)
  return (e.method === 0 ? raw : inflateRawSync(raw)).toString('utf8')
}

// the four structural must-haves as pure predicates over a pptx buffer
const MASTER = 'ppt/slideMasters/slideMaster1.xml'
const MASTER_RELS = 'ppt/slideMasters/_rels/slideMaster1.xml.rels'
const LAYOUT = 'ppt/slideLayouts/slideLayout1.xml'
function preds(buf) {
  const entries = readZip(buf)
  const master = part(buf, entries, MASTER) ?? ''
  const masterRels = part(buf, entries, MASTER_RELS) ?? ''
  const layout = part(buf, entries, LAYOUT) ?? ''
  const placeholderSpPrs = [...master.matchAll(/<p:sp>[\s\S]*?<p:ph\b[^>]*\/>[\s\S]*?<p:spPr>([\s\S]*?)<\/p:spPr>/g)].map((m) => m[1])
  const masterPlaceholderNoFill =
    placeholderSpPrs.length >= 1 &&
    placeholderSpPrs.every((spr) => spr.includes('<a:noFill/>') && spr.includes('<a:ln><a:noFill/></a:ln>'))
  return {
    masterPh: (master.match(/<p:ph\b/g) ?? []).length >= 1,
    masterRelsTheme: /relationships\/theme" Target="\.\.\/theme\/theme1\.xml"/.test(masterRels),
    masterTxStyles: /<p:txStyles>/.test(master),
    layoutShape: (layout.match(/<p:sp\b/g) ?? []).length >= 1,
    masterPlaceholderNoFill,
  }
}

// re-pack a mutated part string into a fresh buffer via jszip (compression DEFLATE, no folder entries)
async function repackWith(srcBuf, partName, transform) {
  const zip = await JSZip.loadAsync(srcBuf)
  const xml = await zip.file(partName).async('string')
  zip.file(partName, transform(xml), { createFolders: false })
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
}
const stripPh = (xml) => xml.replace(/<p:ph\b[^>]*\/>/g, '')
const stripSp = (xml) => xml.replace(/<p:sp\b[\s\S]*?<\/p:sp>/g, '')
const stripThemeRel = (xml) => xml.replace(/<Relationship[^>]*relationships\/theme[^>]*\/>/g, '')
const stripNoFill = (xml) => xml.replace(/<a:noFill\/>/g, '').replace(/<a:ln><a:noFill\/><\/a:ln>/g, '')

const fixture = {
  version: 2,
  width: 960,
  height: 540,
  slides: [{ bg: 'FFFFFF', blocks: [{ kind: 'text', text: '第一页', x: 40, y: 40, w: 400, h: 80, size: 28 }] }],
}
const buf = Buffer.from(await deckToPptx(fixture))

// ── positive: the fixed writer satisfies every gate ───────────────────────────
{
  const p = preds(buf)
  check(p.masterPh, 'positive: master spTree has >=1 <p:ph> placeholder')
  check(p.masterRelsTheme, 'positive: master rels link the theme part')
  check(p.masterTxStyles, 'positive: master carries <p:txStyles>')
  check(p.layoutShape, 'positive: layout spTree has >=1 shape (decor or fallback)')
  check(p.masterPlaceholderNoFill, 'positive: every master placeholder spPr has explicit noFill fill + noFill stroke')
}

// ── mutation: each structural must-have, when stripped, must flip its gate ────
{
  const strippedMaster = await repackWith(buf, MASTER, stripPh)
  check(preds(strippedMaster).masterPh === false, 'mutation: stripping master placeholders flips masterPh to FAIL')

  const strippedLayout = await repackWith(buf, LAYOUT, stripSp)
  check(preds(strippedLayout).layoutShape === false, 'mutation: stripping layout shapes flips layoutShape to FAIL')

  const strippedTheme = await repackWith(buf, MASTER_RELS, stripThemeRel)
  check(preds(strippedTheme).masterRelsTheme === false, 'mutation: stripping master theme relationship flips masterRelsTheme to FAIL')

  const strippedNoFill = await repackWith(buf, MASTER, stripNoFill)
  check(preds(strippedNoFill).masterPlaceholderNoFill === false, 'mutation: stripping noFill from master placeholders flips masterPlaceholderNoFill to FAIL')
}

if (failures > 0) {
  console.error(`\npptxSkeleton.selfcheck: ${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\npptxSkeleton.selfcheck: all passed')
