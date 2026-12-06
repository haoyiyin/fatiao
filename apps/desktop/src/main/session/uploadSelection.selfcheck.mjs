// Issue #287 — selection phase must NOT import artifacts. Only send-time ingestion imports.
// Run: node --import tsx apps/desktop/src/main/session/uploadSelection.selfcheck.mjs
// Goal: verify session:uploadFiles stages bytes without artifactId, and ingestExistingSessionFiles imports at send-time.

import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { writeFileSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'fatiao-issue287-'))
let passed = 0
let failed = 0

try {
  process.env.FATIAO_DATA_ROOT = TEST_DIR
  const { setSessionsDataRoot } = await import('./store.ts')
  setSessionsDataRoot(TEST_DIR)
  // Test A: Behavioral — ingestSessionFiles on draft stages without artifactId
  const { ingestSessionFiles, ingestExistingSessionFiles } = await import('./ingest.ts')
  const { ensureSessionDir } = await import('./store.ts')
  const { dropStagedUpload } = await import('./store.ts')
  const draftSid = `draft-${Date.now()}`
  const draftRes = await ingestSessionFiles(draftSid, [{ name: 'test.txt', bytes: new Uint8Array([1, 2, 3]) }])
  assert(draftRes.ok === true, 'draft ingest must succeed')
  const draftValue = draftRes.value?.[0]
  assert(!draftValue?.artifactId, 'draft staging must NOT create artifactId')
  console.log('PASS A: ingestSessionFiles on draft stages without artifactId')
  passed++

  // Test B: Behavioral — dropStagedUpload removes staged file cleanly
  const dropped = await dropStagedUpload(draftSid, 'uploads/test.txt')
  assert(dropped?.removed === true, 'dropStagedUpload must remove staged file')
  console.log('PASS B: dropStagedUpload removes staged file cleanly')
  passed++


  const existSid = `exist-${Date.now()}`
  ensureSessionDir(existSid)
  // Stage a file first
  const stageRes = await ingestSessionFiles(existSid, [{ name: 'broken.pptx', bytes: new Uint8Array(Buffer.from('not a zip')) }])
  assert(stageRes.ok === true && !stageRes.value?.[0]?.artifactId, 'staging must not create artifactId')
  // Now send-time ingest
  const warnings = []
  const sendRes = await ingestExistingSessionFiles(existSid, [{ name: 'broken.pptx', relPath: 'uploads/broken.pptx' }], (w) => warnings.push(...w))
  assert(sendRes.rows.length > 0, 'send-time must return rows')
  assert(warnings.length > 0, 'warnings must be non-empty')
  assert(warnings.some((w) => w.includes('E_WORKSPACE_PPTX_IMPORT')), 'warning must name E_WORKSPACE_PPTX_IMPORT')
  assert(warnings.every((w) => !w.includes('/home/') && !w.includes('/tmp/')), 'warnings must not leak paths')
  console.log('PASS C: send-time moves staged files and surfaces prefixed warnings')
  passed++

  // Test D: Source checks for SessionContext.tsx, sessionIpc.ts, agentIpc.ts, useAgentBridge.ts
  const sessionContextPath = join(process.cwd(), 'apps/desktop/src/renderer/src/state/SessionContext.tsx')
  const sessionContextContent = readFileSync(sessionContextPath, 'utf8')
  assert(sessionContextContent.includes('pendingArtifactBinds'), 'SessionContext must track pending artifact binds')
  console.log('PASS D: SessionContext tracks pending artifact binds')
  passed++

  const sessionIpcPath = join(process.cwd(), 'apps/desktop/src/main/sessionIpc.ts')
  const sessionIpcContent = readFileSync(sessionIpcPath, 'utf8')
  // sessionIpc is the selection-phase handler; it MUST NOT import artifacts on file selection
  assert(!sessionIpcContent.includes('importSessionCwdFile'), 'sessionIpc must NOT import artifacts on selection')
  console.log('PASS D: sessionIpc does not import artifacts on selection')
  passed++

  const agentIpcPath = join(process.cwd(), 'apps/desktop/src/main/agentIpc.ts')
  const agentIpcContent = readFileSync(agentIpcPath, 'utf8')
  // agentIpc calls ingestExistingSessionFiles at send-time
  assert(agentIpcContent.includes('ingestExistingSessionFiles'), 'agentIpc must call ingestExistingSessionFiles at send-time')
  console.log('PASS D: agentIpc calls ingestExistingSessionFiles at send-time')
  passed++

  const useAgentBridgePath = join(process.cwd(), 'apps/desktop/src/renderer/src/hooks/useAgentBridge.ts')
  const useAgentBridgeContent = readFileSync(useAgentBridgePath, 'utf8')
  assert(useAgentBridgeContent.includes('onUploadWarnings'), 'useAgentBridge must support onUploadWarnings callback')
  console.log('PASS D: useAgentBridge supports onUploadWarnings callback')
  passed++

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
} catch (err) {
  console.error('SELFCHECK ERROR:', err.message)
  failed++
  console.log(`${passed} passed, ${failed} failed`)
  process.exit(1)
} finally {
  // Cleanup
  try { rmSync(TEST_DIR, { recursive: true, force: true }) } catch {}
}
