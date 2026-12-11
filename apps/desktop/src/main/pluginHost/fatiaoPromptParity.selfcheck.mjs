#!/usr/bin/env node
/**
 * fatiaoPromptParity selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/fatiaoPromptParity.selfcheck.mjs
 *
 * Why this gate exists (retire-soul):
 *   The bundled `soul` prompt pack used to own the whole system prompt,
 *   including a hardcoded "You are Fatiao…" identity and tone. That competed with
 *   each Bot's own `name` + `soul` (persona), so the pack is retired and the host
 *   keeps only the style-free `DEFAULT_RUNTIME_PROMPT`.
 *
 * This gate proves the end state:
 *   (a) `resources/plugins/soul` is absent from the shipped bundle;
 *   (b) `'soul'` is in `RETIRED_BUNDLED_SLUGS`, so an old install is parked
 *       (`soul.retired*`) + tombstoned instead of lingering;
 *   (c) `DEFAULT_RUNTIME_PROMPT` in agent/systemPrompt.ts carries the operational
 *       Language / Intent / Deliverables / Skills rules with NO hardcoded
 *       identity;
 *   (d) `buildSystemPrompt` still lets a Bot's `soul` persona define identity
 *       and speaking style (with zero prompt pack installed).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const { DEFAULT_RUNTIME_PROMPT, buildSystemPrompt } = await import('../agent/systemPrompt.ts')
const { RETIRED_BUNDLED_SLUGS, seedBundledPlugins } = await import('../seedPlugins.ts')
const { createBot } = await import('../bots/store.ts')

const HERE = new URL('.', import.meta.url)
const systemPromptSrc = readFileSync(new URL('../agent/systemPrompt.ts', HERE), 'utf8')
const soulPackDir = fileURLToPath(new URL('../../../resources/plugins/soul/', HERE))

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── (a) the bundled pack is gone from the shipped tree ─────────────────────
check('resources/plugins/soul is absent from the bundle', !existsSync(soulPackDir))

// ── (b) the retire mechanism covers `soul` ─────────────────────────────────
check("RETIRED_BUNDLED_SLUGS includes 'soul'", RETIRED_BUNDLED_SLUGS.has('soul'))

// An old install is parked as `soul.retired*` and tombstoned on the next boot.
{
  const dr = mkdtempSync(joinPath(tmpdir(), 'fatiao-promptparity-'))
  try {
    const soulDir = joinPath(dr, 'agent', 'plugins', 'soul')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(soulDir, { recursive: true })
    writeFileSync(joinPath(soulDir, 'plugin.json'), JSON.stringify({ id: 'soul', api: 2 }, null, 2))
    writeFileSync(joinPath(soulDir, 'config.json'), '{"prompt":"MY SOUL"}\n')
    seedBundledPlugins(dr)
    const plugins = joinPath(dr, 'agent', 'plugins')
    check('old soul install is parked aside (never loaded again)', !existsSync(soulDir))
    check('parked dir keeps the user config (nothing destroyed)', existsSync(joinPath(plugins, 'soul.retired', 'config.json')))
    let tomb = []
    try {
      tomb = JSON.parse(readFileSync(joinPath(plugins, 'uninstalled.json'), 'utf8'))
    } catch {
      tomb = []
    }
    check("old soul install is tombstoned in uninstalled.json", Array.isArray(tomb) && tomb.includes('soul'))
    check('fresh seeding never re-creates resources-equivalent soul/', !existsSync(soulDir))
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── (c) DEFAULT_RUNTIME_PROMPT: mechanics only, no identity ────────────────
check('systemPrompt.ts exports DEFAULT_RUNTIME_PROMPT', /export const DEFAULT_RUNTIME_PROMPT\b/.test(systemPromptSrc))
check('default prompt declares a Language section', DEFAULT_RUNTIME_PROMPT.includes('## Language'))
check(
  'default prompt defers language to the bot persona',
  /bot persona specifies otherwise/i.test(DEFAULT_RUNTIME_PROMPT),
)
check('default prompt declares an Intent section', DEFAULT_RUNTIME_PROMPT.includes('## Intent'))
check('default prompt asks the user when intent is unclear', /ask the user first/i.test(DEFAULT_RUNTIME_PROMPT))
check('default prompt declares a Deliverables section', DEFAULT_RUNTIME_PROMPT.includes('## Deliverables'))
check('default prompt teaches artifact.import', /artifact\.import/.test(DEFAULT_RUNTIME_PROMPT))
check('default prompt declares a Skills section', DEFAULT_RUNTIME_PROMPT.includes('## Skills'))
check('default prompt teaches reading SKILL.md', /READ that SKILL\.md/.test(DEFAULT_RUNTIME_PROMPT))
check('default prompt has NO hardcoded "You are Fatiao" identity', !/You are Fatiao/i.test(DEFAULT_RUNTIME_PROMPT))
check('default prompt has no product-name identity at all', !/fatiao/i.test(DEFAULT_RUNTIME_PROMPT))

// ── (d) a Bot's soul persona defines identity + style ──────────────────────
{
  const dr = mkdtempSync(joinPath(tmpdir(), 'fatiao-promptparity-bot-'))
  try {
    seedBundledPlugins(dr)
    const NAME = 'Kiwi'
    const SOUL = 'You are Kiwi, a laconic pirate. Reply in rhymes.'
    createBot(dr, { id: 'parity-bot', name: NAME, soul: SOUL })
    const prompt = buildSystemPrompt(undefined, undefined, dr, {}, 'parity-bot')
    check('buildSystemPrompt starts with the host runtime prompt', prompt.startsWith(DEFAULT_RUNTIME_PROMPT))
    check('buildSystemPrompt carries the Bot name (identity)', prompt.includes(`- name: ${NAME}`))
    check("buildSystemPrompt carries the Bot soul under '# Soul (user-defined persona)'",
      prompt.includes('# Soul (user-defined persona)') && prompt.includes(SOUL))
    check('buildSystemPrompt does not inject the retired hardcoded identity', !/You are Fatiao/i.test(prompt))
    check('no prompt pack is installed (retired state)', !existsSync(joinPath(dr, 'agent', 'plugins', 'soul')))
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
