// #281 — agent bubble chrome removal selfcheck.
// Verifies that assistant logo/name are structurally removed from MessageBubble and MessageList.
// run: node --import tsx apps/desktop/src/renderer/src/chat/agentBubbleChrome.selfcheck.mjs

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = process.cwd()

let passCount = 0
let failCount = 0

function assert(name, condition) {
  if (condition) {
    passCount++
    console.log(`PASS: ${name}`)
  } else {
    failCount++
    console.error(`FAIL: ${name}`)
  }
}

// Read source files
const messageBubblePath = join(repoRoot, 'apps/desktop/src/renderer/src/chat/MessageBubble.tsx')
const messageListPath = join(repoRoot, 'apps/desktop/src/renderer/src/chat/MessageList.tsx')

const messageBubbleContent = readFileSync(messageBubblePath, 'utf-8')
const messageListContent = readFileSync(messageListPath, 'utf-8')

// Assertion 1: MessageBubble assistant branch must NOT render ft-assistant-avatar
const hasAvatarInAssistantBranch = /ft-assistant-avatar/.test(messageBubbleContent)
assert('MessageBubble assistant branch does not render ft-assistant-avatar', !hasAvatarInAssistantBranch)

// Assertion 2: MessageBubble assistant branch must NOT render ft-bubble-name in assistant context
// Count occurrences of ft-bubble-name in assistant block - should be 0 for assistant
const assistantBlockMatch = messageBubbleContent.match(/if \(isAssistant\) \{[\s\S]*?\n\s*\}/)
if (assistantBlockMatch) {
  const assistantBlock = assistantBlockMatch[0]
  const hasNameInAssistant = /<div className="ft-bubble-name">/.test(assistantBlock)
  assert('MessageBubble assistant block does not render ft-bubble-name', !hasNameInAssistant)
} else {
  assert('MessageBubble assistant block found', false)
}

// Assertion 3: MessageList pending row must NOT render ft-assistant-avatar
const hasAvatarInPending = /ft-assistant-avatar/.test(messageListContent)
assert('MessageList pending row does not render ft-assistant-avatar', !hasAvatarInPending)

// Assertion 4: MessageList pending row must NOT render ft-bubble-name
const hasNameInPending = /<div className="ft-bubble-name">\{t\(locale,\s*'chat\.name\.assistant'\)\}<\/div>/.test(messageListContent)
assert('MessageList pending row does not render ft-bubble-name', !hasNameInPending)

// Assertion 5: MessageBubble must NOT import logo
const hasLogoImport = /import.*logo.*from.*assets\/logo\.png/.test(messageBubbleContent)
assert('MessageBubble does not import logo', !hasLogoImport)

// Assertion 6: MessageList must NOT import logo
const hasLogoImportInList = /import.*logo.*from.*assets\/logo\.png/.test(messageListContent)
assert('MessageList does not import logo', !hasLogoImportInList)

// Assertion 7: Assistant content markers must still exist (thinking, tool rows, body)
const hasThinkingBlock = /ft-assistant-thinking/.test(messageBubbleContent)
assert('Assistant thinking block still exists', hasThinkingBlock)

const hasToolCallRow = /ToolCallRow/.test(messageBubbleContent)
assert('Tool call rows still exist', hasToolCallRow)

const hasBodyBlock = /bodyBlock|AssistantAnswer/.test(messageBubbleContent)
assert('Assistant body block still exists', hasBodyBlock)

// Assertion 8: Actions/markers must still exist
const hasActions = /ft-bubble-actions/.test(messageBubbleContent)
assert('Assistant actions still exist', hasActions)

// Assertion 9: MessageBubble must NOT have showAvatar prop in interface
const hasShowAvatarProp = /interface MessageBubbleProps[\s\S]*?showAvatar\?:/.test(messageBubbleContent)
assert('MessageBubble does not have showAvatar prop', !hasShowAvatarProp)

// Assertion 10: MessageBubble function signature must NOT include showAvatar
const hasShowAvatarParam = /function MessageBubble\([^)]*showAvatar/.test(messageBubbleContent)
assert('MessageBubble function does not have showAvatar param', !hasShowAvatarParam)

// Assertion 11: MessageList must NOT compute isConsecutiveAssistant
const hasIsConsecutiveAssistant = /isConsecutiveAssistant/.test(messageListContent)
assert('MessageList does not compute isConsecutiveAssistant', !hasIsConsecutiveAssistant)

// Assertion 12: MessageList must NOT pass showAvatar to MessageBubble
const hasShowAvatarPropPass = /showAvatar=/.test(messageListContent)
assert('MessageList does not pass showAvatar prop', !hasShowAvatarPropPass)

// Assertion 13: chat.name.assistant locale key must still exist (not deleted)
const hasNameAssistantKey = /chat\.name\.assistant/.test(messageBubbleContent)
assert('chat.name.assistant locale key still exists', hasNameAssistantKey)

console.log(`\n${passCount} passed, ${failCount} failed`)

if (failCount > 0) {
  process.exit(1)
}
