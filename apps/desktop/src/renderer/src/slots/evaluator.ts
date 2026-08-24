/**
 * Dynamic plugin client half. Pattern ported from
 * deepseek-harness packages/extensions/cordis-client-runner/src/client/evaluator.ts
 * (MIT, Copyright (c) 2026 DeepSeek). Not the whole runner.
 *
 * Plugin JS shares the renderer world. window.api is reachable. Traps are
 * teaching redirects, not a security boundary.
 */

export interface EvaluatedPlugin {
  name?: string
  inject?: string[]
  apply: (ctx: unknown, config?: unknown) => unknown
}

export type EvaluatedHalf = EvaluatedPlugin | ((ctx: unknown) => unknown)

export const DYNAMIC_CLIENT_REDIRECTS: Readonly<Record<string, string>> = {
  require:
    'modules cannot be imported here. React arrives as the `React` closure symbol; everything else goes through ctx.slots or window.api.',
}

function closureTraps(): Record<string, () => never> {
  const traps: Record<string, () => never> = {}
  for (const [name, redirect] of Object.entries(DYNAMIC_CLIENT_REDIRECTS)) {
    traps[name] = (): never => {
      throw new Error(`${name} is not available in a dynamic client half — ${redirect}`)
    }
  }
  return traps
}

function harnessTrap(): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(
          `harness.${String(prop)} belongs to the HOST half. Fatiao v1 has no host half — do the work in apply(ctx) or window.api.`,
        )
      },
    },
  )
}

export class PluginStyles {
  private readonly tags = new Set<{ remove(): void }>()
  private readonly pluginId: string

  constructor(pluginId: string) {
    this.pluginId = pluginId
  }

  insert(css: string): () => void {
    if (typeof css !== 'string') throw new Error('styles.insert(css) needs a CSS string')
    const doc = (globalThis as { document?: Document }).document
    if (!doc?.createElement || !doc.head) {
      return () => {}
    }
    const tag = doc.createElement('style')
    tag.dataset.dyn = this.pluginId
    tag.textContent = css
    doc.head.append(tag)
    this.tags.add(tag)
    return () => {
      this.tags.delete(tag)
      tag.remove()
    }
  }

  get count(): number {
    return this.tags.size
  }

  dispose(): void {
    for (const tag of this.tags) tag.remove()
    this.tags.clear()
  }
}

function taggedConsole(pluginId: string, noteError?: (message: string) => void): Console {
  const tag = `[plugin:${pluginId}]`
  const forward = (level: 'log' | 'info' | 'warn' | 'error' | 'debug') =>
    (...args: unknown[]): void => {
      console[level](tag, ...args)
      if (level === 'error' && noteError) {
        const text = args
          .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : String(a)))
          .join(' ')
          .slice(0, 500)
        noteError(text)
      }
    }
  return {
    ...console,
    log: forward('log'),
    info: forward('info'),
    warn: forward('warn'),
    error: forward('error'),
    debug: forward('debug'),
  }
}

/**
 * Shallow-clone React with useEffect/useLayoutEffect wrapped so a plugin's
 * effect throw lands in the tagged console (or noteError) instead of becoming
 * a renderer uncaught exception. Host React object is left untouched; missing
 * hooks on a stub stay missing.
 */
export function instrumentReact(
  React: unknown,
  noteError?: (message: string) => void,
): unknown {
  const input = React as Record<string, unknown>
  const out: Record<string, unknown> = { ...input }
  const report = (where: string, error: unknown): void => {
    console.error(`[plugin effect:${where}]`, error)
    noteError?.(error instanceof Error ? error.message : String(error))
  }
  for (const name of ['useEffect', 'useLayoutEffect']) {
    const original = input[name]
    if (typeof original !== 'function') continue
    out[name] = (fn: unknown, ...rest: unknown[]): unknown => {
      const wrapped = (): unknown => {
        try {
          const cleanup = (fn as () => unknown)()
          if (typeof cleanup !== 'function') return cleanup
          return (): unknown => {
            try {
              return (cleanup as () => unknown)()
            } catch (error) {
              report(`${name} cleanup`, error)
              return undefined
            }
          }
        } catch (error) {
          report(name, error)
          return undefined
        }
      }
      return (original as (...a: unknown[]) => unknown)(wrapped, ...rest)
    }
  }
  return out
}

export function isDynamicPlugin(value: unknown): value is EvaluatedHalf {
  if (typeof value === 'function') return true
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === 'function'
  )
}

export async function evaluateClientHalf(
  pluginId: string,
  clientCode: string,
  env: { React: unknown; antd?: unknown; noteError?: (message: string) => void },
  styles: PluginStyles,
  fatiao?: unknown,
): Promise<EvaluatedHalf> {
  const traps = closureTraps()
  const parameters = ['React', 'antd', 'console', 'styles', 'host', 'harness', ...Object.keys(traps), 'process', 'Buffer', 'fatiao']
  let closure: (...args: unknown[]) => Promise<unknown>
  try {
    const factory = new Function(...parameters, `return (async () => {\n${clientCode}\n})()`)
    closure = factory as (...args: unknown[]) => Promise<unknown>
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new Error(
      `client half failed to parse: ${error.message}\n` +
        'The browser half is plain JavaScript (no JSX, no TypeScript); build elements with React.createElement.',
    )
  }

  const host = {
    call: (): Promise<never> => Promise.reject(new Error('no host half')),
  }

  const pluginReact = env.React ? instrumentReact(env.React, env.noteError) : env.React
  const returned = await closure(
    pluginReact,
    env.antd,
    taggedConsole(pluginId, env.noteError),
    styles,
    host,
    harnessTrap(),
    ...Object.values(traps),
    undefined,
    undefined,
    fatiao,
  )

  if (!isDynamicPlugin(returned)) {
    if (returned === undefined) {
      throw new Error(
        'client half returned `undefined` — did you forget `return`?\n' +
          "  ✓ return (ctx) => { … }\n" +
          "  ✓ return { name: '…', inject: ['slots'], apply(ctx) { … } }",
      )
    }
    throw new Error('client half must `return` a plugin: a function, or an object with an `apply(ctx)` method')
  }
  return returned
}
