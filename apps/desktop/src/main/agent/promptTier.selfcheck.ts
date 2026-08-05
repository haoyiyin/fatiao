import { SYSTEM_PROMPT, SYSTEM_PROMPT_SMALL, buildSystemPrompt } from './systemPrompt'
import { resolvePromptTier } from './promptTier'
import { detectShellRuntime, type ShellRuntime } from './shellDetect'

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

// 1. Base length (room for runtime append)
assert(SYSTEM_PROMPT_SMALL.length < 2000, `SMALL base length ${SYSTEM_PROMPT_SMALL.length} < 2000`)
console.log(`  SMALL_base=${SYSTEM_PROMPT_SMALL.length} chars, FULL_base=${SYSTEM_PROMPT.length} chars`)

// 2. Content checks on base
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

// 4. Built prompts: runtime + shell probe
const fixture: ShellRuntime = {
  platform: 'win32',
  arch: 'x64',
  shellPath: 'C:\\\\Program Files\\\\Git\\\\bin\\\\bash.exe',
  shellSource: 'git-bash',
  note: 'bash tool host=Git Bash/MSYS-style; native Win cmds: powershell.exe/cmd.exe inside bash',
}
const smallBuilt = buildSystemPrompt('small', fixture)
const fullBuilt = buildSystemPrompt('full', fixture)
console.log(`  SMALL_built=${smallBuilt.length} chars, FULL_built=${fullBuilt.length} chars`)
assert(smallBuilt.length < 2000, `built SMALL length ${smallBuilt.length} < 2000`)
assert(/probe bash first/i.test(smallBuilt), 'small built has probe bash first')
assert(/powershell\.exe/i.test(smallBuilt), 'small built mentions powershell.exe')
assert(/never claim no-shell/i.test(smallBuilt), 'small built: never claim no-shell')
assert(/platform: win32/.test(fullBuilt), 'full built has platform: win32')
assert(/Runtime env/.test(fullBuilt), 'full built has Runtime env')
assert(/powershell\.exe/i.test(fullBuilt), 'full built mentions powershell.exe')
assert(/禁止.*没有 shell|未失败的 tool|no-shell|没有 shell/i.test(fullBuilt), 'full built: no invented no-shell rule')
assert(smallBuilt.includes('win32/x64'), 'small built includes platform/arch')

// 5. detectShellRuntime smoke
const live = detectShellRuntime()
assert(live.platform === process.platform, 'detect platform matches process.platform')
assert(typeof live.note === 'string' && live.note.length > 0, 'detect note non-empty')
assert(live.shellSource === 'none' || typeof live.shellPath === 'string', 'detect shellPath or none')
console.log(`  live shell=${live.shellPath ?? 'null'} source=${live.shellSource}`)

console.log('\nAll checks PASS')
