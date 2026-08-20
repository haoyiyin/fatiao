import { SYSTEM_PROMPT, buildSystemPrompt } from './systemPrompt'
import { detectShellRuntime, type ShellRuntime } from './shellDetect'
import {
  STAGE1_FREE_TOOLS,
  STAGE2_GATED_TOOLS,
  STAGE3_GATED_TOOLS,
  AGENT_BRIDGE_DENY,
} from './bridgePolicy'

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

// 1. Content checks — post workflow-removal product (chat + tools + artifacts)
assert(/fatiao/i.test(SYSTEM_PROMPT), 'identity fatiao')
assert(/ask_user_question|ask_user/.test(SYSTEM_PROMPT), 'contains ask_user path')
assert(/artifact/i.test(SYSTEM_PROMPT), 'contains artifact delivery')
assert(!/artifact\.create/.test(SYSTEM_PROMPT), 'does not teach artifact.create')
assert(/会话目录顶层/.test(SYSTEM_PROMPT), 'top-level = deliverable rule')
assert(/子目录/.test(SYSTEM_PROMPT), 'subdir = scratch rule')
assert(/已生成卡片/.test(SYSTEM_PROMPT), 'user-facing success line present')
assert(!/用户说\s*PPT/.test(SYSTEM_PROMPT), 'no PPT routing one-liner')
assert(!/section class="slide"/.test(SYSTEM_PROMPT), 'no slide html recipe')
assert(!/powerpoint/i.test(SYSTEM_PROMPT), 'does not name powerpoint skill/format')
assert(!/幻灯片/.test(SYSTEM_PROMPT), 'no 幻灯片 routing')
assert(!/演示/.test(SYSTEM_PROMPT), 'no 演示 routing')
assert(!/禁止提及任何磁盘路径/.test(SYSTEM_PROMPT), 'no path-mention ban')
assert(!/打开产物文件给用户看/.test(SYSTEM_PROMPT), 'no open-artifact-via-app ban')
assert(/app_start|app\.start|app_openPath|app\.openPath/.test(SYSTEM_PROMPT), 'contains Stage-1 desktop tool')
assert(/web\.fetch/.test(SYSTEM_PROMPT) || /web_fetch/.test(SYSTEM_PROMPT), 'contains web.fetch')
assert(/web\.search/.test(SYSTEM_PROMPT) || /web_search/.test(SYSTEM_PROMPT), 'contains web.search')

// Browser preference: built-in preview browser over system Chrome
assert(/browser\.open|browser_open/.test(SYSTEM_PROMPT), 'mentions browser.open / browser_open')
assert(/browser\.navigate|browser_navigate/.test(SYSTEM_PROMPT), 'mentions browser.navigate / browser_navigate')
assert(/browser\.click|browser_click/.test(SYSTEM_PROMPT), 'mentions browser.click / browser_click')
assert(/内置预览浏览器/.test(SYSTEM_PROMPT), 'names built-in preview browser')
assert(!/Chrome 优先 app_openUrl/.test(SYSTEM_PROMPT), 'old Chrome-first app_openUrl line removed')
assert(/拉起系统 Chrome/.test(SYSTEM_PROMPT) && /外部浏览器/.test(SYSTEM_PROMPT), 'system Chrome only when user asks external browser')
assert(/\bAgent\b/.test(SYSTEM_PROMPT) && /get_subagent_result/.test(SYSTEM_PROMPT), 'contains subagent tools')
assert(/Delegating to sub-agents/.test(SYSTEM_PROMPT), 'contains prime-style subagent section')
assert(/context-heavy research|independent implementation/.test(SYSTEM_PROMPT), 'contains when/why delegate rule')
assert(/single known lookup/.test(SYSTEM_PROMPT), 'contains inline-not-spawn rule')
assert(/子任务性质|subtask/.test(SYSTEM_PROMPT), 'names follow subtask nature')

// Sandbox permission model — three modes + approval (no escalation retry)
assert(/read-only/.test(SYSTEM_PROMPT), 'sandbox read-only mode present')
assert(/workspace-write/.test(SYSTEM_PROMPT), 'sandbox workspace-write mode present')
assert(/danger-full-access/.test(SYSTEM_PROMPT), 'sandbox danger-full-access mode present')
assert(/\bask\b/.test(SYSTEM_PROMPT), 'sandbox ask approval present')
assert(/\bnever\b/.test(SYSTEM_PROMPT), 'sandbox never approval present')
assert(!/sandbox_permissions/.test(SYSTEM_PROMPT), 'no sandbox_permissions escalation param')
assert(!/justification/.test(SYSTEM_PROMPT), 'no justification escalation param')
assert(!/升级重试/.test(SYSTEM_PROMPT), 'no escalation retry line')
assert(!/默认权限/.test(SYSTEM_PROMPT), 'no 默认权限 wording')
assert(!/完全授权/.test(SYSTEM_PROMPT), 'no 完全授权 wording')

// Removed product: no workflow save / graph / code node / hooks guidance
assert(!/workflow_apply|workflow\.apply|mode:\s*"patch"/.test(SYSTEM_PROMPT), 'no workflow apply/patch')
assert(!/可复用工作流|保存为可复用工作流|工作流图|FlowEditor/.test(SYSTEM_PROMPT.replace(/- \*\*禁止\*\*问是否保存工作流[^\n]*/g, '')), 'no save-workflow reuse ask (skill save OK)')
assert(!/code 节点|codeApproval|沙箱 JS 纯计算/.test(SYSTEM_PROMPT), 'no code node guidance')
assert(!/\bhooks\b/.test(SYSTEM_PROMPT), 'no hooks product guidance')
assert(!/脚本编辑器/.test(SYSTEM_PROMPT), 'does NOT contain 脚本编辑器 as capability')
assert(!/不直接操控/.test(SYSTEM_PROMPT), 'does NOT contain 不直接操控')

// Skill author guidance exists (not workflow)
assert(/skill_author/.test(SYSTEM_PROMPT), 'contains skill_author save guidance')
assert(/技能已保存为/.test(SYSTEM_PROMPT), 'success line is 技能已保存为')
assert(!/技能草稿|Skill draft|写草稿/.test(SYSTEM_PROMPT), 'no draft wording')
assert(!/保存成技能|Save as a skill/.test(SYSTEM_PROMPT), 'no skill-save ask guidance')
assert(/write-a-skill/.test(SYSTEM_PROMPT), 'references write-a-skill factory skill')
assert(/沙箱内允许写 agent\/skills/.test(SYSTEM_PROMPT), 'sandbox may write agent/skills')
assert(/agent\/skills\/<slug>\//.test(SYSTEM_PROMPT) || /agent\/skills\/<slug>/.test(SYSTEM_PROMPT), 'flat agent/skills/<slug> layout')
assert(!/出厂技能在/.test(SYSTEM_PROMPT) && !/用户安装在 custom/.test(SYSTEM_PROMPT), 'no factory-vs-custom loading contrast')
assert(/禁止\*\*声称「沙箱不能创建技能」/.test(SYSTEM_PROMPT), 'forbids claiming sandbox cannot create skills')
assert(/插件 ≠ 技能/.test(SYSTEM_PROMPT) || /PLUGIN\.md/.test(SYSTEM_PROMPT), 'plugin ≠ skill block present')
assert(/plugin_author/.test(SYSTEM_PROMPT), 'contains plugin_author')
assert(/勿把插件写成技能/.test(SYSTEM_PROMPT), 'forbids writing plugins as skills')
assert(/\{\{config\./.test(SYSTEM_PROMPT) && /options/.test(SYSTEM_PROMPT), 'plugin options + {{config.key}} guidance')
assert(/禁止让用户填这些技术字段|禁止问技术字段/.test(SYSTEM_PROMPT), 'plugin author fills technical fields')
assert(/一次\*\* ask_user_question/.test(SYSTEM_PROMPT) || /ask_user_question：用人话/.test(SYSTEM_PROMPT), 'vague plugin create → ask_user_question')

// 2. Generated tool lists stay in sync with bridge policy
const bridgedAll = [
  ...STAGE1_FREE_TOOLS,
  ...STAGE2_GATED_TOOLS,
  ...STAGE3_GATED_TOOLS,
  ...AGENT_BRIDGE_DENY,
]
const missingTools = bridgedAll.filter((t) => {
  const under = t.replace('.', '_')
  return !SYSTEM_PROMPT.includes(t) && !SYSTEM_PROMPT.includes(under)
})
assert(
  missingTools.length === 0,
  `lists cover all bridged tools (missing: ${missingTools.join(', ') || 'none'})`,
)
assert(!STAGE1_FREE_TOOLS.some((t) => t.startsWith('workflow.')), 'no workflow.* in STAGE1')

// 3. Built prompt: runtime + shell probe
const fixture: ShellRuntime = {
  platform: 'win32',
  arch: 'x64',
  shellPath: 'C:\\\\Program Files\\\\Git\\\\bin\\\\bash.exe',
  shellSource: 'git-bash',
  note: 'bash tool host=Git Bash/MSYS-style; native Win cmds: powershell.exe/cmd.exe inside bash',
}
const built = buildSystemPrompt(fixture, true)
const builtAsk = buildSystemPrompt(fixture, false)
console.log(`  base=${SYSTEM_PROMPT.length} chars, built=${built.length} chars`)
assert(/platform: win32/.test(built), 'built has platform: win32')
assert(/Runtime env/.test(built), 'built has Runtime env')
assert(/powershell\.exe/i.test(built), 'built mentions powershell.exe')
assert(/外层是 bash/.test(built), 'git-bash fixture keeps Git Bash outer-shell rule')

const cmdFixture: ShellRuntime = {
  platform: 'win32',
  arch: 'x64',
  shellPath: 'C:\\Windows\\System32\\cmd.exe',
  shellSource: 'cmd',
  note: 'bash tool host=cmd.exe /d /s /c (restricted-token sandbox)',
}
const builtCmd = buildSystemPrompt(cmdFixture, true)
assert(/cmd\.exe \/d \/s \/c/.test(builtCmd), 'cmd fixture names cmd.exe /d /s /c')
assert(!/外层是 bash/.test(builtCmd), 'cmd fixture does not claim Git Bash outer shell')
assert(/powershell\.exe/i.test(builtCmd), 'cmd fixture still mentions powershell.exe')

// 3b. Intent D branches on agentSelfImprove flag
assert(/skill_author/.test(built), 'selfImproveOn: skill_author intent-D guidance present')
assert(!/保存成技能|Save as a skill/.test(built), 'selfImproveOn: no save-as-skill ask wording')
assert(/保存成技能|Save as a skill/.test(builtAsk), 'selfImproveOff: save-as-skill ask wording present')
assert(/可复用技能 → 询问用户/.test(builtAsk), 'selfImproveOff: ask-to-save heading')
assert(!/可复用技能 → 直接保存/.test(builtAsk), 'selfImproveOff: no direct-save heading')

// 4. detectShellRuntime smoke
const live = detectShellRuntime()
assert(live.platform === process.platform, 'detect platform matches process.platform')
assert(typeof live.note === 'string' && live.note.length > 0, 'detect note non-empty')
assert(live.shellSource === 'none' || typeof live.shellPath === 'string', 'detect shellPath or none')
console.log(`  live shell=${live.shellPath ?? 'null'} source=${live.shellSource}`)

console.log('\nAll checks PASS')
