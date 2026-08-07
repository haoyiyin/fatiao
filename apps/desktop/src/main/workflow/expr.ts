import type { ValueRef } from './schema'

// ── Runtime context passed to every node execution ──

export type RuntimeCtx = {
  vars: Record<string, unknown>
  lastResult: unknown
  nodeOutputs: Record<string, unknown>
  /** Workflow-level cancel signal (undefined when no cancellation wired). */
  signal?: AbortSignal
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

// ── Recursively resolve ValueRefs inside args (tool/code/action args) ──

const MAX_RESOLVE_DEPTH = 3

function isValueRef(val: unknown): val is ValueRef {
  if (val == null || typeof val !== 'object') return false
  const src = (val as Record<string, unknown>).src
  return (
    src === 'literal' ||
    src === 'var' ||
    src === 'lastResult' ||
    src === 'nodeResult'
  )
}

export function resolveArgsRefs(
  args: Record<string, unknown>,
  ctx: RuntimeCtx,
): Record<string, unknown> {
  const seen = new Set<unknown>()

  function walk(val: unknown, depth: number): unknown {
    if (depth > MAX_RESOLVE_DEPTH) return val
    if (isValueRef(val)) {
      if (seen.has(val)) return undefined // cycle guard
      seen.add(val)
      const resolved = resolveValueRef(val, ctx)
      // If resolved value itself contains ValueRefs, recurse
      if (resolved != null && typeof resolved === 'object' && !Array.isArray(resolved)) {
        return walk(resolved, depth + 1)
      }
      return resolved
    }
    if (Array.isArray(val)) {
      return val.map((v) => walk(v, depth + 1))
    }
    if (val != null && typeof val === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = walk(v, depth + 1)
      }
      return out
    }
    return val
  }

  return walk(args, 0) as Record<string, unknown>
}

// ── Resolve doc-level inputs against provided initial vars ──

export function resolveInputs(
  inputs: Array<{ name: string; schema?: unknown; default?: unknown }> | undefined,
  providedVars: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!inputs || inputs.length === 0) return out
  for (const inp of inputs) {
    if (inp.name in providedVars) {
      out[inp.name] = providedVars[inp.name]
    } else if ('default' in inp) {
      out[inp.name] = inp.default
    }
  }
  return out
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
