import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { coalesceAssistantDelta } from '../hooks/useAgentBridge.ts'

const here = dirname(fileURLToPath(import.meta.url))
const markdownSrc = readFileSync(join(here, 'Markdown.tsx'), 'utf8')
const bubbleSrc = readFileSync(join(here, 'MessageBubble.tsx'), 'utf8')
const railSrc = readFileSync(join(here, 'TurnProcessRail.tsx'), 'utf8')
const sessionCtxSrc = readFileSync(join(here, '../state/SessionContext.tsx'), 'utf8')
const bridgeSrc = readFileSync(join(here, '../hooks/useAgentBridge.ts'), 'utf8')

// 1. Markdown memo + hoisted remarkPlugins array
assert(markdownSrc.includes('const REMARK_PLUGINS = [remarkGfm]'), 'Markdown missing module-level REMARK_PLUGINS')
assert(markdownSrc.includes('remarkPlugins={REMARK_PLUGINS}'), 'Markdown not using hoisted REMARK_PLUGINS')
assert(/export const Markdown = memo\(/.test(markdownSrc), 'Markdown must be wrapped with React.memo')

// 2. MessageBubble & TurnProcessRail memoized
assert(/export default memo\(MessageBubble\)/.test(bubbleSrc), 'MessageBubble must export memo(MessageBubble)')
assert(/export const TurnProcessRail = memo\(/.test(railSrc), 'TurnProcessRail must be wrapped with React.memo')

// 3. SessionContext stabilizes dispatch via useCallback([], storeRef) and memoizes Provider value
assert(sessionCtxSrc.includes('const dispatch: Dispatch<SessionAction> = useCallback('), 'SessionContext dispatch must use useCallback')
assert(sessionCtxSrc.includes('const contextValue = useMemo('), 'SessionContext Provider value must use useMemo')

// 4. useAgentBridge coalesces live assistant_text deltas and flushes before non-delta events & on cleanup
assert(bridgeSrc.includes('export function coalesceAssistantDelta('), 'useAgentBridge missing coalesceAssistantDelta')
assert(bridgeSrc.includes("if (event.kind !== 'assistant_text') flushPendingDeltas()"), 'useAgentBridge must flush before non-assistant_text events')
assert(bridgeSrc.includes('flushPendingDeltas()\n      unsubRef.current?.()'), 'useAgentBridge must flush on effect cleanup')

// 5. Runtime coalescing contract: 100 incremental delta events merge into 1 exact concatenated event
let acc = undefined
let expected = ''
for (let i = 0; i < 100; i++) {
  const chunk = `tok${i} `
  expected += chunk
  acc = coalesceAssistantDelta(acc, {
    sessionId: 's-1',
    runId: 'r-1',
    turnId: 't-1',
    kind: 'assistant_text',
    text: chunk,
    ts: 1000 + i,
  })
}
assert.equal(acc.text, expected, '100 coalesced chunks must equal exact concatenation')
assert.equal(acc.sessionId, 's-1')
assert.equal(acc.runId, 'r-1')
assert.equal(acc.turnId, 't-1')
assert.equal(acc.ts, 1099)

console.log('PASS streamPerf.selfcheck.mjs (all static + 100-delta runtime checks passed)')
