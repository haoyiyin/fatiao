/**
 * Run: node apps/desktop/src/main/artifact/importSessionCwdFile.selfcheck.mjs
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
const { importSessionCwdFile } = await jiti.import('./tools.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-autocard-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sessionId = 'sess_autocard_1'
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

function write(name, body) {
  const abs = join(cwd, name)
  writeFileSync(abs, body)
  return abs
}

async function card(name) {
  return importSessionCwdFile({
    absPath: join(cwd, name),
    sessionCwd: cwd,
    sessionId,
  })
}

try {
  write('note.md', '# hi\n')
  write('blob.zip', 'PK\x03\x04tiny')
  write('blob.bin', 'bin-bytes')
  write('LICENSE', 'MIT')
  write('.hidden.txt', 'secret')
  write('~$foo.xlsx', 'x')
  write('empty.bin', '')
  mkdirSync(join(cwd, 'subdir'))
  write('notes.txt', 'hello txt')
  write('data.json', '{"a":1}')
  write('app.js', 'console.log(1)\n')
  write('bad.json', '{')
  write('table.csv', 'Name,Age\nAda,3\n')
  write('wide.csv', Array.from({ length: 65 }, (_, i) => `c${i}`).join(',') + '\n1\n')
  write('tall.csv', 'h\n' + Array.from({ length: 2001 }, () => 'x').join('\n') + '\n')

  const md = await card('note.md')
  assert(md && md.format === 'document', `md → document (got ${md && md.format})`)
  assert(md && md.title === 'note.md', `md title keeps ext (got ${md && md.title})`)

  const zip = await card('blob.zip')
  assert(zip && zip.format === 'file', `zip → file (got ${zip && zip.format})`)

  const bin = await card('blob.bin')
  assert(bin && bin.format === 'file', `bin → file (got ${bin && bin.format})`)

  const noext = await card('LICENSE')
  assert(noext && noext.format === 'file', `LICENSE → file (got ${noext && noext.format})`)
  assert(noext && noext.title === 'LICENSE', `LICENSE keeps bare name (got ${noext && noext.title})`)

  assert((await card('.hidden.txt')) == null, 'dotfile → null')
  assert((await card('~$foo.xlsx')) == null, '~$ lock → null')
  assert((await card('empty.bin')) == null, 'empty → null')
  assert((await card('subdir')) == null, 'dir → null')

  const txt = await card('notes.txt')
  assert(txt && txt.format === 'document', `txt → document (got ${txt && txt.format})`)
  assert(txt && txt.title === 'notes.txt', `txt title keeps ext (got ${txt && txt.title})`)
  const json = await card('data.json')
  assert(json && json.format === 'document', `json → document (got ${json && json.format})`)
  assert(json && json.title === 'data.json', `json title keeps ext (got ${json && json.title})`)
  const badJson = await card('bad.json')
  assert(badJson && badJson.format === 'document', `invalid json → document (got ${badJson && badJson.format})`)
  const js = await card('app.js')
  assert(js && js.format === 'document', `js → document (got ${js && js.format})`)
  assert(js && js.title === 'app.js', `js title keeps ext (got ${js && js.title})`)
  const csv = await card('table.csv')
  assert(csv && csv.format === 'spreadsheet', `csv → spreadsheet (got ${csv && csv.format})`)
  const wide = await card('wide.csv')
  assert(wide && wide.format === 'file', `65-col csv → file (got ${wide && wide.format})`)
  const tall = await card('tall.csv')
  assert(tall && tall.format === 'file', `2001-row csv → file (got ${tall && tall.format})`)

  console.log('importSessionCwdFile.selfcheck: all passed')
} finally {
  rmSync(root, { recursive: true, force: true })
}

void require
