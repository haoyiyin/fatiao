#!/usr/bin/env node
// Static assertions for slice W1a — nav occupant contract in the shipped
// fatiao-knowledge client half. The client reimplements the host factory pack
// with a hand-rolled inline SVG book icon (antd icons are NOT exported into
// the injected closure), and the collapsed state renders the icon only.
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

// 1) The real client half ships a hand-rolled inline SVG with a viewBox.
check('client.js has inline svg with viewBox', client.includes('viewBox'))

// 2) Collapsed state is icon-only — the collapsed branch renders an antd.Button
// carrying the inline icon and NO text label span (label only when expanded).
const collapsedStart = client.indexOf('if (collapsed)')
const collapsedEnd = client.indexOf("className: 'ft-nav-item'")
const collapsedBranch = client.slice(collapsedStart, collapsedEnd)
check(
  'client.js collapse renders icon-only (icon, no label span)',
  collapsedBranch.includes('icon: bookIcon') &&
    !collapsedBranch.includes("React.createElement('span', null, fullLabel)"),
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
