import {
  KERNEL_PROMPT,
  buildSystemPrompt,
  resolvePromptTemplate,
  INTENT_D_SELF_IMPROVE,
  INTENT_D_ASK,
  INTENT_D_HEADING,
  INTENT_D_HEADING_ASK,
  ASK_LIMIT_TEXT,
} from './systemPrompt'
import { detectShellRuntime, type ShellRuntime } from './shellDetect'
import {
  STAGE1_FREE_TOOLS,
  STAGE2_GATED_TOOLS,
  STAGE3_GATED_TOOLS,
  AGENT_BRIDGE_DENY,
  CAPABILITY_TOOL_SETS,
} from './bridgePolicy'
import * as fs from 'fs'
import * as path from 'path'
import { tmpdir } from 'os'
import { seedBundledPlugins } from '../seedPlugins'
import { setPluginDisabledKey } from '../pluginsStore'

// The full product prompt is now split: KERNEL_PROMPT (tool list + sandbox
// model) plus the fatiao-prompt pack template (product copy). Reconstitute the
// full prompt the way the next stitch step will, so these content checks stay
// meaningful.
const PACK_PROMPT_DEFAULT: string = (() => {
  try {
    const opts = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../resources/plugins/fatiao-prompt/options.json'),
        'utf8',
      ),
    ).options
    return (opts.find((o: any) => o.key === 'prompt')?.default ?? '') as string
  } catch {
    return ''
  }
})()

function reconstitute(selfImproveOn: boolean): string {
  const body = selfImproveOn ? INTENT_D_SELF_IMPROVE : INTENT_D_ASK
  const head = selfImproveOn ? INTENT_D_HEADING : INTENT_D_HEADING_ASK
  return (
    KERNEL_PROMPT +
    '\n\n' +
    PACK_PROMPT_DEFAULT.replace(/\{\{ASK_LIMIT_TEXT\}\}/g, ASK_LIMIT_TEXT)
      .replace(/\{\{INTENT_D_HEADING\}\}/g, head)
      .replace(/\{\{INTENT_D_BODY\}\}/g, body)
  )
}

// Back-compat alias used by the checks below.
const SYSTEM_PROMPT = reconstitute(true)
const SYSTEM_PROMPT_ASK = reconstitute(false)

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
assert(/web\.fetch/.test(SYSTEM_PROMPT) || /web_fetch/.test(SYSTEM_PROMPT), 'contains web.fetch')
assert(/web\.search/.test(SYSTEM_PROMPT) || /web_search/.test(SYSTEM_PROMPT), 'contains web.search')

// Browser preference: built-in preview browser over system Chrome
assert(/browser\.open|browser_open/.test(SYSTEM_PROMPT), 'mentions browser.open / browser_open')
assert(/browser\.click|browser_click/.test(SYSTEM_PROMPT), 'mentions browser.click / browser_click')
assert(/内置预览浏览器/.test(SYSTEM_PROMPT), 'names built-in preview browser')
assert(!/Chrome 优先 app_openUrl/.test(SYSTEM_PROMPT), 'old Chrome-first app_openUrl line removed')
assert(/外部浏览器仅用户明确要求/.test(SYSTEM_PROMPT) && /起系统浏览器/.test(SYSTEM_PROMPT), 'system Chrome only when user asks external browser')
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

// 3b. selfImprove capability (capabilities.selfImprove) gates the INTENT_D
//   (self-improve) appendix: ON → direct-save guidance present (skill_author),
//   OFF → direct-save guidance absent (ask-to-save instead). reconstitute()
//   mirrors buildSystemPrompt(fixture, selfImproveOn) boolean gating (M2).
assert(/skill_author/.test(SYSTEM_PROMPT), 'selfImproveOn: skill_author intent-D guidance present')
assert(!/保存成技能|Save as a skill/.test(SYSTEM_PROMPT), 'selfImproveOn: no save-as-skill ask wording')
assert(/保存成技能|Save as a skill/.test(SYSTEM_PROMPT_ASK), 'selfImproveOff: save-as-skill ask wording present')
assert(/可复用技能 → 询问用户/.test(SYSTEM_PROMPT_ASK), 'selfImproveOff: ask-to-save heading')
assert(!/可复用技能 → 直接保存/.test(SYSTEM_PROMPT_ASK), 'selfImproveOff: no direct-save heading (appendix absent)')

// 4. detectShellRuntime smoke
const live = detectShellRuntime()
assert(live.platform === process.platform, 'detect platform matches process.platform')
assert(typeof live.note === 'string' && live.note.length > 0, 'detect note non-empty')
assert(live.shellSource === 'none' || typeof live.shellPath === 'string', 'detect shellPath or none')
console.log(`  live shell=${live.shellPath ?? 'null'} source=${live.shellSource}`)

// ── Step 3: kernel integrity + default template parity + stitch ──
function apiId(id: string): string {
  return id.replace('.', '_')
}
function apiList(ids: readonly string[]): string {
  return ids.map(apiId).join(' / ')
}
// Mirror systemPrompt.ts tool-list derivation to assert each interpolation lands.
// app/clipboard/system/browser are no longer static Stage-1 prefixes — they are
// capability-gated and merged dynamically; only window/vision remain as the
// static desktop mirror (and neither is statically staged today).
const K_DESKTOP_FREE = STAGE1_FREE_TOOLS.filter((id) =>
  ['window', 'vision'].some((p) => id.startsWith(p + '.')),
)
const K_FILE_FREE = STAGE1_FREE_TOOLS.filter((id) =>
  ['file', 'artifact', 'skill', 'knowledge', 'plugin'].some((p) => id.startsWith(p + '.')),
)
const TOOL_FREE_DESKTOP = apiList(K_DESKTOP_FREE)
const TOOL_FREE_FILE_ARTIFACT = apiList(K_FILE_FREE)
const TOOL_GATED = apiList([...STAGE2_GATED_TOOLS, ...STAGE3_GATED_TOOLS])
const TOOL_DENY = apiList(AGENT_BRIDGE_DENY)
function assertToolList(label: string, list: string): void {
  // list is non-empty (guards against a silently-empty interpolation) and the
  // resolved value actually appears in KERNEL_PROMPT.
  assert(list.length > 0 && KERNEL_PROMPT.includes(list), `kernel: ${label} tool list interpolated`)
}
assert(TOOL_FREE_DESKTOP === '', 'kernel: no static desktop tools (all capability-gated)')
assertToolList('TOOL_FREE_FILE_ARTIFACT', TOOL_FREE_FILE_ARTIFACT)
assertToolList('TOOL_DENY', TOOL_DENY)
// Each capability-gated family's tool names are interpolated into KERNEL_PROMPT
// when the capability is open (KERNEL_PROMPT = buildKernelPrompt() with no
// dataRoot → every capability open).
for (const { cap, set } of CAPABILITY_TOOL_SETS) {
  const list = apiList(set)
  assert(list.length > 0 && KERNEL_PROMPT.includes(list), `kernel: ${cap} tool list interpolated`)
}
// No static Stage-2/3 tools remain (all capability-gated) → empty table.
assert(TOOL_GATED === '', 'kernel: TOOL_GATED is empty (no static Stage-2/3 tools)')

// ask-user routing marker
assert(/ask_user_question|ask_user/.test(KERNEL_PROMPT), 'kernel: ask_user routing marker')
// Stage markers (as actually written: 免批准 + Stage-1, 需批准 + Stage-2/3)
assert(
  KERNEL_PROMPT.includes('Stage-1') && KERNEL_PROMPT.includes('Stage-2/3'),
  'kernel: Stage-1 + Stage-2/3 markers (as written)',
)
assert(KERNEL_PROMPT.includes('免批准'), 'kernel: 免批准 marker')
assert(KERNEL_PROMPT.includes('需批准'), 'kernel: 需批准 marker')
// sandbox modes line
assert(KERNEL_PROMPT.includes('沙箱权限模型'), 'kernel: sandbox modes line')
assert(
  /read-only/.test(KERNEL_PROMPT) && /workspace-write/.test(KERNEL_PROMPT) && /danger-full-access/.test(KERNEL_PROMPT),
  'kernel: three sandbox modes present',
)

// Default template parity (options[0].default, resolved outside src/)
assert(/fatiao/i.test(PACK_PROMPT_DEFAULT), 'default template: identity fatiao')
assert(PACK_PROMPT_DEFAULT.includes('优先 browser.open'), 'default template: browser-first rule')
assert(PACK_PROMPT_DEFAULT.includes('插件 ≠ 技能'), 'default template: plugin vs skill distinction')
assert(PACK_PROMPT_DEFAULT.includes('意图分流'), 'default template: intent routing')
assert(PACK_PROMPT_DEFAULT.includes('Artifact / 文档优先输出'), 'default template: artifact/deliverable rule')
assert(PACK_PROMPT_DEFAULT.includes('Delegating to sub-agents'), 'default template: subagents section')
assert(
  PACK_PROMPT_DEFAULT.includes('{{INTENT_D_HEADING}}') && PACK_PROMPT_DEFAULT.includes('{{INTENT_D_BODY}}'),
  'default template: both INTENT_D sentinels present',
)
assert(PACK_PROMPT_DEFAULT.length > 3000, 'default template: length > 3000 chars')

// Stitch semantics with a TEMP dataRoot (cleaned in finally)
const tmpDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-'))
try {
  seedBundledPlugins(tmpDataRoot)
  const pluginDir = path.join(tmpDataRoot, 'agent', 'plugins', 'fatiao-prompt')
  const DEFAULT_MARKER = '你是 fatiao（发条）'
  const SELF_IMPROVE_HEADING = '### D. 可复用技能 → 直接保存'

  // 3a. never-edited → default template + INTENT_D heading (self-improve-on)
  const neverEdited = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(neverEdited.includes(DEFAULT_MARKER), 'stitch: never-edited uses default template')
  assert(neverEdited.includes(SELF_IMPROVE_HEADING), 'stitch: never-edited self-improve-on INTENT_D heading')
  // no unresolved placeholder may reach the model (ASK_* are value-interpolated)
  assert(!neverEdited.includes('{{ASK_'), 'stitch: never-edited ASK placeholders resolved')
  assert(!neverEdited.includes('{{INTENT_D_'), 'stitch: never-edited INTENT_D sentinels resolved')

  // 3b. config {"prompt":""} → kernel-only
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: '' }), 'utf8')
  const emptyCfg = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(!emptyCfg.includes(DEFAULT_MARKER), 'stitch: empty config → kernel-only (no default)')

  // 3c. config custom token → present, default marker gone
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'CUSTOM-TOKEN-123' }), 'utf8')
  const customCfg = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(customCfg.includes('CUSTOM-TOKEN-123'), 'stitch: custom config token present')
  assert(!customCfg.includes(DEFAULT_MARKER), 'stitch: custom config → no default marker')

  // 4. sentinels: plain token (no sentinel) renders as-is, no leaked sentinels
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'PLAIN-TOKEN-XYZ' }), 'utf8')
  const plain = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(plain.includes('PLAIN-TOKEN-XYZ'), 'stitch: plain token (no sentinel) renders as-is')
  assert(!plain.includes('{{INTENT_D_HEADING}}') && !plain.includes('{{INTENT_D_BODY}}'), 'stitch: no sentinel leaked into output')

  // 3d. pack dir deleted → kernel-only
  fs.rmSync(pluginDir, { recursive: true, force: true })
  const deleted = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(!deleted.includes('CUSTOM-TOKEN-123') && !deleted.includes(DEFAULT_MARKER), 'stitch: pack deleted → kernel-only')

  // 3e. disabled via real helper → kernel-only
  seedBundledPlugins(tmpDataRoot) // re-create pack (no config.json → default)
  setPluginDisabledKey(tmpDataRoot, 'fatiao-prompt', true)
  const disabled = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(!disabled.includes(DEFAULT_MARKER), 'stitch: disabled → kernel-only')

  // 3f. multi-declarer determinism: slug-sorted first declarer wins. a-prompt
  // sorts before fatiao-prompt and z-prompt, so it must win both runs.
  function seedPromptPack(slug: string, token: string): void {
    const dir = path.join(tmpDataRoot, 'agent', 'plugins', slug)
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(path.join(dir, 'ui'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'plugin.json'),
      JSON.stringify(
        { id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['ui'], capabilities: { prompt: true } },
        null,
        2,
      ),
      'utf8',
    )
    fs.writeFileSync(
      path.join(dir, 'ui', 'client.js'),
      `return (ctx) => { ctx.slots.register({ name: 'conversation.input.dock', id: '${slug}' }, () => null) }`,
      'utf8',
    )
    fs.writeFileSync(
      path.join(dir, 'options.json'),
      JSON.stringify({ options: [{ key: 'prompt', label: 'p', type: 'string', default: 'DEFAULT-' + slug }] }, null, 2),
      'utf8',
    )
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ prompt: token }), 'utf8')
  }
  seedBundledPlugins(tmpDataRoot) // clean slate (fatiao-prompt + nothing extra)
  seedPromptPack('a-prompt', 'A-PROMPT-WINNER')
  seedPromptPack('z-prompt', 'Z-PROMPT-LOSER')
  const multi1 = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  const multi2 = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(multi1.includes('A-PROMPT-WINNER'), 'stitch: multi-declarer → a-prompt (slug-sorted) wins')
  assert(!multi1.includes('Z-PROMPT-LOSER'), 'stitch: multi-declarer → z-prompt does not win')
  assert(multi1 === multi2, 'stitch: multi-declarer result deterministic across two runs')

  // 3g. winner config.prompt === '' → kernel-only (slot skipped). Isolated dir
  // so the a-prompt/z-prompt declarers from 3f do not win.
  const emptyCfgRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-emptycfg-'))
  try {
    seedBundledPlugins(emptyCfgRoot)
    fs.writeFileSync(
      path.join(emptyCfgRoot, 'agent', 'plugins', 'fatiao-prompt', 'config.json'),
      JSON.stringify({ prompt: '' }),
      'utf8',
    )
    assert(resolvePromptTemplate(emptyCfgRoot, true) === '', 'stitch: winner config.prompt empty → kernel-only')
  } finally {
    fs.rmSync(emptyCfgRoot, { recursive: true, force: true })
  }

  // 3h. no declarer → kernel-only (empty slot)
  const noDeclDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-nodecl-'))
  try {
    assert(resolvePromptTemplate(noDeclDataRoot, true) === '', 'stitch: no declarer → kernel-only (empty slot)')
  } finally {
    fs.rmSync(noDeclDataRoot, { recursive: true, force: true })
  }
} finally {
  fs.rmSync(tmpDataRoot, { recursive: true, force: true })
}

console.log('\nAll checks PASS')
