import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { pluginEvents, PLUGIN_EVENT_CHANNEL } = await import('./pluginEvents.ts')
const { evaluatePluginEvent } = await import('./bridgePolicy.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

function fakeWc() {
  return {
    destroyed: false,
    sent: [],
    isDestroyed() {
      return this.destroyed
    },
    send(channel, payload) {
      this.sent.push({ channel, payload })
    },
    once(event, cb) {
      this._destroyedCbs = this._destroyedCbs ?? []
      this._destroyedCbs.push(cb)
    },
  }
}

// ── allowlist gate ──
check(evaluatePluginEvent('agent:done') === 'allow', 'agent:done allow')
check(evaluatePluginEvent('todo:updated') === 'allow', 'todo:updated allow')
check(evaluatePluginEvent('plugin:enabled') === 'allow', 'plugin:enabled allow')
check(evaluatePluginEvent('plugin:disabled') === 'allow', 'plugin:disabled allow')
check(evaluatePluginEvent('agent:secret') === 'deny', 'unlisted event deny')
check(evaluatePluginEvent('') === 'deny', 'empty event deny')

// ── bus: session + event filtered, only subscribers ──
const a = fakeWc()
const b = fakeWc()
const c = fakeWc()
pluginEvents.subscribe('s1', a, ['agent:done'])
pluginEvents.subscribe('s2', b, ['agent:done'])
pluginEvents.subscribe('s1', c, ['agent:done'], true)

pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'r1', ok: true })
check(a.sent.length === 1, 'subscriber s1 got event')
check(a.sent[0].channel === PLUGIN_EVENT_CHANNEL, 'channel is plugin:event')
check(a.sent[0].payload.event === 'agent:done', 'envelope carries event name')
check(a.sent[0].payload.payload.runId === 'r1', 'envelope carries payload')
check(b.sent.length === 0, 'other session got nothing')
check(c.sent.length === 1, 'non-excluding subscriber got main run')

// subagent runId → excludeSubagent subscriber skipped, plain subscriber still gets it
a.sent.length = 0
c.sent.length = 0
pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'sub_x', ok: true })
check(c.sent.length === 0, 'excludeSubagent skips sub_ runId')
check(a.sent.length === 1, 'plain subscriber still gets subagent event')

// payload.isSubagent flag path
c.sent.length = 0
pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'r1', isSubagent: true })
check(c.sent.length === 0, 'excludeSubagent skips isSubagent flag')

// unlisted event never delivered even if subscribed directly
pluginEvents.subscribe('s1', a, ['agent:secret'])
a.sent.length = 0
pluginEvents.emit('agent:secret', { sessionId: 's1' })
check(a.sent.length === 1, 'bus itself does not gate (IPC gate does)')

// unsubscribe: only listed events removed, rest kept
pluginEvents.unsubscribe('s1', a, ['agent:secret'])
a.sent.length = 0
pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'r1', ok: true })
check(a.sent.length === 1, 'agent:done kept after partial unsubscribe')
pluginEvents.unsubscribe('s1', a, ['agent:done'])
a.sent.length = 0
pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'r1', ok: true })
check(a.sent.length === 0, 'full unsubscribe stops delivery')

// destroyed wc dropped
pluginEvents.subscribe('s1', a, ['agent:done'])
a.destroyed = true
pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'r1', ok: true })
check(a.sent.length === 0, 'destroyed webContents skipped')

// destroyed cleanup: once-handler unsubscribes across all sessions, bound once per wc
const d = fakeWc()
pluginEvents.subscribe('s1', d, ['agent:done'])
pluginEvents.subscribe('s2', d, ['agent:done'])
check(d._destroyedCbs.length === 1, 'destroyed cleanup bound once per wc')
for (const cb of d._destroyedCbs) cb()
d.sent.length = 0
pluginEvents.emit('agent:done', { sessionId: 's1', runId: 'r1', ok: true })
check(d.sent.length === 0, 'destroyed cleanup unsubscribes all sessions')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
