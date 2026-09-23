/**
 * Author-time dry-run of plugin ui/client.js.
 * Sync. No fs, no electron, no React package, no SlotHost, no evaluator import.
 *
 * Seat names: pluginSeats.ts (keep SlotHost V1_CHILDREN in sync).
 */
import { LIST_PLUGIN_SEATS, V1_PLUGIN_SEATS } from './pluginSeats'

export { V1_PLUGIN_SEATS }

function noop(): void {}

const ReactStub = {
  createElement: () => null,
  useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, noop],
  useEffect: noop,
  useLayoutEffect: noop,
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
  useRef: (v: unknown) => ({ current: v }),
}

// ponytail: antd is only stubbed for the author-time dry-run; the real antd
// arrives as the `antd` closure symbol at runtime (pluginUiLoader imports it).
// Every property is a no-op component so `antd.Button`/destructuring validate.
const AntdStub = new Proxy(
  function AntdStub(): null {
    return null
  },
  {
    get: (_t, prop) => (prop === 'then' ? undefined : (() => null)),
    apply: () => null,
  },
)

function isDynamicPlugin(value: unknown): boolean {
  if (typeof value === 'function') return true
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { apply?: unknown }).apply === 'function'
  )
}

export function validateClientJs(clientJs: string): void {
  const parameters = [
    'React',
    'antd',
    'console',
    'styles',
    'host',
    'harness',
    'require',
    'process',
    'Buffer',
    'fetch',
    'setTimeout',
    'setInterval',
    'clearTimeout',
    'clearInterval',
  ]
  let factory: (...args: unknown[]) => unknown
  try {
    factory = new Function(
      ...parameters,
      `return (() => {\n${clientJs}\n})()`,
    ) as (...args: unknown[]) => unknown
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(
        `clientJs syntax: ${error.message}\n` +
          'The browser half is plain JavaScript (no JSX, no TypeScript); build elements with React.createElement.',
      )
    }
    throw error
  }

  const styles = { insert: () => noop }
  // PORT A dry-run stub: the real host.call routes to this pack's backend
  // service via plugins:call; at author time no backend exists, so resolve a
  // benign success envelope instead of rejecting so a client.js that probes
  // the port still evaluates.
  const host = { call: () => Promise.resolve({ ok: true, value: undefined }) }
  const harness = new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`harness.${String(prop)} belongs to the HOST half`)
      },
    },
  )
  const requireTrap = (): never => {
    throw new Error('require is not available in a dynamic client half')
  }
  const fetchStub = (): Promise<never> => Promise.reject(new Error('fetch stubbed at author time'))

  let returned: unknown
  try {
    returned = factory(
      ReactStub,
      AntdStub,
      console,
      styles,
      host,
      harness,
      requireTrap,
      undefined,
      undefined,
      fetchStub,
      noop,
      noop,
      noop,
      noop,
    )
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(
        `clientJs syntax: ${error.message}\n` +
          'The browser half is plain JavaScript (no JSX, no TypeScript); build elements with React.createElement.',
      )
    }
    const msg = error instanceof Error ? error.message : String(error)
    if (/await is only valid|Unexpected reserved word/.test(msg)) {
      throw new Error('clientJs must be sync; no top-level await')
    }
    throw new Error(`clientJs apply() threw: ${msg}`)
  }

  if (returned !== undefined && typeof (returned as Promise<unknown>)?.then === 'function') {
    throw new Error('clientJs must be sync; no top-level await')
  }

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

  let calls = 0
  const register = (options: { name?: string; id?: string }, _component: unknown): (() => void) => {
    const name = options?.name ?? ''
    if (!V1_PLUGIN_SEATS.includes(name)) {
      throw new Error(
        `slot "${name}" is not declared — v1 seats: ${V1_PLUGIN_SEATS.join(', ')}`,
      )
    }
    if (LIST_PLUGIN_SEATS.has(name) && !options.id) {
      throw new Error(`list slot "${name}" requires options.id`)
    }
    calls += 1
    return noop
  }
  const ctx = {
    slots: { register },
    // Dry-run stub: real translation resolves at runtime via i18n.ts overlay.
    t: (key: string, _vars?: Record<string, string | number>): string => key,
    // PORT A dry-run stub: real ctx.host.call routes to this pack's backend
    // service via plugins:call. Author time has no backend, so resolve a benign
    // success envelope (Value is undefined) instead of failing the dry-run.
    host: { call: async (): Promise<{ ok: true; value: undefined }> => ({ ok: true, value: undefined }) },
  }

  try {
    if (typeof returned === 'function') returned(ctx)
    else (returned as { apply: (c: unknown) => unknown }).apply(ctx)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('is not declared') || msg.includes('requires options.id')) throw error
    throw new Error(`clientJs apply() threw: ${msg}`)
  }

  if (calls === 0) {
    throw new Error('clientJs apply() never called ctx.slots.register')
  }
}
