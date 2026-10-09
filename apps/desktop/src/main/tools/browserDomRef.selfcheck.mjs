// Plain-node selfcheck for browserTools.ts R1 fix.
// NO electron import. Reads the .ts as TEXT and asserts the ref-check +
// action share ONE withDebugger critical section by construction.
// Run: node apps/desktop/src/main/tools/browserDomRef.selfcheck.mjs

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('./browserTools.ts', import.meta.url))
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

// Extract `async function <name>(...) [: type] { ... }` body by balanced braces.
// Skips the TS return-type annotation (which may itself contain braces inside
// `Promise<{...}>`) by tracking <>/()/{}/[] nesting after the ':'.
function extractFn(name) {
  const marker = `async function ${name}`
  const start = src.indexOf(marker)
  if (start < 0) throw new Error(`source missing async function ${name}`)
  // params: balanced parens from first '(' after marker
  let p = src.indexOf('(', start)
  if (p < 0) throw new Error(`no params paren for ${name}`)
  let pd = 0
  let q = -1
  for (let i = p; i < src.length; i++) {
    if (src[i] === '(') pd++
    else if (src[i] === ')') { if (--pd === 0) { q = i; break } }
  }
  if (q < 0) throw new Error(`unbalanced params for ${name}`)
  let i = q + 1
  while (i < src.length && /\s/.test(src[i])) i++
  let brace = -1
  if (src[i] === ':') {
    // skip return-type annotation: first '{' at nesting depth 0 is the body
    i++
    let angle = 0, paren = 0, curly = 0, square = 0
    let inStr = null
    for (; i < src.length; i++) {
      const c = src[i]
      if (inStr) {
        if (c === '\\') { i++; continue }
        if (c === inStr) inStr = null
        continue
      }
      if (c === '"' || c === "'" || c === '`') { inStr = c; continue }
      if (c === '<') angle++
      else if (c === '>') { if (angle > 0) angle-- }
      else if (c === '(') paren++
      else if (c === ')') { if (paren > 0) paren-- }
      else if (c === '[') square++
      else if (c === ']') { if (square > 0) square-- }
      else if (c === '{') {
        if (angle === 0 && paren === 0 && curly === 0 && square === 0) { brace = i; break }
        curly++
      }
      else if (c === '}') { if (curly > 0) curly-- }
    }
  } else {
    brace = src.indexOf('{', i)
  }
  if (brace < 0) throw new Error(`no body brace for ${name}`)
  let depth = 0
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      if (--depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced function ${name}`)
}

// Extract the argument text of the FIRST `withDebugger(` call inside fnBody,
// balanced on parens. Returns the arrow/callback source.
function extractWithDebuggerArg(fnBody) {
  const marker = 'withDebugger('
  const start = fnBody.indexOf(marker)
  if (start < 0) return null
  let i = start + marker.length
  let depth = 1
  let inStr = null
  for (; i < fnBody.length; i++) {
    const c = fnBody[i]
    if (inStr) {
      if (c === '\\') { i++; continue }
      if (c === inStr) inStr = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue }
    if (c === '(') depth++
    else if (c === ')') {
      if (--depth === 0) return fnBody.slice(start, i + 1)
    }
  }
  return null
}

const clickBody = extractFn('click')
const typeBody = extractFn('typeText')
const assertBody = extractFn('assertRefUnchanged')
const withDbgBody = extractFn('withDebugger')

// 1) click: ref-check + cdpClick inside ONE withDebugger section
{
  const lock = extractWithDebuggerArg(clickBody)
  check('click calls withDebugger', lock !== null)
  check('click lock contains assertRefUnchanged', !!lock && lock.includes('assertRefUnchanged'),
    lock ? lock.slice(0, 160) : 'no lock block')
  check('click lock contains cdpClick', !!lock && lock.includes('cdpClick'),
    lock ? lock.slice(0, 160) : 'no lock block')
}

// 2) typeText: ref-check + focus eval + cdpType inside ONE withDebugger section
{
  const lock = extractWithDebuggerArg(typeBody)
  check('typeText calls withDebugger', lock !== null)
  check('typeText lock contains assertRefUnchanged', !!lock && lock.includes('assertRefUnchanged'),
    lock ? lock.slice(0, 160) : 'no lock block')
  check('typeText lock contains cdpType', !!lock && lock.includes('cdpType'),
    lock ? lock.slice(0, 160) : 'no lock block')
  check('typeText lock contains focus cdpEval', !!lock && lock.includes('cdpEval'),
    lock ? lock.slice(0, 160) : 'no lock block')
}

// 3) NEGATIVE: no assertRefUnchanged call outside a withDebugger section.
// Every `assertRefUnchanged(` call site (excluding the definition line) must
// sit inside a withDebugger arg block.
{
  const defs = src.split('assertRefUnchanged(').length - 1
  // 1 definition + 2 call sites (click, typeText)
  check('exactly 2 assertRefUnchanged call sites + 1 definition', defs === 3, `found ${defs}`)
  for (const [label, body] of [['click', clickBody], ['typeText', typeBody]]) {
    const lock = extractWithDebuggerArg(body)
    const bodyWithoutLock = lock ? body.replace(lock, '/*LOCK*/') : body
    check(`${label}: no assertRefUnchanged outside withDebugger`, !bodyWithoutLock.includes('assertRefUnchanged('),
      bodyWithoutLock.slice(0, 200))
  }
}

// 4) Refusal semantics byte-identical: page-changed -> refuse, tell caller to re-run browser.dom
check('assertRefUnchanged keeps missing-ref message', assertBody.includes('no longer exists on the page'))
check('assertRefUnchanged keeps stale-ref message', assertBody.includes('re-run browser.dom'))
check('assertRefUnchanged still issues cdpEval role/name check',
  assertBody.includes('cdpEval') && assertBody.includes('roleOf') && assertBody.includes('nameOf'))

// 5) Lock still ends in detach (the previous call's finally detaches)
check('withDebugger ends in detachDebugger', withDbgBody.includes('detachDebugger'))
check('withDebugger goes through withDebuggerLock', withDbgBody.includes('withDebuggerLock'))

// 6) browserWebmcp.ts untouched territory: click/type must not bypass host
check('click still routes via browserViewHost', clickBody.includes('browserViewHost.cdpClick'))
check('typeText still routes via browserViewHost', typeBody.includes('browserViewHost.cdpType'))

if (failures === 0) {
  console.log('\nALL PASS')
  process.exit(0)
} else {
  console.log(`\n${failures} FAILED`)
  process.exit(1)
}
