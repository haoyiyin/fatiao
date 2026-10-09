#!/usr/bin/env node
/**
 * toast selfcheck — run:
 *   node apps/desktop/src/renderer/src/chat/toast.selfcheck.mjs
 *
 * Pure asserts on uploadErrorText() code lookup + both composers' call sites
 * + the App.css hover-bound rule (R5). Imports the REAL toast.ts + i18n.ts via
 * Node typeless ESM (same pattern as composerModelOptions.selfcheck.mjs).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { uploadErrorText, UPLOAD_TOAST_DURATION_S } from './toast.ts'
import { t } from '../i18n/i18n.ts'

const here = dirname(fileURLToPath(import.meta.url))
const composerSrc = readFileSync(join(here, 'ChatComposer.tsx'), 'utf8')
const newTaskSrc = readFileSync(join(here, 'NewTaskPage.tsx'), 'utf8')
const appCss = readFileSync(join(here, '..', 'App.css'), 'utf8')
const toastSrc = readFileSync(join(here, 'toast.ts'), 'utf8')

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

// ---- pure: code-based lookup both locales ----
const zhOver = uploadErrorText('zh', { fatiaoCode: 'E_UPLOAD_OVERSIZE', vars: { name: 'big.bin', limit: '50MB' } })
check('zh oversize resolves (not the key)', zhOver !== 'chat.err.E_UPLOAD_OVERSIZE' && zhOver.length > 0)
check('zh oversize carries name+limit', zhOver.includes('big.bin') && zhOver.includes('50MB'))

const enOver = uploadErrorText('en', { fatiaoCode: 'E_UPLOAD_OVERSIZE', vars: { name: 'big.bin', limit: '50MB' } })
check('en oversize resolves (not the key)', enOver !== 'chat.err.E_UPLOAD_OVERSIZE' && enOver.length > 0)
check('en oversize carries name+limit', enOver.includes('big.bin') && enOver.includes('50MB'))
check('zh/en oversize differ (localized)', zhOver !== enOver)

const enRes = uploadErrorText('en', { fatiaoCode: 'E_UPLOAD_RESERVED_NAME', vars: { name: 'CON.txt' } })
check('en reserved resolves with name', enRes !== 'chat.err.E_UPLOAD_RESERVED_NAME' && enRes.includes('CON.txt'))

const enGen = uploadErrorText('en', { fatiaoCode: 'E_UPLOAD_FAILED', vars: { reason: 'boom' } })
check('en generic resolves with reason', enGen !== 'chat.err.E_UPLOAD_FAILED' && enGen.includes('boom'))

// ---- pure: fallback paths ----
const raw = '原始中文错误'
check('unknown code falls back to raw message', uploadErrorText('en', { fatiaoCode: 'E_WHATEVER', message: raw }) === raw)
check('missing code falls back to raw message', uploadErrorText('en', { message: raw }) === raw)
check('empty envelope falls back to chat.failed', uploadErrorText('en', {}) === t('en', 'chat.failed'))

// ---- pure: duration bound sane ----
check('toast duration is a small positive number', typeof UPLOAD_TOAST_DURATION_S === 'number' && UPLOAD_TOAST_DURATION_S > 0 && UPLOAD_TOAST_DURATION_S <= 10)

// ---- source guards: both composers use the helper + bounded duration ----
for (const [label, src] of [['ChatComposer', composerSrc], ['NewTaskPage', newTaskSrc]]) {
  check(`${label} imports uploadErrorText from ./toast`, /from '\.\/toast'/.test(src) && src.includes('uploadErrorText'))
  check(`${label} passes fatiaoCode through`, src.includes('fatiaoCode'))
  check(`${label} error toast carries explicit duration`, /msg\.error\(uploadErrorText\(locale,\s*r\),\s*UPLOAD_TOAST_DURATION_S/.test(src))
}
// Negative control: the guard above is non-vacuous (a bare msg.error without duration must NOT match).
check(
  'duration guard is non-vacuous',
  !/msg\.error\(uploadErrorText\(locale,\s*r\),\s*UPLOAD_TOAST_DURATION_S/.test("msg.error('x')"),
)

// ---- source guard: toast.ts falls back to chat.failed, never blank ----
check('toast.ts keeps chat.failed fallback', toastSrc.includes("'chat.failed'"))

// ---- R5: hover target bound to the visible pill ----
// antd renders error toasts as .ant-message > span > .ant-message-notice-content;
// rc-notification pauses on hover of the Notice div. The wide notice wrapper must
// not be a hover target — only the pill content pauses the timer.
// Full-token match: `.ant-message` must be followed by `,` or `{` in the actual
// selector list of a rule that sets pointer-events — a prefixed name like
// `.ant-message-mutated` must NOT satisfy it (mutation-proved).
const cssRules = [...appCss.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1], body: m[2] }))
check(
  'App.css disables pointer events on the message top wrapper',
  cssRules.some(
    (r) =>
      /pointer-events\s*:\s*none/.test(r.body) &&
      /\.ant-message\s*(,|\{)/.test(r.sel + '{') &&
      /\.ant-message-notice\s*(,|\{)/.test(r.sel + '{'),
  ),
)
check(
  'App.css re-enables pointer events on the notice content pill',
  cssRules.some(
    (r) =>
      /pointer-events\s*:\s*auto/.test(r.body) &&
      /\.ant-message-notice-content\s*(,|\{)/.test(r.sel + '{'),
  ),
)

console.log(`\n${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'PASSED' : 'FAILED')
if (failed) process.exit(1)
