// packHooks — host → pack lifecycle hooks over the generic cross-pack service
// seam (`bridge.registerService` ↔ `invokeServiceByName`).
//
// Subagents are pack-owned: the running managers live inside the subagent
// pack's module state (pi-extension.js), not in a host store. The host can
// therefore only reach them by asking the pack — these are the two hooks the
// host lifecycle needs (plugin disable/uninstall drain, session delete clear).
//
// Fail-closed by design: when no enabled pack provides the service (pack
// disabled, uninstalled, or never loaded) the call rejects, we log ONCE per
// service and resolve. A missing pack must never fail a plugin removal or a
// session delete.
import { invokeServiceByName } from '../plugins/hostBridge'

const warned = new Set<string>()

async function callPackService(name: string, args: unknown): Promise<void> {
  try {
    await invokeServiceByName(name, args)
  } catch (e) {
    if (!warned.has(name)) {
      warned.add(name)
      console.warn(
        `[packHooks] ${name} unavailable (no enabled pack provides it): ${
          e instanceof Error ? e.message : String(e)
        }`,
      )
    }
  }
}

/** Cancel + drain every running subagent (all sessions). Pack-owned managers. */
export async function cancelAndDrainAll(reason: string): Promise<void> {
  await callPackService('cancelAndDrain', { reason })
}

/** Drop one session's subagent run context without draining (session delete). */
export async function clearSession(sessionId: string): Promise<void> {
  await callPackService('clearSession', { sessionId })
}
