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
// Intent-first: post-success reuse signal
assert(/成功后/.test(SYSTEM_PROMPT_SMALL), 'SMALL contains 成功后')
assert(/可复用/.test(SYSTEM_PROMPT_SMALL) || /reuse/.test(SYSTEM_PROMPT_SMALL), 'SMALL contains 可复用/reuse')
assert(/app_start|app\.start|app_openPath|app\.openPath/.test(SYSTEM_PROMPT_SMALL), 'SMALL contains Stage-1 desktop tool (app_start etc)')
assert(/clipboard_get|clipboard\.get/.test(SYSTEM_PROMPT_SMALL), 'SMALL contains clipboard_get')
// No obsolete "no desktop" claims
assert(!/不直接操控/.test(SYSTEM_PROMPT_SMALL), 'SMALL does NOT contain 不直接操控')
assert(!/不假装调桌面 API/.test(SYSTEM_PROMPT_SMALL), 'SMALL does NOT contain 不假装调桌面 API')
assert(!/没有桌面工具/.test(SYSTEM_PROMPT_SMALL), 'SMALL does NOT contain 没有桌面工具')
// FULL checks
assert(/成功后/.test(SYSTEM_PROMPT), 'FULL contains 成功后')
assert(/可复用|reuse/.test(SYSTEM_PROMPT), 'FULL contains 可复用/reuse')
assert(/app_start|app\.start|app_openPath|app\.openPath/.test(SYSTEM_PROMPT), 'FULL contains Stage-1 desktop tool')
assert(!/不直接操控/.test(SYSTEM_PROMPT), 'FULL does NOT contain 不直接操控')
assert(!/不假装调桌面 API/.test(SYSTEM_PROMPT), 'FULL does NOT contain 不假装调桌面 API')
assert(!/桌面操控 tool.*不在/.test(SYSTEM_PROMPT), 'FULL does NOT contain obsolete 桌面操控不在列表')
assert(/apply-before-success|失败时 apply|先做成再说/.test(SYSTEM_PROMPT), 'FULL contains apply-before-success guard')
// New pivot (2026-08-06): code node, hooks, web.fetch/web.search
assert(/code.*沙箱|沙箱.*code|code 节点/.test(SYSTEM_PROMPT), 'FULL contains code node guidance')
assert(/web\.fetch.*web\.search|web\.search.*web\.fetch/.test(SYSTEM_PROMPT), 'FULL contains web.fetch/web.search')
assert(/hooks/.test(SYSTEM_PROMPT), 'FULL contains hooks')
assert(/沙箱 JS 纯计算/.test(SYSTEM_PROMPT), 'FULL contains code pure compute constraint')
assert(/web\.fetch.*web\.search|web\.search.*web\.fetch/.test(SYSTEM_PROMPT_SMALL), 'SMALL contains web.fetch/web.search')
assert(!/无.*web.*搜索|无.*搜索.*web|无 web/.test(SYSTEM_PROMPT), 'FULL does NOT contain stale 无 web 搜索')
assert(!/脚本编辑器/.test(SYSTEM_PROMPT), 'FULL does NOT contain 脚本编辑器 as capability')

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
