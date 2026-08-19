import type { WebContents } from 'electron'

/**
 * Plugin event bus: session-scoped pub/sub used by the plugin host.
 *
 * Subscribers register per (sessionId, eventName); emit only pushes to
 * matching subscribers — nothing is broadcast to the whole renderer.
 * Subagent events (payload.isSubagent, or runId prefixed `sub_`) are skipped
 * for subscribers that opted out via excludeSubagent so a plugin subscribed
 * to agent:done hears the main run, not every child run.
 */

/** IPC channel carrying every bus push to the renderer. */
export const PLUGIN_EVENT_CHANNEL = 'plugin:event'

export interface PluginEventPayload {
  sessionId?: string
  runId?: string
  isSubagent?: boolean
  [key: string]: unknown
}

export interface PluginEventEnvelope {
  event: string
  payload: PluginEventPayload
  ts: number
}

/** webContents already bound to a destroyed-cleanup handler (no dup binds). */
const boundDestroyed = new WeakSet<WebContents>()

class PluginEventBus {
  // sessionId → eventName → WebContents → excludeSubagent
  private subs = new Map<string, Map<string, Map<WebContents, boolean>>>()

  /** Idempotent: re-subscribing the same wc/event pair just updates the flag. */
  subscribe(
    sessionId: string,
    wc: WebContents,
    events: string[],
    excludeSubagent = false,
  ): void {
    if (!boundDestroyed.has(wc)) {
      boundDestroyed.add(wc)
      wc.once('destroyed', () => {
        for (const sid of [...this.subs.keys()]) this.unsubscribe(sid, wc)
      })
    }
    let byEvent = this.subs.get(sessionId)
    if (!byEvent) {
      byEvent = new Map()
      this.subs.set(sessionId, byEvent)
    }
    for (const name of events) {
      let byWc = byEvent.get(name)
      if (!byWc) {
        byWc = new Map()
        byEvent.set(name, byWc)
      }
      byWc.set(wc, excludeSubagent)
    }
  }

  /** Remove wc from the given events; without events, from every event in the session. */
  unsubscribe(sessionId: string, wc: WebContents, events?: string[]): void {
    const byEvent = this.subs.get(sessionId)
    if (!byEvent) return
    const names = events ?? [...byEvent.keys()]
    for (const name of names) {
      const byWc = byEvent.get(name)
      if (!byWc) continue
      byWc.delete(wc)
      if (byWc.size === 0) byEvent.delete(name)
    }
    if (byEvent.size === 0) this.subs.delete(sessionId)
  }

  /** Push to subscribers of payload.sessionId + event. No subscribers → no-op. */
  emit(event: string, payload: PluginEventPayload): void {
    const sessionId = payload.sessionId
    if (!sessionId) return
    const byWc = this.subs.get(sessionId)?.get(event)
    if (!byWc || byWc.size === 0) return
    const isSubagent =
      payload.isSubagent === true || payload.runId?.startsWith('sub_') === true
    const envelope: PluginEventEnvelope = { event, payload, ts: Date.now() }
    for (const [wc, excludeSubagent] of byWc) {
      if (wc.isDestroyed()) {
        byWc.delete(wc)
        continue
      }
      if (isSubagent && excludeSubagent) continue
      wc.send(PLUGIN_EVENT_CHANNEL, envelope)
    }
  }
}

export const pluginEvents = new PluginEventBus()
