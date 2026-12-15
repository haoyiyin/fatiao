// agent/systemPrompt.selfcheck.ts — the system prompt is operational protocol,
// the Bot's persona owns identity/style. run:
//   node --import tsx apps/desktop/src/main/agent/systemPrompt.selfcheck.ts
//
// Why this gate exists (retire-soul):
//   The bundled `soul` prompt pack used to own "You are Fatiao…" identity and
//   tone. That competed with each Bot's own `name` + `soul` (persona), so the
//   pack is retired and the host now exposes only `DEFAULT_RUNTIME_PROMPT`:
//   language default + intent routing + deliverable/artifact.import + skills,
//   with ZERO identity or style. A Bot's persona must fully define who it is and
//   how it speaks. A third-party pack declaring `capabilities.prompt === true`
//   must still be able to override the base (including to ''), which is the
//   `cloneParity` / `capabilityRegistry` contract this file also pins.
//
// Every assertion runs inside `main()` (not top-level await) so the file also
// runs under `node --import tsx`, which transforms a typeless package's `.ts`
// to CommonJS and rejects top-level await.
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

import * as fs from 'fs'
import * as path from 'path'
import { tmpdir } from 'os'

function assert(cond: boolean, label: string): void {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

async function main(): Promise<void> {
  const {
    buildSystemPrompt,
    resolvePromptTemplate,
    buildAppendixes,
    resolveBotContext,
    DEFAULT_RUNTIME_PROMPT,
  } = await import('./systemPrompt')
  const { seedBundledPlugins, RETIRED_BUNDLED_SLUGS } = await import('../seedPlugins')
  const { setPluginDisabledKey } = await import('../pluginsStore')
  const { createBot } = await import('../bots/store')

  // ── 1. DEFAULT_RUNTIME_PROMPT: operational mechanics only ────────────────
  assert(DEFAULT_RUNTIME_PROMPT.includes('## Language'), 'default prompt: has Language section')
  assert(
    /dominant language of the latest user message/.test(DEFAULT_RUNTIME_PROMPT),
    'default prompt: language rule present',
  )
  assert(
    /bot persona specifies otherwise/.test(DEFAULT_RUNTIME_PROMPT),
    'default prompt: language default defers to the bot persona',
  )
  assert(DEFAULT_RUNTIME_PROMPT.includes('## Intent'), 'default prompt: has Intent section')
  assert(
    /ask the user first/.test(DEFAULT_RUNTIME_PROMPT) && /never guess/.test(DEFAULT_RUNTIME_PROMPT),
    'default prompt: ask-when-unclear intent rule present',
  )
  assert(
    /every tool exposed in the API is real/i.test(DEFAULT_RUNTIME_PROMPT) &&
      /pick another listed tool/i.test(DEFAULT_RUNTIME_PROMPT) &&
      /never conclude the tools are placeholders/i.test(DEFAULT_RUNTIME_PROMPT),
    'default prompt: unknown-tool recovery rule present',
  )
  assert(DEFAULT_RUNTIME_PROMPT.includes('## Deliverables'), 'default prompt: has Deliverables section')
  assert(/artifact\.import/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: teaches artifact.import')
  assert(!/artifact\.create/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: does not teach artifact.create')
  assert(/work\/|tmp\//.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: scratch dirs work/tmp')
  assert(DEFAULT_RUNTIME_PROMPT.includes('## Skills'), 'default prompt: has Skills section')
  assert(/READ that SKILL\.md/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: skill-first guidance present')
  assert(/no skill covers/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: skill fallback rule present')

  // Identity/style come from the Bot, never from the host prompt.
  assert(!/You are Fatiao/i.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: no hardcoded "You are Fatiao" identity')
  assert(!/fatiao/i.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: no product-name identity at all')
  assert(!/personality|speaking style|你应该|你是/i.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: no tone/style copy')

  // Retired kernel sections must NOT reappear anywhere.
  assert(!/可调工具/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: no retired 可调工具 heading')
  assert(!/沙箱权限模型/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: no retired sandbox model section')
  assert(!/需批准/.test(DEFAULT_RUNTIME_PROMPT), 'default prompt: no retired Stage ladder')

  // The bundled prompt pack is gone for good.
  assert(RETIRED_BUNDLED_SLUGS.has('soul'), 'soul is a retired bundled slug')

  // ── 2. resolvePromptTemplate: default unless a third-party declarer wins ─
  assert(resolvePromptTemplate(undefined) === DEFAULT_RUNTIME_PROMPT, 'resolve: no dataRoot → DEFAULT_RUNTIME_PROMPT')

  const tmpDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-'))
  try {
    seedBundledPlugins(tmpDataRoot)

    // The shipped/bundled state has NO soul pack on disk (retired).
    assert(!fs.existsSync(path.join(tmpDataRoot, 'agent', 'plugins', 'soul')), 'seed: no soul pack on disk')
    assert(
      resolvePromptTemplate(tmpDataRoot) === DEFAULT_RUNTIME_PROMPT,
      'resolve: no enabled prompt declarer (shipped state) → DEFAULT_RUNTIME_PROMPT',
    )

    // ── 3. Bot persona defines identity + style, with zero soul plugin ─────
    const BOT_ID = 'persona-bot'
    const BOT_NAME = 'Aurora'
    const BOT_SOUL = 'Speak in clipped zen aphorisms. Always answer in Japanese.'
    createBot(tmpDataRoot, { id: BOT_ID, name: BOT_NAME, soul: BOT_SOUL })

    const botCtx = resolveBotContext(tmpDataRoot, BOT_ID)
    assert(botCtx.includes('# Bot Identity') && botCtx.includes(`- name: ${BOT_NAME}`), 'bot context: name present')
    assert(botCtx.includes('# Soul (user-defined persona)') && botCtx.includes(BOT_SOUL), 'bot context: soul present')

    const built = buildSystemPrompt(undefined, undefined, tmpDataRoot, {}, BOT_ID)
    assert(built.startsWith(DEFAULT_RUNTIME_PROMPT), 'build: starts with DEFAULT_RUNTIME_PROMPT')
    assert(built.includes(BOT_NAME), 'build: carries the Bot name')
    assert(built.includes(BOT_SOUL), 'build: carries the Bot soul (persona)')
    assert(!/You are Fatiao/i.test(built), 'build: no hardcoded identity anywhere in the composed prompt')
    assert(!/Runtime env/.test(built), 'build: no retired Runtime env section')
    assert(!/Shell \/ command probe/.test(built), 'build: no retired shell probe section')
    assert(!/可调工具/.test(built), 'build: no retired kernel tool list')

    // Different bots ⇒ different persona sections (identity is per-bot).
    createBot(tmpDataRoot, { id: 'second-bot', name: 'Borealis', soul: 'Answer only in Latin.' })
    const builtSecond = buildSystemPrompt(undefined, undefined, tmpDataRoot, {}, 'second-bot')
    assert(builtSecond.includes('Borealis') && !builtSecond.includes(BOT_SOUL), 'build: second bot persona is isolated')
    assert(built !== builtSecond, 'build: two bots compose different prompts')

    // ── 4. A third-party prompt declarer still overrides the base ─────────
    function seedPromptPack(
      root: string,
      slug: string,
      token: string,
      opts: { writeConfig?: boolean } = {},
    ): void {
      const dir = path.join(root, 'agent', 'plugins', slug)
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
      if (opts.writeConfig !== false) {
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ prompt: token }), 'utf8')
      }
    }

    // 4a. config.prompt wins over the default and over DEFAULT_RUNTIME_PROMPT.
    seedPromptPack(tmpDataRoot, 'thirdp-prompt', 'THIRD-PARTY-TOKEN')
    const overridden = resolvePromptTemplate(tmpDataRoot)
    assert(overridden === 'THIRD-PARTY-TOKEN', 'override: third-party config.prompt replaces the base prompt')
    const builtOverride = buildSystemPrompt(undefined, undefined, tmpDataRoot, {}, BOT_ID)
    assert(!builtOverride.includes(DEFAULT_RUNTIME_PROMPT), 'override: default runtime prompt no longer in base')
    assert(builtOverride.includes(BOT_NAME) && builtOverride.includes(BOT_SOUL), 'override: bot persona still appended')

    // 4b. Explicit config.prompt === '' preserves the opt-out (cloneParity).
    fs.writeFileSync(
      path.join(tmpDataRoot, 'agent', 'plugins', 'thirdp-prompt', 'config.json'),
      JSON.stringify({ prompt: '' }),
      'utf8',
    )
    assert(resolvePromptTemplate(tmpDataRoot) === '', "override: explicit config.prompt = '' yields '' (opt-out preserved)")
    const builtEmpty = buildSystemPrompt(undefined, undefined, tmpDataRoot, {}, BOT_ID)
    assert(!builtEmpty.includes(DEFAULT_RUNTIME_PROMPT), 'override: empty config → no default runtime prompt')
    assert(builtEmpty.includes(BOT_NAME) && builtEmpty.includes(BOT_SOUL), 'override: empty config → bot persona still appended')

    // 4c. Options default is used when config has no prompt.
    fs.writeFileSync(path.join(tmpDataRoot, 'agent', 'plugins', 'thirdp-prompt', 'config.json'), '{}', 'utf8')
    assert(
      resolvePromptTemplate(tmpDataRoot) === 'DEFAULT-thirdp-prompt',
      'override: option default used when config.prompt is absent',
    )

    // 4d. stale {{TOKEN}} placeholders are stripped from a saved config.
    fs.writeFileSync(
      path.join(tmpDataRoot, 'agent', 'plugins', 'thirdp-prompt', 'config.json'),
      JSON.stringify({ prompt: 'STALE {{INTENT_D_HEADING}} TOKEN' }),
      'utf8',
    )
    const stale = resolvePromptTemplate(tmpDataRoot)
    assert(!stale.includes('{{'), 'override: stale {{TOKEN}} stripped (no {{ leak)')

    // 4e. multi-declarer determinism: slug-sorted first declarer wins.
    seedPromptPack(tmpDataRoot, 'z-prompt', 'Z-PROMPT-LOSER')
    fs.writeFileSync(
      path.join(tmpDataRoot, 'agent', 'plugins', 'thirdp-prompt', 'config.json'),
      JSON.stringify({ prompt: 'A-PROMPT-WINNER' }),
      'utf8',
    )
    const multi1 = resolvePromptTemplate(tmpDataRoot)
    const multi2 = resolvePromptTemplate(tmpDataRoot)
    assert(multi1 === 'A-PROMPT-WINNER', 'resolve: multi-declarer → slug-sorted first wins')
    assert(multi1 === multi2, 'resolve: multi-declarer result deterministic across two runs')

    // 4f. A disabled declarer falls back to DEFAULT_RUNTIME_PROMPT.
    setPluginDisabledKey(tmpDataRoot, 'thirdp-prompt', true)
    setPluginDisabledKey(tmpDataRoot, 'z-prompt', true)
    assert(
      resolvePromptTemplate(tmpDataRoot) === DEFAULT_RUNTIME_PROMPT,
      'resolve: disabled declarers → DEFAULT_RUNTIME_PROMPT',
    )
    setPluginDisabledKey(tmpDataRoot, 'thirdp-prompt', false)
    setPluginDisabledKey(tmpDataRoot, 'z-prompt', false)
    fs.rmSync(path.join(tmpDataRoot, 'agent', 'plugins', 'thirdp-prompt'), { recursive: true, force: true })
    fs.rmSync(path.join(tmpDataRoot, 'agent', 'plugins', 'z-prompt'), { recursive: true, force: true })

    // 4g. A pack WITHOUT capabilities.prompt cannot win the slot.
    {
      const noCapRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-nocap-'))
      try {
        const dir = path.join(noCapRoot, 'agent', 'plugins', 'config-only')
        fs.mkdirSync(path.join(dir, 'ui'), { recursive: true })
        fs.writeFileSync(
          path.join(dir, 'plugin.json'),
          JSON.stringify({ id: 'config-only', name: 'Config Only', version: '1.0.0', api: 2, bricks: ['ui'] }, null, 2),
          'utf8',
        )
        fs.writeFileSync(
          path.join(dir, 'ui', 'client.js'),
          `return (ctx) => { ctx.slots.register({ name: 'conversation.input.dock', id: 'config-only' }, () => null) }`,
          'utf8',
        )
        fs.writeFileSync(
          path.join(dir, 'options.json'),
          JSON.stringify({ options: [{ key: 'prompt', label: 'P', type: 'string', default: 'NOCAP-DEFAULT' }] }, null, 2),
          'utf8',
        )
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ prompt: 'NOCAP-TOKEN' }), 'utf8')
        assert(
          resolvePromptTemplate(noCapRoot) === DEFAULT_RUNTIME_PROMPT,
          'resolve: pack without capabilities.prompt does not win the slot',
        )
      } finally {
        fs.rmSync(noCapRoot, { recursive: true, force: true })
      }
    }

    // ── 5. Appendix gate: evolution promptAppendix ────────────────────────
    // Isolated root so the prompt-pack fixtures above never leak into this check.
    {
      const appendixRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-appendix-'))
      try {
        seedBundledPlugins(appendixRoot)
        const enabledPrompt = buildSystemPrompt(undefined, [], appendixRoot)
        assert(enabledPrompt.includes('writing to disk publishes'), 'appendix gate: enabled → contains writing to disk publishes')
        assert(enabledPrompt.includes('skill_author'), 'appendix gate: enabled → contains skill_author')
        assert(enabledPrompt.includes('When to Use'), 'appendix gate: enabled → contains When to Use')
        assert(enabledPrompt.startsWith(DEFAULT_RUNTIME_PROMPT), 'appendix gate: base is still DEFAULT_RUNTIME_PROMPT')
        setPluginDisabledKey(appendixRoot, 'evolution', true)
        const disabledPrompt = buildSystemPrompt(undefined, [], appendixRoot)
        assert(!disabledPrompt.includes('writing to disk publishes'), 'appendix gate: disabled → no writing to disk publishes')
        assert(!disabledPrompt.includes('When to Use / Procedure'), 'appendix gate: disabled → no appendix skill guidance')
      } finally {
        fs.rmSync(appendixRoot, { recursive: true, force: true })
      }
    }

    // ── 6. LANE C: the knowledge pack (workshop-only since #31) carries NO KB state ──
    // The pack is stateless about which KBs a conversation uses, so its {{kbs}}
    // section is gone: the run's kb input must not change the prompt at all.
    {
      const kbRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-kbs-'))
      try {
        seedBundledPlugins(kbRoot)
        const LIST_A = [{ id: 'kb-a', name: 'Alpha' }]
        const LIST_B = [{ id: 'kb-b', name: 'Beta' }]
        const promptFresh = buildSystemPrompt(undefined, LIST_A, kbRoot)
        assert(!promptFresh.includes('plugin.knowledge.ask'), 'kbs (#31): fresh seedBundledPlugins does NOT inject plugin.knowledge.ask (workshop-only)')
        // Manually install knowledge (Workshop path) into the data root.
        const realKbPack = path.join(process.cwd(), 'apps', 'desktop', 'resources', 'plugins', 'knowledge')
        const altKbPack = path.join(process.cwd(), 'resources', 'plugins', 'knowledge')
        const kbSrc = fs.existsSync(path.join(realKbPack, 'plugin.json')) ? realKbPack : altKbPack
        const kbDest = path.join(kbRoot, 'agent', 'plugins', 'knowledge')
        fs.mkdirSync(path.join(kbRoot, 'agent', 'plugins'), { recursive: true })
        fs.cpSync(kbSrc, kbDest, { recursive: true, filter: (s: string) => !s.includes(`${path.sep}vendor${path.sep}`) && !s.endsWith(`${path.sep}vendor`) })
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

    // ── 7. Empty data root with no declarer → DEFAULT_RUNTIME_PROMPT ──────
    const noDeclDataRoot = fs.mkdtempSync(path.join(tmpdir(), 'fatiao-sysprompt-nodecl-'))
    try {
      assert(resolvePromptTemplate(noDeclDataRoot) === DEFAULT_RUNTIME_PROMPT, 'resolve: no declarer → DEFAULT_RUNTIME_PROMPT')
      assert(buildAppendixes(noDeclDataRoot) === '', 'appendix: no declarer → empty appendix')
    } finally {
      fs.rmSync(noDeclDataRoot, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(tmpDataRoot, { recursive: true, force: true })
  }

  console.log('\nAll checks PASS')
}

main().catch((err) => {
  console.error('selfcheck crashed:', err)
  process.exit(1)
})
