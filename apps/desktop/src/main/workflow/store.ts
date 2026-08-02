import { join, resolve, basename } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'fs'
import {
  WorkflowDocument,
  type WorkflowDocument as WorkflowDocumentType,
  type PatchOp,
  type WorkflowEdge,
  validateWorkflow,
} from './schema'

// ── ID helpers ──

let counter = 0
function genId(prefix: string): string {
  counter++
  // 36-bit random (8 hex chars) + timestamp + counter
  const rnd = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `${prefix}${Date.now().toString(36)}_${rnd}_${counter}`
}
export function genWorkflowId(): string { return genId('wf_') }
export function genNodeId(): string { return genId('n_') }
export function genEdgeId(): string { return genId('e_') }

// ── Index ──

const INDEX_VERSION = 1

interface WorkflowIndex {
  version: number
  items: IndexEntry[]
}
interface IndexEntry {
  id: string
  title: string
  updatedAt: number
  sessionId?: string | null
}

// ── Internal state ──

let dataRoot: string | null = null

export function setWorkflowDataRoot(root: string): void {
  dataRoot = root
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Workflow dataRoot not initialized')
  return dataRoot
}

function workflowsDir(): string {
  return join(ensureDataRoot(), 'workflows')
}

/** Reject path traversal / separators in workflow ids. */
export function assertSafeWorkflowId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) {
    throw new Error('Invalid workflow id')
  }
  if (id !== basename(id) || id === '.' || id === '..') {
    throw new Error('Invalid workflow id')
  }
  if (/[\\/]/.test(id) || id.includes('..')) {
    throw new Error('Invalid workflow id')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
    throw new Error('Invalid workflow id')
  }
  return id
}

function docPath(id: string): string {
  const safe = assertSafeWorkflowId(id)
  const dir = resolve(workflowsDir())
  const fp = resolve(dir, `${safe}.json`)
  const expected = join(dir, `${safe}.json`)
  // resolve() may normalize; require same path under workflows dir
  if (resolve(fp) !== resolve(expected)) {
    throw new Error('Invalid workflow id path')
  }
  return fp
}

function indexPath(): string {
  return join(workflowsDir(), 'index.json')
}

// ── Index helpers ──

function loadIndex(): WorkflowIndex {
  const fp = indexPath()
  try {
    if (!existsSync(fp)) return { version: INDEX_VERSION, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    return { version: json.version ?? INDEX_VERSION, items: Array.isArray(json.items) ? json.items : [] }
  } catch {
    return { version: INDEX_VERSION, items: [] }
  }
}

function saveIndex(idx: WorkflowIndex): void {
  const dir = workflowsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(indexPath(), JSON.stringify(idx, null, 2), 'utf-8')
}

function upsertIndexEntry(entry: IndexEntry): void {
  const idx = loadIndex()
  const pos = idx.items.findIndex((it) => it.id === entry.id)
  if (pos >= 0) {
    idx.items[pos] = entry
  } else {
    idx.items.push(entry)
  }
  saveIndex(idx)
}

function removeIndexEntry(id: string): void {
  const idx = loadIndex()
  idx.items = idx.items.filter((it) => it.id !== id)
  saveIndex(idx)
}

// ── Document I/O ──

function loadDoc(id: string): WorkflowDocumentType | null {
  const fp = docPath(id)
  try {
    if (!existsSync(fp)) return null
    const raw = readFileSync(fp, 'utf-8')
    return WorkflowDocument.parse(JSON.parse(raw))
  } catch {
    return null
  }
}

function saveDoc(doc: WorkflowDocumentType): void {
  const dir = workflowsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(docPath(doc.id), JSON.stringify(doc, null, 2), 'utf-8')
}

// ── Public API ──

export function listWorkflowSummaries(): { id: string; title: string; updatedAt: number; sessionId?: string | null }[] {
  const idx = loadIndex()
  return idx.items.map((it) => ({ id: it.id, title: it.title, updatedAt: it.updatedAt, sessionId: it.sessionId }))
}

export function getWorkflow(id: string): WorkflowDocumentType | null {
  return loadDoc(id)
}

export function getWorkflowBySession(sessionId: string): WorkflowDocumentType | null {
  const idx = loadIndex()
  const entry = idx.items.find((it) => it.sessionId === sessionId)
  if (!entry) return null
  return loadDoc(entry.id)
}

export function saveWorkflow(doc: WorkflowDocumentType): WorkflowDocumentType {
  saveDoc(doc)
  upsertIndexEntry({
    id: doc.id,
    title: doc.title,
    updatedAt: doc.updatedAt,
    sessionId: doc.sessionId,
  })
  return doc
}

export function deleteWorkflow(id: string): boolean {
  const fp = docPath(id)
  try {
    if (existsSync(fp)) unlinkSync(fp)
    removeIndexEntry(id)
    return true
  } catch {
    return false
  }
}

export function createEmptyWorkflow(opts: { title?: string; sessionId?: string | null } = {}): WorkflowDocumentType {
  const id = genWorkflowId()
  const startId = genNodeId()
  const endId = genNodeId()
  const edgeId = genEdgeId()
  const now = Date.now()

  return WorkflowDocument.parse({
    version: 1,
    id,
    title: opts.title ?? 'Untitled Workflow',
    createdAt: now,
    updatedAt: now,
    sessionId: opts.sessionId ?? null,
    entryNodeId: startId,
    nodes: [
      { id: startId, type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } },
      { id: endId, type: 'end', position: { x: 600, y: 0 }, data: { kind: 'end' } },
    ],
    edges: [
      { id: edgeId, source: startId, target: endId },
    ],
    runMode: 'sandbox' as const,
  })
}

export function applyOps(workflowId: string, ops: PatchOp[]): WorkflowDocumentType {
  const doc = loadDoc(workflowId)
  if (!doc) throw new Error(`Workflow not found: ${workflowId}`)

  for (const op of ops) {
    switch (op.op) {
      case 'setNode': {
        const idx = doc.nodes.findIndex((n) => n.id === op.node.id)
        if (idx >= 0) doc.nodes[idx] = op.node
        else doc.nodes.push(op.node)
        break
      }
      case 'setNodePosition': {
        const node = doc.nodes.find((n) => n.id === op.nodeId)
        if (node) node.position = { ...op.position }
        break
      }
      case 'removeNode': {
        doc.nodes = doc.nodes.filter((n) => n.id !== op.nodeId)
        doc.edges = doc.edges.filter((e) => e.source !== op.nodeId && e.target !== op.nodeId)
        break
      }
      case 'setEdge': {
        const idx = doc.edges.findIndex((e) => e.id === op.edge.id)
        if (idx >= 0) doc.edges[idx] = op.edge as WorkflowEdge
        else (doc.edges as WorkflowEdge[]).push(op.edge as WorkflowEdge)
        break
      }
      case 'removeEdge': {
        doc.edges = doc.edges.filter((e) => e.id !== op.edgeId)
        break
      }
      case 'setTitle': {
        doc.title = op.title
        break
      }
      case 'setViewport': {
        doc.viewport = op.viewport
        break
      }
      case 'setSessionId': {
        doc.sessionId = op.sessionId
        break
      }
      case 'setRunMode': {
        doc.runMode = op.runMode
        break
      }
      case 'replace': {
        // merge replace: preserve id and runMode
        const incoming = op.workflow
        doc.title = incoming.title
        doc.nodes = incoming.nodes
        doc.edges = incoming.edges
        doc.entryNodeId = incoming.entryNodeId
        doc.viewport = incoming.viewport
        doc.sessionId = incoming.sessionId
        doc.runMode = incoming.runMode ?? doc.runMode ?? 'sandbox'
        break
      }
    }
  }

  doc.updatedAt = Date.now()
  const err = validateWorkflow(doc as WorkflowDocumentType)
  if (err) throw new Error(err)

  saveWorkflow(doc as WorkflowDocumentType)
  return doc as WorkflowDocumentType
}
