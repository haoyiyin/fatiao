// composerAndListHardening.selfcheck.mjs
// Why: hero draft must be cleared before await onSubmit (unmount must not
// write sent text back), paste must read the live selection, list observers
// must rebind empty->non-empty, QueueStrip must respect IME, ActivityPage
// must key its empty state on the filtered rows.
// Negative control: reverting any needle below makes its assertion red.
// Run: node --import tsx apps/desktop/src/renderer/src/chat/composerAndListHardening.selfcheck.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(here, p), 'utf8')
const newTask = read('NewTaskPage.tsx')
const kb = read('KbChipInput.tsx')
const ml = read('MessageList.tsx')
const qs = read('QueueStrip.tsx')
const act = read('../activity/ActivityPage.tsx')
const composer = read('ChatComposer.tsx')

let n = 0
const ok = (cond, msg) => { assert.ok(cond, msg); n++ }

// NewTaskPage: clear BEFORE await onSubmit
const clearIdx = newTask.indexOf('clearHeroDraft()\n      const ok = await onSubmit')
const submitIdx = newTask.indexOf('await onSubmit(currentTrimmed')
ok(clearIdx > 0 && submitIdx > clearIdx, 'hero draft cleared before await onSubmit')
ok(newTask.includes('heroDraftClearedRef.current = true'), 'cleared mark set before await')
ok(newTask.includes('if (!mountedRef.current) return'), 'file picker mounted guard before session/create')

// KbChipInput: live selection on paste
ok(kb.includes('window.getSelection()'), 'paste reads live selection')
ok(kb.includes('liveRange'), 'paste prefers live range over saved range')
ok(kb.includes('root.contains(liveRange.commonAncestorContainer)'), 'live range containment checked')

// MessageList: observer rebind + jump highlight cleanup + reattach guard
ok(ml.includes("active?.messages ? active.messages.length > 0 : false"), 'observer effect deps include hasMessages')
ok(ml.includes("highlightedEl?.classList.remove('ft-message-jump-hit')"), 'jump highlight removed in cleanup')
const ra = ml.slice(ml.indexOf('const scheduleReattach'), ml.indexOf('const scheduleReattach') + 700)
ok(ra.includes('if (cancelled || !stickRef.current') && ra.includes('programmaticRef.current = true'), 'scheduleReattach RAF guards and marks programmatic')
ok(ra.includes('prevScrollTopRef.current = innerEl.scrollTop'), 'scheduleReattach updates prevScrollTopRef')

// QueueStrip IME guard; empty submit does not arm skipBlur
ok(qs.includes('e.nativeEvent.isComposing || e.keyCode === 229'), 'QueueStrip Enter guarded for IME composition')
const commit = qs.slice(qs.indexOf('const commitEdit'), qs.indexOf('const commitEdit') + 700)
ok(!commit.includes('skipBlurRef.current = true'), 'empty-text submit does not arm skipBlurRef')

// ActivityPage filtered empty state + RTL logical align
ok(act.includes('visible.length === 0 && pendingCount === 0'), 'empty state keyed on filtered visible rows')
ok(!act.includes("textAlign: 'left'") && act.includes("textAlign: 'start'"), 'logical textAlign start for RTL')

// ChatComposer: prune inside lock; mid-switch ingest stashes to original session
const attach = composer.slice(composer.indexOf('const attachFiles'), composer.indexOf('const attachFiles') + 1200)
ok(attach.indexOf('withAttachLock') < attach.indexOf('pruneStagedUploads'), 'pruneStagedUploads inside withAttachLock')
ok(composer.includes('activeSessionIdRef.current !== sid'), 'mid-upload session switch detected')
ok(composer.includes('composerStash.set(sid'), 'ingested attachments stashed to original session')

console.log(`composerAndListHardening.selfcheck: ${n} assertions passed`)
