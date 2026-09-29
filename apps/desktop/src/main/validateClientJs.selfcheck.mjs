#!/usr/bin/env node
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { validateClientJs, V1_PLUGIN_SEATS } = await import('./validateClientJs.ts')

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

function throws(code) {
  try {
    validateClientJs(code)
    return ''
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

{
  const msg = throws('const x = 1')
  check('missing return', msg.includes('forget `return`'))
}

{
  const msg = throws('return { apply() { return } }')
  check('never register', msg.includes('never called ctx.slots.register'))
}

{
  const msg = throws(
    "return { apply(ctx) { ctx.slots.register({ name: 'sidebar', id: 'x' }, () => null) } }",
  )
  check(
    'bad seat lists dock',
    msg.includes('not declared') && msg.includes('conversation.input.dock'),
  )
}

{
  const msg = throws("return { apply() { throw new Error('boom') } }")
  check('apply threw', msg.includes('apply() threw') && msg.includes('boom'))
}

{
  const msg = throws('{{{')
  check('syntax', msg.includes('clientJs syntax'))
}

{
  let ok = true
  try {
    validateClientJs(
      "return { inject: ['slots'], apply(ctx) { return ctx.slots.register({ name: 'conversation.input.dock', id: 't' }, () => null) } }",
    )
  } catch {
    ok = false
  }
  check('valid dock register ok', ok)
}

{
  const weather = `
const CityWeather = () => {
  const [text, setText] = React.useState('…');
  const load = () => {
    fetch('https://wttr.in/?format=3').then(() => setText('ok'));
  };
  React.useEffect(() => {
    load();
    const id = setInterval(load, 1000);
    return () => clearInterval(id);
  }, []);
  return React.createElement('div', null, text);
};
return {
  inject: ['slots'],
  apply(ctx) {
    return ctx.slots.register({ name: 'conversation.input.dock', id: 'city-weather-dock', order: 5 }, CityWeather);
  }
};
`
  let ok = true
  try {
    validateClientJs(weather)
  } catch (e) {
    ok = false
    console.log('  weather err', e instanceof Error ? e.message : e)
  }
  check('weather-shaped passes', ok)
}

{
  const msg = throws(
    "return { apply(ctx) { ctx.slots.register({ name: 'conversation.input.dock' }, () => null) } }",
  )
  check('list without id', msg.includes('requires options.id'))
}

{
  const src = readFileSync(new URL('./validateClientJs.ts', import.meta.url), 'utf8')
  check(
    'no electron / renderer import',
    !src.includes("from 'electron'") &&
      !src.includes("from '../renderer") &&
      !/from ['\"]\.\.?\/.*Slot/.test(src),
  )
}

check('V1_PLUGIN_SEATS has 24 names', V1_PLUGIN_SEATS.length === 24)
{
  let ok = true
  try {
    validateClientJs(
      "return { apply(ctx) { return ctx.slots.register({ name: 'shell.output', id: 'out' }, () => null) } }",
    )
  } catch {
    ok = false
  }
  check('valid shell.output register ok', ok)
}
{
  let ok = true
  try {
    validateClientJs(
      "return { inject: ['slots'], apply(ctx) { const label = ctx.t('plugin.my.slug.title'); return ctx.slots.register({ name: 'conversation.input.dock', id: 't' }, () => null) } }",
    )
  } catch (e) {
    ok = false
    console.log('  ctx.t err', e instanceof Error ? e.message : e)
  }
  check('ctx.t in slot component ok', ok)
}
{
  const msg = throws(
    "return { apply(ctx) { ctx.slots.register({ name: 'shell.invented', id: 'x' }, () => null) } }",
  )
  check('invented seat still throws', msg.includes('not declared'))
}

{
  const ui = `
return {
  inject: ['slots'],
  apply(ctx) {
    const Demo = () => React.createElement(antd.Table, { dataSource: [] }, React.createElement(antd.Button, null, 'x'));
    return ctx.slots.register({ name: 'conversation.input.dock', id: 'antd-panel', order: 5 }, Demo);
  }
};
`
  let ok = true
  try {
    validateClientJs(ui)
  } catch (e) {
    ok = false
    console.log('  antd ui err', e instanceof Error ? e.message : e)
  }
  check('antd.Button + antd.Table validates ok', ok)
}

// ── parity: the REWRITTEN real factory pack client.js halves must pass the
// same validateClientJs harness a user pack would, and must register the SAME
// public seats the factory used (shell.nav.item / shell.main.knowledge /
// plugin.config). Paths are repo-relative to this selfcheck file.
// ──
const RESOURCES = fileURLToPath(new URL('../../resources/plugins', import.meta.url))
const knowledgeClient = readFileSync(join(RESOURCES, 'knowledge', 'ui', 'client.js'), 'utf-8')
const modelsClient = readFileSync(join(RESOURCES, 'models', 'ui', 'client.js'), 'utf-8')

let knowledgeRealOk = true
let modelsRealOk = true
try {
  validateClientJs(knowledgeClient)
} catch (e) {
  knowledgeRealOk = false
  console.log('  knowledge client err', e instanceof Error ? e.message : e)
}
try {
  validateClientJs(modelsClient)
} catch (e) {
  modelsRealOk = false
  console.log('  models client err', e instanceof Error ? e.message : e)
}
check('rewritten knowledge client.js validates', knowledgeRealOk)
check('rewritten models client.js validates', modelsRealOk)
check('knowledge registers shell.nav.item seat', knowledgeClient.includes("name: 'shell.nav.item'"))
// Since 2026-09-29 the composer `@` KB picker is gone (chat is the only KB
// entry point), so the pack must NOT occupy the input row any more. These two
// guards keep the removal from silently coming back.
check(
  'knowledge no longer occupies conversation.input.left (no @ picker)',
  !knowledgeClient.includes("name: 'conversation.input.left'"),
)
check(
  'knowledge no longer occupies conversation.input.dock (no mounted-KB row)',
  !knowledgeClient.includes("name: 'conversation.input.dock'"),
)
check('models registers plugin.config seat', modelsClient.includes("name: 'plugin.config'"))

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
