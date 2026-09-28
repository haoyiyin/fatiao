// macros.selfcheck.mjs — plain node, no framework.
// Covers each macro: char/user/persona/original/time/date/weekday/isotime/input,
// trim (newline-only), newline, getvar/setvar, outlet, unknown-macro preservation.
import assert from 'node:assert/strict'
import { defaultMacroCtx, renderMacros } from './core/macros.js'

let failures = 0
let checks = 0
const check = (name, fn) => {
  checks += 1
  try {
    fn()
    console.log('PASS ', name)
  } catch (err) {
    failures += 1
    console.log('FAIL ', name)
    console.log('      ' + (err && err.message ? err.message : String(err)))
  }
}

// Fixed local date for deterministic time assertions (no TZ math needed since
// the Date is constructed in local time).
const FIXED = new Date(2024, 0, 7, 9, 5, 3) // Sun 2024-01-07 09:05:03 local

check('defaultMacroCtx: fills every field with defaults', () => {
  const c = defaultMacroCtx()
  assert.equal(c.char, '')
  assert.equal(c.user, '')
  assert.equal(c.persona, '')
  assert.equal(c.original, '')
  assert.equal(c.input, '')
  assert.deepEqual(c.vars, {})
  assert.deepEqual(c.outlets, {})
  assert.ok(c.now instanceof Date && !Number.isNaN(c.now.getTime()))
})

check('defaultMacroCtx: merges a partial and copies vars/outlets', () => {
  const vars = { a: '1' }
  const c = defaultMacroCtx({ char: 'Neko', user: 'Yi', vars, outlets: { O: 'x' } })
  assert.equal(c.char, 'Neko')
  assert.equal(c.user, 'Yi')
  assert.equal(c.vars.a, '1')
  assert.notEqual(c.vars, vars, 'vars should be copied')
  assert.equal(c.outlets.O, 'x')
})

check('defaultMacroCtx: accepts a {name,description} persona', () => {
  const c = defaultMacroCtx({ persona: { name: 'P', description: 'the persona desc' } })
  assert.equal(c.persona, 'the persona desc')
})

check('char / user substitution', () => {
  assert.equal(
    renderMacros('{{char}} meets {{user}}', defaultMacroCtx({ char: 'Neko', user: 'Yi' })),
    'Neko meets Yi',
  )
})

check('persona substitution', () => {
  assert.equal(renderMacros('[{{persona}}]', defaultMacroCtx({ persona: 'silly' })), '[silly]')
})

check('original defaults to empty when absent', () => {
  assert.equal(renderMacros('<{{original}}>', defaultMacroCtx()), '<>')
  assert.equal(renderMacros('<{{original}}>', defaultMacroCtx({ original: 'hi' })), '<hi>')
})

check('input substitution', () => {
  assert.equal(renderMacros('say {{input}}', defaultMacroCtx({ input: 'hello' })), 'say hello')
})

check('time: 24h HH:MM from ctx.now', () => {
  assert.equal(renderMacros('{{time}}', defaultMacroCtx({ now: FIXED })), '09:05')
  const pm = new Date(2024, 0, 7, 21, 0, 0)
  assert.equal(renderMacros('{{time}}', defaultMacroCtx({ now: pm })), '21:00')
})

check('date: YYYY-MM-DD from ctx.now', () => {
  assert.equal(renderMacros('{{date}}', defaultMacroCtx({ now: FIXED })), '2024-01-07')
})

check('weekday: English full name', () => {
  assert.equal(renderMacros('{{weekday}}', defaultMacroCtx({ now: FIXED })), 'Sunday')
  const wed = new Date(2024, 0, 10, 8, 0, 0)
  assert.equal(renderMacros('{{weekday}}', defaultMacroCtx({ now: wed })), 'Wednesday')
})

check('isotime: 24h HH:MM:SS', () => {
  assert.equal(renderMacros('{{isotime}}', defaultMacroCtx({ now: FIXED })), '09:05:03')
})

check('newline expands to a literal newline', () => {
  assert.equal(renderMacros('a{{newline}}b', defaultMacroCtx()), 'a\nb')
})

check('trim: eats only adjacent newlines, keeps spaces', () => {
  assert.equal(renderMacros('before \n{{trim}}\n after', defaultMacroCtx()), 'before  after')
  assert.equal(renderMacros('a\n\n{{trim}}\n\nb', defaultMacroCtx()), 'ab')
  // spaces on both sides survive
  assert.equal(renderMacros('x {{trim}} y', defaultMacroCtx()), 'x  y')
  // on its own line, the surrounding newlines collapse
  assert.equal(renderMacros('L1\n{{trim}}\nL2', defaultMacroCtx()), 'L1L2')
})

check('trim does not touch non-newline whitespace like tabs', () => {
  assert.equal(renderMacros('a\t{{trim}}\tb', defaultMacroCtx()), 'a\t\tb')
})

check('setvar writes ctx.vars and renders empty', () => {
  const ctx = defaultMacroCtx()
  const out = renderMacros('{{setvar::mood::happy}}', ctx)
  assert.equal(out, '')
  assert.equal(ctx.vars.mood, 'happy')
})

check('getvar reads a previously set var', () => {
  const ctx = defaultMacroCtx()
  const out = renderMacros('{{setvar::mood::happy}}I feel {{getvar::mood}}', ctx)
  assert.equal(out, 'I feel happy')
})

check('getvar: undefined name -> empty string', () => {
  assert.equal(renderMacros('[{{getvar::nope}}]', defaultMacroCtx()), '[]')
})

check('setvar value may contain spaces and double colons in the tail', () => {
  const ctx = defaultMacroCtx()
  renderMacros('{{setvar::k::a :: b}}', ctx)
  assert.equal(ctx.vars.k, 'a :: b')
  assert.equal(renderMacros('{{getvar::k}}', ctx), 'a :: b')
})

check('outlet: reads ctx.outlets by name, missing -> empty', () => {
  const ctx = defaultMacroCtx({ outlets: { Header: 'TOP' } })
  assert.equal(renderMacros('# {{outlet::Header}} #', ctx), '# TOP #')
  assert.equal(renderMacros('[{{outlet::Missing}}]', ctx), '[]')
})

check('unknown macros are preserved verbatim', () => {
  assert.equal(renderMacros('keep {{bogus}} and {{foo::bar}}', defaultMacroCtx()), 'keep {{bogus}} and {{foo::bar}}')
})

check('empty / null input returns empty', () => {
  assert.equal(renderMacros('', defaultMacroCtx()), '')
  assert.equal(renderMacros(null, defaultMacroCtx()), '')
  assert.equal(renderMacros(undefined, defaultMacroCtx()), '')
})

check('mixed: several macros in one pass', () => {
  const ctx = defaultMacroCtx({ char: 'Neko', user: 'Yi', now: FIXED })
  const out = renderMacros('{{char}}/{{user}}@{{date}} {{time}} {{weekday}}', ctx)
  assert.equal(out, 'Neko/Yi@2024-01-07 09:05 Sunday')
})

check('renderMacros does not mutate the caller ctx.vars reference', () => {
  const vars = {}
  const ctx = defaultMacroCtx({ vars })
  renderMacros('{{setvar::x::1}}', ctx)
  assert.equal(vars.x, undefined, 'original vars object must stay untouched')
  assert.equal(ctx.vars.x, '1')
})

if (failures > 0) {
  console.log('FAILED: ' + failures + ' of ' + checks + ' checks')
  process.exitCode = 1
} else {
  console.log('OK ' + checks + ' checks')
}
