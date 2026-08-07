// Self-check: npx tsx apps/desktop/src/main/workflow/resolveArgsRefs.selfcheck.ts
import { resolveArgsRefs, resolveInputs, type RuntimeCtx } from './expr'

let passed = 0
let failed = 0

function assertEq<T>(a: T, b: T, label: string) {
  if (JSON.stringify(a) === JSON.stringify(b)) {
    passed++
  } else {
    failed++
    console.error(`FAIL: ${label} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
  }
}

const ctx: RuntimeCtx = {
  vars: { name: 'Alice', age: 30 },
  lastResult: { text: 'hello', nested: { deep: 42 } },
  nodeOutputs: {
    n1: { output: 'foo' },
    n2: { value: 99 },
  },
}

// ── plain literal values pass through ──
{
  const args = { x: 1, y: 'hi' }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { x: 1, y: 'hi' }, 'plain literals pass through')
}

// ── var ref resolves ──
{
  const args = { name: { src: 'var', name: 'name' } }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { name: 'Alice' }, 'var ref resolves')
}

// ── literal ref passes value ──
{
  const args = { val: { src: 'literal', value: 99 } }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { val: 99 }, 'literal ref passes value')
}

// ── lastResult ref with path ──
{
  const args = { deep: { src: 'lastResult', path: 'nested.deep' } }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { deep: 42 }, 'lastResult ref with path resolves')
}

// ── lastResult ref top-level ──
{
  const args = { out: { src: 'lastResult' } }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { out: ctx.lastResult }, 'lastResult ref top-level resolves')
}

// ── nodeResult ref ──
{
  const args = { n1out: { src: 'nodeResult', nodeId: 'n1', path: 'output' } }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { n1out: 'foo' }, 'nodeResult ref resolves')
}

// ── nested args: object inside args ──
{
  const args = { wrapper: { inner: { src: 'var', name: 'name' } } }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { wrapper: { inner: 'Alice' } }, 'nested object ref resolves')
}

// ── array args ──
{
  const args = { list: [{ src: 'var', name: 'age' }, { src: 'literal', value: 'constant' }] }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { list: [30, 'constant'] }, 'array refs resolve')
}

// ── mixed ──
{
  const args = {
    plain: 1,
    ref: { src: 'var', name: 'name' },
    nested: { a: { src: 'nodeResult', nodeId: 'n2' } },
  }
  const r = resolveArgsRefs(args, ctx)
  assertEq(r, { plain: 1, ref: 'Alice', nested: { a: { value: 99 } } }, 'mixed args resolve')
}

// ── cycle guard: self-referencing object ──
{
  const selfRef: Record<string, unknown> = { src: 'literal', value: null }
  selfRef.value = selfRef
  const args = { loop: selfRef }
  const r = resolveArgsRefs(args, ctx)
  // Cycle detected on second encounter of the same ValueRef → returns undefined
  assertEq(r, { loop: undefined }, 'cycle guard returns undefined for self-ref')
}

// ── depth limit: nested beyond MAX_RESOLVE_DEPTH ──
{
  const deep: Record<string, unknown> = { src: 'literal', value: 'bottom' }
  const args = {
    l0: { src: 'literal', value: { l1: { l2: { l3: { l4: deep } } } } as any },
  }
  const r = resolveArgsRefs(args, ctx)
  // l0 resolves to {l1:{l2:{l3:{l4:...}}}} — depth 3 stops before l4
  assertEq(typeof (r as any).l0, 'object', 'depth limit does not crash')
}

// ── empty args ──
{
  const r = resolveArgsRefs({}, ctx)
  assertEq(r, {}, 'empty args → {}')
}

// ─── resolveInputs tests ───

// default used when var missing
{
  const inputs = [{ name: 'x', default: 42 }, { name: 'y', default: 'hello' }]
  const r = resolveInputs(inputs, {})
  assertEq(r, { x: 42, y: 'hello' }, 'resolveInputs: defaults used when vars missing')
}

// provided var wins over default
{
  const inputs = [{ name: 'x', default: 1 }, { name: 'y' }]
  const r = resolveInputs(inputs, { x: 99 })
  assertEq(r, { x: 99 }, 'resolveInputs: provided var wins; missing var without default is absent')
}

// no default → key absent
{
  const inputs = [{ name: 'z' }]
  const r = resolveInputs(inputs, {})
  assertEq(r, {}, 'resolveInputs: input without default → absent')
}

// undefined inputs
{
  const r = resolveInputs(undefined, { a: 1 })
  assertEq(r, {}, 'resolveInputs: undefined inputs → {}')
}

// empty array
{
  const r = resolveInputs([], { a: 1 })
  assertEq(r, {}, 'resolveInputs: empty inputs → {}')
}

// doc.vars merge order simulated: base vars from doc.vars, then input defaults, then initialVars on top
{
  // Simulate: doc.vars = { base: 'base', override: 'doc' }
  // inputs = [{ name: 'override', default: 'default' }, { name: 'inp', default: 'dflt' }]
  // initialVars = { override: 'hook' }
  // expected merge: base=base, override='hook' (hook wins), inp='dflt' (default)
  const docVars = { base: 'base', override: 'doc' }
  const inputs = [{ name: 'override', default: 'defaultVal' }, { name: 'inp', default: 'dflt' }]
  const initialVars = { override: 'hook' }
  const resolvedInputs = resolveInputs(inputs, initialVars)
  const merged = { ...docVars, ...resolvedInputs, ...initialVars }
  assertEq(merged, { base: 'base', override: 'hook', inp: 'dflt' }, 'resolveInputs: doc.vars + input defaults + initialVars merge order')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
