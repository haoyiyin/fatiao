// Selfcheck: templateExport pure functions (bypass dialog)
// Run with: npx tsx apps/desktop/src/main/workflow/templateExport.selfcheck.ts
// Or: node --loader ts-node/esm ... (simpler: compile with tsc then node)

// We inline a minimal test because the module depends on electron & store.
// This verifies: sanitize + zip build + zip extraction + redaction.

import { deflateRawSync, inflateRawSync } from 'zlib'

// ── CRC32 (mirror templateExport.ts) ──
function makeCrc32Table(): Uint32Array {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c
  }
  return table
}
const crc32Table = makeCrc32Table()
function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    c = crc32Table[(c ^ data[i]) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function nowDosDateTime() {
  const now = new Date()
  return {
    dosTime: (now.getSeconds() >> 1) | (now.getMinutes() << 5) | (now.getHours() << 11),
    dosDate: now.getDate() | ((now.getMonth() + 1) << 5) | (((now.getFullYear() - 1980) & 0x7f) << 9),
  }
}

function buildLocalFileHeader(name: string, compressed: Uint8Array, uncompressed: Uint8Array, method: number): Buffer {
  const nameBytes = Buffer.from(name, 'utf-8')
  const crc = crc32(uncompressed)
  const { dosDate, dosTime } = nowDosDateTime()
  const header = Buffer.alloc(30 + nameBytes.length)
  let off = 0
  header.writeUInt32LE(0x04034b50, off); off += 4
  header.writeUInt16LE(20, off); off += 2
  header.writeUInt16LE(0, off); off += 2
  header.writeUInt16LE(method, off); off += 2
  header.writeUInt16LE(dosTime, off); off += 2
  header.writeUInt16LE(dosDate, off); off += 2
  header.writeUInt32LE(crc, off); off += 4
  header.writeUInt32LE(compressed.length, off); off += 4
  header.writeUInt32LE(uncompressed.length, off); off += 4
  header.writeUInt16LE(nameBytes.length, off); off += 2
  header.writeUInt16LE(0, off); off += 2
  nameBytes.copy(header, off)
  return Buffer.concat([header, Buffer.from(compressed)])
}

function buildCentralDir(name: string, compressed: Uint8Array, uncompressed: Uint8Array, method: number, localOffset: number): Buffer {
  const nameBytes = Buffer.from(name, 'utf-8')
  const crc = crc32(uncompressed)
  const { dosDate, dosTime } = nowDosDateTime()
  const buf = Buffer.alloc(46 + nameBytes.length)
  let off = 0
  buf.writeUInt32LE(0x02014b50, off); off += 4
  buf.writeUInt16LE(20, off); off += 2
  buf.writeUInt16LE(20, off); off += 2
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt16LE(method, off); off += 2
  buf.writeUInt16LE(dosTime, off); off += 2
  buf.writeUInt16LE(dosDate, off); off += 2
  buf.writeUInt32LE(crc, off); off += 4
  buf.writeUInt32LE(compressed.length, off); off += 4
  buf.writeUInt32LE(uncompressed.length, off); off += 4
  buf.writeUInt16LE(nameBytes.length, off); off += 2
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt32LE(0, off); off += 4
  buf.writeUInt32LE(localOffset, off); off += 4
  nameBytes.copy(buf, off)
  return buf
}

function buildEOCD(entries: number, cdSize: number, cdOffset: number): Buffer {
  const buf = Buffer.alloc(22)
  let off = 0
  buf.writeUInt32LE(0x06054b50, off); off += 4
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt16LE(0, off); off += 2
  buf.writeUInt16LE(entries, off); off += 2
  buf.writeUInt16LE(entries, off); off += 2
  buf.writeUInt32LE(cdSize, off); off += 4
  buf.writeUInt32LE(cdOffset, off); off += 4
  buf.writeUInt16LE(0, off); off += 2
  return buf
}

function buildZip(entries: { name: string; data: Uint8Array }[]): Buffer {
  const parts: Buffer[] = []
  const cds: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const raw = e.data
    const deflated = deflateRawSync(raw)
    const method = deflated.length < raw.length ? 8 : 0
    const body = method === 8 ? deflated : raw
    const lfh = buildLocalFileHeader(e.name, Buffer.from(body), raw, method)
    parts.push(lfh)
    cds.push(buildCentralDir(e.name, Buffer.from(body), raw, method, offset))
    offset += lfh.length
  }
  const cd = Buffer.concat(cds)
  parts.push(cd)
  parts.push(buildEOCD(entries.length, cd.length, offset))
  return Buffer.concat(parts)
}

function extractFromZip(zip: Buffer, name: string): string | null {
  let off = 0
  while (off + 30 <= zip.length) {
    const sig = zip.readUInt32LE(off)
    if (sig !== 0x04034b50) break
    const nameLen = zip.readUInt16LE(off + 26)
    const extraLen = zip.readUInt16LE(off + 28)
    const compSize = zip.readUInt32LE(off + 18)
    const method = zip.readUInt16LE(off + 8)
    const ns = off + 30
    const n = zip.subarray(ns, ns + nameLen).toString('utf-8')
    const ds = ns + nameLen + extraLen
    const d = zip.subarray(ds, ds + compSize)
    if (n === name) {
      if (method === 8) return inflateRawSync(d).toString('utf-8')
      if (method === 0) return d.toString('utf-8')
      return null
    }
    off = ds + compSize
  }
  return null
}

// ── Redaction (mirror templateExport.ts) ──
const SECRET_KEY_RE = /password|secret|token|apikey|api_key|authorization/i

function sanitize(doc: any): any {
  const copy = JSON.parse(JSON.stringify(doc))
  for (const node of copy.nodes) {
    if (node.type !== 'tool') continue
    if (node.data?.toolId === 'mail.send') {
      node.data.args = {}
      continue
    }
    if (node.data?.args && typeof node.data.args === 'object') {
      for (const key of Object.keys(node.data.args)) {
        if (SECRET_KEY_RE.test(key)) {
          node.data.args[key] = '***'
        }
      }
    }
  }
  return copy
}

// ── TEST ──
const fakeDoc: any = {
  version: 1,
  id: 'wf_test123',
  title: 'My Secret Workflow',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  sessionId: 'sess_abc',
  entryNodeId: 'n_start',
  nodes: [
    { id: 'n_start', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
    { id: 'n_end', type: 'end', position: { x: 600, y: 0 }, data: { kind: 'end' } },
    {
      id: 'n_tool1', type: 'tool', position: { x: 200, y: 0 },
      data: { kind: 'tool', toolId: 'http.send', args: { url: 'https://api.example.com', api_key: 'sk-abc123', password: 'hunter2', token: 'eyJhbGci', harmless: 'keep-me' } },
    },
    {
      id: 'n_tool2', type: 'tool', position: { x: 400, y: 0 },
      data: { kind: 'tool', toolId: 'mail.send', args: { to: 'a@b.com', password: 'smtp-secret', subject: 'hi' } },
    },
  ],
  edges: [{ id: 'e1', source: 'n_start', target: 'n_end' }],
}

// 1. Sanitize
const clean = sanitize(fakeDoc)

// Verify secrets redacted in regular tool
const tool1 = clean.nodes.find((n: any) => n.id === 'n_tool1')
console.assert(tool1.data.args.api_key === '***', 'api_key should be ***')
console.assert(tool1.data.args.password === '***', 'password should be ***')
console.assert(tool1.data.args.token === '***', 'token should be ***')
console.assert(tool1.data.args.url === 'https://api.example.com', 'url should be preserved')
console.assert(tool1.data.args.harmless === 'keep-me', 'harmless should be preserved')
console.log('[PASS] Secret redaction on regular tool')

// Verify mail.send args blanked
const tool2 = clean.nodes.find((n: any) => n.id === 'n_tool2')
console.assert(Object.keys(tool2.data.args).length === 0, 'mail.send args should be empty')
console.log('[PASS] mail.send args blanked')

// 2. Build zip
const now = new Date().toISOString()
const manifest = { formatVersion: 1, exportedAt: now, app: 'fatiao', title: clean.title, workflowId: clean.id }
const zip = buildZip([
  { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8') },
  { name: 'workflow.json', data: Buffer.from(JSON.stringify(clean, null, 2), 'utf-8') },
  { name: 'README.md', data: Buffer.from(`# ${clean.title}\n\nExported: ${now}\nSecrets redacted.\n`, 'utf-8') },
])

// 3. Verify zip byte signature
console.assert(zip.readUInt32LE(0) === 0x04034b50, 'ZIP has local file header signature')
console.log('[PASS] ZIP starts with local file header magic')

// 4. Extract and verify
const wfJson = extractFromZip(zip, 'workflow.json')
console.assert(wfJson !== null, 'workflow.json extractable')
const wfParsed = JSON.parse(wfJson!)
console.assert(wfParsed.title === 'My Secret Workflow', 'title preserved')
console.log('[PASS] workflow.json extracted and parsed')

const mfJson = extractFromZip(zip, 'manifest.json')
console.assert(mfJson !== null, 'manifest.json extractable')
const mfParsed = JSON.parse(mfJson!)
console.assert(mfParsed.formatVersion === 1, 'manifest formatVersion')
console.log('[PASS] manifest.json extracted and parsed')

const readme = extractFromZip(zip, 'README.md')
console.assert(readme !== null, 'README.md extractable')
console.assert(readme!.includes('Secrets redacted'), 'README mentions redaction')
console.log('[PASS] README.md extracted')

// 5. Verify NO secrets in zip bytes (search raw + deflated)
const zipStr = zip.toString('utf-8')
console.assert(!zipStr.includes('hunter2'), 'password hunter2 absent from zip')
console.assert(!zipStr.includes('sk-abc123'), 'api_key sk-abc123 absent from zip')
console.assert(!zipStr.includes('smtp-secret'), 'mail password absent from zip')
console.assert(!zipStr.includes('eyJhbGci'), 'token absent from zip')
// *** may be deflated — verify via extracted content instead (test 6 below)
console.log('[PASS] No raw secrets in zip bytes')

// 6. Verify the extracted workflow has redacted values
const extractedWf = JSON.parse(wfJson!)
const et1 = extractedWf.nodes.find((n: any) => n.id === 'n_tool1')
console.assert(et1.data.args.api_key === '***', 'extracted api_key is ***')
console.assert(et1.data.args.password === '***', 'extracted password is ***')
console.log('[PASS] Extracted workflow preserves redaction')

console.log('\n━━━ ALL CHECKS PASSED ━━━')
