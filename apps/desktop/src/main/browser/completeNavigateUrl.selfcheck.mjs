/**
 * Run: node apps/desktop/src/main/browser/completeNavigateUrl.selfcheck.mjs
 * (imports sibling .ts via Node typeless ESM)
 */
import { completeNavigateUrl } from './completeNavigateUrl.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const okCases = [
  ['google.com', 'https://www.google.com'],
  ['google.com/search', 'https://www.google.com/search'],
  ['www.google.com', 'https://www.google.com'],
  ['https://google.com', 'https://google.com'],
  ['http://google.com', 'http://google.com'],
  ['mail.google.com', 'https://mail.google.com'],
  ['google.co.uk', 'https://google.co.uk'],
  ['localhost', 'https://localhost'],
  ['localhost:3000', 'https://localhost:3000'],
  ['localhost:3000/foo', 'https://localhost:3000/foo'],
  ['C:\\foo.html', 'C:\\foo.html'],
  ['C:/foo.html', 'C:/foo.html'],
  ['file:///C:/foo.html', 'file:///C:/foo.html'],
]

for (const [input, expected] of okCases) {
  const r = completeNavigateUrl(input)
  assert(r.ok && r.url === expected, `${JSON.stringify(input)} → ${JSON.stringify(r.url)} (expected ${JSON.stringify(expected)})`)
}

const badCases = ['hello world', 'notasite']
for (const input of badCases) {
  const r = completeNavigateUrl(input)
  assert(!r.ok && r.message === 'Only http://, https://, file:// or absolute paths are allowed', `${JSON.stringify(input)} errors`)
}

const empty = completeNavigateUrl('')
assert(!empty.ok && empty.message === 'Empty URL', 'empty message')
const blank = completeNavigateUrl('   ')
assert(!blank.ok && blank.message === 'Empty URL', 'blank message')

console.log('\ncompleteNavigateUrl.selfcheck: all passed')
