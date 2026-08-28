// Plain-node selfcheck for browserWebmcp.ts.
// NO electron import. Reads the .ts as TEXT + extracts the pure helpers and
// the listSiteTools page expression, then asserts the locked JSON shape.
// Run: node apps/desktop/src/main/tools/browserWebmcp.selfcheck.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const SRC = fileURLToPath(new URL('./browserWebmcp.ts', import.meta.url))
const src = readFileSync(SRC, 'utf8')

let failures = 0
function check(label, cond, detail) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failures++
    console.log(`FAIL  ${label}${detail ? '  -> ' + detail : ''}`)
  }
}

// ── Extract a function by name, skipping the TS return-type signature ──
function extractFn(name) {
  const start = src.indexOf(`function ${name}`)
  if (start < 0) throw new Error(`source missing function ${name}`)
  const p = src.indexOf('(', start)
  const q = src.indexOf(')', p)
  let i = q + 1
  while (i < src.length && /\s/.test(src[i])) i++
  if (src[i] === ':') {
    i++
    while (i < src.length && /\s/.test(src[i])) i++
    if (src[i] === '{') {
      let depth = 0
      let j = i
      for (; j < src.length; j++) {
        if (src[j] === '{') depth++
        else if (src[j] === '}') {
          depth--
          if (depth === 0) {
            j++
            break
          }
        }
      }
      i = j
    } else {
      while (i < src.length && src[i] !== '{') i++
    }
  }
  // src[i] is the function-body opening brace
  let depth = 0
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      if (--depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced function ${name}`)
}

// Strip a TS return-type annotation so the snippet runs in a plain VM.
function stripTsSig(code) {
  const p = code.indexOf('(')
  const q = code.indexOf(')', p)
  let i = q + 1
  while (i < code.length && /\s/.test(code[i])) i++
  if (code[i] !== ':') return code
  i++
  while (i < code.length && /\s/.test(code[i])) i++
  if (code[i] === '{') {
    let depth = 0
    let j = i
    for (; j < code.length; j++) {
      if (code[j] === '{') depth++
      else if (code[j] === '}') {
        depth--
        if (depth === 0) {
          j++
          break
        }
      }
    }
    let k = j
    while (k < code.length && /\s/.test(code[k])) k++
    return code.slice(0, q + 1) + ' ' + code.slice(k)
  }
  let k = i
  while (k < code.length && code[k] !== '{') k++
  return code.slice(0, q + 1) + ' ' + code.slice(k)
}

// ── Extract the first template-literal string passed to cdpEval( ──
function extractFirstCdpEvalExpr() {
  const marker = 'cdpEval('
  const start = src.indexOf(marker)
  if (start < 0) throw new Error('source missing cdpEval(')
  const bt = src.indexOf('`', start)
  if (bt < 0) throw new Error('no opening backtick for cdpEval expr')
  const end = src.indexOf('`', bt + 1)
  if (end < 0) throw new Error('no closing backtick for cdpEval expr')
  return src.slice(bt + 1, end)
}

// ── Run the two pure helpers in a VM sandbox (real execution) ──
const helperCode =
  stripTsSig(extractFn('shapeUnavailableList')) +
  '\n' +
  stripTsSig(extractFn('shapeCallMissingMessage'))
const helperBox = {}
vm.createContext(helperBox)
vm.runInContext(
  helperCode +
    '\nthis.shapeUnavailableList = shapeUnavailableList;' +
    '\nthis.shapeCallMissingMessage = shapeCallMissingMessage;',
  helperBox,
)

const ALLOWED_ITEM_KEYS = ['name', 'title', 'description', 'inputSchema', 'annotations', 'origin']

// 1) unavailable list value shape
const unavailable = helperBox.shapeUnavailableList()
check(
  'unavailable list value === { tools: [], reason: "webmcp-unavailable" }',
  JSON.stringify(unavailable) === JSON.stringify({ tools: [], reason: 'webmcp-unavailable' }),
  JSON.stringify(unavailable),
)

// 3) call missing-API message
const missingMsg = helperBox.shapeCallMissingMessage()
const hasUnavailable = missingMsg.includes('webmcp-unavailable')
const hasCdpTool =
  missingMsg.includes('browser.click') ||
  missingMsg.includes('browser.type') ||
  missingMsg.includes('browser.read') ||
  missingMsg.includes('browser.screenshot')
check('call missing message mentions webmcp-unavailable', hasUnavailable, missingMsg)
check('call missing message mentions a CDP fallback tool', hasCdpTool, missingMsg)

// 2) listSiteTools mapping: keys ⊆ allowed, name is string, no execute/fn
const listExpr = extractFirstCdpEvalExpr()
const sampleTools = [
  {
    name: 'search',
    title: 'Search',
    description: 'do a search',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    annotations: { readOnlyHint: true },
    execute: () => {},
    fn: () => {},
    secret: 'must-not-leak',
  },
  { name: 'bareTool' },
]
const makeListCtx = (modelContext) => {
  const ctx = {
    document: { modelContext },
    location: { origin: 'https://example.com' },
    console,
  }
  vm.createContext(ctx)
  return ctx
}

// success branch
{
  const ctx = makeListCtx({ getTools: () => sampleTools })
  const out = await vm.runInContext(`(${listExpr})`, ctx)
  const tools = out.tools
  check('listSiteTools success returns tools array', Array.isArray(tools) && tools.length === 2)
  check('listSiteTools success has untrusted:true', out.untrusted === true)
  check('listSiteTools success carries origin', out.origin === 'https://example.com')
  const k0 = Object.keys(tools[0])
  const subset = k0.every((k) => ALLOWED_ITEM_KEYS.includes(k))
  check('list item keys ⊆ allowed set', subset, k0.join(','))
  check('list item name is string', typeof tools[0].name === 'string')
  check('list item never exposes execute fn', !('execute' in tools[0]))
  check('list item never exposes fn', !('fn' in tools[0]))
  check('list item never exposes secret', !('secret' in tools[0]))
}

// unavailable branch
{
  const ctx = makeListCtx(undefined)
  const out = await vm.runInContext(`(${listExpr})`, ctx)
  check(
    'listSiteTools unavailable branch matches helper shape',
    JSON.stringify(out) === JSON.stringify({ tools: [], reason: 'webmcp-unavailable' }),
    JSON.stringify(out),
  )
}

// 4) call input schema (source regex)
check(
  'call schema: name required string',
  /name:\s*z\.string\(\)\.min\(1\)/.test(src),
)
check(
  'call schema: input optional object',
  /input:\s*z\.record\(z\.string\(\),\s*z\.unknown\(\)\)\.optional\(\)/.test(src),
)

// 5) success call value carries untrusted: true (source)
check('call success value has untrusted: true (source)', /untrusted:\s*true/.test(src))

// 6) source contracts
check('source references document.modelContext', src.includes('document.modelContext'))
check('source uses mc.getTools', src.includes('mc.getTools'))
check('source uses mc.executeTool', src.includes('mc.executeTool'))
check('source calls executeTool with JSON.stringify(INPUT)', src.includes('mc.executeTool(tool, JSON.stringify(INPUT))'))
check('source has missing: true branch', src.includes('missing: true'))
check('source has NO global getTools check', !src.includes('typeof getTools'))
check('source has NO addScriptToEvaluateOnNewDocument shim', !src.includes('addScriptToEvaluateOnNewDocument'))

if (failures === 0) {
  console.log('\nALL PASS')
  process.exit(0)
} else {
  console.log(`\n${failures} FAILED`)
  process.exit(1)
}
