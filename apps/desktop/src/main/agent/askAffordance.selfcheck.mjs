#!/usr/bin/env node
/**
 * askAffordance selfcheck — issue #117.
 *
 *   node --import tsx apps/desktop/src/main/agent/askAffordance.selfcheck.mjs
 *
 * The native ask tool `ask_question` is host-owned and always available; the
 * lookup must return it regardless of dataRoot, installed packs, disabled
 * packs, or corrupt manifests — without importing electron.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { resolveAskToolName } = await import('./askAffordance.ts')
const { ASK_QUESTION_TOOL_NAME, ASK_QUESTION_LEGACY_NAMES } = await import('./hostAskTool.ts')

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

check('resolve returns canonical native ask tool', resolveAskToolName(undefined) === 'ask_question')
check('resolve matches ASK_QUESTION_TOOL_NAME', resolveAskToolName(undefined) === ASK_QUESTION_TOOL_NAME)
check('undefined dataRoot still resolves built-in', resolveAskToolName(undefined) === 'ask_question')
check('empty dataRoot still resolves built-in', resolveAskToolName('') === 'ask_question')
check('legacy names include plugin_ask_question', ASK_QUESTION_LEGACY_NAMES.includes('plugin_ask_question'))

const roots = []
try {
  // Enabled legacy ask pack does not change the native host answer.
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-askaff-'))
  roots.push(dr)
  const packDir = join(dr, 'agent', 'plugins', 'ask')
  mkdirSync(packDir, { recursive: true })
  writeFileSync(
    join(packDir, 'plugin.json'),
    JSON.stringify({ id: 'ask', name: 'ask', version: '1.0.0', api: 2, capabilities: { askUser: true } }),
  )
  writeFileSync(
    join(packDir, 'tools.json'),
    JSON.stringify({
      tools: [
        {
          name: 'question',
          kind: 'native',
          seat: 'agent',
          description: 'ask',
          parameters: { type: 'object', properties: {} },
        },
      ],
    }),
  )
  check('enabled legacy pack still resolves native ask_question', resolveAskToolName(dr) === 'ask_question')

  // Disabled ask pack still resolves.
  writeFileSync(join(dr, 'agent', 'plugins', 'disabled.json'), JSON.stringify(['ask']))
  check('disabled legacy pack still resolves native ask_question', resolveAskToolName(dr) === 'ask_question')

  // Corrupt manifests do not throw or affect the answer.
  writeFileSync(join(packDir, 'plugin.json'), '{ nope')
  check('corrupt manifest still resolves native ask_question', resolveAskToolName(dr) === 'ask_question')
  writeFileSync(join(packDir, 'plugin.json'), JSON.stringify({ id: 'ask', name: 'ask', version: '1.0.0', api: 2 }))
  writeFileSync(join(packDir, 'tools.json'), '{ nope')
  check('corrupt tools.json still resolves native ask_question', resolveAskToolName(dr) === 'ask_question')

  // Nonexistent dataRoot resolves too.
  check(
    'nonexistent dataRoot resolves native ask_question',
    resolveAskToolName(join(tmpdir(), `fatiao-askaff-missing-${process.pid}`)) === 'ask_question',
  )

  // Broken dataRoot (agent/plugins is a file) does not throw.
  const filesRoot = mkdtempSync(join(tmpdir(), 'fatiao-askaff-files-'))
  roots.push(filesRoot)
  mkdirSync(join(filesRoot, 'agent'), { recursive: true })
  writeFileSync(join(filesRoot, 'agent', 'plugins'), 'not a directory')
  let threw = false
  let got = ''
  try {
    got = resolveAskToolName(filesRoot)
  } catch {
    threw = true
  }
  check('broken dataRoot degrades without throwing', !threw && got === 'ask_question', JSON.stringify(got))

  const src = readFileSync(new URL('./askAffordance.ts', import.meta.url), 'utf8')
  check(
    'askAffordance imports nothing from electron (static or dynamic)',
    !/from\s+['"]electron['"]/.test(src) &&
      !/import\(\s*['"]electron['"]\s*\)/.test(src) &&
      !/require\(\s*['"]electron['"]\s*\)/.test(src),
  )
} finally {
  for (const r of roots) {
    try {
      rmSync(r, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
