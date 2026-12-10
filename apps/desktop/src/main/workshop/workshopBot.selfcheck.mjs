#!/usr/bin/env node
/**
 * workshop bot selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/workshopBot.selfcheck.mjs
 *
 * Tests bot package staging, validation, import, sync, and unsubscribe.
 * Pure filesystem + store operations; no Steam required.
 */
import assert from 'node:assert/strict'
import { join as joinPath, dirname as dirnamePath, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  cpSync,
  lstatSync,
  readdirSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const __dirname = dirnamePath(fileURLToPath(import.meta.url))
const repoRoot = joinPath(__dirname, '..', '..', '..', '..', '..')

installTsHooks()

const TMPDIR = tmpdir

let passed = 0
let failed = 0

function check(cond, label) {
  if (cond) {
    console.log(`PASS: ${label}`)
    passed++
  } else {
    console.error(`FAIL: ${label}`)
    failed++
  }
}

// ── Load modules via tsx ──
const {
  WorkshopError,
  importBotWorkshopPackage,
  readSubscriptions,
  readUnsubscribedBotItems,
  writeSubscription,
  removeSubscription,
  unsubscribeWorkshopItem,
} = await import('./workshopInstall.ts')

const {
  stageBotWorkshopPackage,
  stageWorkshopPackage,
  sanitizeBotAvatar,
  sanitizeBotDefaultModel,
  redactBotText,
  buildWorkshopTags,
  publishedMapKey,
  BOT_PACKAGE_MARKER,
  BOT_PACKAGE_VERSION,
} = await import('./workshopPublish.ts')

const { listSkills, importSkillDir, skillsRoot } = await import('../skillsStore.ts')
const { listPlugins, pluginsRoot, setPluginDisabledKey } = await import('../pluginsStore.ts')
const { DEFAULT_BOT_ID, assertSafeBotId } = await import('../bots/types.ts')
const { createBot, getBot, listBots } = await import('../bots/store.ts')
const { isHostIntegratedPlugin, isSafeSlug: isSafePluginSlug } = await import('../pluginsStore.ts')

const TEMP_BASE = mkdtempSync(join(TMPDIR(), 'fatiao-workshop-bot-'))

function cleanup() {
  rmSync(TEMP_BASE, { recursive: true, force: true })
}

try {
  // ── Test 1: buildWorkshopTags & publishedMapKey ──
  {
    const tags = buildWorkshopTags('bot', ['helper'])
    check(tags.includes('bot'), 'buildWorkshopTags includes kind')
    check(!tags.includes('skill'), 'buildWorkshopTags strips skill')
    check(!tags.includes('plugin'), 'buildWorkshopTags strips plugin')
    check(tags.includes('helper'), 'buildWorkshopTags keeps extra')

    const key = publishedMapKey('bot', 'demo-bot')
    check(key === 'bot:demo-bot', `publishedMapKey('bot', 'demo-bot') === 'bot:demo-bot'`)
  }

  // ── Test 2: sanitizeBotAvatar ──
  {
    check(sanitizeBotAvatar(undefined) === undefined, 'avatar rejects undefined')
    check(sanitizeBotAvatar(null) === undefined, 'avatar rejects null')
    check(sanitizeBotAvatar(123) === undefined, 'avatar rejects number')
    check(sanitizeBotAvatar('') === undefined, 'avatar rejects empty')
    check(sanitizeBotAvatar('/Users/username/avatar.png') === undefined, 'avatar rejects absolute Unix path')
    check(sanitizeBotAvatar('C:\\Users\\avatar.png') === undefined, 'avatar rejects Windows path')
    check(sanitizeBotAvatar('file:///etc/passwd') === undefined, 'avatar rejects file:// URL')
    check(sanitizeBotAvatar('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==') !== undefined, 'avatar accepts small data URL')
    check(sanitizeBotAvatar('🤖') !== undefined, 'avatar accepts emoji')
    check(sanitizeBotAvatar('preset_key_1') !== undefined, 'avatar accepts preset key')
  }

  // ── Test 3: sanitizeBotDefaultModel ──
  {
    check(sanitizeBotDefaultModel(undefined) === null, 'model rejects undefined')
    check(sanitizeBotDefaultModel(null) === null, 'model rejects null')
    check(sanitizeBotDefaultModel('invalid') === null, 'model rejects string')
    check(sanitizeBotDefaultModel({ providerId: 'custom_fake', modelId: 'xxx' }) === null, 'model strips custom_*')
    check(sanitizeBotDefaultModel({ providerId: 'openai', modelId: 'gpt-4o' }) !== null, 'model keeps public openai')
    check(sanitizeBotDefaultModel({ providerId: 'anthropic', modelId: 'claude-3' }) !== null, 'model keeps public anthropic')
    check(sanitizeBotDefaultModel({ providerId: '', modelId: 'xxx' }) === null, 'model strips empty providerId')
    check(sanitizeBotDefaultModel({ providerId: 'openai', modelId: '' }) === null, 'model strips empty modelId')
    // Secret-shaped modelIds are pasted credentials, not model names.
    check(sanitizeBotDefaultModel({ providerId: 'openai', modelId: 'sk-1234567890abcdef' }) === null, 'model strips sk- modelId')
    check(sanitizeBotDefaultModel({ providerId: 'openai', modelId: 'Bearer abcdef' }) === null, 'model strips Bearer modelId')
    check(sanitizeBotDefaultModel({ providerId: 'openai', modelId: 'eyJhbGciOiJIUzI1NiJ9' }) === null, 'model strips JWT-shaped modelId')
    check(sanitizeBotDefaultModel({ providerId: 'openai', modelId: 'gpt-4o' }) !== null, 'model keeps a normal modelId')
    check(sanitizeBotDefaultModel({ providerId: 'sk-live', modelId: 'gpt-4o' }) === null, 'model strips secret-shaped providerId')
  }

  // ── Test 4: redactBotText ──
  {
    const input = 'My API key is sk-1234567890abcdefghijklmnop and GitHub token is ghp_xxxxxxxxxxxxxxxx. Normal text stays.'
    const output = redactBotText(input)
    check(!output.includes('sk-1234567890abcdefghijklmnop'), 'redacts sk- keys')
    check(!output.includes('ghp_xxxxxxxxxxxxxxxx'), 'redacts ghp_ tokens')
    check(output.includes('Normal text stays'), 'preserves normal prose')
    check(!output.includes('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'redacts Bearer JWT')
  }

  // ── Test 5: stageBotWorkshopPackage ──
  {
    const dataRoot = mkdtempSync(join(TEMP_BASE, 'data-stage-'))
    const botId = 'staged-bot-123'
    assertSafeBotId(botId)

    // Create bot with soul containing fake secret
    const bot = createBot(dataRoot, {
      id: botId,
      name: 'Staged Bot',
      soul: 'API_KEY=sk-1234567890abcdefghijklmnop\npassword: secret123'
    })

    // Import a valid skill for this bot
    const skillSrc = mkdtempSync(join(TEMP_BASE, 'skill-src-'))
    writeFileSync(join(skillSrc, 'SKILL.md'), '---\nname: Demo Skill\ndescription: Demo skill description\n---\n\n# Demo Skill\n\nThis is a test skill.\n')
    importSkillDir(dataRoot, skillSrc, { preferredSlug: 'demo-skill', botId })

    // Enable a third-party plugin with config.json + data/secret.txt + PLUGIN.md + hostLocales.json (i18n brick)
    const pluginSrc = mkdtempSync(join(TEMP_BASE, 'plugin-src-'))
    mkdirSync(join(pluginSrc, 'data'), { recursive: true })
    writeFileSync(join(pluginSrc, 'plugin.json'), JSON.stringify({
      id: 'third-party-plugin',
      name: 'Third Party Plugin',
      description: 'Third party test plugin',
      version: '1.0.0',
      api: 2,
      bricks: ['i18n'],
    }))
    // Minimal hostLocales.json for i18n brick validation
    mkdirSync(join(pluginSrc, 'locales'), { recursive: true })
    writeFileSync(
      join(pluginSrc, 'locales', 'hostLocales.json'),
      JSON.stringify({ 'test.key': 'Test value' }),
    )
    writeFileSync(join(pluginSrc, 'backend.js'), 'export function register(ctx) {}')
    writeFileSync(join(pluginSrc, 'PLUGIN.md'), '---\nname: third-party-plugin\ndescription: Third party plugin\n---\n')
    writeFileSync(join(pluginSrc, 'config.json'), JSON.stringify({ apiKey: 'secret-config-value' }))
    writeFileSync(join(pluginSrc, 'data', 'secret.txt'), 'plugin-secret-data')
    // Nested user-state names are legitimate assets and MUST ship.
    mkdirSync(join(pluginSrc, 'models', 'base'), { recursive: true })
    writeFileSync(join(pluginSrc, 'models', 'base', 'config.json'), JSON.stringify({ vocab: 32000 }))
    mkdirSync(join(pluginSrc, 'assets', 'data'), { recursive: true })
    writeFileSync(join(pluginSrc, 'assets', 'data', 'keep.txt'), 'legit asset')

    // Actually create plugin dir properly
    const pluginDir = join(pluginsRoot(dataRoot), 'third-party-plugin')
    mkdirSync(pluginDir, { recursive: true })
    cpSync(pluginSrc, pluginDir, { recursive: true, force: true })
    setPluginDisabledKey(dataRoot, 'third-party-plugin', false, botId)

    // Create workshop-only official catalog plugin (cf-publish) — must be EXCLUDED from bot package
    const cfPublishSrc = mkdtempSync(join(TEMP_BASE, 'cf-publish-src-'))
    mkdirSync(join(cfPublishSrc, 'data'), { recursive: true })
    mkdirSync(join(cfPublishSrc, 'locales'), { recursive: true })
    writeFileSync(join(cfPublishSrc, 'plugin.json'), JSON.stringify({
      id: 'cf-publish',
      name: 'Cloudflare Publish',
      description: 'Workshop-only plugin regression test',
      version: '1.0.0',
      api: 2,
      bricks: ['i18n'],
    }))
    writeFileSync(join(cfPublishSrc, 'backend.js'), 'export function register(ctx) {}')
    writeFileSync(join(cfPublishSrc, 'PLUGIN.md'), '---\nname: cf-publish\ndescription: Cloudflare Publish\n---\n')
    writeFileSync(join(cfPublishSrc, 'config.json'), JSON.stringify({ token: 'cf-secret' }))
    writeFileSync(join(cfPublishSrc, 'data', 'token.txt'), 'cf-data')
    writeFileSync(join(cfPublishSrc, 'locales', 'hostLocales.json'), JSON.stringify({ 'test.key': 'test value' }))
    const cfPublishDir = join(pluginsRoot(dataRoot), 'cf-publish')
    mkdirSync(cfPublishDir, { recursive: true })
    cpSync(cfPublishSrc, cfPublishDir, { recursive: true, force: true })
    setPluginDisabledKey(dataRoot, 'cf-publish', false, botId)

    // Create bundled factory plugin (knowledge) — must be EXCLUDED from bot package
    const knowledgeSrc = mkdtempSync(join(TEMP_BASE, 'knowledge-src-'))
    mkdirSync(join(knowledgeSrc, 'locales'), { recursive: true })
    writeFileSync(join(knowledgeSrc, 'plugin.json'), JSON.stringify({
      id: 'knowledge',
      name: 'Knowledge',
      description: 'Bundled factory plugin',
      version: '1.0.0',
      api: 2,
      bricks: ['i18n'],
    }))
    writeFileSync(join(knowledgeSrc, 'backend.js'), 'export function register(ctx) {}')
    writeFileSync(join(knowledgeSrc, 'PLUGIN.md'), '---\nname: knowledge\ndescription: Knowledge\n---\n')
    writeFileSync(join(knowledgeSrc, 'locales', 'hostLocales.json'), JSON.stringify({ 'test.key': 'test value' }))
    const knowledgeDir = join(pluginsRoot(dataRoot), 'knowledge')
    mkdirSync(knowledgeDir, { recursive: true })
    cpSync(knowledgeSrc, knowledgeDir, { recursive: true, force: true })
    setPluginDisabledKey(dataRoot, 'knowledge', false, botId)

    // Simulated legacy `decisions` pack (retired in 3.6.1) — enabled on the bot,
    // so only the RETIRED_BUNDLED_SLUGS filter keeps it out of the package. A
    // pack that could not be parked (Windows EBUSY) must still never ship.
    const decisionsSrc = mkdtempSync(join(TEMP_BASE, 'decisions-src-'))
    mkdirSync(join(decisionsSrc, 'locales'), { recursive: true })
    writeFileSync(join(decisionsSrc, 'plugin.json'), JSON.stringify({
      id: 'decisions',
      name: 'Decisions',
      description: 'Retired legacy plugin regression test',
      version: '1.0.0',
      api: 2,
      bricks: ['i18n'],
    }))
    writeFileSync(join(decisionsSrc, 'backend.js'), 'export function register(ctx) {}')
    writeFileSync(join(decisionsSrc, 'PLUGIN.md'), '---\nname: decisions\ndescription: Decisions\n---\n')
    writeFileSync(join(decisionsSrc, 'locales', 'hostLocales.json'), JSON.stringify({ 'test.key': 'test value' }))
    const decisionsDir = join(pluginsRoot(dataRoot), 'decisions')
    mkdirSync(decisionsDir, { recursive: true })
    cpSync(decisionsSrc, decisionsDir, { recursive: true, force: true })
    setPluginDisabledKey(dataRoot, 'decisions', false, botId)

    // Assert BEFORE staging that listPlugins contains BOTH cf-publish and knowledge
    const preList = listPlugins(dataRoot, botId)
    assert(preList.some(p => p.slug === 'cf-publish'), 'Test 5: listPlugins must contain cf-publish before staging')
    assert(preList.some(p => p.slug === 'knowledge'), 'Test 5: listPlugins must contain knowledge before staging')

    // Create dummy sessions/memory dirs under bot dir
    const botSessionsDir = join(dataRoot, 'sessions', `${botId}-sess`)
    const botMemoryDir = join(dataRoot, 'agent', 'bots', botId, 'memory')
    mkdirSync(botSessionsDir, { recursive: true })
    mkdirSync(botMemoryDir, { recursive: true })
    writeFileSync(join(botSessionsDir, 'session.txt'), 'session-data')
    writeFileSync(join(botMemoryDir, 'memory.txt'), 'memory-data')

    // Stage the bot
    const staged = stageBotWorkshopPackage(dataRoot, botId)

    // Assert bot.json exists and has correct version
    check(existsSync(join(staged.stagedBotDir, BOT_PACKAGE_MARKER)), 'staged bot.json exists')
    const manifest = JSON.parse(readFileSync(join(staged.stagedBotDir, BOT_PACKAGE_MARKER), 'utf-8'))
    check(manifest.version === BOT_PACKAGE_VERSION, `bot.json version === ${BOT_PACKAGE_VERSION}`)

    // Assert soul is redacted (no raw sk- key)
    check(!manifest.soul?.includes('sk-1234567890abcdefghijklmnop'), 'soul redacts sk- keys')
    check(!manifest.soul?.includes('secret123'), 'soul redacts secrets')

    // Assert enabledSkills contains the skill
    check(manifest.enabledSkills.includes('demo-skill'), 'enabledSkills includes demo-skill')

    // Assert enabledPlugins excludes host-integrated memory/automation
    check(!manifest.enabledPlugins.includes('memory'), 'enabledPlugins excludes memory')
    check(!manifest.enabledPlugins.includes('automation'), 'enabledPlugins excludes automation')
    // Third-party plugin should be included
    check(manifest.enabledPlugins.includes('third-party-plugin'), 'enabledPlugins includes third-party-plugin')
    // Workshop-only plugin (cf-publish) MUST be excluded from bot packages like knowledge
    check(!manifest.enabledPlugins.includes('cf-publish'), 'enabledPlugins excludes official catalog plugin cf-publish')
    // Bundled factory plugin (knowledge) MUST be excluded
    check(!manifest.enabledPlugins.includes('knowledge'), 'enabledPlugins excludes bundled factory plugin knowledge')
    // Retired legacy pack (decisions) MUST be excluded even when enabled on the bot
    check(!manifest.enabledPlugins.includes('decisions'), 'enabledPlugins excludes retired legacy plugin decisions')

    // Assert staged tree contains SKILL.md
    check(existsSync(join(staged.stagedBotDir, 'skills', 'demo-skill', 'SKILL.md')), 'staged tree has skills/demo-skill/SKILL.md')

    // Assert staged tree contains plugin.json
    check(existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'plugin.json')), 'staged tree has plugins/third-party-plugin/plugin.json')
    // Workshop-only plugin cf-publish MUST NOT be in staged tree (official catalog)
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'cf-publish')), 'staged tree excludes plugins/cf-publish')
    // Bundled factory plugin knowledge MUST NOT be in staged tree
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'knowledge')), 'staged tree excludes plugins/knowledge')
    // Retired legacy plugin decisions MUST NOT be in staged tree
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'decisions')), 'staged tree excludes plugins/decisions')

    // Assert staged tree EXCLUDES sessions/
    check(!existsSync(join(staged.stagedBotDir, 'sessions')), 'staged tree excludes sessions/')

    // Assert staged tree EXCLUDES memory/
    check(!existsSync(join(staged.stagedBotDir, 'memory')), 'staged tree excludes memory/')

    // Assert staged tree EXCLUDES plugins/<slug>/config.json
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'config.json')), 'staged tree excludes plugins/*/config.json')

    // Assert staged tree EXCLUDES plugins/<slug>/data/
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'data')), 'staged tree excludes plugins/*/data/')

    // Nested config.json / assets/data are NOT user state: they ship.
    check(existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'models', 'base', 'config.json')), 'staged tree keeps nested models/*/config.json')
    check(existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'assets', 'data', 'keep.txt')), 'staged tree keeps nested assets/data/')

    // Cleanup
    rmSync(staged.staging, { recursive: true, force: true })
  }

  // ── Test 6: importBotWorkshopPackage preserves existing plugin config/data ──
  {
    const dataRoot2 = mkdtempSync(join(TEMP_BASE, 'data-import-'))

    // Pre-install an existing plugin with custom config.json and data/user.txt
    const existingPluginDir = join(pluginsRoot(dataRoot2), 'existing-plugin')
    mkdirSync(existingPluginDir, { recursive: true })
    writeFileSync(join(existingPluginDir, 'plugin.json'), JSON.stringify({
      id: 'existing-plugin',
      version: '1.0.0',
      api: 2,
      name: 'Existing Plugin',
      files: ['backend.js']
    }))
    writeFileSync(join(existingPluginDir, 'backend.js'), 'export function register(ctx) {}')
    writeFileSync(join(existingPluginDir, 'config.json'), JSON.stringify({ customConfig: 'user-set-value' }))
    const dataDir = join(existingPluginDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'user.txt'), 'user-data-preserved')

    // Create a bot to import into
    const botId = 'imported-bot-new'
    assertSafeBotId(botId)
    const bot = createBot(dataRoot2, { id: botId, name: 'Imported Bot' })

    // Import a skill into bot
    const skillSrc = mkdtempSync(join(TEMP_BASE, 'skill-src-import-'))
    writeFileSync(join(skillSrc, 'SKILL.md'), '---\nname: Imported Skill\ndescription: Imported skill\n---\n\n# Imported Skill\n')
    importSkillDir(dataRoot2, skillSrc, { preferredSlug: 'imported-skill', botId })

    // Create staged bot package directory
    const stagedBotDir = mkdtempSync(join(TEMP_BASE, 'staged-import-'))
    const botPackageRoot = join(stagedBotDir, botId)
    mkdirSync(join(botPackageRoot, 'skills', 'imported-skill'), { recursive: true })
    cpSync(join(skillSrc, 'SKILL.md'), join(botPackageRoot, 'skills', 'imported-skill', 'SKILL.md'))
    writeFileSync(join(botPackageRoot, BOT_PACKAGE_MARKER), JSON.stringify({
      version: BOT_PACKAGE_VERSION,
      name: 'Imported Bot Package',
      description: 'A bot package',
      enabledSkills: ['imported-skill'],
      enabledPlugins: []
    }))

    // Import the bot package
    const result = await importBotWorkshopPackage(dataRoot2, botPackageRoot)

    // Assert new bot exists and is not default
    check(result.botId !== DEFAULT_BOT_ID, `imported botId (${result.botId}) !== DEFAULT_BOT_ID (${DEFAULT_BOT_ID})`)
    check(getBot(dataRoot2, result.botId) !== undefined, 'getBot returns imported bot')

    // Assert bot skill is imported under skillsRoot
    check(existsSync(join(skillsRoot(dataRoot2, result.botId), 'imported-skill', 'SKILL.md')), 'bot skill imported under skillsRoot')

    // Assert existing plugin's config.json preserved verbatim
    const preservedConfig = readFileSync(join(existingPluginDir, 'config.json'), 'utf-8')
    check(preservedConfig.includes('user-set-value'), 'existing plugin config.json preserved')

    // Assert existing plugin's data/user.txt preserved
    const preservedUser = readFileSync(join(dataDir, 'user.txt'), 'utf-8')
    check(preservedUser === 'user-data-preserved', 'existing plugin data/user.txt preserved')

    // Cleanup
    rmSync(stagedBotDir, { recursive: true, force: true })
  }

  // ── Test 6b: Chinese/Unicode bot name installs with unique bot-* id ──
  {
    const dataRoot2 = mkdtempSync(join(TEMP_BASE, 'data-chinese-'))

    // Create staged bot package with Chinese name
    const stagedBotDir = mkdtempSync(join(TEMP_BASE, 'staged-chinese-'))
    const botPackageRoot = join(stagedBotDir, '产品助手') // Chinese name
    mkdirSync(botPackageRoot, { recursive: true })
    writeFileSync(join(botPackageRoot, BOT_PACKAGE_MARKER), JSON.stringify({
      version: BOT_PACKAGE_VERSION,
      name: '产品助手', // Chinese name that would become "----" if stripped
      description: 'A Chinese bot',
      enabledSkills: [],
      enabledPlugins: []
    }))

    // Import the bot package - should auto-generate unique bot-* id
    const result = await importBotWorkshopPackage(dataRoot2, botPackageRoot)

    // Assert new bot exists with unique bot-* id (not default, not from name)
    check(result.botId.startsWith('bot-'), `Chinese bot gets unique bot-* id: ${result.botId}`)
    check(result.botId !== DEFAULT_BOT_ID, `imported botId (${result.botId}) !== DEFAULT_BOT_ID`)
    check(getBot(dataRoot2, result.botId) !== undefined, 'getBot returns imported Chinese bot')

    // Cleanup
    rmSync(stagedBotDir, { recursive: true, force: true })
  }

  // ── Test 6c: Bot with uppercase/underscore ID stages cleanly ──
  {
    const dataRoot3 = mkdtempSync(join(TEMP_BASE, 'data-uppercase-'))

    // Create bot with uppercase and underscore
    const botId = 'My_Bot_1'
    assertSafeBotId(botId)
    const bot = createBot(dataRoot3, { id: botId, name: 'My Bot' })
    check(getBot(dataRoot3, botId) !== undefined, 'bot with uppercase/underscore created')

    // Stage it
    const staged = stageBotWorkshopPackage(dataRoot3, botId)
    check(existsSync(join(staged.stagedBotDir, BOT_PACKAGE_MARKER)), 'staged bot.json exists for uppercase bot')

    // Cleanup
    rmSync(staged.staging, { recursive: true, force: true })
  }

  // ── Test 6d: Updating existing bot sanitizes custom_* defaultModel ──
  {
    const dataRoot4 = mkdtempSync(join(TEMP_BASE, 'data-update-'))

    // Create bot with custom_* model
    const botId = 'update-test-bot'
    assertSafeBotId(botId)
    const bot = createBot(dataRoot4, {
      id: botId,
      name: 'Update Test Bot',
      defaultModel: { providerId: 'custom_fake', modelId: 'xxx' }
    })
    check(getBot(dataRoot4, botId) !== undefined, 'bot with custom_* model created')

    // Create staged bot package with same bot but different model
    const stagedBotDir = mkdtempSync(join(TEMP_BASE, 'staged-update-'))
    const botPackageRoot = join(stagedBotDir, botId)
    mkdirSync(botPackageRoot, { recursive: true })
    writeFileSync(join(botPackageRoot, BOT_PACKAGE_MARKER), JSON.stringify({
      version: BOT_PACKAGE_VERSION,
      name: 'Updated Bot Name',
      description: 'Updated description',
      defaultModel: { providerId: 'custom_new', modelId: 'yyy' }, // Still custom_*
      enabledSkills: [],
      enabledPlugins: []
    }))

    // Update the bot package
    const result = await importBotWorkshopPackage(dataRoot4, botPackageRoot, { existingBotId: botId })

    // Assert defaultModel is sanitized to null (custom_* stripped)
    const updatedBot = getBot(dataRoot4, botId)
    check(updatedBot?.defaultModel === null, `custom_* model sanitized to null on update: ${JSON.stringify(updatedBot?.defaultModel)}`)

    // Cleanup
    rmSync(stagedBotDir, { recursive: true, force: true })
  }

  // ── Test 7: importBotWorkshopPackage rejects symlinks ──
  {
    const dataRoot3 = mkdtempSync(join(TEMP_BASE, 'data-symlink-'))
    const botId = 'symlink-bot-test'
    assertSafeBotId(botId)
    const bot = createBot(dataRoot3, { id: botId, name: 'Symlink Bot' })

    // Create staged bot package with symlink
    const stagedBotDir = mkdtempSync(join(TEMP_BASE, 'staged-symlink-'))
    const botPackageRoot = join(stagedBotDir, botId)
    mkdirSync(botPackageRoot, { recursive: true })

    // Create a real file first
    const realFile = join(botPackageRoot, 'real-file.txt')
    writeFileSync(realFile, 'real content')

    // Create symlink pointing to it
    const symlinkPath = join(botPackageRoot, 'evil-symlink')
    // Create symlink - must succeed for real test
    symlinkSync(realFile, symlinkPath)
    // Now test rejection
    const botJsonPath = join(botPackageRoot, BOT_PACKAGE_MARKER)
    writeFileSync(botJsonPath, JSON.stringify({
      version: BOT_PACKAGE_VERSION,
      name: 'Symlink Bot Package',
      description: 'Testing symlink rejection',
      enabledSkills: [],
      enabledPlugins: []
    }))

    // This should throw due to symlink
    let threw = false
    try {
      await importBotWorkshopPackage(dataRoot3, botPackageRoot)
    } catch (err) {
      threw = true
      check(err instanceof Error, 'importBotWorkshopPackage throws on symlink')
    }
    if (!threw) {
      check(false, 'importBotWorkshopPackage should reject symlinks')
    }

    // Cleanup
    rmSync(stagedBotDir, { recursive: true, force: true })
  }

  // ── Test 8: unsubscribeWorkshopItem removes subscription but keeps bot ──
  {
    const dataRoot2 = mkdtempSync(join(TEMP_BASE, 'data-unsub-'))
    const newBotId = 'unsub-bot-xyz'
    assertSafeBotId(newBotId)

    // Create bot first
    const bot = createBot(dataRoot2, { id: newBotId, name: 'Unsub Bot' })
    check(getBot(dataRoot2, newBotId) !== undefined, 'bot exists before unsubscribe')

    // Write fake subscription entry directly to JSON file
    const subPath = join(dataRoot2, 'agent', 'workshop-subscriptions.json')
    mkdirSync(dirname(subPath), { recursive: true })
    writeFileSync(subPath, JSON.stringify({ '999888777': { kind: 'bot', slug: newBotId } }), 'utf-8')
    const subsBefore = readSubscriptions(dataRoot2)
    check(subsBefore['999888777']?.kind === 'bot', 'subscription written')
    check(subsBefore['999888777']?.slug === newBotId, 'subscription slug matches')

    // Call production function directly
    await unsubscribeWorkshopItem(dataRoot2, { itemId: '999888777', kind: 'bot' })

    // Assert subscription removed AND bot still exists
    const subsAfter = readSubscriptions(dataRoot2)
    check(!subsAfter['999888777'], 'subscription removed after unsubscribe')
    check(getBot(dataRoot2, newBotId) !== undefined, 'bot still exists after unsubscribe')
  }

  // ── Test 9: Source guards for UI components ──
  {
    const fs = await import('node:fs')

    // WorkshopUploadButton.tsx does not mutate state directly in render body
    const uploadBtnPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'skills', 'WorkshopUploadButton.tsx')
    const uploadBtnCode = fs.readFileSync(uploadBtnPath, 'utf-8')
    check(uploadBtnCode.includes('useEffect'), 'WorkshopUploadButton uses useEffect for sync')
    check(!uploadBtnCode.match(/if\s*\(\s*props\.open\s*&&\s*!props\.hideTrigger\s*\)/), 'WorkshopUploadButton does NOT mutate in render body')

    // LeftSidebar.tsx passes hideTrigger
    const sidebarPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'layout', 'LeftSidebar.tsx')
    const sidebarCode = fs.readFileSync(sidebarPath, 'utf-8')
    check(sidebarCode.includes('hideTrigger'), 'LeftSidebar passes hideTrigger to WorkshopUploadButton')

    // AppShell.tsx passes all railBots to MarketPage (not filtered by activeBotId)
    const appShellPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'layout', 'AppShell.tsx')
    const appShellCode = fs.readFileSync(appShellPath, 'utf-8')
    // AppShell has peerBots filtered for @mentions, but passes ALL railBots to MarketPage
    const marketPageMatch = appShellCode.match(/<MarketPage\s+[^>]*bots=\{([^}]+)\}/)
    assert.ok(marketPageMatch && marketPageMatch[1].trim() === 'railBots', 'MarketPage receives bots={railBots} (not filtered)')

    // WorkshopList.tsx checks status === 'downloading' before toasting botSubscribed and calls onInstalled?.()
    const wsPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'skills', 'WorkshopList.tsx')
    const wsCode = fs.readFileSync(wsPath, 'utf-8')
    check(wsCode.includes("res.value?.status === 'downloading'"), 'WorkshopList checks downloading status first')
    check(wsCode.includes("msg.success(t(locale, 'workshop.botSubscribed'))"), 'WorkshopList toasts botSubscribed')
    // onInstalled may be called with or without slug argument
    const hasOnInstalledCall = wsCode.match(/onInstalled\?\.\s*\(/)
    check(hasOnInstalledCall !== null, 'WorkshopList calls onInstalled?.() for bot installs')

    // i18n.ts defines workshop.botSubscribed
    const i18nPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'i18n', 'i18n.ts')
    const i18nCode = fs.readFileSync(i18nPath, 'utf-8')
    check(i18nCode.includes("'workshop.botSubscribed'"), 'i18n.ts defines workshop.botSubscribed key')
    check(i18nCode.includes("'workshop.botSubscribed':"), 'i18n.ts has workshop.botSubscribed value')

    // All 7 locale packs define workshop.botSubscribed
    const locales = ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']
    for (const code of locales) {
      const localePath = join(__dirname, '..', '..', '..', 'resources', 'plugins', `locale-${code}`, 'hostLocales.json')
      const localeData = JSON.parse(fs.readFileSync(localePath, 'utf-8'))
      const keys = Object.keys(localeData[code]?.strings || localeData[code])
      check(keys.includes('workshop.botSubscribed'), `locale-${code}.hostLocales.json defines workshop.botSubscribed`)
    }
  }

  // ── Test 10: Redacted Steam metadata assertion ──
  {
    const publishPath = join(__dirname, '..', '..', '..', 'src', 'main', 'workshop', 'workshopPublish.ts')
    const publishCode = readFileSync(publishPath, 'utf-8')
    // Should use staged.manifest.description (redacted) not args.description directly
    check(publishCode.includes('redactBotText(staged.manifest.description)'), 'publishBotWorkshopItem redacts description from manifest')
    // Should redact title, description, changeNote before passing to updateItem
    check(publishCode.includes('title: redactBotText(title)'), 'publishBotWorkshopItem redacts title')
    check(publishCode.includes('description: redactBotText(description)'), 'publishBotWorkshopItem redacts description')
    check(publishCode.includes('changeNote: redactBotText(args.changeNote'), 'publishBotWorkshopItem redacts changeNote')
  }

  // ── Test 11: Case-insensitive isNeverShip assertion ──
  {
    const publishPath = join(__dirname, '..', '..', '..', 'src', 'main', 'workshop', 'workshopPublish.ts')
    const publishCode = readFileSync(publishPath, 'utf-8')
    // Should convert name to lowercase before checking
    check(publishCode.includes('const lower = name.toLowerCase()'), 'isNeverShip converts name to lowercase')
    check(publishCode.includes('NEVER_SHIP_NAMES.has(lower)'), 'isNeverShip checks against lowercase name')
  }

  // ── Test 12: pluginsRoot(dataRoot) install target assertion ──
  {
    const installPath = join(__dirname, '..', '..', '..', 'src', 'main', 'workshop', 'workshopInstall.ts')
    const installCode = readFileSync(installPath, 'utf-8')
    // Should use pluginsRoot(dataRoot) not hardcoded path
    check(installCode.includes('pluginsRoot(dataRoot)'), 'importBotWorkshopPackage uses pluginsRoot(dataRoot)')
    check(!installCode.includes("join(dataRoot, 'plugins')"), 'importBotWorkshopPackage does NOT use hardcoded plugins path')
  }

  // ── Test 13: tag: kind assertion ──
  {
    const wsListPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'skills', 'WorkshopList.tsx')
    const wsListCode = readFileSync(wsListPath, 'utf-8')
    // Should pass tag: kind instead of ternary
    check(wsListCode.match(/tag:\s*kind,/), 'WorkshopList passes tag: kind directly')
    check(!wsListCode.includes("kind === 'skill' ? 'skill' : 'plugin'"), 'WorkshopList does NOT use ternary for tag')
  }

  // ── Test 14: busyIds Set assertion ──
  {
    const wsListPath = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'skills', 'WorkshopList.tsx')
    const wsListCode = readFileSync(wsListPath, 'utf-8')
    // Should use Set<string> for concurrent busy operations
    check(wsListCode.includes('const busyIds = new Set<string>()'), 'WorkshopList uses Set for busyIds')
    check(wsListCode.includes('busyIds.add(item.itemId)'), 'WorkshopList adds to busyIds set')
    check(wsListCode.includes('busyIds.delete(item.itemId)'), 'WorkshopList deletes from busyIds set')
    check(wsListCode.includes('busyIds.has(item.itemId)'), 'WorkshopList checks busyIds.has()')
    check(!wsListCode.includes('setBusyId'), 'WorkshopList does NOT use setBusyId state')
  }

  // ── Test 15: stageWorkshopPackage strips secrets anywhere, keeps nested assets ──
  {
    const src = mkdtempSync(join(TEMP_BASE, 'stage-secret-src-'))
    mkdirSync(join(src, 'models', 'm'), { recursive: true })
    mkdirSync(join(src, 'assets', 'data'), { recursive: true })
    writeFileSync(join(src, 'plugin.json'), JSON.stringify({ id: 'secret-test', name: 'S', version: '1.0.0', api: 2 }))
    writeFileSync(join(src, 'config.json'), '{"token":"user-secret"}')
    mkdirSync(join(src, 'data'), { recursive: true })
    writeFileSync(join(src, 'data', 'user.txt'), 'runtime state')
    writeFileSync(join(src, '.env'), 'OPENAI_API_KEY=sk-aaaaaaaaaaaaaaaaaaaa')
    writeFileSync(join(src, '.env.production'), 'X=1')
    writeFileSync(join(src, 'tls.pem'), 'PRIVATE')
    writeFileSync(join(src, 'id.key'), 'PRIVATE')
    writeFileSync(join(src, 'models', 'm', 'config.json'), '{"vocab":1}')
    writeFileSync(join(src, 'assets', 'data', 'keep.txt'), 'keep')
    const staging = stageWorkshopPackage('plugin', 'secret-test', src)
    try {
      const packed = join(staging, 'secret-test')
      check(!existsSync(join(packed, '.env')), 'workshop stage strips .env')
      check(!existsSync(join(packed, '.env.production')), 'workshop stage strips .env.*')
      check(!existsSync(join(packed, 'tls.pem')), 'workshop stage strips *.pem')
      check(!existsSync(join(packed, 'id.key')), 'workshop stage strips *.key')
      check(!existsSync(join(packed, 'config.json')), 'workshop stage strips root config.json')
      check(!existsSync(join(packed, 'data')), 'workshop stage strips root data/')
      check(existsSync(join(packed, 'models', 'm', 'config.json')), 'workshop stage keeps nested models/*/config.json')
      check(existsSync(join(packed, 'assets', 'data', 'keep.txt')), 'workshop stage keeps nested assets/data/')
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    // Nested symlinks are refused rather than followed.
    const linkSrc = mkdtempSync(join(TEMP_BASE, 'stage-link-src-'))
    mkdirSync(join(linkSrc, 'nested'), { recursive: true })
    writeFileSync(join(linkSrc, 'real.txt'), 'real')
    symlinkSync(join(linkSrc, 'real.txt'), join(linkSrc, 'nested', 'escape.txt'))
    let linkThrew = false
    try {
      const bad = stageWorkshopPackage('plugin', 'link-test', linkSrc)
      rmSync(bad, { recursive: true, force: true })
    } catch (e) {
      linkThrew = e instanceof WorkshopError && e.fatiaoCode === 'E_WORKSHOP_INVALID'
    }
    check(linkThrew, 'workshop stage refuses a nested symlink')
  }

  // ── Test 16: agreement-pending is a hint, not a lock ──
  {
    const publishPath = join(__dirname, '..', '..', '..', 'src', 'main', 'workshop', 'workshopPublish.ts')
    const publishCode = readFileSync(publishPath, 'utf-8')
    check(!publishCode.includes('if (isAgreementPending(dataRoot)) {'), 'agreement marker never blocks a retry before Steam')
    check((publishCode.match(/clearAgreementPending\(dataRoot\)/g) ?? []).length >= 2, 'both publish paths clear the marker after a successful update')
    check((publishCode.match(/if \(updated\.needsToAcceptAgreement === true\)/g) ?? []).length === 2, 'both publish paths re-arm the marker when Steam still needs it')
  }

  // ── Test 17: install lock + plugin sync broadcast + bot unsubscribe memory ──
  {
    const installPath = join(__dirname, '..', '..', '..', 'src', 'main', 'workshop', 'workshopInstall.ts')
    const installCode = readFileSync(installPath, 'utf-8')
    check(installCode.includes('const installLocks = new Map<string, Promise<void>>()'), 'installWorkshopItem has a per-key lock map')
    check(installCode.includes('if (prev) await prev'), 'a second install waits for the in-flight one')
    check(installCode.includes('if (installLocks.get(key) === mine) installLocks.delete(key)'), 'only the tail releases the lock entry')
    check(installCode.includes('if (!isSkill) pluginsChanged = true'), 'a synced plugin marks pluginsChanged')
    check(installCode.includes('unsubscribedBots.has(idStr)'), 'sync skips locally unsubscribed bots')
    check((installCode.match(/availableProviderIds/g) ?? []).length >= 4, 'availableProviderIds reaches all import call sites')

    // Real: unsubscribe records the item so the next sync cannot clone the bot.
    const dataRoot = mkdtempSync(join(TEMP_BASE, 'data-unsub-memory-'))
    const botId = 'unsub-memory-bot'
    createBot(dataRoot, { id: botId, name: 'Unsub Memory Bot' })
    writeSubscription(dataRoot, '424242', { kind: 'bot', slug: botId })
    await unsubscribeWorkshopItem(dataRoot, { itemId: '424242', kind: 'bot' })
    const remembered = readUnsubscribedBotItems(dataRoot)
    check(remembered.has('424242'), 'bot unsubscribe remembers the Steam item id locally')
    check(!readSubscriptions(dataRoot)['424242'], 'bot unsubscribe still removes the local subscription')
  }

  // ── Test 18: malformed / null bot.json is E_WORKSHOP_INVALID, not a TypeError ──
  {
    const dataRoot = mkdtempSync(join(TEMP_BASE, 'data-bad-bot-'))
    for (const body of ['null', '{not json']) {
      const staged = mkdtempSync(join(TEMP_BASE, 'bad-bot-'))
      const root = join(staged, 'bad-bot')
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, BOT_PACKAGE_MARKER), body)
      let code = null
      try {
        await importBotWorkshopPackage(dataRoot, root)
      } catch (e) {
        code = e instanceof WorkshopError ? e.fatiaoCode : (e && e.fatiaoCode) || 'OTHER'
      }
      check(code === 'E_WORKSHOP_INVALID', `bot.json ${JSON.stringify(body)} is E_WORKSHOP_INVALID`)
      rmSync(staged, { recursive: true, force: true })
    }
  }

  // ── Test 19: availableProviderIds filters an unresolvable defaultModel ──
  {
    const dataRoot = mkdtempSync(join(TEMP_BASE, 'data-provider-'))
    const makePackage = (slug) => {
      const staged = mkdtempSync(join(TEMP_BASE, 'provider-bot-'))
      const root = join(staged, slug)
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, BOT_PACKAGE_MARKER), JSON.stringify({
        version: BOT_PACKAGE_VERSION,
        name: `Provider ${slug}`,
        enabledSkills: [],
        enabledPlugins: [],
        defaultModel: { providerId: 'plugin_someone', modelId: 'm1' },
      }))
      return { staged, root }
    }
    const a = makePackage('provider-a')
    const resA = await importBotWorkshopPackage(dataRoot, a.root, { availableProviderIds: new Set(['openai']) })
    check(getBot(dataRoot, resA.botId)?.defaultModel === null, 'a model whose provider is not installed is dropped')
    const b = makePackage('provider-b')
    const resB = await importBotWorkshopPackage(dataRoot, b.root, { availableProviderIds: new Set(['plugin_someone']) })
    const modelB = getBot(dataRoot, resB.botId)?.defaultModel
    check(modelB?.providerId === 'plugin_someone' && modelB?.modelId === 'm1', 'an installed provider keeps its published model')
    rmSync(a.staged, { recursive: true, force: true })
    rmSync(b.staged, { recursive: true, force: true })
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} catch (err) {
  console.error('FATAL:', err instanceof Error ? err.message : String(err))
  console.error(err.stack)
  process.exit(1)
} finally {
  cleanup()
}
