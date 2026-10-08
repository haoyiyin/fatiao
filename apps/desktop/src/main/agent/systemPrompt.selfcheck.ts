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
  buildSystemPrompt,
  resolvePromptTemplate,
  buildAppendixes,
} = await import('./systemPrompt')
import * as fs from 'fs'
import * as path from 'path'
import { tmpdir } from 'os'
const { seedBundledPlugins } = await import('../seedPlugins')
const { setPluginDisabledKey } = await import('../pluginsStore')

// 2026-09 (template-owns-everything, decision B): the registry-generated kernel
// prompt is retired. The composed prompt = prompt pack template +
// per-plugin promptAppendix + runtime env facts + shell probe. Tool discovery
// lives in the API tools array; sandbox/enablement enforcement is code-side.
import { fileURLToPath } from 'node:url'
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PACK_PROMPT_DEFAULT: string = (() => {
  try {
    const opts = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, '../../../resources/plugins/soul/options.json'),
        'utf8',
      ),
    ).options
    return (opts.find((o: any) => o.key === 'prompt')?.default ?? '') as string
  } catch {
    return ''
  }
})()

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

// 1. Product copy checks — the prompt pack default template (the sole
// product copy now) carries identity + ask_user path + artifact delivery.
assert(/fatiao/i.test(PACK_PROMPT_DEFAULT), 'identity fatiao (pack template)')
assert(/ask_user_question|提问确认|ask the user/i.test(PACK_PROMPT_DEFAULT), 'pack template: contains ask_user guidance')
assert(/artifact/i.test(PACK_PROMPT_DEFAULT), 'pack template: contains artifact delivery')
assert(!/artifact\.create/.test(PACK_PROMPT_DEFAULT), 'pack template: does not teach artifact.create')
assert(/artifact\.import/.test(PACK_PROMPT_DEFAULT), 'pack template: teaches artifact.import')
assert(/work\/|tmp\//.test(PACK_PROMPT_DEFAULT), 'pack template: scratch dirs work/tmp')
assert(!/系统自动出卡/.test(PACK_PROMPT_DEFAULT), 'pack template: no retired auto-card')
assert(!/已生成卡片/.test(PACK_PROMPT_DEFAULT), 'pack template: no retired 已生成卡片 line')
assert(!/用户说\s*PPT/.test(PACK_PROMPT_DEFAULT), 'pack template: no PPT routing one-liner')
assert(!/section class="slide"/.test(PACK_PROMPT_DEFAULT), 'pack template: no slide html recipe')
assert(!/powerpoint/i.test(PACK_PROMPT_DEFAULT), 'pack template: does not name powerpoint skill/format')
assert(/## Skills[\s\S]*READ that SKILL\.md/.test(PACK_PROMPT_DEFAULT), 'pack template: skill-first guidance present')
assert(/Only fall back[\s\S]*no skill covers/.test(PACK_PROMPT_DEFAULT), 'pack template: skill fallback rule present')
assert(!/禁止提及任何磁盘路径/.test(PACK_PROMPT_DEFAULT), 'pack template: no path-mention ban')
assert(!/打开产物文件给用户看/.test(PACK_PROMPT_DEFAULT), 'pack template: no open-artifact-via-app ban')

// Retired kernel sections must NOT reappear anywhere.
assert(!/可调工具/.test(PACK_PROMPT_DEFAULT), 'pack template: no retired 可调工具 heading')
assert(!/沙箱权限模型/.test(PACK_PROMPT_DEFAULT), 'pack template: no retired sandbox model section')
assert(!/需批准/.test(PACK_PROMPT_DEFAULT), 'pack template: no retired Stage ladder')

// 2. Prompt pack template = system prompt base (no kernel stitching left).
// 2026-09 second cut: runtime env + shell probe retired — no ShellRuntime fixture needed.

// ── Step 3: template + appendixes compose (no runtime env / shell probe) ──
const tmpDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-'))
try {
  seedBundledPlugins(tmpDataRoot)

  const built = buildSystemPrompt(undefined, [], tmpDataRoot)
  console.log(`  template=${PACK_PROMPT_DEFAULT.length} chars, built=${built.length} chars`)
  assert(built.startsWith(PACK_PROMPT_DEFAULT), 'built starts with pack template (no kernel prefix)')
  assert(!/Runtime env/.test(built), 'built: no retired Runtime env section')
  assert(!/Shell \/ command probe/.test(built), 'built: no retired shell probe section')
  assert(!/外层是 bash/.test(built), 'built: no retired Git Bash outer-shell rule')
  assert(!/可调工具/.test(built), 'built: no retired kernel tool list')
  assert(!/沙箱权限模型/.test(built), 'built: no retired sandbox model section')

  // ── Isolated appendix gate assert: evolution promptAppendix ──
  // Must run in its own tmp root so later steps stay clean.
  {
    const appendixRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-appendix-'))
    try {
      seedBundledPlugins(appendixRoot)
      // Enabled → marker present.
      const enabledPrompt = buildSystemPrompt(undefined, [], appendixRoot)
      assert(enabledPrompt.includes('writing to disk publishes'), 'appendix gate: enabled → contains writing to disk publishes')
      assert(enabledPrompt.includes('skill_author'), 'appendix gate: enabled → contains skill_author')
      assert(enabledPrompt.includes('When to Use'), 'appendix gate: enabled → contains When to Use')
      // Disabled → marker absent.
      setPluginDisabledKey(appendixRoot, 'evolution', true)
      const disabledPrompt = buildSystemPrompt(undefined, [], appendixRoot)
      assert(!disabledPrompt.includes('writing to disk publishes'), 'appendix gate: disabled → no writing to disk publishes')
      assert(!disabledPrompt.includes('When to Use / Procedure'), 'appendix gate: disabled → no appendix skill guidance')
    } finally {
      fs.rmSync(appendixRoot, { recursive: true, force: true })
    }
  }

  // ── Stitch semantics ──
  const pluginDir = path.join(tmpDataRoot, 'agent', 'plugins', 'soul')

  // 3a. never-edited → default template present, no stale sentinels
  const neverEdited = buildSystemPrompt(undefined, [], tmpDataRoot)
  const DEFAULT_MARKER = 'You are Fatiao'
  assert(neverEdited.includes(DEFAULT_MARKER), 'stitch: never-edited uses default template')
  assert(!neverEdited.includes('{{INTENT_D_'), "stitch: never-edited no '{{INTENT_D_' leak")

  // 3b. config {"prompt":""} → template-free (runtime env + shell probe only)
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: '' }), 'utf8')
  const emptyCfg = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(!emptyCfg.includes(DEFAULT_MARKER), 'stitch: empty config → no template')
  assert(!/Runtime env/.test(emptyCfg) && !/Shell \/ command probe/.test(emptyCfg), 'stitch: empty config → no runtime env / shell probe (retired)')

  // 3c. config custom token → present, default marker gone
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'CUSTOM-TOKEN-123' }), 'utf8')
  const customCfg = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(customCfg.includes('CUSTOM-TOKEN-123'), 'stitch: custom config token present')
  assert(!customCfg.includes(DEFAULT_MARKER), 'stitch: custom config → no default marker')

  // 4. sentinels: plain token (no sentinel) renders as-is, no leaked sentinels
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'PLAIN-TOKEN-XYZ' }), 'utf8')
  const plain = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(plain.includes('PLAIN-TOKEN-XYZ'), 'stitch: plain token (no sentinel) renders as-is')
  assert(!plain.includes('{{INTENT_D_HEADING}}') && !plain.includes('{{INTENT_D_BODY}}'), 'stitch: no sentinel leaked into output')

  // stale {{TOKEN}} strip: old saved config with INTENT_D sentinel must not leak {{
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'STALE {{INTENT_D_HEADING}} TOKEN' }), 'utf8')
  const stale = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(!stale.includes('{{'), 'stitch: stale {{TOKEN}} stripped (no {{ leak)')
  // restore for subsequent asserts (pack deleted test expects no custom token)
  fs.writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({ prompt: 'PLAIN-TOKEN-XYZ' }), 'utf8')

  // 3d. pack dir deleted → template-free (runtime env + shell probe only)
  fs.rmSync(pluginDir, { recursive: true, force: true })
  const deleted = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(!deleted.includes('CUSTOM-TOKEN-123') && !deleted.includes(DEFAULT_MARKER), 'stitch: pack deleted → no template')
  assert(!/Runtime env/.test(deleted), 'stitch: pack deleted → no runtime env (retired)')

  // 3e. disabled via real helper → template-free
  fs.rmSync(pluginDir, { recursive: true, force: true })
  seedBundledPlugins(tmpDataRoot) // re-create pack (no config.json → default)
  setPluginDisabledKey(tmpDataRoot, 'soul', true)
  const disabled = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(!disabled.includes(DEFAULT_MARKER), 'stitch: disabled → no template')

  // 3f. multi-declarer determinism: slug-sorted first declarer wins. a-prompt
  // sorts before z-prompt, so it must win both runs.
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
  fs.rmSync(path.join(tmpDataRoot, 'agent', 'plugins', 'soul'), { recursive: true, force: true })
  setPluginDisabledKey(tmpDataRoot, 'soul', false)
  seedBundledPlugins(tmpDataRoot) // clean slate (prompt pack; re-enable + fresh seed after disabled test)
  seedPromptPack('a-prompt', 'A-PROMPT-WINNER')
  seedPromptPack('z-prompt', 'Z-PROMPT-LOSER')
  const multi1 = buildSystemPrompt(undefined, [], tmpDataRoot)
  const multi2 = buildSystemPrompt(undefined, [], tmpDataRoot)
  assert(multi1.includes('A-PROMPT-WINNER'), 'stitch: multi-declarer → a-prompt (slug-sorted) wins')
  assert(!multi1.includes('Z-PROMPT-LOSER'), 'stitch: multi-declarer → z-prompt does not win')
  assert(multi1 === multi2, 'stitch: multi-declarer result deterministic across two runs')

  // 3g. winner config.prompt === '' → template-free slot skipped. Isolated dir
  // so the a-prompt/z-prompt declarers from 3f do not win.
  const emptyCfgRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-emptycfg-'))
  try {
    seedBundledPlugins(emptyCfgRoot)
    fs.writeFileSync(
      path.join(emptyCfgRoot, 'agent', 'plugins', 'soul', 'config.json'),
      JSON.stringify({ prompt: '' }),
      'utf8',
    )
    assert(resolvePromptTemplate(emptyCfgRoot) === '', 'stitch: winner config.prompt empty → template-free')
  } finally {
    fs.rmSync(emptyCfgRoot, { recursive: true, force: true })
  }

  // 3h. no declarer → template-free (empty slot)
  const noDeclDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-nodecl-'))
  try {
    assert(resolvePromptTemplate(noDeclDataRoot) === '', 'stitch: no declarer → template-free (empty slot)')
    assert(buildAppendixes(noDeclDataRoot) === '', 'appendix: no declarer → empty appendix')
  } finally {
    fs.rmSync(noDeclDataRoot, { recursive: true, force: true })
  }

  // 3i. LANE C: the bundled knowledge pack carries NO KB state into the prompt.
  // Since 2026-09-29 the pack is stateless about which KBs a conversation uses
  // (the composer @ picker and the pack's mount scope are both gone), so its
  // {{kbs}} section is gone and the run's kb input must not change the prompt at
  // all — the resident fingerprint rebuild (piSession.ts) has nothing kb-shaped
  // left to preserve.
  {
    const kbRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-kbs-'))
    try {
      seedBundledPlugins(kbRoot)
      const LIST_A = [{ id: 'kb-a', name: 'Alpha' }]
      const LIST_B = [{ id: 'kb-b', name: 'Beta' }]
      const promptA = buildSystemPrompt(undefined, LIST_A, kbRoot)
      const promptB = buildSystemPrompt(undefined, LIST_B, kbRoot)
      const promptNone = buildSystemPrompt(undefined, [], kbRoot)
      assert(promptA.includes('plugin.knowledge.ask'), 'kbs: pack routes doc questions through ask')
      assert(promptA.includes('plugin.knowledge.kb'), 'kbs: pack tells the model to find a KB')
      assert(
        !promptA.includes('{{kbs}}') && !promptA.includes('no knowledge base is attached'),
        'kbs: no attachment state left in the template',
      )
      assert(promptA === promptB && promptNone === promptA, 'kbs: kb input no longer changes the prompt')
      assert(
        !promptNone.includes('kb-a') && !promptNone.includes('kb-b'),
        'kbs: no KB ids leak into the prompt',
      )
    } finally {
      fs.rmSync(kbRoot, { recursive: true, force: true })
    }
  }
} finally {
  fs.rmSync(tmpDataRoot, { recursive: true, force: true })
}

console.log('\nAll checks PASS')
