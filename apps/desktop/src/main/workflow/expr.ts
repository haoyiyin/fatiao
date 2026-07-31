import type { ValueRef } from './schema'

// ── Runtime context passed to every node execution ──

export type RuntimeCtx = {
  vars: Record<string, unknown>
  lastResult: unknown
  nodeOutputs: Record<string, unknown>
}

// ── Optional dotted-path access ──

export function getByPath(obj: unknown, path?: string): unknown {
  if (path == null || path === '') return obj
  const parts = path.split('.')
  let cur: unknown = obj
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur
}

// ── Resolve a ValueRef to a concrete value ──

export function resolveValueRef(ref: ValueRef, ctx: RuntimeCtx): unknown {
  switch (ref.src) {
    case 'literal':
      return ref.value
    case 'var':
      return ctx.vars[ref.name]
    case 'lastResult':
      return getByPath(ctx.lastResult, ref.path)
    case 'nodeResult':
      return getByPath(ctx.nodeOutputs[ref.nodeId], ref.path)
  }
}

// ── Predicate evaluation (no eval) ──

export function evalPredicate(
  op: 'eq' | 'neq' | 'truthy' | 'falsy' | 'gt' | 'lt',
  left: unknown,
  right?: unknown,
): boolean {
  switch (op) {
    case 'truthy':
      return !!left
    case 'falsy':
      return !left
    case 'eq': {
      // loose comparison: coerce numbers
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
  }
}
