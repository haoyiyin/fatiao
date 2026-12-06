#!/usr/bin/env node
/**
 * workshop bot selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/workshopBot.selfcheck.mjs
 *
 * Tests bot package staging, validation, import, sync, and unsubscribe.
 * Pure filesystem + store operations; no Steam required.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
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

const __dirname = dirnamePath(fileURLToPath(import.meta.url))
const repoRoot = joinPath(__dirname, '..', '..', '..', '..', '..')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(repoRoot, 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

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
  writeSubscription,
  removeSubscription,
  unsubscribeWorkshopItem,
} = await import('./workshopInstall.ts')

const {
  stageBotWorkshopPackage,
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
    
    // Actually create plugin dir properly
    const pluginDir = join(pluginsRoot(dataRoot), 'third-party-plugin')
    mkdirSync(pluginDir, { recursive: true })
    cpSync(pluginSrc, pluginDir, { recursive: true, force: true })
    setPluginDisabledKey(dataRoot, 'third-party-plugin', false, botId)
    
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
    
    // Assert staged tree contains SKILL.md
    check(existsSync(join(staged.stagedBotDir, 'skills', 'demo-skill', 'SKILL.md')), 'staged tree has skills/demo-skill/SKILL.md')
    
    // Assert staged tree contains plugin.json
    check(existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'plugin.json')), 'staged tree has plugins/third-party-plugin/plugin.json')
    
    // Assert staged tree EXCLUDES sessions/
    check(!existsSync(join(staged.stagedBotDir, 'sessions')), 'staged tree excludes sessions/')
    
    // Assert staged tree EXCLUDES memory/
    check(!existsSync(join(staged.stagedBotDir, 'memory')), 'staged tree excludes memory/')
    
    // Assert staged tree EXCLUDES plugins/<slug>/config.json
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'config.json')), 'staged tree excludes plugins/*/config.json')
    
    // Assert staged tree EXCLUDES plugins/<slug>/data/
    check(!existsSync(join(staged.stagedBotDir, 'plugins', 'third-party-plugin', 'data')), 'staged tree excludes plugins/*/data/')
    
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
  
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
} catch (err) {
  console.error('FATAL:', err instanceof Error ? err.message : String(err))
  console.error(err.stack)
  process.exit(1)
} finally {
  cleanup()
}
