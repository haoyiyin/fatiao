#!/usr/bin/env node
/**
 * sandboxArtifactsWiring selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/sandboxArtifactsWiring.selfcheck.mjs
 *
 * WIRING GUARD for the #89 sandbox fallback (artifacts relocated to an app-owned
 * base when the Low mandatory label cannot be applied to the session folder).
 *
 * The behaviour itself is proven on a real Windows box (a foreign-owned data root
 * that used to die with EPERM now runs the turn, with `sandbox.artifacts.relocated`
 * in the diag); what a unit test can still catch cheaply is the wiring silently
 * reverting — the spawn path calling `ensureTranscriptDir` straight again, the
 * relocation trigger disappearing, or the relocated root dropping out of the jail.
 * Both files are read as text on purpose: this asserts the seam, not the logic.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const workerHost = readFileSync(join(here, 'workerHost.ts'), 'utf8')
const sessionLayout = readFileSync(join(here, '../../session/sessionLayout.ts'), 'utf8')

let failed = 0
function check(label, cond) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const helperCalls = workerHost.split('ensureWorkerWritableTranscriptDir(dr, sessionId, sessionCwd').length - 1
check('both spawn entry points (run + warmup) route through the relocating helper', helperCalls === 2)
check(
  'the warmup path is the one that never relocates',
  /ensureWorkerWritableTranscriptDir\(dr, sessionId, sessionCwd, \{\s*relocate: false,?\s*\}\)/.test(workerHost),
)
const guardedCalls = workerHost.split("if (process.platform === 'win32' && getSessionArtifactBase()) {").length - 1
check('both calls are guarded (no await, no relocation, on a normal machine)', guardedCalls === 2)
const classicCalls = workerHost.split('= ensureTranscriptDir(resolveSessionAbsolutePath(sessionId) ?? sessionCwd)').length - 1
check(
  'the classic synchronous resolve is still the default in both entry points',
  classicCalls === 2,
)
check(
  'the helper exists and only relocates on windows with a configured base',
  workerHost.includes('async function ensureWorkerWritableTranscriptDir(') &&
    workerHost.includes("process.platform !== 'win32' || !getSessionArtifactBase()"),
)
check(
  'a root that is not Low-writable is what triggers the relocation',
  /if \(\(await ensureLowLabel\(dr, classic\)\)\.ok\) return classic/.test(workerHost) &&
    workerHost.includes('relocateSessionArtifacts(sessionDir)'),
)
const helperStart = workerHost.indexOf('async function ensureWorkerWritableTranscriptDir(')
const helperBody = workerHost.slice(helperStart, workerHost.indexOf('\n}\n', helperStart))
const afterRelocate = helperBody.slice(helperBody.indexOf('const relocated = ensureTranscriptDir(sessionDir)'))
check(
  'after relocating, the relocated dir is returned — never the classic one',
  helperBody.includes('const relocated = ensureTranscriptDir(sessionDir)') &&
    afterRelocate.includes('return relocated') &&
    !afterRelocate.includes('return classic'),
)
check(
  'the relocation is diagnosable',
  workerHost.includes("phase: 'sandbox.artifacts.relocated'") &&
    workerHost.includes("reason: 'low-il-label-denied'"),
)
check(
  'an already-recorded session skips the probe (no icacls per reuse)',
  workerHost.includes('if (readSessionArtifactRoot(sessionDir)) return classic'),
)
check(
  'the relocated root is added to the worker jail roots',
  workerHost.includes('const relocatedRoot = readSessionArtifactRoot(sessionStoreDir)') &&
    workerHost.includes('...(relocatedRoot ? [relocatedRoot] : [])'),
)

const baseDirUses = sessionLayout.split('artifactBaseDir(sessionDir)').length - 1
check(
  'every session-artifact resolver consults the marker',
  baseDirUses >= 5 &&
    ['resolveTranscriptDir', 'ensureTranscriptDir', 'resolveSubagentStateFile', 'ensureSubagentsDir', 'migrateSessionLayoutIfNeeded'].every(
      (fn) => new RegExp(`export function ${fn}\\(sessionDir: string\\)[\\s\\S]{0,200}?artifactBaseDir\\(sessionDir\\)`).test(sessionLayout),
    ),
)
check(
  'a marker outside the configured base is refused',
  sessionLayout.includes('!isInsideBase(artifactBase, recorded)) return undefined'),
)
check(
  'a marker whose root is gone falls back instead of stranding the session',
  sessionLayout.includes('return isDir(recorded) ? recorded : undefined'),
)

// The base must not live inside the data root: that is exactly the ownership
// problem it exists to dodge (measured on the QA box — an isolated
// FATIAO_DATA_ROOT profile pins userData to the data root, so a base derived
// from userData landed on the unlabelable root again).
const mainIndex = readFileSync(join(here, '../../index.ts'), 'utf8')
check(
  'the boot picks the relocation base outside the data root',
  mainIndex.includes('pickSessionArtifactBase(dataRoot, [') &&
    mainIndex.includes("'session-artifacts'") &&
    !mainIndex.includes("join(app.getPath('userData'), 'session-artifacts')"),
)

// Deleting a session must drop the relocated copy even when the session folder
// itself survives the pass (measured on the QA box: the folder was left behind,
// the retry found no marker any more, and the copy stayed as an orphan).
const storeSrc = readFileSync(join(here, '../../session/store.ts'), 'utf8')
check(
  'relocated artifacts are deleted before (and regardless of) the folder removal',
  storeSrc.indexOf('removeRelocatedArtifacts(absPath)') > -1 &&
    storeSrc.indexOf('removeRelocatedArtifacts(absPath)') < storeSrc.indexOf('rmSync(absPath, opts)'),
)

console.log(`\nsandboxArtifactsWiring.selfcheck: ${failed === 0 ? 'OK' : `${failed} FAILED`}`)
process.exit(failed === 0 ? 0 : 1)
