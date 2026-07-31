// workflow-self-check.mjs — pure node, no Electron, no ts import
// Tests expr-equivalent logic (getByPath, predicates) and documents loop-edge requirement.
// Run: node apps/desktop/scripts/workflow-self-check.mjs

let failures = 0

function assert(cond, label) {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    failures++
  } else {
    console.log(`OK: ${label}`)
  }
}

// ── getByPath (duplicated from expr.ts, same semantics) ──

function getByPath(obj, path) {
  if (path == null || path === '') return obj
  const parts = path.split('.')
  let cur = obj
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[p]
  }
  return cur
}

// ── Predicate (duplicated from expr.ts evalPredicate) ──

function evalPredicate(op, left, right) {
  switch (op) {
    case 'truthy':
      return !!left
    case 'falsy':
      return !left
    case 'eq': {
      if (typeof left === 'number' && typeof right === 'number') return left === right
      return String(left) === String(right)
    }
    case 'neq': {
      if (typeof left === 'number' && typeof right === 'number') return left !== right
      return String(left) !== String(right)
    }
    case 'gt': {
      const a = Number(left)
      const b = Number(right)
      return !Number.isNaN(a) && !Number.isNaN(b) && a > b
    }
    case 'lt': {
      const a = Number(left)
      const b = Number(right)
      return !Number.isNaN(a) && !Number.isNaN(b) && a < b
    }
    default:
      return false
  }
}

// ── getByPath tests ──

// nullish inputs
assert(getByPath(null, 'a.b') === undefined, 'getByPath null obj → undefined')
assert(getByPath(undefined, 'a') === undefined, 'getByPath undefined obj → undefined')

// empty path returns obj
assert(getByPath(42, null) === 42, 'getByPath null path → obj')
assert(getByPath('hi', '') === 'hi', 'getByPath empty path → obj')
assert(getByPath(42, undefined) === 42, 'getByPath undefined path → obj')

// shallow access
assert(getByPath({ a: 1 }, 'a') === 1, 'getByPath shallow string')
assert(getByPath({ x: 'y' }, 'x') === 'y', 'getByPath shallow string 2')

// deep access
assert(getByPath({ a: { b: { c: 99 } } }, 'a.b.c') === 99, 'getByPath deep 3 levels')
assert(getByPath({ x: { y: 'z' } }, 'x.y') === 'z', 'getByPath deep 2 levels')

// missing path
assert(getByPath({ a: 1 }, 'b') === undefined, 'getByPath missing key → undefined')
assert(getByPath({ a: { b: 1 } }, 'a.c') === undefined, 'getByPath missing deep key → undefined')

// intermediate non-object
assert(getByPath({ a: 1 }, 'a.b') === undefined, 'getByPath intermediate is number → undefined')
assert(getByPath({ a: null }, 'a.b') === undefined, 'getByPath intermediate is null → undefined')

// array index via dot (numeric string key)
assert(getByPath([10, 20, 30], '1') === 20, 'getByPath array index via dot string')

// ── Predicate tests ──

// truthy
assert(evalPredicate('truthy', true) === true, 'truthy true')
assert(evalPredicate('truthy', 1) === true, 'truthy 1')
assert(evalPredicate('truthy', 'hi') === true, 'truthy non-empty string')
assert(evalPredicate('truthy', 0) === false, 'truthy 0 → false')
assert(evalPredicate('truthy', '') === false, 'truthy empty string → false')
assert(evalPredicate('truthy', null) === false, 'truthy null → false')
assert(evalPredicate('truthy', undefined) === false, 'truthy undefined → false')

// falsy
assert(evalPredicate('falsy', false) === true, 'falsy false')
assert(evalPredicate('falsy', 0) === true, 'falsy 0')
assert(evalPredicate('falsy', '') === true, 'falsy empty string')
assert(evalPredicate('falsy', null) === true, 'falsy null')
assert(evalPredicate('falsy', 1) === false, 'falsy 1 → false')

// eq — numbers
assert(evalPredicate('eq', 5, 5) === true, 'eq numbers equal')
assert(evalPredicate('eq', 5, 6) === false, 'eq numbers not equal')

// eq — string coercion
assert(evalPredicate('eq', '5', 5) === true, 'eq string-number coercion')
assert(evalPredicate('eq', 'hello', 'hello') === true, 'eq same strings')
assert(evalPredicate('eq', 'a', 'b') === false, 'eq different strings')

// neq
assert(evalPredicate('neq', 5, 6) === true, 'neq numbers different')
assert(evalPredicate('neq', 5, 5) === false, 'neq numbers same')
assert(evalPredicate('neq', 'a', 'b') === true, 'neq strings different')

// gt
assert(evalPredicate('gt', 10, 5) === true, 'gt 10 > 5')
assert(evalPredicate('gt', 5, 10) === false, 'gt 5 > 10 → false')
assert(evalPredicate('gt', '10', '5') === true, 'gt numeric strings')
assert(evalPredicate('gt', 'abc', 5) === false, 'gt NaN left → false')
assert(evalPredicate('gt', 5, 'abc') === false, 'gt NaN right → false')

// lt
assert(evalPredicate('lt', 3, 7) === true, 'lt 3 < 7')
assert(evalPredicate('lt', 7, 3) === false, 'lt 7 < 3 → false')
assert(evalPredicate('lt', '2', '9') === true, 'lt numeric strings')
assert(evalPredicate('lt', 'abc', 5) === false, 'lt NaN left → false')

// ── Summary ──

console.log('')
console.log('loop: body edge required (runner enforced)')
console.log(`Self-check complete: ${failures} failure(s)`)

process.exit(failures > 0 ? 1 : 0)
