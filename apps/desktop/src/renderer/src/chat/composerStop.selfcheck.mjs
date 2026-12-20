// Run: node apps/desktop/src/renderer/src/chat/composerStop.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ChatComposer.tsx'), 'utf8')
const stopStart = src.indexOf('const handleStop = useCallback(() =>')
const stopEnd = src.indexOf('\n  const modelTaken', stopStart)
assert.ok(stopStart >= 0 && stopEnd > stopStart, 'stop handler exists')
const stop = src.slice(stopStart, stopEnd)
assert.match(stop, /submittedRef\.current/, 'Stop snapshots only the submitted run')
assert.match(stop, /editRevisionRef\.current === submitted\.revision/, 'Stop does not erase text typed after submission')
assert.match(stop, /setText\(''\)/, 'Stop clears submitted live text')
assert.match(stop, /removeAttachment\(a\.id\)/, 'Stop removes submitted attachments from live composer')
assert.match(stop, /persistDraft\(text, remaining, sid, curMentions\)/, 'Stop persists only unsent draft')
assert.match(stop, /onStop\?\.\(\)/, 'Stop still cancels host run')
assert.match(src, /onClick=\{handleStop\}/, 'Stop button uses the clearing handler')
assert.match(src, /if \(!running\) submittedRef\.current = null/, 'normal completion clears snapshot without changing composer')

// Model the revision guard: unchanged submitted body is cleared; newer draft survives.
const stopDraft = (live, submitted, revision) => revision === submitted.revision ? '' : live
assert.equal(stopDraft('', { text: 'cancelled prompt', revision: 4 }, 4), '', 'cancelled submitted text remains cleared')
assert.equal(stopDraft('new draft', { text: 'cancelled prompt', revision: 4 }, 5), 'new draft', 'newly typed draft survives Stop')
console.log('composerStop.selfcheck: PASS')
