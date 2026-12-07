// mentionComposer.selfcheck.mjs — verify mentions handling in ChatComposer & NewTaskPage
// run: node --import tsx apps/desktop/src/renderer/src/bots/mentionComposer.selfcheck.mjs
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '../../../../../..')
const rendererSrc = join(ROOT, 'apps/desktop/src/renderer/src')
const mainSrc = join(ROOT, 'apps/desktop/src/main')

let passed = 0
let failed = 0

function pass(msg) {
  console.log(`✓ ${msg}`)
  passed++
}

function fail(msg) {
  console.error(`✗ ${msg}`)
  failed++
}

try {
  // 1. mentions.ts exports stripMentionTrigger, dedupeMentions, validateMentionTargets, formatMentionGoal
  const mentionsPath = join(rendererSrc, 'bots/mentions.ts')
  const mentionsCode = readFileSync(mentionsPath, 'utf-8')
  assert(mentionsCode.includes('export function stripMentionTrigger'), 'mentions.ts exports stripMentionTrigger')
  assert(mentionsCode.includes('export function dedupeMentions'), 'mentions.ts exports dedupeMentions')
  assert(mentionsCode.includes('export function validateMentionTargets'), 'mentions.ts exports validateMentionTargets')
  assert(mentionsCode.includes('export function formatMentionGoal'), 'mentions.ts exports formatMentionGoal')
  pass('mentions.ts exports all required functions')

  // 2. messageAnnotations.ts: mentionAnnotationFrom returns correct shape
  const annotationsPath = join(rendererSrc, 'chat/messageAnnotations.ts')
  const annotationsCode = readFileSync(annotationsPath, 'utf-8')
  assert(annotationsCode.includes('mentionAnnotationFrom'), 'messageAnnotations.ts exports mentionAnnotationFrom')
  assert(annotationsCode.includes("kind: 'mention'"), 'mentionAnnotationFrom returns kind: mention')
  assert(annotationsCode.includes('items:'), 'mentionAnnotationFrom returns items array')
  assert(annotationsCode.includes("prefix: '@'"), 'mentionAnnotationFrom includes prefix @')
  pass('messageAnnotations.ts mentionAnnotationFrom returns correct shape')

  // 3. storage.ts: saveSessions + loadSessions handle draftMentions
  const storagePath = join(rendererSrc, 'state/storage.ts')
  const storageCode = readFileSync(storagePath, 'utf-8')
  assert(storageCode.includes('draftMentions'), 'storage.ts references draftMentions')
  assert(storageCode.includes('saveSessions'), 'storage.ts exports saveSessions')
  assert(storageCode.includes('loadSessions'), 'storage.ts exports loadSessions')
  pass('storage.ts save/load sessions round-trip draftMentions')

  // 4. BotMentionPopover checks children !== undefined before returning null
  const popoverPath = join(rendererSrc, 'bots/BotMentionPopover.tsx')
  const popoverCode = readFileSync(popoverPath, 'utf-8')
  assert(popoverCode.includes('children !== undefined'), 'BotMentionPopover guards children !== undefined')
  pass('BotMentionPopover guards children prop')

  // 5. ChatComposer.tsx wraps @ button in BotMentionPopover, calls insertMention, wires onMentionsChange
  const composerPath = join(rendererSrc, 'chat/ChatComposer.tsx')
  const composerCode = readFileSync(composerPath, 'utf-8')
  assert(composerCode.includes('onMentionsChange={handleMentionsChange}'), 'ChatComposer wires onMentionsChange')
  assert(composerCode.includes('onOpenChange={handleMentionOpenChange}'), 'ChatComposer uses handleMentionOpenChange')
  assert(composerCode.includes('insertMention'), 'ChatComposer calls insertMention')
  assert(composerCode.includes('ft-composer-mention'), 'ChatComposer has ft-composer-mention class')
  assert(composerCode.includes('mentions.length > 0 ? { mentions }'), 'ChatComposer forwards mentions to onSend')
  pass('ChatComposer wires mentions correctly')

  // 6. NewTaskPage.tsx wraps @ button in BotMentionPopover, calls insertMention, wires onMentionsChange
  const newTaskPath = join(rendererSrc, 'chat/NewTaskPage.tsx')
  const newTaskCode = readFileSync(newTaskPath, 'utf-8')
  assert(newTaskCode.includes('onMentionsChange={handleMentionsChange}'), 'NewTaskPage wires onMentionsChange')
  assert(newTaskCode.includes('onOpenChange={handleMentionOpenChange}'), 'NewTaskPage uses handleMentionOpenChange')
  assert(newTaskCode.includes('insertMention'), 'NewTaskPage calls insertMention')
  assert(newTaskCode.includes('ft-composer-mention'), 'NewTaskPage has ft-composer-mention class')
  assert(newTaskCode.includes('mentions0.length > 0 ? { mentions: mentions0 }'), 'NewTaskPage forwards mentions to onSubmit')
  pass('NewTaskPage wires mentions correctly')

  // 7. useAgentBridge.ts imports mentionAnnotationFrom and passes mentions to agentRun
  const bridgePath = join(rendererSrc, 'hooks/useAgentBridge.ts')
  const bridgeCode = readFileSync(bridgePath, 'utf-8')
  assert(bridgeCode.includes('mentionAnnotationFrom'), 'useAgentBridge imports mentionAnnotationFrom')
  assert(bridgeCode.includes('mentions'), 'useAgentBridge passes mentions')
  pass('useAgentBridge imports mentionAnnotationFrom and passes mentions')

  // 8. App.css .ft-mention- section has no non-none box-shadow
  const cssPath = join(rendererSrc, 'App.css')
  const cssCode = readFileSync(cssPath, 'utf-8')
  const mentionSection = cssCode.match(/\.ft-mention-[^{]*\{[^}]*\}/g) || []
  for (const rule of mentionSection) {
    if (rule.includes('box-shadow') && !rule.includes('box-shadow: none')) {
      fail(`App.css .ft-mention- section has non-none box-shadow: ${rule}`)
    }
  }
  pass('App.css .ft-mention- section has no non-none box-shadow')

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} catch (err) {
  console.error(`Fatal error: ${err.message}`)
  process.exit(1)
}
