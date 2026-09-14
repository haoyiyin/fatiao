#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/deckCss.selfcheck.mjs
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { parseDeckStyles, resolveVars, styleFor } = await jiti.import('./deckCss.ts')
let n=0
function ok(c,l){ assert.ok(c,l); n++; console.log('PASS',l) }

// resolveVars
{
  ok(resolveVars('var(--x)', { '--x': '#abc' }) === '#abc', 'resolveVars simple')
  const vars = { '--a': 'var(--b)', '--b': '#123456' }
  // parseDeckStyles resolves vars already; test raw resolveVars nesting
  ok(resolveVars('var(--a)', { '--a': 'var(--b)', '--b': '#123456' }) === '#123456', 'resolveVars nested')
  ok(resolveVars('var(--missing, #fff)', {}) === '#fff', 'resolveVars missing fallback')
  ok(resolveVars('var(--missing)', {}) === '', 'resolveVars missing no fallback empty')
  // depth cap
  const chain = {}
  for(let i=0;i<15;i++) chain[`--v${i}`]=`var(--v${i+1})`
  chain['--v15']='#fff'
  ok(resolveVars('var(--v0)', chain).includes('var(') || resolveVars('var(--v0)', chain)==='#fff' || resolveVars('var(--v0)', chain)==='', 'resolveVars depth cap does not infinite loop')
  const capped = resolveVars('var(--v0)', chain)
  ok(typeof capped==='string', 'resolveVars depth cap returns string')
  // fallback inside var with nested var
  ok(resolveVars('var(--x, var(--y, #00ff00))', { '--y':'#112233' }) === '#112233' || resolveVars('var(--x, var(--y, #00ff00))', { '--y':'#112233' }).includes('#112233'), 'resolveVars fallback nested')
}

// parseDeckStyles: variables + rules, skip @media/@keyframes, comma selectors, combinator skip
{
  const html = `<style>
  :root{ --bg:#1a1b26; --text-1:#c0caf5 }
  @media print{ section{ background:red } }
  @keyframes fade{0%{opacity:0} 100%{opacity:1}}
  section{ background:var(--bg); color:var(--text-1) }
  .kicker, .card{ color: var(--accent, #00f); }
  .a .b{ color:red }
  .x::before{ color:green }
  h1{ font-size:76px }
  </style>`
  const ctx = parseDeckStyles(html)
  ok(ctx.vars['--bg']==='#1a1b26', 'parseDeckStyles var --bg')
  ok(!ctx.rules.some(r=> r.declarations['background']==='red'), 'parseDeckStyles skips @media print')
  ok(ctx.rules.some(r=> r.selector==='section'), 'parseDeckStyles has section rule')
  // comma list produces two rules
  ok(ctx.rules.filter(r=> r.selector==='.kicker').length===1, 'parseDeckStyles comma .kicker')
  ok(ctx.rules.filter(r=> r.selector==='.card').length===1, 'parseDeckStyles comma .card')
  // combinator skipped
  ok(!ctx.rules.some(r=> r.selector.includes('.a .b')), 'parseDeckStyles skips combinator')
  ok(!ctx.rules.some(r=> r.selector.includes('::before')), 'parseDeckStyles skips pseudo')
  ok(ctx.rules.some(r=> r.selector==='h1'), 'parseDeckStyles h1 present')
}

// styleFor specificity: id > class > tag, later wins on tie, inline wins
{
  const html = `<style>
  p{ color:#111; font-size:10px }
  .a{ color:#222 }
  #myid{ color:#333 }
  .a{ font-size:20px }
  </style><p id=\"myid\" class=\"a\" style=\"font-size:99px\">hi</p>`
  const ctx = parseDeckStyles(html)
  const { parseHTML } = require('linkedom')
  const { document } = parseHTML(`<body>${html}</body>`)
  const el = document.querySelector('p')
  const s = styleFor(el, ctx)
  ok(s['color']==='#333', `styleFor id wins got ${s['color']}`)
  // inline font-size wins over class
  ok(s['font-size']==='99px', `styleFor inline wins got ${s['font-size']}`)
  // later .a wins over earlier p for font-size if not inline — test without inline
  const html2 = `<style>p{color:#111} .a{color:#222} #myid2{color:#444}</style><p id=\"myid2\" class=\"a\">hi</p><style>.a{color:#555}</style>`
  // can't rely on second style after element; just test basic ordering by re-parsing with later rule last
  const html3 = `<style>p{font-size:10px} .a{font-size:20px} .a{font-size:30px}</style><p class=\"a\">hi</p>`
  const ctx3 = parseDeckStyles(html3)
  const { document: doc3 } = parseHTML(`<body>${html3}</body>`)
  const el3 = doc3.querySelector('p')
  const s3 = styleFor(el3, ctx3)
  ok(s3['font-size']==='30px', `styleFor later wins on tie got ${s3['font-size']}`)
  // tag vs class
  const html4 = `<style>p{color:#111} .a{color:#222}</style><p class=\"a\">hi</p>`
  const ctx4 = parseDeckStyles(html4)
  const { document: doc4 } = parseHTML(`<body>${html4}</body>`)
  const s4 = styleFor(doc4.querySelector('p'), ctx4)
  ok(s4['color']==='#222', `styleFor class > tag got ${s4['color']}`)
}

console.log(`\nALL PASS (${n} assertions)`)
