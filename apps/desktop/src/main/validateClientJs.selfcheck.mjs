#!/usr/bin/env node
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'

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

check('V1_PLUGIN_SEATS has 12 names', V1_PLUGIN_SEATS.length === 12)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
