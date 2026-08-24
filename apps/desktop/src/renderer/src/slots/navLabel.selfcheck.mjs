#!/usr/bin/env node
// Static assertions for slice W1a — nav text-only (no SVG icon, no overflow).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(
  here,
  '..',
  '..',
  '..',
  '..',
  'resources',
  'plugins',
  'fatiao-knowledge',
  'ui',
  'client.js',
)
const localesPath = join(
  here,
  '..',
  '..',
  '..',
  '..',
  'resources',
  'plugins',
  'fatiao-knowledge',
  'locales.json',
)

const client = readFileSync(clientPath, 'utf8')
const locales = JSON.parse(readFileSync(localesPath, 'utf8'))

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// 1) No hand-rolled SVG icon in the real client half.
check('client.js has no viewBox', !client.includes('viewBox'))

// 2) Collapse branch uses single-char logic (charAt / first char).
check(
  'client.js collapses to single char',
  /\.charAt\(0\)/.test(client),
)

// 3) nav.label localized in both zh and en.
check(
  'locales.json zh has nav.label',
  typeof locales?.zh?.['nav.label'] === 'string' && locales.zh['nav.label'].length > 0,
)
check(
  'locales.json en has nav.label',
  typeof locales?.en?.['nav.label'] === 'string' && locales.en['nav.label'].length > 0,
)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
