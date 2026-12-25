// Selfcheck for the host-side text/code card preview (lane L1).
// Drives the REAL readTextPreview on temp files + source guards on the artifact:get
// wiring, with negative controls that must turn red by name.
// Run: node apps/desktop/src/main/artifact/textPreview.selfcheck.mjs
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import('./textPreview.ts')
const { readTextPreview, TEXT_PREVIEW_MAX_BYTES, TEXT_PREVIEW_EXTS } = mod
const ipcSrc = readFileSync(join(here, 'ipc.ts'), 'utf8')
const moduleSrc = readFileSync(join(here, 'textPreview.ts'), 'utf8')

let n = 0
const assert = (cond, msg) => {
  n++
  if (!cond) {
    console.error(`FAIL: ${msg}`)
    process.exit(1)
  }
}

/** Source guards, runnable on a mutated string so the negative controls can prove them. */
function checkModule(s) {
  const fails = []
  if (!/export function readTextPreview/.test(s)) fails.push('missing export function readTextPreview')
  if (!/export const TEXT_PREVIEW_EXTS/.test(s)) fails.push('missing TEXT_PREVIEW_EXTS')
  if (!/export const TEXT_PREVIEW_MAX_BYTES/.test(s)) fails.push('missing TEXT_PREVIEW_MAX_BYTES')
  if (!/TEXT_PREVIEW_EXTS\.has\(bare\)/.test(s)) fails.push('readTextPreview no longer checks the extension whitelist')
  if (!/head\.includes\(0\)/.test(s)) fails.push('readTextPreview no longer sniffs for a NUL byte')
  if (!/readSync\(fd, buf, 0, TEXT_PREVIEW_MAX_BYTES, 0\)/.test(s)) fails.push('readTextPreview no longer caps the read at TEXT_PREVIEW_MAX_BYTES')
  return fails
}

function checkWiring(s) {
  const fails = []
  if (!/import \{ readTextPreview \} from '\.\/textPreview'/.test(s)) fails.push('ipc.ts does not import readTextPreview')
  if (!/doc\.format === 'file' && doc\.content\.format === 'file'/.test(s)) {
    fails.push('artifact:get no longer gates on a file artifact')
  }
  const derivesExt = /extname\(doc\.content\.path\)\.toLowerCase\(\)/.test(s)
  const callsWithExt =
    /readTextPreview\(abs, fileExt\)/.test(s) ||
    /readTextPreview\(abs, extname\(doc\.content\.path\)\.toLowerCase\(\)\)/.test(s)
  if (!derivesExt) {
    fails.push('artifact:get does not derive the file extension via extname(doc.content.path).toLowerCase()')
  }
  if (!callsWithExt) {
    fails.push('artifact:get does not call readTextPreview with the file extension')
  }
  if (!/content: \{ \.\.\.doc\.content, previewText \}/.test(s)) {
    fails.push('artifact:get does not attach previewText to the returned content')
  }
  return fails
}

// ---- 0. source guards on the real files ----
const modFails = checkModule(moduleSrc)
assert(modFails.length === 0, `textPreview.ts source guards: ${modFails.join('; ')}`)
const wireFails = checkWiring(ipcSrc)
assert(wireFails.length === 0, `ipc.ts wiring guards: ${wireFails.join('; ')}`)

// ---- 1. behavioral: real temp files ----
const dir = mkdtempSync(join(tmpdir(), 'fatiao-textPreview-'))
try {
  const txt = join(dir, 'notes.txt')
  writeFileSync(txt, 'HELLO-TEXT\nsecond line\n')
  const txtPreview = readTextPreview(txt, '.txt')
  assert(txtPreview !== null && txtPreview.includes('HELLO-TEXT'), `whitelisted .txt must yield a preview (got ${JSON.stringify(txtPreview)})`)

  const py = join(dir, 'script.py')
  writeFileSync(py, 'print("hi")\n')
  assert(readTextPreview(py, '.py') !== null, 'whitelisted .py must yield a preview')
  assert(readTextPreview(py, 'py') === readTextPreview(py, '.py'), 'ext argument must be accepted with or without the leading dot')

  const bin = join(dir, 'blob.bin')
  writeFileSync(bin, 'plain ascii')
  assert(readTextPreview(bin, '.bin') === null, 'non-whitelisted extension must be refused')

  const noext = join(dir, 'Dockerfile')
  writeFileSync(noext, 'FROM scratch')
  assert(readTextPreview(noext, '') === null, 'extensionless file must be refused')

  const nul = join(dir, 'nul.txt')
  writeFileSync(nul, Buffer.from([0x61, 0x00, 0x62]))
  assert(readTextPreview(nul, '.txt') === null, 'a NUL byte must mark the file binary')

  const empty = join(dir, 'empty.txt')
  writeFileSync(empty, '')
  assert(readTextPreview(empty, '.txt') === null, 'empty file must be refused')

  const blank = join(dir, 'blank.txt')
  writeFileSync(blank, '   \n\t\n')
  assert(readTextPreview(blank, '.txt') === null, 'whitespace-only file must be refused')

  const big = join(dir, 'big.log')
  writeFileSync(big, 'a'.repeat(TEXT_PREVIEW_MAX_BYTES) + 'TAIL-BEYOND-CAP')
  const bigPreview = readTextPreview(big, '.log')
  assert(bigPreview !== null && bigPreview.length <= TEXT_PREVIEW_MAX_BYTES, `big file preview must be capped (got ${bigPreview?.length})`)
  assert(!bigPreview.includes('TAIL-BEYOND-CAP'), 'preview must not read past TEXT_PREVIEW_MAX_BYTES')

  assert(readTextPreview(join(dir, 'missing.txt'), '.txt') === null, 'missing file must be refused')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ---- 2. the whitelist is data (a swapped ext changes the answer) ----
assert(TEXT_PREVIEW_EXTS.has('md') && TEXT_PREVIEW_EXTS.has('ts') && TEXT_PREVIEW_EXTS.has('txt'), 'whitelist lost common text/code extensions')
assert(!TEXT_PREVIEW_EXTS.has('exe') && !TEXT_PREVIEW_EXTS.has('png'), 'whitelist must not include obvious binary extensions')

// ---- negative control #1: dropping the NUL sniff must fail by name ----
const noNul = moduleSrc.replace('if (head.includes(0)) return null', '')
assert(noNul !== moduleSrc, 'NC#1 actually mutated the source')
const nc1 = checkModule(noNul)
assert(nc1.some((f) => f.includes('NUL')), `NC#1: dropped NUL sniff must fail by name (got: ${nc1.join('; ')})`)

// ---- negative control #2: dropping the read cap must fail by name ----
const noCap = moduleSrc.replace('readSync(fd, buf, 0, TEXT_PREVIEW_MAX_BYTES, 0)', 'readSync(fd, buf, 0, buf.length, 0)')
assert(noCap !== moduleSrc, 'NC#2 actually mutated the source')
const nc2 = checkModule(noCap)
assert(nc2.some((f) => f.includes('caps the read')), `NC#2: dropped read cap must fail by name (got: ${nc2.join('; ')})`)

// ---- negative control #3: dropping the previewText attach must fail by name ----
const noAttach = ipcSrc.replace('content: { ...doc.content, previewText }', 'content: { ...doc.content }')
assert(noAttach !== ipcSrc, 'NC#3 actually mutated the source')
const nc3 = checkWiring(noAttach)
assert(nc3.some((f) => f.includes('attach previewText')), `NC#3: dropped previewText attach must fail by name (got: ${nc3.join('; ')})`)

// ---- negative control #4: dropping the extension argument must fail by name ----
const noExtArg = ipcSrc.replace('readTextPreview(abs, fileExt)', 'readTextPreview(abs)')
assert(noExtArg !== ipcSrc, 'NC#4 actually mutated the source')
const nc4 = checkWiring(noExtArg)
assert(nc4.some((f) => f.includes('call readTextPreview with the file extension')), `NC#4: dropped extension argument must fail by name (got: ${nc4.join('; ')})`)

// ---- negative control #5: dropping the extension derivation must fail by name ----
const noExtDerive = ipcSrc.replace('const fileExt = extname(doc.content.path).toLowerCase()', "const fileExt = ''")
assert(noExtDerive !== ipcSrc, 'NC#5 actually mutated the source')
const nc5 = checkWiring(noExtDerive)
assert(nc5.some((f) => f.includes('derive the file extension')), `NC#5: dropped extension derivation must fail by name (got: ${nc5.join('; ')})`)

console.log(`PASSED ${n} assertions`)
console.log(`NC#1 no-NUL-sniff -> ${nc1.filter((f) => f.includes('NUL')).join('; ')}`)
console.log(`NC#2 no-read-cap -> ${nc2.filter((f) => f.includes('caps the read')).join('; ')}`)
console.log(`NC#3 no-previewText -> ${nc3.filter((f) => f.includes('attach previewText')).join('; ')}`)
console.log(`NC#4 no-ext-arg -> ${nc4.filter((f) => f.includes('call readTextPreview with the file extension')).join('; ')}`)
console.log(`NC#5 no-ext-derive -> ${nc5.filter((f) => f.includes('derive the file extension')).join('; ')}`)
console.log(`maxBytes=${TEXT_PREVIEW_MAX_BYTES} whitelist=${TEXT_PREVIEW_EXTS.size} exts`)
