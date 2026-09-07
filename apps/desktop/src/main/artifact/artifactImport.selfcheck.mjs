/**
 * Run: node apps/desktop/src/main/artifact/artifactImport.selfcheck.mjs
 * Node only. Temp dataRoot + session index. No electron.
 */
import { createRequire } from 'module'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createJiti } from 'jiti'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { setSessionsDataRoot } = await jiti.import('../session/store.ts')
const { registerArtifactImportTools } = await jiti.import('../tools/artifactImportTools.ts')
const { invokeTool } = await jiti.import('../tools/registry.ts')
const { withAgentSessionId } = await jiti.import('../agent/runContext.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-artifact-import-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

registerArtifactImportTools()

const sessionId = 'sess_artifact_import_1'
const cwd = join(root, 'sessions', '20260824', '120000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(
  join(root, 'sessions', 'index.json'),
  JSON.stringify({
    version: 1,
    items: [
      {
        sessionId,
        relativeDir: '20260824/120000',
        createdDate: '20260824',
        folderName: '120000',
        createdAt: Date.now(),
      },
    ],
  }),
)

try {
  // prepare files
  writeFileSync(join(cwd, 'note.md'), '# hello\n')
  writeFileSync(join(cwd, '.secret'), 'hidden')
  // file outside cwd: sibling dir under sessions/20260824
  const outsidePath = join(cwd, '..', 'outside.bin')
  writeFileSync(outsidePath, 'outside-bytes')
  // absolute outside file at dataRoot level
  const absOutside = join(root, 'outside-abs.bin')
  writeFileSync(absOutside, 'abs-outside')

  // 1. Happy
  const happy = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: 'note.md' }),
  )
  assert(happy && happy.ok === true, `happy ok true (got ${JSON.stringify(happy)})`)
  assert(
    happy.value && typeof happy.value.id === 'string' && happy.value.id.length > 0,
    `happy value.id string (got ${JSON.stringify(happy.value)})`,
  )

  // 2. Missing
  const missing = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: 'no-such.bin' }),
  )
  assert(missing && missing.ok === false, `missing ok:false (got ${JSON.stringify(missing)})`)

  // 3. Jail relative escape
  const jail = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: '../outside.bin' }),
  )
  assert(jail && jail.ok === false, `jail ../outside ok:false (got ${JSON.stringify(jail)})`)

  // 4. Absolute outside cwd
  const absJail = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: absOutside }),
  )
  assert(absJail && absJail.ok === false, `absolute outside ok:false (got ${JSON.stringify(absJail)})`)

  // 5. Dotfile in cwd
  const dot = await withAgentSessionId(sessionId, () =>
    invokeTool('artifact.import', { path: '.secret' }),
  )
  assert(dot && dot.ok === false, `dotfile ok:false (got ${JSON.stringify(dot)})`)

  // 6. No ALS session (call without withAgentSessionId)
  const noAls = await invokeTool('artifact.import', { path: 'note.md' })
  assert(noAls && noAls.ok === false, `no ALS ok:false (got ${JSON.stringify(noAls)})`)

  console.log('artifactImport.selfcheck: all passed')
} finally {
  rmSync(root, { recursive: true, force: true })
}

void require
