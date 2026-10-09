#!/usr/bin/env node
/**
 * uploadErrorText selfcheck — run:
 *   node apps/desktop/src/main/session/uploadErrorText.selfcheck.mjs
 *
 * Pure asserts on the upload failure envelope (both directions):
 * zh fallback present, stable fatiaoCode, oversize carries name + limit.
 * uploadErrorText.ts is node-pure (no electron), so plain node runs it.
 */
import {
  uploadFailure,
  formatUploadLimit,
  resolveUploadLocale,
  uploadDialogFilter,
  UPLOAD_ERR_OVERSIZE,
  UPLOAD_ERR_RESERVED_NAME,
  UPLOAD_ERR_FAILED,
  UPLOAD_ERR_CODES,
} from './uploadErrorText.ts'

let failed = 0
let passed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ---- oversize: code + zh fallback with name + limit ----
const over = uploadFailure(UPLOAD_ERR_OVERSIZE, { name: 'big.bin', limit: formatUploadLimit(50 * 1024 * 1024) })
check('oversize fatiaoCode stable', over.fatiaoCode === 'E_UPLOAD_OVERSIZE')
check('oversize zh fallback present', typeof over.message === 'string' && over.message.length > 0)
check('oversize message carries file name', over.message.includes('big.bin'))
check('oversize message carries limit', over.message.includes('50MB'))
check('oversize vars carry name+limit', over.vars.name === 'big.bin' && over.vars.limit === '50MB')

// ---- reserved name ----
const res = uploadFailure(UPLOAD_ERR_RESERVED_NAME, { name: 'CON.txt' })
check('reserved fatiaoCode stable', res.fatiaoCode === 'E_UPLOAD_RESERVED_NAME')
check('reserved zh fallback present', typeof res.message === 'string' && res.message.length > 0)
check('reserved message carries file name', res.message.includes('CON.txt'))

// ---- generic failure wraps reason, keeps code ----
const gen = uploadFailure(UPLOAD_ERR_FAILED, { reason: 'ENOENT oops' })
check('generic fatiaoCode stable', gen.fatiaoCode === 'E_UPLOAD_FAILED')
check('generic message carries reason', gen.message.includes('ENOENT oops'))

// ---- code set is exactly the three renderer keys ----
check(
  'code set exact',
  UPLOAD_ERR_CODES.size === 3 &&
    UPLOAD_ERR_CODES.has(UPLOAD_ERR_OVERSIZE) &&
    UPLOAD_ERR_CODES.has(UPLOAD_ERR_RESERVED_NAME) &&
    UPLOAD_ERR_CODES.has(UPLOAD_ERR_FAILED),
)

// ---- locale resolve (tray.ts rule) ----
check('zh locale resolves zh', resolveUploadLocale('zh-CN') === 'zh')
check('en locale resolves en', resolveUploadLocale('en-US') === 'en')
check('undefined locale defaults zh', resolveUploadLocale(undefined) === 'zh')

// ---- picker filter names per locale ----
check('zh filter name', uploadDialogFilter('zh').name === '所有文件')
check('en filter name', uploadDialogFilter('en').name === 'All files')
check('filter covers all extensions', uploadDialogFilter('en').extensions.includes('*'))

// ---- limit formatting ----
check('50MiB formats 50MB', formatUploadLimit(50 * 1024 * 1024) === '50MB')

// ---- both-ways mapping guard: every code has a chat.err key shape ----
for (const code of UPLOAD_ERR_CODES) {
  check(`code ${code} maps to chat.err.${code} key shape`, `chat.err.${code}`.startsWith('chat.err.E_UPLOAD_'))
}

console.log(`\n${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'PASSED' : 'FAILED')
if (failed) process.exit(1)
