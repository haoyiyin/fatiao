#!/usr/bin/env node
// Why: Bot Config ▸ Channels used to be a bind-only stub that could label an
// unconfigured shell as Connected. This gate pins the honest status classifier,
// inline-SVG QR builder (4-module white quiet zone), the real service wiring for
// all five channels (QR pairing, adoption, keepDraft cancellation, Signal runtime
// install), the LeftSidebar channel icon/refresh/dot contract, and full 9-locale
// copy parity.
//
// Run: node --import tsx apps/desktop/src/renderer/src/bots/botChannelsUi.selfcheck.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
globalThis.React = React

const HERE = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(HERE, '..')
const read = (...parts) => readFileSync(join(RENDERER, ...parts), 'utf8')

const { classifyChannelStatus, buildQrSvgPath } = await import('./BotChannelsPanel.tsx')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ── pure status classification: all 7 honest states ─────────────────────────
check('classifyChannelStatus: account.connected === true → connected', () => {
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: true, enabled: true, state: 'online' }, null),
    'connected',
  )
})
check('classifyChannelStatus: waiting-qr / waiting-link / active local QR → waiting_qr', () => {
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: false, state: 'waiting-qr' }, null),
    'waiting_qr',
  )
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: false, state: 'waiting-link' }, null),
    'waiting_qr',
  )
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: false, state: 'idle' }, { qr: { size: 1, rows: ['1'] } }),
    'waiting_qr',
  )
})
check('classifyChannelStatus: downloading state or active runtime progress → downloading', () => {
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: false, state: 'downloading' }, null),
    'downloading',
  )
  assert.equal(
    classifyChannelStatus(
      { bound: true },
      { connected: false, state: 'need-runtime' },
      { runtime: { progress: { phase: 'downloading', percent: 20 } } },
    ),
    'downloading',
  )
})
check('classifyChannelStatus: connecting / starting / reconnecting → connecting', () => {
  for (const state of ['connecting', 'starting', 'reconnecting']) {
    assert.equal(
      classifyChannelStatus({ bound: true }, { connected: false, state }, null),
      'connecting',
      state,
    )
  }
})
check('classifyChannelStatus: error / expired / configured lastError → error', () => {
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: false, state: 'error' }, null),
    'error',
  )
  assert.equal(
    classifyChannelStatus({ bound: true }, { connected: false, state: 'expired' }, null),
    'error',
  )
  assert.equal(
    classifyChannelStatus(
      { bound: true },
      { connected: false, state: 'disabled', enabled: true, hasToken: true, lastError: 'boom' },
      null,
    ),
    'error',
  )
  // A lastError on an UNCONFIGURED shell must not masquerade as a configured error.
  assert.equal(
    classifyChannelStatus(
      { bound: true },
      { connected: false, state: 'disabled', enabled: false, hasToken: false, lastError: 'stale' },
      null,
    ),
    'setup_required',
  )
})
check('classifyChannelStatus: configured + enabled === false → paused', () => {
  assert.equal(
    classifyChannelStatus(
      { bound: true },
      { connected: false, state: 'disabled', enabled: false, hasSecret: true },
      null,
    ),
    'paused',
  )
  assert.equal(
    classifyChannelStatus(
      { bound: true },
      { connected: false, state: 'disabled', enabled: false, appIdHint: 'cli_…1234' },
      null,
    ),
    'paused',
  )
})
check('classifyChannelStatus: unconfigured bound shell → setup_required, never connected', () => {
  const status = classifyChannelStatus(
    { bound: true, enabled: false, connected: false },
    {
      id: 'bot-a',
      connected: false,
      enabled: false,
      state: 'disabled',
      hasToken: false,
      hasSecret: false,
      hasAccount: false,
      appIdHint: '',
      tokenHint: '',
      username: '',
      maskedAccount: '',
      phone: '',
    },
    null,
  )
  assert.equal(status, 'setup_required')
  assert.notEqual(status, 'connected')
})
check('classifyChannelStatus: unconfigured QQ shell with masked appId placeholder → setup_required, not paused', () => {
  const status = classifyChannelStatus(
    { bound: true, enabled: false, connected: false },
    {
      id: 'bot-qq',
      connected: false,
      enabled: false,
      state: 'disabled',
      appId: '••••',
      appIdHint: '',
      hasSecret: false,
    },
    null,
  )
  assert.equal(status, 'setup_required')
  assert.notEqual(status, 'paused')
  // Masked placeholders with other glyphs must also never count as credentials.
  assert.equal(
    classifyChannelStatus(
      { bound: true },
      { connected: false, enabled: false, state: 'disabled', appId: '****', appIdHint: '', hasSecret: false },
      null,
    ),
    'setup_required',
  )
})

// ── pure QR builder: inline SVG path + 4-module quiet zone ───────────────────
check('buildQrSvgPath: valid matrix produces offset path and 4-module quiet-zone viewBox', () => {
  const shape = buildQrSvgPath({ size: 2, rows: ['10', '01'] })
  assert.ok(shape, 'valid matrix must return a shape')
  assert.equal(shape.viewBox, '0 0 10 10')
  assert.equal(shape.path, 'M4 4h1v1h-1zM5 5h1v1h-1z')
})
check('buildQrSvgPath: null / invalid matrices return null', () => {
  assert.equal(buildQrSvgPath(null), null)
  assert.equal(buildQrSvgPath(undefined), null)
  assert.equal(buildQrSvgPath({ size: 0, rows: [] }), null)
  assert.equal(buildQrSvgPath({ size: 2, rows: ['10'] }), null)
  assert.equal(buildQrSvgPath({ size: 2, rows: ['10', '2x'] }), null)
  assert.equal(buildQrSvgPath({ size: 2, rows: ['1', '01'] }), null)
})

// ── static wiring: panel + LeftSidebar + BotConfigView ──────────────────────
const panelSrc = read('bots', 'BotChannelsPanel.tsx')
const sidebarSrc = read('layout', 'LeftSidebar.tsx')
const configSrc = read('bots', 'BotConfigView.tsx')
const i18nSrc = read('i18n', 'i18n.ts')

check('BotConfigView imports and mounts BotChannelsPanel (stub removed)', () => {
  assert.match(configSrc, /import\s*\{\s*BotChannelsPanel\s*\}\s*from\s*'\.\/BotChannelsPanel'/)
  assert.match(configSrc, /<BotChannelsPanel\s+botId=\{botId\}\s+locale=\{locale\}\s*\/>/)
  assert.doesNotMatch(configSrc, /function\s+BotChannelsPanel\s*\(/)
})

check('BotChannelsPanel calls channels.service for all five channels', () => {
  assert.match(panelSrc, /window\.api\.channels\.service\(/)
  for (const channel of ['feishu', 'qq', 'wechat', 'telegram', 'signal']) {
    assert.ok(panelSrc.includes(`'${channel}'`), `channel ${channel} missing`)
  }
  const required = [
    ['feishu pairStart', /runService<[^>]*>\('feishu',\s*'pairStart'/],
    ['feishu pairPoll', /runService<[^>]*>\('feishu',\s*'pairPoll'/],
    ['feishu pairCancel', /runService\('feishu',\s*'pairCancel'/],
    ['feishu testConnection', /runService<[^>]*>\('feishu',\s*'testConnection'/],
    ['feishu diagnose', /runService<[^>]*>\('feishu',\s*'diagnose'/],
    ['feishu botsUpdate', /runService\('feishu',\s*'botsUpdate'/],
    ['feishu openConsole', /'openConsole'/],
    ['qq pairStart', /runService<[^>]*>\('qq',\s*'pairStart'/],
    ['qq pairPoll', /runService<[^>]*>\('qq',\s*'pairPoll'/],
    ['qq pairCancel', /runService\('qq',\s*'pairCancel'/],
    ['qq openPlatform', /runService\('qq',\s*'openPlatform'/],
    ['qq botsUpdate', /runService\('qq',\s*'botsUpdate'/],
    ['wechat loginStart', /runService<[^>]*>\('wechat',\s*'loginStart'/],
    ['wechat status', /runService<[^>]*>\('wechat',\s*'status'/],
    ['wechat pairingResult', /runService<[^>]*>\('wechat',\s*'pairingResult'/],
    ['wechat pairCancel', /runService\('wechat',\s*'pairCancel'/],
    ['wechat openLoginUrl', /runService\('wechat',\s*'openLoginUrl'/],
    ['wechat logout', /runService\('wechat',\s*'logout'/],
    ['wechat globalGet', /runService<[^>]*>\('wechat',\s*'globalGet'/],
    ['wechat globalSet', /runService\('wechat',\s*'globalSet'/],
    ['telegram openBotFather', /runService\('telegram',\s*'openBotFather'/],
    ['telegram botsVerify', /runService<[^>]*>\(\s*'telegram',\s*'botsVerify'/],
    ['telegram botsUpdate', /runService\('telegram',\s*'botsUpdate'/],
    ['signal status', /runService<[^>]*>\('signal',\s*'status'/],
    ['signal runtimeInstall', /runService<[^>]*>\('signal',\s*'runtimeInstall'/],
    ['signal pairStart', /runService<[^>]*>\('signal',\s*'pairStart'/],
    ['signal pairingResult', /runService<[^>]*>\('signal',\s*'pairingResult'/],
    ['signal pairCancel', /runService\('signal',\s*'pairCancel'/],
    ['signal allowlistText', /runService<[^>]*>\('signal',\s*'allowlistText'/],
    ['signal globalSet', /runService\('signal',\s*'globalSet'/],
  ]
  for (const [label, re] of required) assert.match(panelSrc, re, `missing ${label}`)
})

check('pairCancel passes keepDraft: true for wechat and signal', () => {
  const hits = panelSrc.match(/pairCancel'[\s\S]{0,120}?keepDraft:\s*true/g) || []
  assert.ok(hits.length >= 2, `expected wechat + signal keepDraft cancels, found ${hits.length}`)
  assert.match(panelSrc, /'wechat',\s*'pairCancel',\s*\{\s*botId:\s*accountId,\s*keepDraft:\s*true\s*\}/)
  assert.match(panelSrc, /'signal',\s*'pairCancel',\s*\{\s*botId:\s*accountId,\s*keepDraft:\s*true\s*\}/)
})

check('adopted pairings re-bind through channels.bind for wechat and signal', () => {
  assert.match(panelSrc, /adopted\s*===\s*true/)
  assert.match(panelSrc, /window\.api\.channels\.bind\(\{\s*botId,\s*channel:\s*'wechat',\s*accountId:\s*adoptedId\s*\}\)/)
  assert.match(panelSrc, /window\.api\.channels\.bind\(\{\s*botId,\s*channel:\s*'signal',\s*accountId:\s*adoptedId\s*\}\)/)
})

check('panel subscribes to channels.onChanged and unbind stops polling first', () => {
  assert.match(panelSrc, /window\.api\.channels\.onChanged\?\.\(/)
  const at = panelSrc.indexOf('const unbind = async')
  const block = panelSrc.slice(at, at + 900)
  assert.ok(block.indexOf('stopPollingRef.current?.()') >= 0, 'unbind must stop local polling')
  assert.ok(
    block.indexOf('stopPollingRef.current?.()') < block.indexOf('window.api.channels.unbind(botId)'),
    'stop polling must run before unbind',
  )
})

check('QR is rendered as inline SVG with white quiet zone and black modules', () => {
  assert.match(panelSrc, /<svg\b/)
  assert.ok(panelSrc.includes('fill="#ffffff"'), 'white quiet-zone rect missing')
  assert.ok(panelSrc.includes('fill="#000000"'), 'black modules missing')
  assert.ok(panelSrc.includes('shapeRendering="crispEdges"'), 'crisp edges missing')
  assert.ok(!panelSrc.includes('data:image/svg+xml'), 'never use a data URL SVG')
  assert.ok(!panelSrc.includes('dangerouslySetInnerHTML'), 'never use innerHTML')
})

check('secret inputs use Input.Password and local secret state is cleared after save', () => {
  assert.ok(panelSrc.includes('<Input.Password'), 'password input missing')
  const secretSaveBlocks = [...panelSrc.matchAll(/setAppSecret\(''\)/g)]
  assert.ok(secretSaveBlocks.length >= 2, 'feishu/qq must clear appSecret after save')
  assert.match(panelSrc, /setToken\(''\)/)
})

check('channels:changed listeners never drop updates by comparing ev.botId to botId', () => {
  // channels:service broadcasts the channel accountId (e.g. w2, b1) in payload.botId,
  // which differs from the host botId (default or bot-<uuid>) — filtering would drop
  // live service updates. Both listeners must reload unconditionally.
  assert.doesNotMatch(panelSrc, /ev\??\.botId\s*&&\s*ev\.botId\s*!==\s*botId/)
  assert.doesNotMatch(sidebarSrc, /ev\??\.botId\s*&&\s*ev\.botId\s*!==\s*botId/)
  assert.match(panelSrc, /window\.api\.channels\.onChanged\?\.\([^)]*\)\s*=>\s*\{\s*void load\(true\)/)
  assert.match(sidebarSrc, /window\.api\.channels\.onChanged\?\.\([^)]*\)\s*=>\s*\{\s*loadBadge\(\)/)
})

check('WechatConfig reads absolute expiresAt from loginStart and detects non-adopted scan confirmation', () => {
  assert.match(panelSrc, /interface WechatLoginStart\s*\{[^}]*expiresAt\?:\s*number/)
  assert.match(panelSrc, /Number\(res\.value\?\.expiresAt\)\s*\|\|/)
  assert.match(panelSrc, /row\?\.connected === true && !qrSnap/)
  assert.match(panelSrc, /lower\(pairValue\?\.status\) === 'confirmed' \|\| \(row\?\.connected === true && !qrSnap\)/)
})

check('Feishu event subscription guide button and subscribe console call are removed', () => {
  assert.equal(panelSrc.includes('bot.channels.eventGuide'), false, 'eventGuide copy must not be rendered')
  assert.equal(panelSrc.includes("openConsole('subscribe')"), false, 'subscribe console entry must be gone')
})

check('unconfigured setup shows neutral Cancel; Unbind only exists when configured', () => {
  const renderBoundAt = panelSrc.indexOf('const renderBound =')
  const renderBoundEnd = panelSrc.indexOf('\n  return (\n', renderBoundAt)
  assert.ok(renderBoundAt >= 0 && renderBoundEnd > renderBoundAt, 'renderBound block must be locatable')
  const boundBlock = panelSrc.slice(renderBoundAt, renderBoundEnd)
  const configuredAt = boundBlock.indexOf('{configured ? (')
  const unbindAt = boundBlock.indexOf("t(locale, 'bot.channels.unbind')")
  const cancelAt = boundBlock.indexOf("t(locale, 'common.cancel')")
  assert.ok(configuredAt >= 0, 'header actions must branch on configured')
  assert.ok(unbindAt > configuredAt, 'danger Unbind must render only in the configured branch')
  assert.ok(cancelAt > configuredAt, 'neutral Cancel must render in the unconfigured branch')
})

check('config panel auto-collapses after bound + configured with an explicit toggle', () => {
  assert.ok(panelSrc.includes('configExpanded'), 'configExpanded state missing')
  assert.ok(panelSrc.includes('setConfigExpanded(false)'), 'auto-collapse must set configExpanded false')
  assert.ok(panelSrc.includes("'bot.channels.expandConfig'"), 'expand label key missing')
  assert.ok(panelSrc.includes("'bot.channels.collapseConfig'"), 'collapse label key missing')
  assert.ok(panelSrc.includes('onPairedComplete'), 'pairing completion callback missing')
  assert.ok(panelSrc.includes('changeSeq'), 'channels:changed changeSeq plumbing missing')
})

check('QR polls at 800ms and reacts immediately to channels:changed push updates', () => {
  const poll800 = panelSrc.match(/flow\.every\([^\n]*,\s*800\)/g) || []
  assert.ok(poll800.length >= 4, `expected 4 active QR/runtime 800ms polls, found ${poll800.length}`)
  assert.equal(
    /flow\.every\([^\n]*poll(?:Pair|Pairing)\([^\n]*,\s*(?:1500|2000)\)/.test(panelSrc),
    false,
    'legacy slow QR poll interval must be gone',
  )
  const changeReactions = panelSrc.match(/if \(changeSeq && changeSeq > 0 && pair\.active\)/g) || []
  assert.ok(changeReactions.length >= 4, `expected 4 changeSeq push reactions, found ${changeReactions.length}`)
  assert.match(panelSrc, /setChangeSeq\(\(n\) => n \+ 1\)/, 'onChanged subscription must bump changeSeq')
})

check('LeftSidebar suppresses badge for unconfigured bound shells', () => {
  assert.ok(
    sidebarSrc.includes('Array.isArray(value.accounts)'),
    'sidebar badge must inspect statusForBot accounts before painting',
  )
  assert.ok(
    sidebarSrc.includes('if (!configured)'),
    'sidebar badge must clear when no account is configured yet',
  )
})

check('new channel config keys exist in all 9 locales without lowercase brand', () => {
  for (const key of ['bot.channels.expandConfig', 'bot.channels.collapseConfig', 'bot.channels.paired']) {
    assert.ok(i18nSrc.includes(`| '${key}'`), `union missing ${key}`)
    assert.ok(i18nSrc.split(`'${key}'`).length - 1 >= 3, `${key}: expected union + zh + en`)
    for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
      const dict = JSON.parse(read('i18n', 'locales', `${code}.json`))
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${code} missing ${key}`)
      assert.ok(!dict[key].includes('fatiao'), `${code} ${key} uses lowercase fatiao`)
    }
  }
})

check('LeftSidebar subscribes to channels.onChanged and maps icons per channel', () => {
  assert.match(sidebarSrc, /window\.api\.channels\.onChanged\?\.\(/)
  assert.ok(sidebarSrc.includes('WechatOutlined'), 'WechatOutlined missing')
  assert.ok(sidebarSrc.includes('QqOutlined'), 'QqOutlined missing')
  assert.ok(sidebarSrc.includes('SendOutlined'), 'SendOutlined missing')
  assert.ok(sidebarSrc.includes('MessageOutlined'), 'MessageOutlined missing')
  assert.match(sidebarSrc, /channelBadge\.channel === 'wechat'/)
  assert.match(sidebarSrc, /channelBadge\.channel === 'qq'/)
  assert.match(sidebarSrc, /channelBadge\.channel === 'telegram'/)
  assert.match(sidebarSrc, /connected:\s*value\.connected === true/)
  assert.ok(sidebarSrc.includes('ft-sidebar-channel-dot'), 'status dot class missing')
  assert.ok(sidebarSrc.includes('is-connected'), 'connected dot class missing')
  assert.ok(!sidebarSrc.includes('<WechatOutlined /> {channelLabel}'), 'hardcoded WeChat badge must stay gone')
})

// ── 9-locale parity for every key the panel uses ────────────────────────────
const usedKeys = new Set([...panelSrc.matchAll(/'(bot\.channels\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]))
for (const k of [
  'bot.channels.status.connected', 'bot.channels.status.waiting_qr', 'bot.channels.status.downloading',
  'bot.channels.status.connecting', 'bot.channels.status.error', 'bot.channels.status.paused',
  'bot.channels.status.setup_required', 'bot.channels.setup.feishu', 'bot.channels.setup.qq',
  'bot.channels.setup.wechat', 'bot.channels.setup.telegram', 'bot.channels.setup.signal',
]) usedKeys.add(k)
assert.ok(usedKeys.size > 50, `expected many channel keys, found ${usedKeys.size}`)

check('every used key exists in MessageKey union, zh and en', () => {
  for (const key of usedKeys) {
    assert.ok(i18nSrc.includes(`| '${key}'`), `union missing ${key}`)
    const hits = i18nSrc.split(`'${key}'`).length - 1
    assert.ok(hits >= 3, `${key}: expected union + zh + en, found ${hits}`)
  }
})
check('all 7 shipped locale packs translate every used channel key', () => {
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const dict = JSON.parse(read('i18n', 'locales', `${code}.json`))
    for (const key of usedKeys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${code} missing ${key}`)
      assert.ok(!dict[key].includes('fatiao'), `${code} ${key} uses lowercase fatiao`)
    }
  }
})
check('all 6 original bot.channels.* keys survived', () => {
  for (const key of [
    'bot.channels.empty', 'bot.channels.bind', 'bot.channels.bound',
    'bot.channels.bindFailed', 'bot.channels.unbind', 'bot.channels.unbound',
  ]) {
    assert.ok(i18nSrc.includes(`| '${key}'`), `union missing ${key}`)
    for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
      const dict = JSON.parse(read('i18n', 'locales', `${code}.json`))
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${code} missing ${key}`)
    }
  }
})

console.log(`\nbots/botChannelsUi.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
