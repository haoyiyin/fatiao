// packCtx — shared wiring for the two pack entry points (pi-extension.js and
// backend.js): harnessOps deps pointing at this pack's data dir, and the
// lazy `memoryOps` host-service client.
//
// The memory store is not owned by this pack (the memory pack owns it, and the
// host currently provides it). Both entry points reach it through the SAME
// allowlisted host service call, so there is exactly one seam:
//   call('memoryOps', { op: 'probe' | 'readTarget' | 'execute' | 'restore', ... })

import { loadHarnessState, saveHarnessState, _syncFromDisk } from './harnessStore.js'
import { writeEvolutionSkill, writeEvolutionSubagent, removeEvolutionEntry } from './evolutionStore.js'
import { isSafeSlug, parseFrontmatter, removeSkill, skillsRoot } from './hostSkills.js'

const evolutionSkillId = (id) => {
  const m = /^skill:(.+)$/.exec(id)
  return m ? m[1] : id
}

/** HarnessOpsDeps for one data dir (dataDir = <dataRoot>/agent/plugins/evolution/data). */
export function makeDeps(dataDir, dataRoot) {
  return {
    dataRoot,
    loadState: () => loadHarnessState(dataDir),
    syncFromDisk: (cache) => _syncFromDisk(dataDir, cache),
    saveState: (state) => saveHarnessState(dataDir, state),
    isFactorySlug: () => false,
    isSafeSlug,
    parseFrontmatter,
    removeSkill,
    skillsRoot,
    evolution: {
      writeSkill: (slug, content) => writeEvolutionSkill(dataDir, slug, content),
      writeSubagent: (id, title, content) => writeEvolutionSubagent(dataDir, id, title, content),
      removeSkill: (id) => removeEvolutionEntry(dataDir, 'skill', evolutionSkillId(id)),
      removeSubagent: (id) => removeEvolutionEntry(dataDir, 'subagent', id),
    },
  }
}

export const MEMORY_SERVICE = 'memoryOps'

/**
 * Lazy host `memoryOps` client. `call(name, args)` is api.hostCall in the pi
 * extension and bridge.host.call in the backend; both are allowlist-gated.
 * Resolves a MemoryOpsExecutor or null (never throws): callers then keep the
 * ported `E_NOT_WIRED: memory executor not wired` behaviour.
 */
export function makeMemoryOpsClient(call, log) {
  let cached
  return async function ensure() {
    if (cached !== undefined) return cached
    try {
      await call(MEMORY_SERVICE, { op: 'probe' })
      cached = {
        execute: (ops) => call(MEMORY_SERVICE, { op: 'execute', ops }),
        restore: (files) => call(MEMORY_SERVICE, { op: 'restore', files }),
        readTarget: (target) => call(MEMORY_SERVICE, { op: 'readTarget', target }),
      }
    } catch (err) {
      log?.(
        `memoryOps host service unavailable (${err instanceof Error ? err.message : String(err)}); memory kind disabled`,
      )
      cached = null
    }
    return cached
  }
}
