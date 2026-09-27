// Pure state machine. No electron. backend.js and the selfcheck both import it.
//
// agent:log kinds that move the pet (piSession / agentWorker emit these):
//   assistant_text / thinking → thinking
//   tool_start                → working
//   error                     → error
//   cancelled                 → idle
//   done                      → done, then idle after DONE_MS
// Anything else (queue_update, todo, context_usage, …) leaves the mood alone.
// A new runId replaces the previous one. Events still tagged with the
// previous runId are dropped, so a slow tool_end cannot repaint over a new run.

export const DONE_MS = 2400

const LABEL = {
  idle: '',
  thinking: '想',
  working: '干活',
  error: '出错',
  done: '好了',
}

export function createPetState() {
  let mood = 'idle'
  let runId = ''
  let tool = ''
  let doneTimer = null
  return {
    get() {
      return { mood, label: mood === 'working' && tool ? tool : LABEL[mood] }
    },
    onLog(event, now = Date.now()) {
      if (!event || typeof event.kind !== 'string') return null
      if (typeof event.runId === 'string' && event.runId) {
        const startsRun = event.kind === 'assistant_text' || event.kind === 'thinking' || event.kind === 'tool_start'
        if (runId && event.runId !== runId && !startsRun) return null
        if (startsRun) runId = event.runId
      }
      const kind = event.kind
      if (kind === 'assistant_text' || kind === 'thinking') mood = 'thinking'
      else if (kind === 'tool_start') {
        mood = 'working'
        const name = event.call && typeof event.call.name === 'string' ? event.call.name : ''
        tool = name.slice(0, 16)
      } else if (kind === 'error') mood = 'error'
      else if (kind === 'cancelled') { mood = 'idle'; tool = '' }
      else if (kind === 'done') mood = 'done'
      else return null
      if (doneTimer) { clearTimeout(doneTimer); doneTimer = null }
      if (mood === 'done') {
        doneTimer = setTimeout(() => { mood = 'idle'; tool = '' }, DONE_MS)
      }
      return { mood, at: now }
    },
    stop() {
      if (doneTimer) clearTimeout(doneTimer)
      doneTimer = null
    },
  }
}
