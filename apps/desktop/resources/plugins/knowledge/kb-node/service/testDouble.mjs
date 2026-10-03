// kb-node/service/testDouble.mjs — in-memory KnowledgeRuntime for the backend selfchecks.
//
// NOT part of the shipped runtime path (nothing in production imports it). The
// backend selfchecks exercise the tool/IPC/action logic against a runtime that
// behaves like the kb-node facade's store subset, so they can run before the
// real L1/L2/L3 lanes and without loading an ONNX model.
//
// createMemoryFactory() returns a factory `(dataRoot) => runtime`, one runtime
// per data root (so switching roots behaves like separate stores).

import { randomUUID } from 'node:crypto'

function cloneKb(kb) {
  return { ...kb, files: (kb.files || []).map((f) => ({ ...f })) }
}

function newRuntime() {
  const kbs = []
  return {
    list: () => kbs.map(cloneKb),
    get: (id) => {
      const kb = kbs.find((k) => k.id === id)
      return kb ? cloneKb(kb) : undefined
    },
    create: (name) => {
      const kb = { id: randomUUID(), name, createdAt: new Date().toISOString(), files: [] }
      kbs.push(kb)
      return cloneKb(kb)
    },
    rename: (id, name) => {
      const kb = kbs.find((k) => k.id === id)
      if (!kb) return undefined
      kb.name = name
      return cloneKb(kb)
    },
    remove: (id) => {
      const i = kbs.findIndex((k) => k.id === id)
      if (i < 0) return false
      kbs.splice(i, 1)
      return true
    },
    addFile: (kbId, meta) => {
      const kb = kbs.find((k) => k.id === kbId)
      if (!kb) return undefined
      const file = { status: 'pending', ...meta }
      kb.files.push(file)
      return { ...file }
    },
    updateFile: (kbId, fileId, patch) => {
      const kb = kbs.find((k) => k.id === kbId)
      const file = kb && kb.files.find((f) => f.id === fileId)
      if (!file) return undefined
      Object.assign(file, patch)
      return { ...file }
    },
    removeFile: (kbId, fileId) => {
      const kb = kbs.find((k) => k.id === kbId)
      if (!kb) return undefined
      const i = kb.files.findIndex((f) => f.id === fileId)
      if (i < 0) return undefined
      return kb.files.splice(i, 1)[0]
    },
    files: (kbId) => {
      const kb = kbs.find((k) => k.id === kbId)
      return kb ? kb.files.map((f) => ({ ...f })) : []
    },
    isIngested: (kbId) => {
      const kb = kbs.find((k) => k.id === kbId)
      return !!kb && kb.files.some((f) => f.status === 'done')
    },
    nameMap: (ids) => {
      const out = {}
      for (const id of ids || []) {
        const kb = kbs.find((k) => k.id === id)
        if (kb) out[id] = kb.name
      }
      return out
    },
    needsReimport: () => kbs.filter((k) => k.needsReimport).map(cloneKb),
    ingest: async () => ({ jobId: 'job_' + randomUUID().replace(/-/g, '').slice(0, 12), chunks: 1 }),
    cancelFile: () => 0,
    cancelKb: () => 0,
    getJob: () => undefined,
    counts: () => ({ queued: 0, running: 0 }),
    ask: async () => ({ ok: true, items: [] }),
    ensureReady: async () => ({ ok: true }),
    status: () => ({ state: 'ready', modelsReady: true, error: null }),
    stats: () => ({ runtime: 'node', model: 'memory', dtype: 'float32', batchLimit: 1, batches: 0, maxBatch: 0, encodes: 0, loadMs: 0 }),
    migrate: async () => ({ rebuilt: [], needsReimport: [] }),
    dispose: async () => {},
  }
}

export function createMemoryFactory() {
  const byRoot = new Map()
  return (root) => {
    if (!byRoot.has(root)) byRoot.set(root, newRuntime())
    return byRoot.get(root)
  }
}
