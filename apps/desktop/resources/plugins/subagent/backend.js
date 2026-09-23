// subagent/backend.js — UI-facing services (plain ESM).
//
// The plugin.config occupant (preset CRUD + max-concurrent) talks to this pack
// through ctx.host.call(method, args). Both services are thin wrappers over the
// slug-bound host config services:
//   getConfig → hostCall('getPluginConfig', {})       → own config object
//   setConfig → hostCall('setPluginConfig', { patch }) → merged own config
//
// Host config services are slug-bound by the bridge, so the pack can only ever
// read/write its own config.json. No agent tools here (the model-facing surface
// lives in pi-extension.js).
//
// The two lifecycle services below route the host's generic cross-pack hooks
// (`packHooks.ts` → invokeServiceByName) into the SAME module instance the
// pi-extension uses, so plugin disable/uninstall and session delete can reach
// the running subagent managers instead of a host-side copy that no longer exists.

import { cancelAndDrainAll, clearSession } from './pi-extension.js'

export function register(bridge) {
  bridge.registerService('getConfig', () => bridge.host.call('getPluginConfig', {}))

  bridge.registerService('setConfig', (args) => {
    const patch = args && typeof args === 'object' ? (args.patch ?? args.config) : undefined
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('setConfig requires a patch object')
    }
    return bridge.host.call('setPluginConfig', { patch })
  })

  bridge.registerService('cancelAndDrain', (args) =>
    cancelAndDrainAll(args && typeof args.reason === 'string' ? args.reason : 'cancelled'),
  )

  bridge.registerService('clearSession', (args) =>
    clearSession(args && typeof args.sessionId === 'string' ? args.sessionId : null),
  )
}
