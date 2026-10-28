#!/usr/bin/env node
// proactive/copy.selfcheck.mjs — the pack's USER-FACING copy must never use the
// internal term 「主 chat」. The user's chosen replacement is 「主会话」 (zh) and
// "main conversation" (en); 「主 chat」 is developer shorthand (§0 rule 10 of
// docs/analysis/qa-1028-followups-plan.md).
//
// run (repo root): node apps/desktop/resources/plugins/proactive/copy.selfcheck.mjs
//
// Why this gate exists: the phrase leaked into every shipped description once
// (#188), and code comments legitimately keep it — so a grep cannot tell the two
// apart. This file draws the line at the surfaces a user actually reads:
//   · plugin.json  name / nameEn / description / descriptionEn
//   · PLUGIN.md    front-matter `description:` (the workshop listing one-liner)
//   · options.json / locales.json  every label* / description* value (when present)
//   · renderer i18n dictionary VALUES (comments excluded — comments may say 主 chat)
// It also asserts the sentence still NAMES its target (主会话 / conversation), so
// deleting the phrase wholesale is red instead of silently passing.
//
// Plain node (no tsx/electron). Read-only: no temp dirs, no writes.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_JSON = join(HERE, 'plugin.json')
const PLUGIN_MD = join(HERE, 'PLUGIN.md')
const OPTIONS = join(HERE, 'options.json')
const LOCALES = join(HERE, 'locales.json')
// proactive → plugins → resources → desktop
const I18N = join(HERE, '..', '..', '..', 'src', 'renderer', 'src', 'i18n', 'i18n.ts')

const ZH_BANNED = /主\s*chat/i
const EN_BANNED = /main\s+chat/i // word space required: the i18n KEY `nav.mainChat` is an identifier, not copy
const ZH_REPLACEMENT = '主会话'
const EN_REPLACEMENT = /conversation/i

let passed = 0
let failed = 0
const fails = []

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    failed++
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

function assertClean(where, text) {
  assert.ok(!ZH_BANNED.test(text), `${where} still says 主 chat (internal term; user copy is 主会话): ${text}`)
  assert.ok(!EN_BANNED.test(text), `${where} still says "main chat" (user copy is "main conversation"): ${text}`)
}

// ── ① plugin.json user-facing fields ──────────────────────────────────────────
const manifest = readJson(PLUGIN_JSON)
const manifestFields = ['name', 'nameEn', 'description', 'descriptionEn']

for (const key of manifestFields) {
  const value = manifest[key]
  if (typeof value !== 'string') continue
  check(`① plugin.json ${key} has no internal term`, () => assertClean(`plugin.json ${key}`, value))
}

check('② plugin.json description names 主会话 (zh replacement present)', () => {
  assert.ok(
    manifest.description.includes(ZH_REPLACEMENT),
    `plugin.json description must name the target as 「主会话」: ${manifest.description}`
  )
})

check('③ plugin.json descriptionEn names a conversation (noun form)', () => {
  assert.match(
    manifest.descriptionEn,
    EN_REPLACEMENT,
    `plugin.json descriptionEn must say "main conversation": ${manifest.descriptionEn}`
  )
})

// ── ④ PLUGIN.md front-matter description (workshop one-liner) ─────────────────
const mdRaw = readFileSync(PLUGIN_MD, 'utf-8')
const fm = mdRaw.match(/^---\n([\s\S]*?)\n---/)
check('④ PLUGIN.md has front-matter', () => assert.ok(fm, 'PLUGIN.md front-matter block missing'))

const fmDescription = fm ? (fm[1].match(/^description:\s*(.*)$/m) || [])[1] || '' : ''

check('⑤ PLUGIN.md description has no internal term', () => {
  assert.ok(fmDescription.length > 0, 'PLUGIN.md front-matter description missing')
  assertClean('PLUGIN.md description', fmDescription)
})

check('⑥ PLUGIN.md description names 主会话 (zh replacement present)', () => {
  assert.ok(
    fmDescription.includes(ZH_REPLACEMENT),
    `PLUGIN.md description must name the target as 「主会话」: ${fmDescription}`
  )
})

check('⑦ PLUGIN.md description names a conversation (en replacement present)', () => {
  assert.match(fmDescription, EN_REPLACEMENT, `PLUGIN.md description must say "main conversation": ${fmDescription}`)
})

// ── ⑧ options.json / locales.json labels (whichever exist) ───────────────────
function labelValues(node, out = []) {
  if (typeof node === 'string') return out
  if (Array.isArray(node)) {
    for (const item of node) labelValues(item, out)
    return out
  }
  if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && /^(label|labelEn|description|descriptionEn|placeholder|hint)$/.test(key)) {
        out.push([key, value])
      } else {
        labelValues(value, out)
      }
    }
  }
  return out
}

for (const [path, name] of [
  [OPTIONS, 'options.json'],
  [LOCALES, 'locales.json']
]) {
  if (!existsSync(path)) continue
  const labels = labelValues(readJson(path))
  check(`⑧ ${name} labels have no internal term`, () => {
    assert.ok(labels.length > 0, `${name}: no label/description values found`)
    for (const [key, value] of labels) assertClean(`${name} ${key}`, value)
  })
}

// ── ⑨ renderer i18n dictionary VALUES (comments excluded) ────────────────────
check('⑨ i18n.ts user-visible values have no 主 chat (comments may keep it)', () => {
  const lines = readFileSync(I18N, 'utf-8').split('\n')
  const offenders = []
  lines.forEach((line, i) => {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return
    if (ZH_BANNED.test(line) || EN_BANNED.test(line)) offenders.push(`i18n.ts:${i + 1} ${line.trim()}`)
  })
  assert.deepEqual(offenders, [], `i18n values must use 主会话 / "main conversation":\n${offenders.join('\n')}`)
})

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed`)
  for (const f of fails) console.error(`  ✗ ${f}`)
  process.exit(1)
}
console.log(`${passed} passed, 0 failed`)
