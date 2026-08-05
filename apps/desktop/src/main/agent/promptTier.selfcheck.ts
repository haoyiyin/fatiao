import { SYSTEM_PROMPT, SYSTEM_PROMPT_SMALL } from './systemPrompt'
import { resolvePromptTier } from './promptTier'

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

// 1. Length
assert(SYSTEM_PROMPT_SMALL.length < 2000, `SMALL length ${SYSTEM_PROMPT_SMALL.length} < 2000`)
console.log(`  SMALL=${SYSTEM_PROMPT_SMALL.length} chars, FULL=${SYSTEM_PROMPT.length} chars`)

// 2. Content checks
assert(/mode:\s*"patch"/.test(SYSTEM_PROMPT_SMALL), 'contains mode:"patch"')
assert(/禁止/.test(SYSTEM_PROMPT_SMALL) || /坏例/.test(SYSTEM_PROMPT_SMALL), 'contains 禁止 or 坏例')
assert(SYSTEM_PROMPT_SMALL.includes('ask_user_question'), 'contains ask_user_question')

// 3. Tier resolution
assert(resolvePromptTier({ provider: 'custom_xxx' }) === 'small', 'custom_xxx → small')
assert(resolvePromptTier({ provider: 'custom_ollama' }) === 'small', 'custom_ollama → small')
assert(resolvePromptTier({ provider: 'deepseek' }) === 'full', 'deepseek → full')
assert(resolvePromptTier({ provider: 'openai' }) === 'full', 'openai → full')
assert(resolvePromptTier({ provider: 'any', promptTier: 'small' }) === 'small', 'explicit small wins')
assert(resolvePromptTier({ provider: 'custom_x', promptTier: 'full' }) === 'full', 'explicit full overrides custom_')

console.log('\nAll checks PASS')
