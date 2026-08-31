import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  KERNEL_PROMPT,
  buildKernelPrompt,
  buildSystemPrompt,
  resolvePromptTemplate,
  intentDSection,
  INTENT_D_SELF_IMPROVE,
  INTENT_D_ASK,
  INTENT_D_HEADING,
  INTENT_D_HEADING_ASK,
  ASK_LIMIT_TEXT,
} = await import('./systemPrompt')
const { detectShellRuntime } = await import('./shellDetect')
import type { ShellRuntime } from './shellDetect'
const {
  STAGE1_FREE_TOOLS,
  STAGE2_GATED_TOOLS,
  STAGE3_GATED_TOOLS,
  AGENT_BRIDGE_DENY,
} = await import('./bridgePolicy')
import * as fs from 'fs'
import * as path from 'path'
import { tmpdir } from 'os'
const { seedBundledPlugins } = await import('../seedPlugins')
const { setPluginDisabledKey } = await import('../pluginsStore')

// The full product prompt is now split: KERNEL_PROMPT (tool list + sandbox
// model) plus the fatiao-prompt pack template (product copy). Reconstitute the
// full prompt the way the next stitch step will, so these content checks stay
// meaningful.
import { fileURLToPath } from 'node:url'
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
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
  return (
    KERNEL_PROMPT +
    '\n\n' +
    intentDSection(selfImproveOn) +
    '\n\n' +
    PACK_PROMPT_DEFAULT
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

// Browser preference: built-in preview browser over system Chrome
assert(!/内置预览浏览器/.test(PACK_PROMPT_DEFAULT), 'default template: no built-in-preview-browser preference (usage lives in tool description)')
assert(!/Chrome 优先 app_openUrl/.test(SYSTEM_PROMPT), 'old Chrome-first app_openUrl line removed')
assert(!/外部浏览器仅用户明确要求|起系统浏览器/.test(PACK_PROMPT_DEFAULT), 'default template: no external-browser routing copy (usage lives in tool description)')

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
assert(/When to Use/.test(SYSTEM_PROMPT), 'body guidance describes When to Use / Procedure / Pitfalls / Verification')
assert(/可写 agent\/skills/.test(SYSTEM_PROMPT), 'sandbox may write agent/skills (kernel sandbox guidance)')
assert(/agent\/skills\/<slug>\//.test(SYSTEM_PROMPT) || /agent\/skills\/<slug>/.test(SYSTEM_PROMPT), 'flat agent/skills/<slug> layout')
assert(!/出厂技能在/.test(SYSTEM_PROMPT) && !/用户安装在 custom/.test(SYSTEM_PROMPT), 'no factory-vs-custom loading contrast')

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
// app/clipboard/system/file/browser are no longer static Stage-1 prefixes — they are
// capability-gated and merged dynamically; only window/vision remain as the
// static desktop mirror (and neither is statically staged today).
const K_DESKTOP_FREE = STAGE1_FREE_TOOLS.filter((id) =>
  ['window', 'vision'].some((p) => id.startsWith(p + '.')),
)
// file.* moved to the capability-gated family (capabilities.file), no longer static Stage-1.
const K_FILE_FREE = STAGE1_FREE_TOOLS.filter((id) =>
  ['artifact', 'skill', 'knowledge', 'plugin'].some((p) => id.startsWith(p + '.')),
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
// Family labels in familyTools.FAMILY_ORDER (mirrors systemPrompt.FAMILY_LABELS).
const FAMILY_LABELS: Array<[string, string]> = [
  ['windowsOps', 'Windows操作'],
  ['file', '文件搜索'],
  ['clipboard', '剪贴板'],
  ['systemNotify', '桌面通知'],
  ['browser', '内置浏览器'],
  ['web', '联网搜索'],
]
const FAMILY_DISABLED = '已停用（插件未启用，相关工具不可调）'
// Default kernel prompt (no dataRoot) fail-closes every family to 已停用;
// the enabled/render-from-declarations case is asserted against a seeded
// dataRoot below.
for (const [, label] of FAMILY_LABELS) {
  assert(KERNEL_PROMPT.includes(`${label}=${FAMILY_DISABLED}`), `kernel default: ${label} fail-closed disabled`)
}
// No static Stage-2/3 tools remain (all capability-gated) → empty table.
assert(TOOL_GATED === '', 'kernel: TOOL_GATED is empty (no static Stage-2/3 tools)')

// ask-user routing marker (capability-gated → shown only when a seeded dataRoot enables askUser; asserted in the seeded block below)
// Stage markers (all tools approval-free; plugin instance tools also 免批)
assert(
  KERNEL_PROMPT.includes('免批') && KERNEL_PROMPT.includes('plugin.<slug>.*'),
  'kernel: 免批 + plugin.<slug>.* markers',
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
assert(PACK_PROMPT_DEFAULT.includes('用可用工具直接完成'), 'default template: generic tool usage (no plugin/browser preference)')
assert(!/browser\.open|browser\.click|web\.fetch/.test(PACK_PROMPT_DEFAULT), 'default template: no plugin/browser tool usage guidance (lives in tool descriptions)')
assert(PACK_PROMPT_DEFAULT.includes('意图分流'), 'default template: intent routing')
assert(PACK_PROMPT_DEFAULT.includes('Artifact / 文档优先输出'), 'default template: artifact/deliverable rule')
assert(
  !PACK_PROMPT_DEFAULT.includes('{{INTENT_D_'),
  'default template: no INTENT_D sentinels (self-contained)',
)
assert(PACK_PROMPT_DEFAULT.length > 500, 'default template: length > 500 chars (cleaned: plugin usage lives in tool descriptions)')

// Stitch semantics with a TEMP dataRoot (cleaned in finally)
const tmpDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-'))
try {
  seedBundledPlugins(tmpDataRoot)

  // ── Family tool lines render from declarations (seeded → all six enabled) ──
  const seededKernel = buildKernelPrompt(tmpDataRoot)
  assert(seededKernel.includes('Windows操作：'), 'kernel seeded: windowsOps label present')
  assert(/Windows操作：.+；已启用（免批）/.test(seededKernel), 'kernel seeded: windowsOps enabled line')
  assert(seededKernel.includes('文件搜索：file_search / file_grep；已启用（免批）'), 'kernel seeded: file enabled line')
  assert(seededKernel.includes('剪贴板：clipboard_get / clipboard_set；已启用（免批）'), 'kernel seeded: clipboard enabled line')
  assert(seededKernel.includes('桌面通知：system_notify；已启用（免批）'), 'kernel seeded: systemNotify enabled line')
  assert(/内置浏览器：.+；已启用（免批）/.test(seededKernel), 'kernel seeded: browser enabled line')
  assert(seededKernel.includes('联网搜索：web_fetch / web_search；已启用（免批）'), 'kernel seeded: web enabled line')
  // FAMILY_ORDER rendering order.
  const familyOrder = ['Windows操作', '文件搜索', '剪贴板', '桌面通知', '内置浏览器', '联网搜索']
  const orderIdx = familyOrder.map((l) => seededKernel.indexOf(`${l}：`))
  assert(
    orderIdx.every((i) => i >= 0) && orderIdx.every((i, k) => k === 0 || i > orderIdx[k - 1]),
    'kernel seeded: family lines rendered in FAMILY_ORDER',
  )
  // Family tool names land in the kernel list (api-form: underscore, not dot).
  assert(/web_fetch/.test(seededKernel) && /web_search/.test(seededKernel), 'kernel seeded: web tools present')
  assert(/browser_open/.test(seededKernel) && /browser_click/.test(seededKernel), 'kernel seeded: browser tools present')
  assert(/mouse_moveTo/.test(seededKernel), 'kernel seeded: windowsOps tool present')
  assert(/file_search/.test(seededKernel), 'kernel seeded: file tool present')
  assert(/clipboard_get/.test(seededKernel), 'kernel seeded: clipboard tool present')
  assert(/system_notify/.test(seededKernel), 'kernel seeded: systemNotify tool present')
  // Capability-gated builtins (subagent, askUser) only surface when enabled → seeded.
  assert(/\bAgent\b/.test(seededKernel) && /get_subagent_result/.test(seededKernel), 'kernel seeded: subagent builtins present')
  assert(seededKernel.includes('ask_user_question'), 'kernel seeded: ask_user routing marker')

  // ── Disabled scenario from declarations: pack present but its capability
  // plugin disabled → family renders `label=已停用（...）` and tools omitted. ──
  const disabledRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-disabled-'))
  try {
    seedBundledPlugins(disabledRoot)
    setPluginDisabledKey(disabledRoot, 'fatiao-web', true)
    const disabledKernel = buildKernelPrompt(disabledRoot)
    assert(disabledKernel.includes('联网搜索=' + FAMILY_DISABLED), 'kernel disabled: web fail-closed (plugin disabled)')
    assert(!/web\.fetch/.test(disabledKernel) && !/web_search/.test(disabledKernel), 'kernel disabled: web tools omitted')
    assert(disabledKernel.includes('文件搜索：file_search / file_grep；已启用（免批）'), 'kernel disabled: file still enabled')
    assert(/Windows操作：.+；已启用（免批）/.test(disabledKernel), 'kernel disabled: windowsOps still enabled')
  } finally {
    fs.rmSync(disabledRoot, { recursive: true, force: true })
  }

  const pluginDir = path.join(tmpDataRoot, 'agent', 'plugins', 'fatiao-prompt')
  const DEFAULT_MARKER = '你是 fatiao（发条）'
  const SELF_IMPROVE_HEADING = '### D. 可复用技能 → 直接保存'

  // 3a. never-edited → default template + INTENT_D heading (self-improve-on)
  const neverEdited = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(neverEdited.includes(DEFAULT_MARKER), 'stitch: never-edited uses default template')
  assert(neverEdited.includes(SELF_IMPROVE_HEADING), 'stitch: never-edited self-improve-on INTENT_D heading')
  assert(!neverEdited.includes('{{INTENT_D_'), "stitch: never-edited no '{{INTENT_D_' leak")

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

  // D-section lives in kernel (not template): on/off headings + order before Artifact
  // Restore default template (previous steps left PLAIN-TOKEN-XYZ in config)
  seedBundledPlugins(tmpDataRoot)
  const dOn = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  const dOff = buildSystemPrompt(fixture, false, [], tmpDataRoot)
  assert(dOn.includes(INTENT_D_HEADING) && dOn.includes(INTENT_D_SELF_IMPROVE), 'stitch: D section on contains heading+body')
  assert(dOff.includes(INTENT_D_HEADING_ASK) && dOff.includes(INTENT_D_ASK), 'stitch: D section off contains heading+body')
  if (dOn.includes('## Artifact')) assert(dOn.indexOf(INTENT_D_HEADING) < dOn.indexOf('## Artifact'), 'stitch: D section before Artifact (order)')
  if (dOff.includes('## Artifact')) assert(dOff.indexOf(INTENT_D_HEADING_ASK) < dOff.indexOf('## Artifact'), 'stitch: D section (ask) before Artifact (order)')

  // stale {{TOKEN}} strip: old saved config with INTENT_D sentinel must not leak {{
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'STALE {{INTENT_D_HEADING}} TOKEN' }), 'utf8')
  const stale = buildSystemPrompt(fixture, true, [], tmpDataRoot)
  assert(!stale.includes('{{'), 'stitch: stale {{TOKEN}} stripped (no {{ leak)')
  // restore for subsequent asserts (pack deleted test expects no custom token)
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'PLAIN-TOKEN-XYZ' }), 'utf8')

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
    assert(resolvePromptTemplate(emptyCfgRoot) === '', 'stitch: winner config.prompt empty → kernel-only')
  } finally {
    fs.rmSync(emptyCfgRoot, { recursive: true, force: true })
  }

  // 3h. no declarer → kernel-only (empty slot)
  const noDeclDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-nodecl-'))
  try {
    assert(resolvePromptTemplate(noDeclDataRoot) === '', 'stitch: no declarer → kernel-only (empty slot)')
  } finally {
    fs.rmSync(noDeclDataRoot, { recursive: true, force: true })
  }
} finally {
  fs.rmSync(tmpDataRoot, { recursive: true, force: true })
}

console.log('\nAll checks PASS')
