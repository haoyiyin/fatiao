import { dialog, BrowserWindow } from 'electron'
import { readFileSync, writeFileSync } from 'fs'
import { deflateRawSync, inflateRawSync } from 'zlib'
import { getWorkflow, saveWorkflow, genWorkflowId } from './store'
import { WorkflowDocument, validateWorkflow, type WorkflowDocument as WorkflowDocumentType } from './schema'

// ── Types ──

export type TemplateManifest = {
  formatVersion: 1
  exportedAt: string
  app: 'fatiao'
  title: string
  workflowId: string
}

// ── CRC32 (IEEE 802.3 table) ──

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

// ── Minimal ZIP writer ──

function nowDosDateTime(): { dosDate: number; dosTime: number } {
  const now = new Date()
  const dosTime =
    (now.getSeconds() >> 1) |
    (now.getMinutes() << 5) |
    (now.getHours() << 11)
  const dosDate =
    now.getDate() |
    ((now.getMonth() + 1) << 5) |
    (((now.getFullYear() - 1980) & 0x7f) << 9)
  return { dosDate, dosTime }
}

function buildLocalFileHeader(
  name: string,
  compressed: Uint8Array,
  uncompressed: Uint8Array,
  method: number,
): Buffer {
  const nameBytes = Buffer.from(name, 'utf-8')
  const crc = crc32(uncompressed)
  const { dosDate, dosTime } = nowDosDateTime()

  const header = Buffer.alloc(30 + nameBytes.length)
  let off = 0
  header.writeUInt32LE(0x04034b50, off); off += 4   // signature
  header.writeUInt16LE(20, off); off += 2            // version needed
  header.writeUInt16LE(0, off); off += 2             // flags
  header.writeUInt16LE(method, off); off += 2         // method
  header.writeUInt16LE(dosTime, off); off += 2        // mod time
  header.writeUInt16LE(dosDate, off); off += 2        // mod date
  header.writeUInt32LE(crc, off); off += 4            // crc32
  header.writeUInt32LE(compressed.length, off); off += 4 // compressed size
  header.writeUInt32LE(uncompressed.length, off); off += 4 // uncompressed size
  header.writeUInt16LE(nameBytes.length, off); off += 2 // name len
  header.writeUInt16LE(0, off); off += 2               // extra len
  nameBytes.copy(header, off)

  return Buffer.concat([header, Buffer.from(compressed)])
}

function buildCentralDir(
  name: string,
  compressed: Uint8Array,
  uncompressed: Uint8Array,
  method: number,
  localOffset: number,
): Buffer {
  const nameBytes = Buffer.from(name, 'utf-8')
  const crc = crc32(uncompressed)
  const { dosDate, dosTime } = nowDosDateTime()

  const buf = Buffer.alloc(46 + nameBytes.length)
  let off = 0
  buf.writeUInt32LE(0x02014b50, off); off += 4   // signature
  buf.writeUInt16LE(20, off); off += 2             // version made by
  buf.writeUInt16LE(20, off); off += 2             // version needed
  buf.writeUInt16LE(0, off); off += 2              // flags
  buf.writeUInt16LE(method, off); off += 2          // method
  buf.writeUInt16LE(dosTime, off); off += 2
  buf.writeUInt16LE(dosDate, off); off += 2
  buf.writeUInt32LE(crc, off); off += 4
  buf.writeUInt32LE(compressed.length, off); off += 4
  buf.writeUInt32LE(uncompressed.length, off); off += 4
  buf.writeUInt16LE(nameBytes.length, off); off += 2
  buf.writeUInt16LE(0, off); off += 2              // extra len
  buf.writeUInt16LE(0, off); off += 2              // comment len
  buf.writeUInt16LE(0, off); off += 2              // disk num start
  buf.writeUInt16LE(0, off); off += 2              // internal attrs
  buf.writeUInt32LE(0, off); off += 4              // external attrs
  buf.writeUInt32LE(localOffset, off); off += 4    // local header offset
  nameBytes.copy(buf, off)

  return buf
}

function buildEOCD(
  entries: number,
  centralDirSize: number,
  centralDirOffset: number,
): Buffer {
  const buf = Buffer.alloc(22)
  let off = 0
  buf.writeUInt32LE(0x06054b50, off); off += 4
  buf.writeUInt16LE(0, off); off += 2   // disk number
  buf.writeUInt16LE(0, off); off += 2   // disk with cd
  buf.writeUInt16LE(entries, off); off += 2
  buf.writeUInt16LE(entries, off); off += 2
  buf.writeUInt32LE(centralDirSize, off); off += 4
  buf.writeUInt32LE(centralDirOffset, off); off += 4
  buf.writeUInt16LE(0, off); off += 2   // comment length
  return buf
}

interface ZipEntry {
  name: string
  data: Uint8Array
}

export function buildTemplateZipBytes(doc: WorkflowDocumentType): Buffer {
  const now = new Date().toISOString()

  const manifest: TemplateManifest = {
    formatVersion: 1,
    exportedAt: now,
    app: 'fatiao',
    title: doc.title,
    workflowId: doc.id,
  }

  const sanitized = sanitizeDocumentForExport(doc)
  const workflowJson = JSON.stringify(sanitized, null, 2)
  const manifestJson = JSON.stringify(manifest, null, 2)
  const readme =
    `# ${doc.title}\n\n` +
    `Exported: ${now}\n` +
    `Workflow ID: ${doc.id}\n\n` +
    `**Note:** Secrets (passwords, tokens, API keys) have been redacted.\n`

  const entries: ZipEntry[] = [
    { name: 'manifest.json', data: Buffer.from(manifestJson, 'utf-8') },
    { name: 'workflow.json', data: Buffer.from(workflowJson, 'utf-8') },
    { name: 'README.md', data: Buffer.from(readme, 'utf-8') },
  ]

  const parts: Buffer[] = []
  const centralEntries: Buffer[] = []
  let localOffset = 0

  for (const entry of entries) {
    const uncompressed = entry.data
    const compressed = deflateRawSync(uncompressed)
    const method = compressed.length < uncompressed.length ? 8 : 0
    const body = method === 8 ? compressed : uncompressed

    const lfh = buildLocalFileHeader(entry.name, Buffer.from(body), uncompressed, method)
    parts.push(lfh)
    centralEntries.push(buildCentralDir(entry.name, Buffer.from(body), uncompressed, method, localOffset))
    localOffset += lfh.length
  }

  const centralDir = Buffer.concat(centralEntries)
  const centralDirOffset = localOffset
  const eocd = buildEOCD(entries.length, centralDir.length, centralDirOffset)

  parts.push(centralDir)
  parts.push(eocd)

  return Buffer.concat(parts)
}

// ── Redaction ──

const SECRET_KEY_RE = /password|secret|token|apikey|api_key|authorization/i

export function sanitizeDocumentForExport(doc: WorkflowDocumentType): WorkflowDocumentType {
  // Deep clone via JSON round-trip
  const copy: WorkflowDocumentType = JSON.parse(JSON.stringify(doc))
  if (!copy.nodes) return copy

  for (const node of copy.nodes) {
    if (node.type !== 'tool') continue
    const data = node.data as { kind?: string; toolId?: string; args?: Record<string, unknown> }

    // mail.send: redact entire args
    if (data.toolId === 'mail.send') {
      data.args = {}
      continue
    }

    // Walk args: redact secret-sounding keys
    if (data.args && typeof data.args === 'object') {
      for (const key of Object.keys(data.args)) {
        if (SECRET_KEY_RE.test(key)) {
          data.args[key] = '***'
        }
      }
    }
  }

  return copy
}

// ── Export (dialog) ──

export async function exportWorkflowTemplate(
  getMainWindow: () => BrowserWindow | null,
  workflowId: string,
): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
  try {
    const doc = getWorkflow(workflowId)
    if (!doc) return { ok: false, message: `Workflow not found: ${workflowId}` }

    const win = getMainWindow()
    const defaultPath = safeFileName(doc.title) + '.zip'

    const result = await dialog.showSaveDialog(win!, {
      defaultPath,
      filters: [{ name: 'Workflow Template', extensions: ['zip'] }],
    })

    if (result.canceled || !result.filePath) {
      return { ok: false, message: 'Export cancelled' }
    }

    const zipBytes = buildTemplateZipBytes(doc)
    writeFileSync(result.filePath, zipBytes)

    return { ok: true, path: result.filePath }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

// ── Import (dialog) ──

export async function importWorkflowTemplate(
  getMainWindow: () => BrowserWindow | null,
): Promise<{ ok: true; value: { workflowId: string; title: string } } | { ok: false; message: string }> {
  try {
    const win = getMainWindow()
    const result = await dialog.showOpenDialog(win!, {
      filters: [{ name: 'Workflow Template', extensions: ['zip'] }],
      properties: ['openFile'],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { ok: false, message: 'Import cancelled' }
    }

    const zipPath = result.filePaths[0]!
    const raw = readFileSync(zipPath)

    // Parse minimal ZIP
    const workflowJson = extractFileFromZip(raw, 'workflow.json')
    if (!workflowJson) return { ok: false, message: 'workflow.json not found in template' }

    let parsed: unknown
    try {
      parsed = JSON.parse(workflowJson)
    } catch {
      return { ok: false, message: 'workflow.json is not valid JSON' }
    }

    const doc = WorkflowDocument.safeParse(parsed)
    if (!doc.success) return { ok: false, message: `Invalid workflow: ${doc.error.message}` }

    const err = validateWorkflow(doc.data as WorkflowDocumentType)
    if (err) return { ok: false, message: err }

    // New identity
    const newId = genWorkflowId()
    const imported: WorkflowDocumentType = {
      ...(doc.data as WorkflowDocumentType),
      id: newId,
      sessionId: undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    saveWorkflow(imported)

    return { ok: true, value: { workflowId: newId, title: imported.title } }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

// ── Minimal ZIP extraction (no deps) ──

function extractFileFromZip(zipBytes: Buffer, targetName: string): string | null {
  let off = 0
  while (off + 30 <= zipBytes.length) {
    const sig = zipBytes.readUInt32LE(off)
    if (sig !== 0x04034b50) break // end of local file entries

    const nameLen = zipBytes.readUInt16LE(off + 26)
    const extraLen = zipBytes.readUInt16LE(off + 28)
    const compSize = zipBytes.readUInt32LE(off + 18)
    const method = zipBytes.readUInt16LE(off + 8)

    const nameStart = off + 30
    const name = zipBytes.subarray(nameStart, nameStart + nameLen).toString('utf-8')
    const dataStart = nameStart + nameLen + extraLen
    const data = zipBytes.subarray(dataStart, dataStart + compSize)

    if (name === targetName) {
      if (method === 8) {
        return inflateRawSync(data).toString('utf-8')
      }
      if (method === 0) {
        return data.toString('utf-8')
      }
      return null
    }

    off = dataStart + compSize
  }
  return null
}

// ── Helpers ──

function safeFileName(title: string): string {
  return title.replace(/[^a-zA-Z0-9\u4e00-\u9fff _-]/g, '').replace(/\s+/g, '_').slice(0, 80) || 'workflow'
}
