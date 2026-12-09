// Project folder IPC integration selfcheck
// Verifies session:renameProject and session:removeProject handlers against accepted store contract

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import assert from 'node:assert'

const ROOT = process.cwd()
const IPC_PATH = join(ROOT, 'apps/desktop/src/main/sessionIpc.ts')
const STORE_PATH = join(ROOT, 'apps/desktop/src/main/session/store.ts')

const ipcContent = readFileSync(IPC_PATH, 'utf8')
const storeContent = readFileSync(STORE_PATH, 'utf8')

let passed = 0
let failed = 0

function pass(msg) {
  console.log(`PASS: ${msg}`)
  passed++
}

function fail(msg) {
  console.log(`FAIL: ${msg}`)
  failed++
}

// 1. Handler names exist
if (ipcContent.includes("ipcMain.handle('session:renameProject'") && ipcContent.includes("ipcMain.handle('session:removeProject'")) {
  pass('Handler names: session:renameProject + session:removeProject present')
} else {
  fail('Missing handler names')
}

// 2. Trusted sender gate preserved
if (ipcContent.includes('isTrustedSender(e.senderFrame ?? e.sender, getMainWindowFn?.()?.webContents)')) {
  pass('Trusted sender gate present')
} else {
  fail('Trusted sender gate missing')
}

// 3. Zod schemas strict
if (ipcContent.includes('RenameProjectSchema.safeParse(params)') && ipcContent.includes('RemoveProjectSchema.safeParse(params)')) {
  pass('Zod schemas used for both handlers')
} else {
  fail('Zod schemas not used')
}

// 4. resolve import added
if (ipcContent.includes("import { basename, join, resolve } from 'node:path'")) {
  pass('resolve import added')
} else {
  fail('resolve import missing')
}

// 5. Unused imports removed
if (!ipcContent.includes('ensureDataRoot')) {
  pass('ensureDataRoot removed')
} else {
  fail('ensureDataRoot still imported')
}

// 6. runRegistry idle check before mutation
if (ipcContent.includes('runRegistry.isRunning(entry.sessionId)') && ipcContent.includes('runRegistry.queueLength(entry.sessionId) > 0')) {
  pass('runRegistry idle check present')
} else {
  fail('runRegistry idle check missing')
}

// 7. Direct store function calls
if (ipcContent.includes('renameProject(parsed.data.projectPath, parsed.data.name)') && ipcContent.includes('removeProject(parsed.data.projectPath)')) {
  pass('Direct store function calls')
} else {
  fail('Store function calls incorrect')
}

// 8. Path-free failure mapping
if (ipcContent.includes("failure('项目操作失败', 'E_PROJECT_RUNNING')") && ipcContent.includes("failure('项目操作失败', 'E_PROJECT_RENAME_FAILED')")) {
  pass('Path-free failure mapping')
} else {
  fail('Path-free failure mapping missing')
}

// 9. listIndexEntries() bound entry lookup
if (ipcContent.includes('for (const entry of listIndexEntries())')) {
  pass('listIndexEntries() bound entry lookup')
} else {
  fail('listIndexEntries() lookup missing')
}

// 10. normalize absolute path comparison
if (ipcContent.includes('projectPathKey(entry.projectPath) === projectPathKey(normalizedPath)')) {
  pass('Normalized path comparison')
} else {
  fail('Normalized path comparison missing')
}

// 11. Preload channels exact
const preloadPath = join(ROOT, 'apps/desktop/src/preload/index.ts')
const preloadContent = readFileSync(preloadPath, 'utf8')
if (preloadContent.includes("'session:renameProject'") && preloadContent.includes("'session:removeProject'")) {
  pass('Preload channels exact')
} else {
  fail('Preload channels mismatch')
}

// 13. No localStorage project registry in main handlers
const handlerStart = ipcContent.indexOf("ipcMain.handle('session:renameProject'")
const handlerEnd = ipcContent.indexOf("ipcMain.handle('session:removeProject'") + 1000
const handlerBlock = ipcContent.substring(handlerStart, handlerEnd)
if (!handlerBlock.includes('localStorage') && !handlerBlock.includes('projectRegistry')) {
  pass('No localStorage project registry in handlers')
} else {
  fail('localStorage project registry detected in handlers')
}

// Negative control: verify error code E_PROJECT_RUNNING is stable
if (storeContent.includes("E_PROJECT_RUNNING")) {
  pass('E_PROJECT_RUNNING stable in store')
} else {
  fail('E_PROJECT_RUNNING missing in store')
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
