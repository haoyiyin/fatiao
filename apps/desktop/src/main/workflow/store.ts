import { join, resolve, basename, sep, relative, isAbsolute } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'fs'
import { getSessionEntry } from '../session/store'

/** Resolve relative path under dataRoot; reject .. / absolute / escape. */
function resolveUnderDataRoot(relativePath: string): string | null {
  if (typeof relativePath !== 'string' || !relativePath) return null
  const rel = relativePath.split(/[/\\]/).join('/')
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null
  const parts = rel.split('/').filter((p) => p.length > 0)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null
  const root = resolve(ensureDataRoot())
  const abs = resolve(root, ...parts)
  if (abs === root) return null
  const out = relative(root, abs)
  if (!out || out.startsWith('..') || isAbsolute(out)) return null
  return abs
}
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
  relativePath?: string | null // "sessions/20260803/打开微/workflow.json"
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

/** Resolve the on-disk path for a workflow id. Prefers flat library file; falls back to legacy relativePath. */
function resolveDocFile(id: string): string {
  const safe = assertSafeWorkflowId(id)
  // Prefer flat library file when it exists (new saves always write flat)
  const flat = docPath(safe)
  if (existsSync(flat)) return flat

  // Legacy: resolve via index relativePath for old data under sessions/
  const idx = loadIndex()
  const entry = idx.items.find((it) => it.id === safe)
  if (entry?.relativePath) {
    let rel = entry.relativePath.split(/[/\\]/).join('/')
    let fp = resolveUnderDataRoot(rel)
    // Heal missing `sessions/` prefix from early bug
    if ((!fp || !existsSync(fp)) && !rel.startsWith('sessions/')) {
      const healed = resolveUnderDataRoot(`sessions/${rel}`)
      if (healed) fp = healed
    }
    if (fp) return fp
  }
  return flat
}

function loadDoc(id: string): WorkflowDocumentType | null {
  const fp = resolveDocFile(id)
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
  return idx.items
    .map((it) => ({ id: it.id, title: it.title, updatedAt: it.updatedAt, sessionId: it.sessionId }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getWorkflow(id: string): WorkflowDocumentType | null {
  return loadDoc(id)
}

export function getWorkflowBySession(sessionId: string): WorkflowDocumentType | null {
  // Prefer: direct session dir workflow.json
  const se = getSessionEntry(sessionId)
  if (se) {
    const folder = se.relativeDir.split(sep).join('/')
    const fp = resolveUnderDataRoot(`sessions/${folder}/workflow.json`)
    if (fp && existsSync(fp)) {
      try {
        const raw = readFileSync(fp, 'utf-8')
        return WorkflowDocument.parse(JSON.parse(raw))
      } catch {
        // fall through to index lookup
      }
    }
  }
  // Fallback: index first-match by sessionId
  const idx = loadIndex()
  const entry = idx.items.find((it) => it.sessionId === sessionId)
  if (!entry) return null
  return loadDoc(entry.id)
}

export function saveWorkflow(doc: WorkflowDocumentType): WorkflowDocumentType {
  saveDoc(doc)
  const entry: IndexEntry = {
    id: doc.id,
    title: doc.title,
    updatedAt: doc.updatedAt,
    sessionId: doc.sessionId,
    // relativePath intentionally omitted — new saves are library-owned flat files
  }
  upsertIndexEntry(entry)

  // 7b: refresh snapshots for enabled automations that reference this workflow
  _refreshAutomationSnapshots(doc)

  return doc
}

/** Inline snapshot refresh — avoids circular import from automationsStore. */
function _refreshAutomationSnapshots(doc: WorkflowDocumentType): void {
  const root = ensureDataRoot()
  const fp = join(root, 'automations.json')
  try {
    if (!existsSync(fp)) return
    const raw = readFileSync(fp, 'utf-8')
    const store = JSON.parse(raw)
    if (store?.version !== 1 || !Array.isArray(store?.items)) return

    let changed = false
    for (const auto of store.items) {
      if (!auto.enabled || auto.workflowId !== doc.id) continue
      // path-safe auto id (mirror automationsStore.assertSafeAutoId)
      const aid = typeof auto.id === 'string' ? auto.id : ''
      if (!aid || aid !== basename(aid) || /[\\/]/.test(aid) || aid.includes('..')) continue

      const dir = join(root, 'automations', aid)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'workflow.json'), JSON.stringify(doc, null, 2), 'utf-8')
      auto.workflowSnapshotPath = `automations/${aid}/workflow.json`
      auto.sourceSessionId = doc.sessionId ?? null
      auto.updatedAt = Date.now()
      changed = true
    }

    if (changed) writeFileSync(fp, JSON.stringify(store, null, 2), 'utf-8')
  } catch {
    // best-effort; snapshot refresh failures should not break saveWorkflow
  }
}

export function deleteWorkflow(id: string): boolean {
  const fp = resolveDocFile(id)
  try {
    if (existsSync(fp)) unlinkSync(fp)
    removeIndexEntry(id)
    return true
  } catch {
    return false
  }
}

/** Unlink session from library workflows. Called by session delete (step 2).
 *  Clears sessionId/relativePath on index entries; does NOT delete workflow files
 *  or remove index entries. Only legacy session-dir workflow.json is unlinked. */
export function deleteWorkflowBySession(sessionId: string): boolean {
  const se = getSessionEntry(sessionId)
  let unlinked = false

  // Best-effort: unlink legacy session dir workflow.json (orphan file only)
  if (se) {
    const folder = se.relativeDir.split(sep).join('/')
    const fp = resolveUnderDataRoot(`sessions/${folder}/workflow.json`)
    try {
      if (fp && existsSync(fp)) {
        unlinkSync(fp)
        unlinked = true
      }
    } catch {
      // ignore fs errors
    }
  }

  // Unlink index entries: clear sessionId + relativePath, keep entry + flat file
  const idx = loadIndex()
  const folder = se ? se.relativeDir.split(sep).join('/') : null
  const relPrefixes = folder
    ? [`sessions/${folder}/`, `${folder}/`]
    : []

  for (const item of idx.items) {
    const matches =
      item.sessionId === sessionId ||
      (item.relativePath != null && relPrefixes.some((p) => item.relativePath!.startsWith(p)))
    if (matches) {
      item.sessionId = null
      item.relativePath = null
      unlinked = true
      // Also clear sessionId inside library doc body (SoR field, not index-only)
      try {
        const doc = loadDoc(item.id)
        if (doc && doc.sessionId != null) {
          doc.sessionId = null
          doc.updatedAt = Date.now()
          saveDoc(doc)
          item.updatedAt = doc.updatedAt
        }
      } catch {
        // best-effort; index unlink still stands
      }
    }
  }

  if (unlinked) saveIndex(idx)
  return unlinked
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

  let structuralChange = false

  for (const op of ops) {
    switch (op.op) {
      case 'setNode': {
        const idx = doc.nodes.findIndex((n) => n.id === op.node.id)
        if (idx >= 0) doc.nodes[idx] = op.node
        else doc.nodes.push(op.node)
        structuralChange = true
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
        structuralChange = true
        break
      }
      case 'setEdge': {
        const idx = doc.edges.findIndex((e) => e.id === op.edge.id)
        if (idx >= 0) doc.edges[idx] = op.edge as WorkflowEdge
        else (doc.edges as WorkflowEdge[]).push(op.edge as WorkflowEdge)
        structuralChange = true
        break
      }
      case 'removeEdge': {
        doc.edges = doc.edges.filter((e) => e.id !== op.edgeId)
        structuralChange = true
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
      case 'setVars': {
        doc.vars = op.vars
        break
      }
      case 'setInputs': {
        doc.inputs = op.inputs
        break
      }
      case 'replace': {
        // Full document replace — carry every WorkflowDocument field.
        // Preserve id, createdAt from old doc if incoming lacks them.
        // Don't flag as structuralChange — the incoming doc owns its own codeApproval.
        const incoming = op.workflow
        doc.title = incoming.title
        doc.nodes = incoming.nodes
        doc.edges = incoming.edges
        doc.entryNodeId = incoming.entryNodeId
        doc.viewport = incoming.viewport
        doc.sessionId = incoming.sessionId
        doc.runMode = incoming.runMode ?? doc.runMode ?? 'sandbox'
        doc.vars = incoming.vars
        doc.inputs = incoming.inputs
        doc.codeApproval = incoming.codeApproval
        if (incoming.createdAt != null) doc.createdAt = incoming.createdAt
        if (incoming.version != null) doc.version = incoming.version
        break
      }
    }
  }

  // Structural changes invalidate prior code approval — user must re-consent.
  if (structuralChange) {
    doc.codeApproval = undefined
  }

  doc.updatedAt = Date.now()
  const err = validateWorkflow(doc as WorkflowDocumentType)
  if (err) throw new Error(err)

  saveWorkflow(doc as WorkflowDocumentType)
  return doc as WorkflowDocumentType
}
