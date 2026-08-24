/**
 * Host lifecycle events. Bus is session-scoped (pluginEvents.emit no-ops
 * without sessionId). Factory enable/disable is app-wide; UI refresh stays
 * `plugins:changed` from pluginsIpc. This module exists so a later session
 * subscriber can fatiao.on('plugin:enabled') without a deny.
 */
import { pluginEvents, type PluginEventPayload } from '../agent/pluginEvents'
import { evaluatePluginEvent } from '../agent/bridgePolicy'

export function emitPluginLifecycle(
  event: 'plugin:enabled' | 'plugin:disabled',
  payload: PluginEventPayload,
): void {
  if (evaluatePluginEvent(event) !== 'allow') return
  pluginEvents.emit(event, payload)
}
