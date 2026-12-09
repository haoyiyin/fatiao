#!/usr/bin/env node
/**
 * mapAgentMessages (session history projection) — QA-1023 MAC-C5-01.
 *
 * A turn that dies before any content block arrives persists as
 *   { role:'assistant', content: [], stopReason:'error' }
 * The old projection emitted a content-less assistant row for it because the
 * guard was `hasVisible || !hasToolCalls`, so a rehydrated chat painted a bare
 * avatar + empty bubble with no explanation. It must emit NOTHING for that shape
 * while still emitting the rows that carry a turn: assistant text, assistant
 * thinking, and one tool row per toolCall block.
 *
 * Run: node apps/desktop/src/main/sessionIpc.mapAgentMessages.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, 'sessionIpc.ts'), 'utf8')

// The projection is a pure function over the pi message array but it lives beside
// IPC imports, so load just the function through a data URL after stripping the
// module graph — the same technique composerL4 uses for source contracts, upgraded
// to a real call by extracting the function body.
const start = SRC.indexOf('export function mapAgentMessages(')
assert.ok(start > 0, 'mapAgentMessages is exported from sessionIpc.ts')
const braceStart = SRC.indexOf('{', start)
let depth = 0
let end = -1
for (let i = braceStart; i < SRC.length; i++) {
  const ch = SRC[i]
  if (ch === '{') depth++
  else if (ch === '}') {
    depth--
    if (depth === 0) {
      end = i + 1
      break
    }
  }
}
assert.ok(end > braceStart, 'function body has balanced braces')
const fnSrc = SRC.slice(start, end).replace('export ', '')

// Only the pure helpers the projection calls; each is copied verbatim from the
// same file so a change in them cannot silently diverge from what ships.
const grab = (name) => {
  const i = SRC.indexOf(`function ${name}(`)
  assert.ok(i > 0, `${name} exists in sessionIpc.ts`)
  const b = SRC.indexOf('{', i)
  let d = 0
  for (let j = b; j < SRC.length; j++) {
    if (SRC[j] === '{') d++
    else if (SRC[j] === '}') {
      d--
      if (d === 0) return SRC.slice(i, j + 1)
    }
  }
  throw new Error(`unterminated ${name}`)
}
const helpers = ['joinTextBlocks', 'joinThinkingBlocks', 'toolValueFromToolResult']
  .map((n) => {
    try {
      return grab(n)
    } catch {
      return ''
    }
  })
  .join('\n')

// TS types must be stripped before the body can be evaluated; tsx already ships in
// the repo, so use esbuild (its engine) rather than hand-rolling a type eraser.
const { transformSync } = await import('esbuild')
// stripDisplayAttachmentSuffix is imported from another module, so pull its real
// body too instead of stubbing the behaviour under test.
const attachSrc = readFileSync(join(HERE, 'agent/attachmentContext.ts'), 'utf8')
const stripStart = attachSrc.indexOf('export function stripDisplayAttachmentSuffix(')
assert.ok(stripStart > 0, 'stripDisplayAttachmentSuffix exists')
let sd = 0, stripEnd = -1
for (let i = attachSrc.indexOf('{', stripStart); i < attachSrc.length; i++) {
  if (attachSrc[i] === '{') sd++
  else if (attachSrc[i] === '}') { sd--; if (sd === 0) { stripEnd = i + 1; break } }
}
const stripFn = attachSrc.slice(stripStart, stripEnd).replace('export ', '')
// The suffix stripper reads a handful of module-level regex literals; carry them
// over verbatim so the imported helper keeps its real behaviour. Names include
// digits (`A2A_HOST_NOTE_SUFFIX_RE`), so the character class must allow them.
const stripConsts = [...attachSrc.matchAll(/^const [A-Z][A-Z0-9_]*_RE =\n?\s*\/.*?\/[a-z]*$/gm)].map((m) => m[0]).join('\n')
const js = transformSync(`${helpers}\n${stripConsts}\n${stripFn}\n${fnSrc}\nmodule.exports = { mapAgentMessages }`, {
  loader: 'ts',
  format: 'cjs',
  target: 'node20',
}).code
const moduleObj = { exports: {} }
new Function('module', 'exports', js)(moduleObj, moduleObj.exports)
const mapAgentMessages = moduleObj.exports.mapAgentMessages

let pass = 0
const fail = []
const check = (cond, label) => {
  if (cond) {
    pass++
    console.log(`  ok - ${label}`)
  } else {
    fail.push(label)
    console.log(`  FAIL - ${label}`)
  }
}

// 1. The defect shape: assistant turn that died with no content at all.
const died = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: [], stopReason: 'error' }]
const a = mapAgentMessages(died)
check(a.length === 1 && a[0].role === 'user', `empty errored assistant emits NO row (got ${JSON.stringify(a.map((m) => m.role))})`)
check(!a.some((m) => m.role === 'assistant' && !m.content), 'no content-less assistant row survives projection')

// 2. A tool-call-only turn still gets its tool row (the old guard's intent).
const toolOnly = [
  { role: 'user', content: [{ type: 'text', text: 'run a command' }] },
  {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'echo ok' } }],
  },
  { role: 'toolResult', toolCallId: 'call_1', content: [{ type: 'text', text: 'ok' }] },
]
const b = mapAgentMessages(toolOnly)
check(!b.some((m) => m.role === 'assistant'), 'tool-call-only turn emits no assistant bubble')
check(b.some((m) => m.role === 'tool-call' && m.toolName === 'bash'), 'tool-call-only turn still emits its tool row')

// 3. Normal text and thinking rows are untouched.
const plain = [
  { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
]
const c = mapAgentMessages(plain)
check(c.filter((m) => m.role === 'assistant').length === 1, 'assistant text row still emitted')
check(c[1].content === 'hi there', 'assistant text content preserved')

const think = [
  { role: 'user', content: [{ type: 'text', text: 'q' }] },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'reasoning here' }], stopReason: 'error' },
]
const d = mapAgentMessages(think)
check(d.some((m) => m.role === 'assistant' && (m.thinking ?? '').includes('reasoning')), 'thinking-only turn keeps its row')

console.log(`\nsessionIpc.mapAgentMessages.selfcheck: ${pass} pass / ${fail.length} fail`)
if (fail.length) process.exit(1)
