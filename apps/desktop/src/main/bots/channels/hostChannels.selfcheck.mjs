#!/usr/bin/env node
// hostChannels.selfcheck — the #251 merge of the `agents` pack into the host.
//
// Run: node --import tsx apps/desktop/src/main/bots/channels/hostChannels.selfcheck.mjs
//      (tsx because the gateway itself is TypeScript; the adapters it drives are
//       the plain-JS ports of the retired pack)
//
// WHY THIS FILE EXISTS
//   The `agents` pack owned channel adapters, its own bot registry, its own
//   bindings + channel credentials and its own skill resolution. #251 deleted the
//   pack and made a desktop bot and a channel account ONE entity. Four things can
//   go silently wrong afterwards and none of them shows up in a typecheck:
//
//     1. the pack comes back / is discovered twice, so two gateways poll the same
//        Telegram account and every message is answered twice;
//     2. a channel reply stops carrying the host `botId`, so the run lands in the
//        wrong bot's memory (or in the default bot's);
//     3. deleting a bot stops its pollers but LEAVES THE CHANNEL TOKEN on disk;
//     4. the legacy-pack adoption destroys or forgets user data — a bot with no
//        skills, a memory store nobody copied, or a second run re-overwriting a
//        bot the user has already renamed.
//
// NEGATIVE CONTROLS (mutation). Two of them run IN THIS FILE, automatically: the
// mutant is a real copy of the adapter tree in a temp dir and the SAME predicate
// must flip to false.
//   M1  bindings.js `bind()` keeps `x.botId !== b.botId`          → B3 RED
//   M2  channelset.js `purgeAccountCredentials()` returns early    → B4/B5 RED
// And two more are run by the parent from a copy (documented, not auto-forked):
//   M3  manager.ts passes no `botId` to the port                   → C1/C2 RED
//   M4  migrateLegacyAgents.ts overwrites an existing host bot      → D4 RED
//
// Everything here is offline: temp data roots, no host app, no network. Each
// adapter starts with an EMPTY account list, so no transport is opened.

import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createCipheriv, createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..', '..', '..', '..')
const REPO = resolve(DESKTOP, '..', '..')
const PACKS_DIR = join(DESKTOP, 'resources', 'plugins')

const CHANNEL_IDS = ['qq', 'telegram', 'wechat']

let pass = 0
let fail = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    fail += 1
    failures.push(name)
    console.error(`FAIL - ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const roots = []
function mkroot(tag = 'fatiao-chan-') {
  const dir = mkdtempSync(join(tmpdir(), tag))
  roots.push(dir)
  return dir
}
function cleanup() {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Keep scan-to-bind polls fast in the offline selfcheck. */
if (!process.env.FATIAO_QQ_PAIR_POLL_MS) process.env.FATIAO_QQ_PAIR_POLL_MS = '10'

/** The registry modules are plain JS (see manager.ts). */
/* eslint-disable @typescript-eslint/no-explicit-any */
const manager = await import(pathToFileURL(join(HERE, 'manager.ts')).href)
const migration = await import(pathToFileURL(join(HERE, '..', 'migrateLegacyAgents.ts')).href)
const botStore = await import(pathToFileURL(join(HERE, '..', 'store.ts')).href)
const lifecycle = await import(pathToFileURL(join(HERE, '..', 'lifecycle.ts')).href)
const botHooks = await import(pathToFileURL(join(HERE, '..', 'hooks.ts')).href)
const registry = await import(pathToFileURL(join(HERE, 'registry.js')).href)
const bindingsMod = await import(pathToFileURL(join(HERE, 'bindings.js')).href)
const channelsetMod = await import(pathToFileURL(join(HERE, 'channelset.js')).href)

/** A data root with the gateway OFF (no adapter ever polls → no network). */
function mkDataRoot() {
  const root = mkroot()
  mkdirSync(join(root, 'bots'), { recursive: true })
  return root
}

/** Ports that record what the host was asked to do. */
function mkPorts() {
  const calls = { runAgent: [], ensureSession: [], titles: [], cancelled: [] }
  return {
    calls,
    ports: {
      runAgent: async (args) => {
        calls.runAgent.push(args)
        return { ok: true, value: args }
      },
      cancelAgent: (sessionId) => {
        calls.cancelled.push(sessionId)
        return { ok: true }
      },
      ensureSession: (args) => {
        calls.ensureSession.push(args)
        return { sessionId: args.sessionId, absolutePath: '/tmp/x', relativeDir: 'x' }
      },
      setSessionTitle: (args) => {
        calls.titles.push(args)
        return { ok: true }
      },
    },
  }
}

async function boot(root, extra = {}) {
  const { calls, ports } = mkPorts()
  await manager.initChannelManager({
    dataRoot: root,
    channelsDir: HERE,
    ports,
    log: () => {},
    warn: () => {},
    ...extra,
  })
  // Gateway OFF: the adapters must never open a transport in a selfcheck. Every
  // assertion below is about state on disk, which does not need a live poller.
  await manager.setGatewayEnabled(false)
  return { calls, ports }
}

// ════════════════════════════════════════════════════════════════════════════
// A. the pack is gone, the adapters are host code, discovery is exactly three
// ════════════════════════════════════════════════════════════════════════════

await check('A1 the `agents` pack directory no longer exists on disk', () => {
  assert.equal(existsSync(join(PACKS_DIR, 'agents')), false, 'resources/plugins/agents still exists')
})

await check('A2 seedPlugins RETIRES `agents` (tombstone + park, never delete)', () => {
  const src = readText(join(DESKTOP, 'src', 'main', 'seedPlugins.ts'))
  const m = /RETIRED_BUNDLED_SLUGS[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(src)
  assert.ok(m, 'RETIRED_BUNDLED_SLUGS not found')
  assert.ok(/'agents'/.test(m[1]), `"agents" is not retired (got ${m[1]})`)
  assert.ok(/'models'/.test(m[1]), 'the earlier retirement must stay')
  // The park step must keep the data: migration reads that dir afterwards.
  assert.ok(/renameSync\(dir, uniqueAsidePathWithSuffix\(dir, '\.retired'\)\)/.test(src), 'retire must PARK, not remove')
})

await check('A3 the workshop catalog has no `agents` item (nothing to auto-subscribe)', () => {
  const cat = JSON.parse(readText(join(DESKTOP, 'resources', 'workshop', 'catalog.json')))
  assert.equal('agents' in cat.plugins, false, 'catalog still ships plugins.agents')
})

await check('A4 all three adapters live under src/main/bots/channels/<id>/index.js', () => {
  for (const id of CHANNEL_IDS) {
    assert.ok(existsSync(join(HERE, id, 'index.js')), `${id}: missing index.js`)
    const mod = readText(join(HERE, id, 'index.js'))
    assert.match(mod, /^export const id = /m, `${id}: module id not declared`)
    assert.ok(/createRuntime/.test(mod), `${id}: createRuntime missing`)
  }
  assert.ok(existsSync(join(HERE, 'CONTRACT.md')), 'CONTRACT.md must move with the adapters')
  assert.ok(existsSync(join(HERE, 'registry.js')), 'registry.js must move with the adapters')
  assert.equal(existsSync(join(HERE, 'feishu')), false, 'the removed feishu adapter directory must not exist')
  assert.equal(existsSync(join(HERE, 'signal')), false, 'the removed signal adapter directory must not exist')
})

await check('A5 registry discovery finds exactly the three adapters, id === directory', async () => {
  const modules = await registry.discoverChannels(HERE, { log: () => {} })
  assert.deepEqual([...modules.keys()].sort(), CHANNEL_IDS, `discovered ${[...modules.keys()].join(', ')}`)
  for (const [id, mod] of modules) {
    assert.equal(mod.id, id, `${id}: module id must equal the directory`)
    assert.equal(typeof mod.createRuntime, 'function', `${id}: createRuntime missing`)
    assert.ok(mod.label && typeof mod.label.zh === 'string', `${id}: label missing`)
  }
})

await check('A6 the manager owns one runtime per discovered channel and the catalog lists them', async () => {
  const root = mkDataRoot()
  await boot(root)
  assert.deepEqual(manager.channelRuntimeIds(), CHANNEL_IDS, `runtimes: ${manager.channelRuntimeIds().join(', ')}`)
  assert.deepEqual(
    manager.listChannelCatalog().map((row) => row.channel),
    CHANNEL_IDS,
    'catalog must be the discovered set',
  )
  await manager.shutdownChannelManager()
})

await check('A6b no channels/ tree on disk (the packaged shape) still yields three runtimes', async () => {
  // A packaged build is ONE rollup file: `channelsDir` resolves to '' and the
  // static imports are the only source of adapters. Zero runtimes here means the
  // app ships three channels that never answer.
  const root = mkDataRoot()
  await boot(root, { channelsDir: '' })
  assert.deepEqual(manager.channelRuntimeIds(), CHANNEL_IDS, `static fallback runtimes: ${manager.channelRuntimeIds().join(', ')}`)
  assert.deepEqual(
    manager.listChannelCatalog().map((row) => row.channel),
    CHANNEL_IDS,
    'the catalog must fall back to the static modules too',
  )
  await manager.shutdownChannelManager()
})

await check('A7 exactly one qr.js + one filekey.js at the channels root; pairers import ../qr.js', () => {
  const found = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'data') continue
      const abs = join(dir, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(abs, relPath)
      else if (entry.name === 'qr.js' || entry.name === 'filekey.js') found.push(relPath)
    }
  }
  walk(HERE, '')
  assert.deepEqual(found.sort(), ['filekey.js', 'qr.js'], `copies: ${found.join(', ')}`)
  // Ported from channelUiConsistency.selfcheck (its subject, the pack UI, is gone).
  for (const channel of ['qq', 'wechat']) {
    const dir = join(HERE, channel)
    const consumers = readdirSync(dir)
      .filter((name) => name.endsWith('.js'))
      .map((name) => readFileSync(join(dir, name), 'utf8'))
    assert.ok(
      consumers.some((src) => /import\s*\{[^}]*qrMatrixText[^}]*\}\s*from\s*'\.\.\/qr\.js'/.test(src)),
      `${channel}: no module imports qrMatrixText from ../qr.js`,
    )
  }
})

await check('A8 no adapter carries a data: URL QR name on a wire path (ported)', () => {
  const offenders = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
        continue
      }
      if (!entry.name.endsWith('.js')) continue
      const src = readFileSync(abs, 'utf8')
      const rel = abs.slice(HERE.length + 1)
      if (/qrDataUrl|qrcodeDataUrl|qrSvgDataUrl/.test(src)) offenders.push(`${rel} (legacy data-URL QR name)`)
      for (const line of src.split('\n')) {
        if (!/data:image/.test(line)) continue
        const trimmed = line.trim()
        const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
        if (!isComment) offenders.push(`${rel} (data: URL in code)`)
      }
    }
  }
  walk(HERE)
  assert.deepEqual(offenders, [], offenders.join('\n    '))
})

// Ported from channelProgressCopy.selfcheck (its subject, the pack's own config
// page, is gone). What survived is the invariant: the reply level has exactly ONE
// authority — the host port `progressLevelFor` — so no adapter may define a level
// of its own or read a per-bot `replyProgress` field in code (comments exempt).
await check('A9 the reply level has one authority: deps.progressLevelFor, no adapter-owned level (ported)', () => {
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const offenders = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
        continue
      }
      if (!entry.name.endsWith('.js')) continue
      const rel = abs.slice(HERE.length + 1)
      const src = stripComments(readFileSync(abs, 'utf8'))
      if (/replyProgress/.test(src)) offenders.push(`${rel}: reads a per-bot replyProgress`)
    }
  }
  walk(HERE)
  assert.deepEqual(offenders, [], offenders.join('\n    '))
  // Every adapter that prints a level takes it from the injected port.
  for (const channel of CHANNEL_IDS) {
    const files = readdirSync(join(HERE, channel)).filter((name) => name.endsWith('.js'))
    const sources = files.map((name) => stripComments(readFileSync(join(HERE, channel, name), 'utf8')))
    assert.ok(
      sources.some((src) => /deps\.progressLevelFor|progressLevelFor\(/.test(src)),
      `${channel}: no module consumes the host progressLevelFor port`,
    )
  }
  // The host side: one place decides, and it is a constant.
  const reg = readText(join(HERE, 'registry.js'))
  assert.ok(/progressLevelFor:\s*\(\)\s*=>\s*'off'/.test(reg), 'registry must own the single reply style (off)')
})

await check('A9b level off suppresses progress/denial/todo and still delivers final reply + files', async () => {
  const hooksModules = {
    qq: await import(pathToFileURL(join(HERE, 'qq', 'hooks.js')).href),
    telegram: await import(pathToFileURL(join(HERE, 'telegram', 'hooks.js')).href),
    wechat: await import(pathToFileURL(join(HERE, 'wechat', 'hooks.js')).href),
  }
  const root = mkroot('fatiao-chan-off-')
  const deliverable = join(root, 'deliverable.txt')
  writeFileSync(deliverable, 'ok', 'utf8')
  const dataDir = (ch) => join(root, 'bots', 'channels', ch)
  for (const ch of CHANNEL_IDS) mkdirSync(dataDir(ch), { recursive: true })

  for (const ch of CHANNEL_IDS) {
    const sent = []
    const session = {
      sessionId: `plugin_sess_bot_off_${ch}`,
      botId: 'acc1',
      peerId: 'peer-1',
      peerKey: 'peer-1',
      scope: 'c2c',
      lastMsgId: 'msg-1',
      lastInboundAt: Date.now(),
      lastContextToken: 'ctx-token',
      typingTicket: 'ticket',
      typingTicketAt: Date.now(),
    }
    const bot = {
      id: 'acc1',
      label: 'acc1',
      enabled: true,
      appId: 'qq-app',
      appSecret: 'qq-secret',
      secret: { token: 'tg-token' },
      maxFileMB: 10,
    }
    const recordSend = (kind) => async (arg) => {
      sent.push({ kind, text: arg?.text, path: arg?.filePath, entry: arg })
      return {}
    }
    const common = {
      dataRoot: root,
      dataDir: dataDir(ch),
      readPackConfig: () => ({ enabled: true }),
      readChannelConfig: () => ({ enabled: true, baseUrl: 'https://example.invalid', chunkChars: 200, chunkDelayMs: 0, maxFileMB: 10, botAgent: '' }),
      log: () => {},
      drain: async () => {},
      outbox: { enqueue: (_dir, entry) => (sent.push({ kind: entry.kind, text: entry.text, path: entry.path, entry }), 1) },
    }
    let host = common
    if (ch === 'qq') {
      host = {
        ...common,
        bots: { botsFileMtime: () => 1, readBots: () => [bot], findBot: (_bots, id) => (id === 'acc1' ? bot : null) },
        sessionmap: { readSession: () => session },
        outbound: {
          sendText: recordSend('text'),
          sendMediaFile: recordSend('file'),
          isDeniedSendPath: () => false,
          passiveUsable: () => true,
        },
      }
    } else if (ch === 'wechat') {
      host = {
        ...common,
        sessionmap: { readSession: () => session },
        readAccountConfig: () => ({ botToken: 'wechat-token', baseUrl: 'https://example.invalid' }),
        readAccountRecord: () => ({ id: 'acc1', enabled: true }),
        sessionDir: () => dataDir('wechat'),
        outbound: {
          sendText: recordSend('text'),
          sendMediaFile: recordSend('file'),
          isDeniedSendPath: () => false,
          sendTyping: async () => {},
          fetchTypingTicket: async () => '',
        },
      }
    } else if (ch === 'telegram') {
      host = {
        ...common,
        bots: { getBot: () => bot },
        outbound: {
          sendText: recordSend('text'),
          sendMediaFile: recordSend('file'),
          isDeniedSendPath: () => false,
        },
      }
    }
    const hooks = hooksModules[ch].createHooks(host)
    const sid = session.sessionId
    const ctx = (event) => ({
      session: { ...session, chatId: 'chat-1', messageThreadId: 0 },
      agent: { id: 'bot-off' },
      progress: 'off',
      api: { cwd: root, sessionId: sid, seat: 'host' },
      ...(event !== undefined ? { event } : {}),
    })
    await hooks.beforeAgentStart(ctx())
    await hooks.messageEnd(ctx({
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'INTERIM-NARRATION' },
          { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} },
        ],
      },
    }))
    await hooks.toolStart(ctx({ toolName: 'bash', args: {} }))
    await hooks.toolEnd(ctx({ toolName: 'bash', isError: false, result: 'ok' }))
    await hooks.toolResult(ctx({
      toolName: 'bash',
      isError: true,
      content: [{ type: 'text', text: '已被阻止：denied blocked' }],
    }))
    await hooks.toolResult(ctx({
      toolName: 'todo',
      isError: false,
      content: '',
      details: { tasks: [{ id: 1, status: 'in_progress', subject: 'Do thing' }] },
    }))
    assert.equal(sent.length, 0, `${ch}: level off must not emit progress/denial/todo (got ${JSON.stringify(sent)})`)
    await hooks.messageEnd(ctx({
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `FINAL-${ch}\nMEDIA:${deliverable}` }],
      },
    }))
    await hooks.agentSettled(ctx())
    const textEntry = sent.find((e) => typeof e.text === 'string' && e.text.includes(`FINAL-${ch}`))
    const fileEntry = sent.find(
      (e) =>
        (typeof e.path === 'string' && e.path.includes('deliverable.txt')) ||
        (e.kind === 'file' && typeof e.entry?.path === 'string' && e.entry.path.includes('deliverable.txt')),
    )
    assert.ok(textEntry, `${ch}: final reply must still be delivered at level off`)
    assert.ok(fileEntry, `${ch}: final file must still be delivered at level off`)
    assert.equal(
      sent.some((e) => typeof e.text === 'string' && /INTERIM-NARRATION|已阻止|☐|▸|✓/.test(e.text)),
      false,
      `${ch}: unexpected progress-like text at level off`,
    )
  }
})

await check('A10 the QR encoder still produces a scannable matrix (replaces the deleted QrView check)', async () => {
  const { qrMatrix, qrMatrixText } = await import(pathToFileURL(join(HERE, 'qr.js')).href)
  for (const text of ['https://t.me/bot?start=abc', 'fatiao', 'https://example.test/qr']) {
    const matrix = qrMatrix(text)
    assert.ok(Array.isArray(matrix) && matrix.length >= 21, `qrMatrix(${text}) too small: ${matrix.length}`)
    assert.equal(matrix.length % 4, 1, 'QR size must be 4n+1')
    for (const row of matrix) assert.equal(row.length, matrix.length, 'matrix must be square')
    // The three finder patterns are the anchor a scanner looks for first.
    for (const [oy, ox] of [[0, 0], [0, matrix.length - 7], [matrix.length - 7, 0]]) {
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 7; x++) {
          const dark = y === 0 || y === 6 || x === 0 || x === 6 || (y >= 2 && y <= 4 && x >= 2 && x <= 4)
          assert.equal(Boolean(matrix[oy + y][ox + x]), dark, `finder pattern broken near ${oy},${ox} (+${y},+${x})`)
        }
      }
    }
    const art = qrMatrixText(text)
    assert.equal(art.size, matrix.length, 'qrMatrixText size must match the matrix')
    assert.equal(art.rows.length, matrix.length, 'qrMatrixText must render every row')
  }
})

// ════════════════════════════════════════════════════════════════════════════
// B. bind / transfer-on-rebind / unbind / delete purge
// ════════════════════════════════════════════════════════════════════════════

/** Writes an account record + a credential dir, the way a pairing flow leaves it. */
function seedAccount(root, channel, accountId, secret = 'SECRET-TOKEN-VALUE') {
  const channelsRoot = join(root, 'bots', 'channels')
  writeJson(join(channelsRoot, channel, 'bots.json'), {
    version: 1,
    nextNum: 1,
    bots: [{ id: accountId, label: 'seeded', enabled: false, createdAt: Date.now() }],
  })
  const credDir = join(channelsRoot, channel, 'accounts', accountId)
  mkdirSync(credDir, { recursive: true })
  writeFileSync(join(credDir, 'config.json'), JSON.stringify({ token: secret }), 'utf8')
  return credDir
}

/**
 * THE TRANSFER PREDICATE. One account, two bots: the last bind owns it and the
 * previous bot loses it (never two owners, never zero).
 *
 * Takes the bindings module as an argument so the mutation fork below can run the
 * SAME predicate against a broken copy.
 */
function assertTransfer(module, channelsRoot) {
  module.writeBindings(channelsRoot, [])
  module.bind(channelsRoot, { botId: 'bot-a', channel: 'telegram', accountId: 'acc1' })
  module.bind(channelsRoot, { botId: 'bot-b', channel: 'telegram', accountId: 'acc1' })
  const rows = module.readBindings(channelsRoot)
  assert.equal(rows.length, 1, `one account must have exactly one owner (got ${rows.length}: ${JSON.stringify(rows)})`)
  assert.equal(rows[0].botId, 'bot-b', 'the last bind must own the account')
  assert.equal(module.bindingForBot(channelsRoot, 'bot-a'), null, 'the previous bot must lose the account')
  assert.equal(module.bindingForAccount(channelsRoot, 'telegram', 'acc1').botId, 'bot-b', 'account lookup must agree')
  // One bot, one account. THIS is what the guard enforces, so it is what the
  // mutant must trip first.
  module.bind(channelsRoot, { botId: 'bot-b', channel: 'wechat', accountId: 'acc2' })
  const after = module.readBindings(channelsRoot)
  assert.equal(after.filter((row) => row.botId === 'bot-b').length, 1, 'a bot may own only one account')
  assert.equal(after.find((row) => row.botId === 'bot-b').channel, 'wechat', 'rebinding replaces the channel')
  // Fail-closed: an unsafe id never becomes a path segment.
  assert.throws(() => module.bind(channelsRoot, { botId: '../x', channel: 'telegram', accountId: 'a' }), /不合法/)
  assert.throws(() => module.bind(channelsRoot, { botId: 'ok', channel: 'telegram', accountId: '../x' }), /不合法/)
}

/**
 * THE PURGE PREDICATE. Deleting a bot must destroy the credentials stored for it.
 * Takes the channelset module so the mutant can be run through the same steps.
 */
async function assertPurge(module, root) {
  const channelsRoot = join(root, 'bots', 'channels')
  const credDir = seedAccount(root, 'telegram', 'acc1')
  const credFile = join(credDir, 'config.json')
  assert.ok(existsSync(credFile), 'fixture: credential file must exist before the purge')
  // One bot owns it.
  bindingsMod.writeBindings(channelsRoot, [])
  bindingsMod.bind(channelsRoot, { botId: 'bot-z', channel: 'telegram', accountId: 'acc1' })
  const torn = await module.disconnectBotChannels({
    channelsRoot,
    botId: 'bot-z',
    infoFor: () => ({ channel: 'telegram', caps: { multiAccount: true }, label: 'Telegram' }),
    runtimeFor: () => null,
    warn: () => {},
  })
  assert.deepEqual(torn, ['telegram'], `teardown must report the channel (got ${JSON.stringify(torn)})`)
  assert.equal(existsSync(credFile), false, 'the deleted bot kept its channel credential on disk')
  assert.equal(existsSync(credDir), false, 'the account dir survived the purge')
  assert.deepEqual(readJson(join(channelsRoot, 'telegram', 'bots.json')).bots, [], 'the account row survived')
  assert.deepEqual(bindingsMod.readBindings(channelsRoot), [], 'the binding survived')
  // An account another bot owns is NOT touched (transfer-on-rebind semantics).
  const otherDir = seedAccount(root, 'telegram', 'acc9')
  bindingsMod.bind(channelsRoot, { botId: 'bot-other', channel: 'telegram', accountId: 'acc9' })
  await module.disconnectBotChannels({
    channelsRoot,
    botId: 'bot-z',
    infoFor: () => ({ channel: 'telegram', caps: { multiAccount: true }, label: 'Telegram' }),
    runtimeFor: () => null,
    warn: () => {},
  })
  assert.ok(existsSync(join(otherDir, 'config.json')), "another bot's credential must survive")
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

await check('B1 bindBotChannel binds a host bot to a channel account (no secret in the reply)', async () => {
  const root = mkDataRoot()
  await boot(root)
  seedAccount(root, 'telegram', 'acc1')
  const bot = botStore.createBot(root, { name: '小明' })
  const bound = await manager.bindBotChannel({ botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  assert.equal(bound.botId, bot.id)
  assert.equal(bound.channel, 'telegram')
  assert.equal(bound.accountId, 'acc1')
  assert.deepEqual(bound, { botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  const view = manager.channelStatusForBot(bot.id)
  assert.equal(view.bound, true)
  assert.equal(view.channel, 'telegram')
  assert.equal(JSON.stringify(view).includes('SECRET-TOKEN-VALUE'), false, 'status leaked the token')
  await manager.shutdownChannelManager()
})

await check('B2 the bindings invariant: one account, one bot; one bot, one account (M1 target)', () => {
  assertTransfer(bindingsMod, join(mkroot(), 'channels'))
})

await check('B3 unbind drops the binding, the account row and the credentials', async () => {
  const root = mkDataRoot()
  await boot(root)
  const credDir = seedAccount(root, 'telegram', 'acc1')
  assert.ok(existsSync(join(credDir, 'config.json')), 'fixture: credential must exist')
  const bot = botStore.createBot(root, { name: '小红' })
  await manager.bindBotChannel({ botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  const cleared = await manager.unbindBotChannel(bot.id)
  assert.deepEqual(cleared, { botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  assert.equal(manager.channelBindingForBot(bot.id), null, 'the binding must be gone')
  assert.equal(existsSync(credDir), false, 'unbind must purge the credentials')
  assert.deepEqual(manager.channelAccountIds('telegram'), [], 'the account row must be gone')
  await manager.shutdownChannelManager()
})

await check('B4 disconnectBotChannels purges credentials of a deleted bot only (M2 target)', async () => {
  await assertPurge(channelsetMod, mkDataRoot())
})

await check('B5 `deleteBot` runs the REAL cascade hook and loses no channel secret', async () => {
  const root = mkDataRoot()
  await boot(root)
  const credDir = seedAccount(root, 'telegram', 'acc1')
  const bot = botStore.createBot(root, { name: '小刚' })
  await manager.bindBotChannel({ botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  assert.ok(existsSync(join(credDir, 'config.json')), 'fixture: credential must exist')

  // The same hook `bots/ipc.ts#wireDefaultHostHooks` installs, through `bots/hooks.ts`.
  const steps = []
  lifecycle.setDeleteBotStepRecorder((step) => steps.push(step))
  const result = await lifecycle.deleteBot(root, bot.id, {
    cancelRuns: () => {},
    stopCronJobs: () => {},
    disconnectChannels: (botId) => botHooks.disconnectChannels(botId),
    deleteSessions: () => {},
    cleanupSearchAndArtifacts: () => {},
  })
  lifecycle.setDeleteBotStepRecorder(null)
  assert.equal(result.ok, true, `deleteBot failed: ${JSON.stringify(result)}`)
  assert.ok(steps.includes('disconnect-channels'), `cascade steps: ${steps.join(',')}`)
  assert.equal(existsSync(credDir), false, 'deleting a bot left its channel credentials on disk')
  assert.equal(manager.channelBindingForBot(bot.id), null, 'the binding survived the deletion')
  await manager.shutdownChannelManager()
})

await check('B6 the manager-less purge still drops a deleted bot’s channel state', async () => {
  // No `initChannelManager`: the app crashed before boot, or the gateway is off.
  await manager.shutdownChannelManager()
  const root = mkDataRoot()
  manager.registerChannelDataRoot(root)
  const credDir = seedAccount(root, 'telegram', 'acc1')
  bindingsMod.bind(join(root, 'bots', 'channels'), { botId: 'bot-late', channel: 'telegram', accountId: 'acc1' })
  const torn = await manager.disconnectBotChannels('bot-late')
  assert.deepEqual(torn, ['telegram'], `manager-less purge reported ${JSON.stringify(torn)}`)
  assert.equal(existsSync(credDir), false, 'the manager-less purge kept the credential')
  assert.deepEqual(bindingsMod.readBindings(join(root, 'bots', 'channels')), [], 'the binding survived')
})

// ════════════════════════════════════════════════════════════════════════════
// C. inbound routing: an external message is a normal host run of THAT bot
// ════════════════════════════════════════════════════════════════════════════

await check('C1 an inbound channel message runs the host bot with `botId` (not the account id)', async () => {
  const root = mkDataRoot()
  const { calls } = await boot(root)
  seedAccount(root, 'telegram', 'acc1')
  const bot = botStore.createBot(root, { name: '路由' })
  await manager.bindBotChannel({ botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  const deps = manager.channelDeps()

  const agent = deps.resolveAgentForBot('telegram', 'acc1')
  assert.ok(agent, 'a bound account must resolve to its host bot')
  assert.equal(agent.id, bot.id)
  assert.equal(agent.name, '路由')

  const result = await deps.runAgent({
    sessionId: 'main_' + bot.id,
    goal: 'hello from telegram',
    agent,
    room: { channel: 'telegram', botId: 'acc1', peerKey: 'peer-1' },
  })
  assert.equal(result.ok, true)
  assert.equal(calls.runAgent.length, 1, 'the port must be called exactly once')
  const args = calls.runAgent[0]
  assert.equal(args.botId, bot.id, `runAgent forwarded botId=${args.botId}, expected the host bot`)
  assert.notEqual(args.botId, 'acc1', 'the run must NOT be attributed to the channel account')
  assert.equal(args.sessionId, 'main_' + bot.id)
  assert.equal(args.goal, 'hello from telegram')
  // Per-bot skill resolution is the host's job now (`reuseFatiaoSkills` is gone):
  // forwarding a skillPaths override would silently defeat it.
  assert.equal('skillPaths' in args, false, 'the channel run must not override the skill set')
  assert.ok(args.channelContext && typeof args.channelContext === 'object', 'channelContext must be forwarded')
  assert.equal(args.channelContext.channel, 'telegram')
  assert.equal(args.channelContext.sessionId, 'main_' + bot.id)
  assert.equal(args.channelContext.agentId, bot.id)
  await manager.shutdownChannelManager()
})

await check('C2 an unbound account fails closed (no bot, no run)', async () => {
  const root = mkDataRoot()
  const { calls } = await boot(root)
  seedAccount(root, 'telegram', 'acc-nobody')
  const deps = manager.channelDeps()
  assert.equal(deps.resolveAgentForBot('telegram', 'acc-nobody'), null, 'an unbound account must resolve to null')
  assert.equal(deps.resolveAgentForBot('telegram', '../evil'), null, 'an unsafe account id must resolve to null')
  // A deleted bot must not keep answering: the binding is the only authority.
  const bot = botStore.createBot(root, { name: '删除中' })
  await manager.bindBotChannel({ botId: bot.id, channel: 'telegram', accountId: 'acc-nobody' })
  assert.ok(deps.resolveAgentForBot('telegram', 'acc-nobody'), 'the fixture bot must resolve while it exists')
  botStore.removeBotRecord(root, bot.id)
  assert.equal(deps.resolveAgentForBot('telegram', 'acc-nobody'), null, 'a removed bot must stop resolving')
  assert.equal(calls.runAgent.length, 0, 'no run may be started for an unresolved bot')
  await manager.shutdownChannelManager()
})

await check('C3 the session the channel creates belongs to the bot', async () => {
  const root = mkDataRoot()
  const { calls } = await boot(root)
  seedAccount(root, 'telegram', 'acc1')
  const bot = botStore.createBot(root, { name: '会话' })
  await manager.bindBotChannel({ botId: bot.id, channel: 'telegram', accountId: 'acc1' })
  const deps = manager.channelDeps()
  const agent = deps.resolveAgentForBot('telegram', 'acc1')
  const roomKey = deps.roomKeyFor(bot.id, 'telegram', 'acc1', 'peer-1')
  const sessionId = deps.sessionIdFor(roomKey, 'telegram')
  assert.equal(sessionId, 'main_' + bot.id, `channel room must route to Bot main chat (got ${sessionId})`)
  // Byte-compatible with the pack era (agentId|channel|botId|peerKey there,
  // botId|channel|accountId|peerKey here): a migrated agent keeps its rooms.
  assert.equal(roomKey, `${bot.id}|telegram|acc1|peer-1`)
  // All three adapters build `<botId>|...`; parse the leading bug id into main.
  assert.equal(deps.sessionIdFor('default|qq|acc1|u:1', 'qq'), 'main')
  assert.equal(deps.sessionIdFor('bot-1|wechat|w1|u:2', 'wechat'), 'main_bot-1')
  assert.equal(registry.mainChatIdForBot('default'), 'main')
  assert.equal(registry.mainChatIdForBot(''), 'main')
  assert.equal(registry.mainChatIdForBot('bot-1'), 'main_bot-1')
  assert.equal(registry.isMainChatId('main'), true)
  assert.equal(registry.isMainChatId('main_bot-1'), true)
  assert.equal(registry.isMainChatId('plugin_sess_bot_abc'), false)
  // Opaque test roomKey without a bot prefix keeps the legacy sticky fallback.
  assert.match(deps.sessionIdFor('opaque-room', 'telegram'), /^plugin_sess_bot_[0-9a-f]{16}$/)
  await deps.ensureSession(sessionId, 'first message', { agent, channel: 'telegram', botId: 'acc1' })
  assert.equal(calls.ensureSession.length, 1, 'ensureSession must be called')
  assert.equal(calls.ensureSession[0].sessionId, sessionId)
  assert.equal(calls.ensureSession[0].firstMessage, undefined, 'main chat must not be titled from inbound text')
  assert.equal(calls.ensureSession[0].botId, bot.id, 'the session must be created for the HOST bot')
  // Same rule for the default bot's `main` chat.
  await deps.ensureSession('main', 'also-not-a-title', { agent, channel: 'telegram', botId: 'acc1' })
  assert.equal(calls.ensureSession.length, 2)
  assert.equal(calls.ensureSession[1].sessionId, 'main')
  assert.equal(calls.ensureSession[1].firstMessage, undefined)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(calls.titles.length, 0, 'ensureSession on main/main_<bot> must never call setSessionTitle')
  await manager.shutdownChannelManager()
})

await check('C4 the renderer service surface is allowlisted and sanitized', async () => {
  assert.equal(manager.isRendererChannelMethod('botsList'), true)
  assert.equal(manager.isRendererChannelMethod('botsAdd'), true)
  assert.equal(manager.isRendererChannelMethod('definitely-not-a-method'), false)
  const root = mkDataRoot()
  await boot(root)
  seedAccount(root, 'telegram', 'acc1', 'SUPER-SECRET-TOKEN')
  await assert.rejects(
    () => manager.callChannelService('telegram', 'definitely-not-a-method', {}),
    /允许列表/,
    'a non-allowlisted method must be refused before it reaches the adapter',
  )
  // `sanitize` is the ONE place a reply loses its secrets: deny-by-key, recursive.
  const dirty = {
    label: 'ok',
    token: 'x',
    nested: { apiKey: 'y', accessToken: 'z', keep: 1 },
    list: [{ secret: 's', id: 'acc1', webhook: 'w' }],
  }
  const clean = manager.sanitize(dirty)
  assert.deepEqual(clean, { label: 'ok', nested: { keep: 1 }, list: [{ id: 'acc1' }] })
  assert.equal(manager.isSecretKey('refreshToken'), true)
  assert.equal(manager.isSecretKey('label'), false)
  await manager.shutdownChannelManager()
})

await check('C5 sanitize preserves safe metadata keys and strips every real secret', () => {
  for (const safe of ['hasToken', 'hasSecret', 'hasAccount', 'tokenHint', 'appIdHint']) {
    assert.equal(manager.isSecretKey(safe), false, `${safe} must not be treated as a secret`)
  }
  for (const secret of [
    'token',
    'botToken',
    'secret',
    'appSecret',
    'password',
    'credential',
    'credentials',
    'cookie',
    'authorization',
    'auth',
    'apiKey',
    'privateKey',
    'signature',
    'nonce',
    'salt',
    'ciphertext',
    'sessionKey',
    'accessToken',
    'refresh',
    'webhook',
  ]) {
    assert.equal(manager.isSecretKey(secret), true, `${secret} must be stripped`)
  }
  const dirty = {
    hasToken: true,
    hasSecret: false,
    hasAccount: true,
    tokenHint: '123:••••',
    appIdHint: 'cli_…12',
    token: 'SECRET-token',
    botToken: 'SECRET-botToken',
    secret: 'SECRET-secret',
    appSecret: 'SECRET-appSecret',
    password: 'SECRET-password',
    credential: 'SECRET-credential',
    credentials: { value: 'SECRET-credentials' },
    cookie: 'SECRET-cookie',
    authorization: 'SECRET-authorization',
    auth: 'SECRET-auth',
    apiKey: 'SECRET-apiKey',
    privateKey: 'SECRET-privateKey',
    signature: 'SECRET-signature',
    nonce: 'SECRET-nonce',
    salt: 'SECRET-salt',
    ciphertext: 'SECRET-ciphertext',
    sessionKey: 'SECRET-sessionKey',
    accessToken: 'SECRET-accessToken',
    refresh: 'SECRET-refresh',
    webhook: 'SECRET-webhook',
    nested: { hasToken: true, tokenHint: 'abc…xyz', token: 'SECRET-nested', keep: 1 },
  }
  const clean = manager.sanitize(dirty)
  assert.deepEqual(clean, {
    hasToken: true,
    hasSecret: false,
    hasAccount: true,
    tokenHint: '123:••••',
    appIdHint: 'cli_…12',
    nested: { hasToken: true, tokenHint: 'abc…xyz', keep: 1 },
  })
  assert.equal(JSON.stringify(clean).includes('SECRET'), false, 'a secret value survived sanitize')
})

await check('C6 channelStatus keeps diagnostics and channelStatusForBot scopes accounts to that bot', async () => {
  const root = mkDataRoot()
  const fake = {
    id: 'demo',
    label: { zh: 'Demo', en: 'Demo' },
    caps: { multiAccount: true, bots: true },
    createRuntime: () => ({
      async start() {},
      async stop() {},
      status: () => ({
        enabled: true,
        botCount: 2,
        totalPeers: 3,
        bots: [
          {
            id: 'acc-a',
            label: 'A',
            enabled: true,
            connected: true,
            startedAt: 1,
            queue: 2,
            state: 'connected',
            brand: 'demo',
            agentId: 'bot-a',
            lastError: 'oops',
            lastErrorAt: 11,
            lastInboundAt: 22,
            hasToken: true,
            hasSecret: false,
            hasAccount: true,
            username: 'user-a',
            phone: '+1***2',
            maskedAccount: '+1***2',
            appIdHint: 'app…id',
            tokenHint: 'tok…en',
            dmPolicy: 'allowlist',
            allowedUserIds: ['peer-1'],
            denied: { id: 'peer-1', at: 33 },
            deniedPreview: 'pe***1',
            setupCheck: { at: 44, ok: false, steps: [{ step: 'credentials', ok: false, detail: 'bad' }], error: 'bad', hint: 'h' },
            hint: 'hello',
            token: 'LEAK-A-TOKEN',
            secret: 'LEAK-A-SECRET',
            cookie: 'LEAK-A-COOKIE',
            authorization: 'LEAK-A-AUTH',
          },
          {
            id: 'acc-b',
            label: 'B',
            enabled: true,
            connected: false,
            startedAt: 2,
            queue: 0,
            state: 'idle',
            brand: 'demo',
            agentId: 'bot-b',
            hasToken: true,
            token: 'LEAK-B-TOKEN',
          },
        ],
      }),
      service: () => ({ ok: true }),
    }),
  }
  const { ports } = mkPorts()
  await manager.initChannelManager({
    dataRoot: root,
    channelsDir: join(root, '__no_channel_tree__'),
    staticChannels: { demo: fake },
    ports,
    log: () => {},
    warn: () => {},
  })
  await manager.setGatewayEnabled(false)

  const view = manager.channelStatus('demo')
  assert.equal(view.accounts.length, 2)
  const a = view.accounts.find((row) => row.id === 'acc-a')
  assert.ok(a, 'account acc-a missing')
  assert.equal(a.lastError, 'oops')
  assert.equal(a.lastErrorAt, 11)
  assert.equal(a.lastInboundAt, 22)
  assert.equal(a.hasToken, true)
  assert.equal(a.hasSecret, false)
  assert.equal(a.hasAccount, true)
  assert.equal(a.username, 'user-a')
  assert.equal(a.phone, '+1***2')
  assert.equal(a.maskedAccount, '+1***2')
  assert.equal(a.appIdHint, 'app…id')
  assert.equal(a.tokenHint, 'tok…en')
  assert.equal(a.dmPolicy, 'allowlist')
  assert.deepEqual(a.allowedUserIds, ['peer-1'])
  assert.deepEqual(a.denied, { id: 'peer-1', at: 33 })
  assert.equal(a.deniedPreview, 'pe***1')
  assert.deepEqual(a.setupCheck, { at: 44, ok: false, steps: [{ step: 'credentials', ok: false, detail: 'bad' }], error: 'bad', hint: 'h' })
  assert.equal(a.hint, 'hello')
  assert.equal(JSON.stringify(view).includes('LEAK-'), false, 'status leaked a secret')

  const channelsRoot = join(root, 'bots', 'channels')
  bindingsMod.writeBindings(channelsRoot, [])
  bindingsMod.bind(channelsRoot, { botId: 'bot-a', channel: 'demo', accountId: 'acc-a' })
  bindingsMod.bind(channelsRoot, { botId: 'bot-b', channel: 'demo', accountId: 'acc-b' })

  const statusA = manager.channelStatusForBot('bot-a')
  assert.deepEqual(statusA.accounts.map((row) => row.id), ['acc-a'], 'bot-a saw another bot account')
  assert.equal(statusA.connected, true)
  assert.equal(statusA.enabled, true)
  const statusB = manager.channelStatusForBot('bot-b')
  assert.deepEqual(statusB.accounts.map((row) => row.id), ['acc-b'], 'bot-b saw another bot account')
  assert.equal(statusB.connected, false)
  assert.equal(statusB.enabled, true)
  await manager.shutdownChannelManager()
})

await check('C7 bindBotChannel allocates a wechat draft without QR login', async () => {
  const root = mkDataRoot()
  await boot(root)
  const wechatBot = botStore.createBot(root, { name: 'WeChatDraft' })
  const t1 = Date.now()
  const boundWechat = await Promise.race([
    manager.bindBotChannel({ botId: wechatBot.id, channel: 'wechat' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('wechat bind blocked on QR login')), 1500)),
  ])
  assert.ok(Date.now() - t1 < 1500, 'wechat bind must return immediately')
  const wechatStore = readJson(join(root, 'bots', 'channels', 'wechat', 'bots.json'))
  const wechatRow = (wechatStore?.bots || []).find((row) => row.id === boundWechat.accountId)
  assert.ok(wechatRow, 'wechat draft row missing')
  assert.equal(wechatRow.enabled, false, 'wechat draft must start disabled')
  assert.ok(
    existsSync(join(root, 'bots', 'channels', 'wechat', 'accounts', boundWechat.accountId, 'config.json')),
    'wechat draft config.json must be materialized',
  )
  const wechatStateFile = join(root, 'bots', 'channels', 'wechat', 'accounts', boundWechat.accountId, 'state.json')
  if (existsSync(wechatStateFile)) {
    const st = readJson(wechatStateFile)
    assert.equal(st?.qr ?? null, null, 'wechat bind started an orphan QR login')
  }
  await manager.shutdownChannelManager()
})

await check('C8 telegram refuses enabled without a token and accepts flat token in botsUpdate', async () => {
  const tgBots = await import(pathToFileURL(join(HERE, 'telegram', 'bots.js')).href)
  const tgIndex = await import(pathToFileURL(join(HERE, 'telegram', 'index.js')).href)
  const root = mkroot('fatiao-tg-bots-')
  const dir = join(root, 'tel')
  const token1 = '123456789:AAFakeTokenForSelfcheck1234567890'
  const token2 = '987654321:BBFakeTokenForSelfcheck9876543210'
  writeJson(join(dir, 'bots.json'), {
    version: 1,
    nextNum: 3,
    bots: [
      { id: 'b1', label: 'NoToken', enabled: false, secret: { token: '' }, createdAt: 1, dmPolicy: 'allowlist', allowedUserIds: [] },
      { id: 'b2', label: 'StillNoToken', enabled: false, secret: { token: '' }, createdAt: 2, dmPolicy: 'allowlist', allowedUserIds: [] },
    ],
  })
  assert.throws(
    () => tgBots.updateBot(dir, 'b2', { enabled: true }),
    /\[E_BOT_TOKEN\] 请先填写有效的 Bot 令牌/,
    'updateBot must refuse enabled:true without a token',
  )
  assert.throws(
    () => tgBots.setBotEnabled(dir, 'b2', true),
    /\[E_BOT_TOKEN\] 请先填写有效的 Bot 令牌/,
    'setBotEnabled must refuse enabled:true without a token',
  )
  const updated = tgBots.updateBot(dir, 'b1', { token: token1 })
  assert.equal(updated.secret.token, token1, 'flat token was not adopted by updateBot')
  assert.equal(updated.secret.token, tgBots.getBot(dir, 'b1').secret.token)

  // Through the runtime service (the renderer path): flat token is accepted.
  const channelsRoot = join(root, 'bots', 'channels')
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }), hostRequire: async () => { throw new Error('no electron') } },
    log: () => {},
    warn: () => {},
  })
  const telegramDir = join(channelsRoot, 'telegram')
  writeJson(join(telegramDir, 'bots.json'), {
    version: 1,
    nextNum: 2,
    bots: [{ id: 'b1', label: 'FlatToken', enabled: false, secret: { token: '' }, createdAt: 1, dmPolicy: 'allowlist', allowedUserIds: [] }],
  })
  const runtime = tgIndex.createRuntime(deps)
  await runtime.service('botsUpdate', { botId: 'b1', token: token2 })
  assert.equal(tgBots.getBot(telegramDir, 'b1').secret.token, token2, 'botsUpdate did not accept flat token')
})

await check('C10 wechat pairCancel honors keepDraft and retires unbound drafts by default', async () => {
  const wxIndex = await import(pathToFileURL(join(HERE, 'wechat', 'index.js')).href)
  const wxAccounts = await import(pathToFileURL(join(HERE, 'wechat', 'accounts.js')).href)
  const root = mkroot('fatiao-wechat-cancel-')
  const channelsRoot = join(root, 'bots', 'channels')
  writeJson(join(channelsRoot, 'config.json'), { enabled: false })
  const dir = join(channelsRoot, 'wechat')
  const draft = wxAccounts.addAccount(dir, { label: 'Kept Draft', enabled: false })
  writeJson(join(dir, 'accounts', draft.id, 'config.json'), { botToken: '' })
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }) },
    log: () => {},
    warn: () => {},
  })
  const runtime = wxIndex.createRuntime(deps)
  try {
    const kept = await runtime.service('pairCancel', { botId: draft.id, keepDraft: true })
    assert.equal(kept.ok, true)
    assert.equal(kept.removed, false)
    assert.equal(kept.botId, draft.id)
    assert.ok(wxAccounts.getAccount(dir, draft.id), 'keepDraft removed the host-bound draft record')
    assert.ok(existsSync(join(dir, 'accounts', draft.id)), 'keepDraft removed the draft account directory')
    const removed = await runtime.service('pairCancel', { botId: draft.id })
    assert.equal(removed.removed, true, 'default pairCancel did not retire the unbound draft')
    assert.equal(wxAccounts.getAccount(dir, draft.id), null)
    assert.equal(existsSync(join(dir, 'accounts', draft.id)), false)
  } finally {
    await runtime.stop()
  }
})

await check('C12 qq botsUpdate accepts flat args and enables channel config for a ready bot', async () => {
  const qIndex = await import(pathToFileURL(join(HERE, 'qq', 'index.js')).href)
  const qBots = await import(pathToFileURL(join(HERE, 'qq', 'bots.js')).href)
  const root = mkroot('fatiao-qq-update-')
  const channelsRoot = join(root, 'bots', 'channels')
  writeJson(join(channelsRoot, 'config.json'), { enabled: false })
  const dir = join(channelsRoot, 'qq')
  qBots.addBot(dir, { id: 'q1', label: 'QQ Bot', enabled: false })
  writeJson(join(dir, 'config.json'), { enabled: false })
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }) },
    log: () => {},
    warn: () => {},
  })
  const runtime = qIndex.createRuntime(deps)
  try {
    await runtime.service('botsUpdate', { id: 'q1', appId: 'app-123', appSecret: 'secret-456', enabled: true })
    const bot = qBots.findBot(qBots.readBots(dir), 'q1')
    assert.ok(bot, 'qq bot missing after update')
    assert.equal(bot.appId, 'app-123')
    assert.equal(bot.appSecret, 'secret-456')
    assert.equal(bot.enabled, true)
    assert.equal(readJson(join(dir, 'config.json')).enabled, true, 'qq botsUpdate did not enable the channel config')
  } finally {
    runtime.stop()
  }
})

await check('C13 telegram status exposes token metadata and per-account policy without the raw token', async () => {
  const tIndex = await import(pathToFileURL(join(HERE, 'telegram', 'index.js')).href)
  const tBots = await import(pathToFileURL(join(HERE, 'telegram', 'bots.js')).href)
  const root = mkroot('fatiao-telegram-status-')
  const channelsRoot = join(root, 'bots', 'channels')
  writeJson(join(channelsRoot, 'config.json'), { enabled: false })
  const dir = join(channelsRoot, 'telegram')
  const token = '123456789:AAFakeTokenForSelfcheck1234567890'
  const bot = tBots.addBot(dir, {
    label: 'TG Status',
    secret: { token },
    enabled: false,
    dmPolicy: 'open',
    allowedUserIds: ['12345', '@alice'],
  })
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }) },
    log: () => {},
    warn: () => {},
  })
  const runtime = tIndex.createRuntime(deps)
  try {
    const status = runtime.status()
    const row = status.bots.find((b) => b.id === bot.id)
    assert.ok(row, 'telegram status missing the bot row')
    assert.equal(row.hasToken, true)
    assert.equal(row.tokenHint, '123456789:••••')
    assert.equal(row.dmPolicy, 'open')
    assert.deepEqual(row.allowedUserIds, ['12345', '@alice'])
    assert.equal(JSON.stringify(status).includes(token), false, 'telegram status leaked the raw token')
  } finally {
    await runtime.stop()
  }
})

await check('C14 unbinding an unpaired WeChat draft logs zero cleanup warnings', async () => {
  const root = mkDataRoot()
  const warnings = []
  await boot(root, { warn: (line) => warnings.push(line) })
  const bot = botStore.createBot(root, { name: 'WeChatDraftUnbind' })
  const bound = await manager.bindBotChannel({ botId: bot.id, channel: 'wechat' })
  assert.ok(bound.accountId, 'wechat draft account id missing')
  warnings.length = 0
  const cleared = await manager.unbindBotChannel(bot.id)
  assert.equal(cleared.channel, 'wechat')
  assert.deepEqual(warnings, [], `unexpected warnings: ${warnings.join(' | ')}`)
  assert.equal(manager.channelBindingForBot(bot.id), null, 'binding must be gone')
  assert.equal(manager.channelAccountIds('wechat').includes(bound.accountId), false, 'draft row survived')
  await manager.shutdownChannelManager()
})

// ════════════════════════════════════════════════════════════════════════════
// D. legacy `agents` pack adoption
// ════════════════════════════════════════════════════════════════════════════

/** Builds a legacy pack install the way the retired pack left it on disk. */
function makeLegacy(root, { pluginsRoot = join(root, 'agent', 'plugins'), dirName = 'agents' } = {}) {
  const pack = join(pluginsRoot, dirName)
  const data = join(pack, 'data')
  writeJson(join(data, 'agents.json'), {
    version: 1,
    nextNum: 3,
    agents: [
      {
        id: 'a1',
        name: '旧一号',
        persona: '你是一个测试助手',
        reuseFatiaoSkills: true,
        replyProgress: 'verbose',
        locale: 'zh',
        createdAt: 1700000000000,
      },
      {
        id: 'a2',
        name: '旧二号',
        persona: '',
        reuseFatiaoSkills: false,
        replyProgress: 'chat',
        locale: 'en',
        createdAt: 1700000001000,
      },
    ],
  })
  // a1 owns one skill + a disabled list; a2 owns a different one.
  mkdirSync(join(data, 'agents', 'a1', 'skills', 'notes'), { recursive: true })
  writeFileSync(join(data, 'agents', 'a1', 'skills', 'notes', 'SKILL.md'), '# notes\n', 'utf8')
  writeJson(join(data, 'agents', 'a1', 'disabled.json'), ['hidden'])
  mkdirSync(join(data, 'agents', 'a2', 'skills', 'calc'), { recursive: true })
  writeFileSync(join(data, 'agents', 'a2', 'skills', 'calc', 'SKILL.md'), '# calc\n', 'utf8')
  writeJson(join(data, 'agents', 'a1', 'memory.json'), {
    version: 1,
    entries: [{ id: 'm1', target: 'user', content: 'likes tea', createdAt: 1 }],
  })
  writeJson(join(data, 'agents', 'a1', 'jobs.json'), { version: 1, nextNum: 2, jobs: [{ id: 'c1', name: '日报' }] })
  // Channel bindings + credentials: a1 on telegram/acc1.
  writeJson(join(data, 'bindings.json'), { version: 1, bindings: [{ agentId: 'a1', channel: 'telegram', botId: 'acc1' }] })
  writeJson(join(data, 'channels', 'telegram', 'bots.json'), {
    version: 1,
    nextNum: 1,
    bots: [{ id: 'acc1', label: '旧账号', enabled: true, createdAt: 1700000002000 }],
  })
  const credDir = join(data, 'channels', 'telegram', 'accounts', 'acc1')
  mkdirSync(credDir, { recursive: true })
  writeFileSync(join(credDir, 'config.json'), JSON.stringify({ token: 'LEGACY-TOKEN' }), 'utf8')
  return { pack, data, credDir }
}

await check('D1 no legacy install ⇒ no migration, no marker written', async () => {
  const root = mkDataRoot()
  const result = await migration.migrateLegacyAgents(root)
  assert.equal(result.migrated, false)
  assert.equal(result.reason, 'no-legacy')
  assert.equal(existsSync(migration.migrationMarkerPath(root)), false, 'a marker with nothing to migrate blocks a future adopt')
  // `listBots` bootstraps the built-in `default`; the migration must add NOTHING.
  assert.deepEqual(
    botStore.listBots(root).filter((bot) => bot.id !== 'default'),
    [],
    'a fresh root must get no bots from the migration',
  )
})

await check('D2 a legacy install is adopted: agents, skills, memory, jobs, bindings, credentials', async () => {
  const root = mkDataRoot()
  const { pack, data, credDir } = makeLegacy(root)
  const legacyAgentsBytes = sha(join(data, 'agents.json'))
  const legacyCredBytes = sha(join(credDir, 'config.json'))

  const result = await migration.migrateLegacyAgents(root)
  assert.equal(result.migrated, true, `migration did not run: ${JSON.stringify(result)}`)
  assert.ok(['migrated', 'partial'].includes(result.reason), `reason: ${result.reason}`)
  assert.deepEqual(result.bots.sort(), ['a1', 'a2'], `migrated bots: ${JSON.stringify(result.bots)}`)
  assert.equal(result.source, data)

  // The bots carry the pack's name + persona (its `persona` IS the host `soul`).
  const a1 = botStore.getBot(root, 'a1')
  assert.ok(a1, 'a1 was not created as a host bot')
  assert.equal(a1.name, '旧一号')
  assert.equal(a1.soul, '你是一个测试助手')
  const a2 = botStore.getBot(root, 'a2')
  assert.equal(a2.name, '旧二号')
  assert.equal(a2.soul, undefined, 'an empty persona must not invent a soul')

  // Skills land in the LIVE per-bot root (fail-closed to this bot's own tree).
  assert.ok(existsSync(join(root, 'bots', 'a1', 'skills', 'notes', 'SKILL.md')), 'a1 kept no skill')
  assert.deepEqual(readJson(join(root, 'bots', 'a1', 'skills', 'disabled.json')), ['hidden'])
  assert.ok(existsSync(join(root, 'bots', 'a2', 'skills', 'calc', 'SKILL.md')), 'a2 kept no skill')
  assert.equal(
    existsSync(join(root, 'bots', 'a2', 'skills', 'notes')),
    false,
    "one agent's skills must never leak into another bot",
  )
  // `reuseFatiaoSkills` is DROPPED — the global tree is not copied in.
  assert.equal(
    existsSync(join(root, 'bots', 'a1', 'skills', 'fatiao-docs')),
    false,
    'reuseFatiaoSkills must not copy the factory set',
  )

  // Memory / jobs / provenance are preserved, verbatim, inside the bot.
  assert.deepEqual(readJson(join(root, 'bots', 'a1', 'memory', 'legacy-memory.json')), {
    version: 1,
    entries: [{ id: 'm1', target: 'user', content: 'likes tea', createdAt: 1 }],
  })
  assert.deepEqual(readJson(join(root, 'bots', 'a1', 'legacy', 'legacy-jobs.json')), {
    version: 1,
    nextNum: 2,
    jobs: [{ id: 'c1', name: '日报' }],
  })
  const provenance = readJson(join(root, 'bots', 'a1', 'legacy', 'legacy-agent.json'))
  assert.equal(provenance.reuseFatiaoSkills, true, 'the dropped switch must stay visible for support')
  assert.equal(provenance._dropped.reuseFatiaoSkills, true)

  // The channel binding is now a HOST binding: {botId, channel, accountId}.
  assert.deepEqual(bindingsMod.readBindings(join(root, 'bots', 'channels')), [
    { botId: 'a1', channel: 'telegram', accountId: 'acc1' },
  ])
  assert.equal(sha(join(root, 'bots', 'channels', 'telegram', 'accounts', 'acc1', 'config.json')), legacyCredBytes)
  assert.deepEqual(readJson(join(root, 'bots', 'channels', 'telegram', 'bots.json')).bots[0].label, '旧账号')

  // RULE 2 — NOTHING in the legacy tree was moved, renamed or rewritten.
  assert.equal(sha(join(data, 'agents.json')), legacyAgentsBytes, 'the legacy agents.json was rewritten')
  assert.equal(sha(join(credDir, 'config.json')), legacyCredBytes, 'the legacy credential was rewritten')
  assert.ok(existsSync(join(pack, 'data', 'channels', 'telegram', 'accounts', 'acc1', 'config.json')), 'a legacy credential was removed')
  assert.ok(existsSync(migration.migrationMarkerPath(root)), 'the marker was not written')
})

await check('D3 a second call is a no-op (idempotent marker, nothing re-written)', async () => {
  const root = mkDataRoot()
  makeLegacy(root)
  const first = await migration.migrateLegacyAgents(root)
  assert.equal(first.migrated, true)
  const botsAfterFirst = JSON.stringify(botStore.listBots(root))
  const second = await migration.migrateLegacyAgents(root)
  assert.equal(second.migrated, false)
  assert.equal(second.reason, 'already-migrated')
  assert.deepEqual(second.bots, [])
  assert.equal(JSON.stringify(botStore.listBots(root)), botsAfterFirst, 'the second pass changed the bot registry')
})

await check('D4 an existing host bot is NEVER overwritten (the stale legacy copy loses)', async () => {
  const root = mkDataRoot()
  makeLegacy(root)
  // The user already re-created `a1` on the new UI and renamed it.
  botStore.createBot(root, { id: 'a1', name: '新的名字', soul: 'new soul' })
  const result = await migration.migrateLegacyAgents(root)
  assert.deepEqual(result.skipped, ['a1'], `skipped: ${JSON.stringify(result.skipped)}`)
  assert.deepEqual(result.bots, ['a2'], `created: ${JSON.stringify(result.bots)}`)
  const a1 = botStore.getBot(root, 'a1')
  assert.equal(a1.name, '新的名字', 'the host bot was overwritten by the legacy copy')
  assert.equal(a1.soul, 'new soul', 'the host soul was overwritten')
  // Its skills must not be filled in either — a skip is a skip.
  assert.equal(existsSync(join(root, 'bots', 'a1', 'skills', 'notes')), false, 'a skipped bot must not be mutated')
})

await check('D5 a PARKED install (`agents.retired`) is still found and adopted', async () => {
  const root = mkDataRoot()
  // `seedPlugins.retireBundledSlugs` parks the dir BEFORE the channel boot.
  makeLegacy(root, { dirName: 'agents.retired' })
  assert.deepEqual(migration.legacyAgentsRoots(root).filter((dir) => dir.includes('retired')).length, 1)
  const result = await migration.migrateLegacyAgents(root)
  assert.equal(result.migrated, true, `a parked install must still migrate: ${JSON.stringify(result)}`)
  assert.deepEqual(result.bots.sort(), ['a1', 'a2'])
})

await check('D6 the legacy `<dataRoot>/plugins/agents` root shape is still read', async () => {
  const root = mkDataRoot()
  makeLegacy(root, { pluginsRoot: join(root, 'plugins') })
  const result = await migration.migrateLegacyAgents(root)
  assert.equal(result.migrated, true, `an old root shape must still migrate: ${JSON.stringify(result)}`)
  assert.equal(botStore.getBot(root, 'a1').name, '旧一号')
})

await check('D7 a corrupt legacy store reads as "no agents" and never throws', async () => {
  const root = mkDataRoot()
  const data = join(root, 'agent', 'plugins', 'agents', 'data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'agents.json'), '{not json', 'utf8')
  const result = await migration.migrateLegacyAgents(root)
  assert.equal(result.migrated, false)
  assert.equal(result.reason, 'no-legacy')
  assert.equal(existsSync(migration.migrationMarkerPath(root)), false)
})

// ════════════════════════════════════════════════════════════════════════════
// E. MUTATION PROOF — a real copy of the adapter tree, the SAME predicate flips
// ════════════════════════════════════════════════════════════════════════════

/** Copies only the plain-JS adapter tree (the `.ts` host files import ../store). */
function forkChannels() {
  const dir = join(mkroot('fatiao-chan-fork-'), 'channels')
  const walk = (src, dest) => {
    mkdirSync(dest, { recursive: true })
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, entry.name)
      const to = join(dest, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        walk(from, to)
        continue
      }
      if (!/\.(js|mjs)$/.test(entry.name)) continue
      if (entry.name.endsWith('.selfcheck.mjs')) continue
      cpSync(from, to)
    }
  }
  walk(HERE, dir)
  return dir
}

await check('E1 mutation M1 — dropping the transfer guard turns B2 RED', async () => {
  const dir = forkChannels()
  const target = join(dir, 'bindings.js')
  const before = sha(target)
  const source = readFileSync(target, 'utf8')
  const broken = source.replace(
    '(x) => x.botId !== b.botId && !(x.channel === b.channel && x.accountId === b.accountId)',
    '(x) => !(x.channel === b.channel && x.accountId === b.accountId)',
  )
  assert.notEqual(broken, source, 'the M1 anchor moved — update this mutation')
  writeFileSync(target, broken, 'utf8')
  const mutant = await import(`${pathToFileURL(target).href}?m1=broken`)
  let red = false
  let message = ''
  try {
    assertTransfer(mutant, join(mkroot(), 'channels'))
  } catch (error) {
    red = true
    message = error instanceof Error ? error.message : String(error)
  }
  // Assert on the named invariant the predicate proves, not just "it threw".
  assert.equal(red, true, 'M1 survived: the transfer guard is not load-bearing')
  assert.match(
    message,
    /previous bot must lose the account|exactly one owner|only one account|rebinding replaces/,
    `M1 went red for the wrong reason: ${message}`,
  )
  // A second COPY (not just a second URL): the tsx loader is free to reuse a
  // module it already transpiled, and a fresh path cannot be confused for it.
  writeFileSync(target, source, 'utf8')
  assert.equal(sha(target), before, 'the restored bindings.js differs from the original')
  const restored = await import(pathToFileURL(join(forkChannels(), 'bindings.js')).href)
  assertTransfer(restored, join(mkroot(), 'channels'))
})

await check('E2 mutation M2 — skipping the credential purge turns B4 RED', async () => {
  const dir = forkChannels()
  const target = join(dir, 'channelset.js')
  const before = sha(target)
  const source = readFileSync(target, 'utf8')
  const broken = source.replace(
    'export function purgeAccountCredentials(channelsRoot, channel, accountId) {\n  const dir = accountDir(channelsRoot, channel, accountId)',
    'export function purgeAccountCredentials(channelsRoot, channel, accountId) {\n  if (Date.now() > 0) return false\n  const dir = accountDir(channelsRoot, channel, accountId)',
  )
  assert.notEqual(broken, source, 'the M2 anchor moved — update this mutation')
  writeFileSync(target, broken, 'utf8')
  const mutant = await import(`${pathToFileURL(target).href}?m2=broken`)
  let red = false
  let message = ''
  try {
    await assertPurge(mutant, mkDataRoot())
  } catch (error) {
    red = true
    message = error instanceof Error ? error.message : String(error)
  }
  assert.equal(red, true, 'M2 survived: the credential purge is not load-bearing')
  assert.match(message, /kept its channel credential|survived the purge/, `M2 went red for the wrong reason: ${message}`)
  writeFileSync(target, source, 'utf8')
  assert.equal(sha(target), before, 'the restored channelset.js differs from the original')
  const restored = await import(pathToFileURL(join(forkChannels(), 'channelset.js')).href)
  await assertPurge(restored, mkDataRoot())
})

await check('E3 the shipped tree is unmodified (the mutations ran on copies only)', () => {
  // The real modules are still the ones loaded at the top of this file.
  assert.equal(typeof bindingsMod.bind, 'function')
  assert.equal(typeof channelsetMod.disconnectBotChannels, 'function')
  assert.equal(
    readText(join(HERE, 'bindings.js')).includes('(x) => x.botId !== b.botId'),
    true,
    'the shipped bindings.js was mutated in place',
  )
})

// ════════════════════════════════════════════════════════════════════════════
// F. real-time state-change pushes + fast scan callbacks
// ════════════════════════════════════════════════════════════════════════════

await check('F1 deps.notifyChange forwards events to ports.onStateChanged', async () => {
  const seen = []
  const root = mkDataRoot()
  const { ports } = mkPorts()
  ports.onStateChanged = (ev) => seen.push(ev)
  await manager.initChannelManager({
    dataRoot: root,
    channelsDir: HERE,
    ports,
    log: () => {},
    warn: () => {},
  })
  await manager.setGatewayEnabled(false)
  const deps = manager.channelDeps()
  deps.notifyChange({ channel: 'wechat', kind: 'pairing:scaned', botId: 'w2' })
  assert.deepEqual(seen, [{ channel: 'wechat', kind: 'pairing:scaned', botId: 'w2' }])
  // Malformed events and throwing listeners are swallowed (never break a channel).
  const seenDirect = []
  const direct = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot: join(root, 'bots', 'channels'),
    botStore: { getBot: () => null, listBots: () => [] },
    hooks: {
      runAgent: async () => ({ ok: true }),
      onStateChanged: (ev) => {
        seenDirect.push(ev)
        throw new Error('listener boom')
      },
    },
    log: () => {},
    warn: () => {},
  })
  assert.doesNotThrow(() => direct.notifyChange({ channel: 'qq', kind: 'connection', botId: 'q1' }))
  assert.doesNotThrow(() => direct.notifyChange(null))
  assert.deepEqual(seenDirect, [{ channel: 'qq', kind: 'connection', botId: 'q1' }])
  await manager.shutdownChannelManager()
})

await check('F2 wechat onPaired sets pairingResult status=confirmed and emits paired', async () => {
  const wxIndex = await import(pathToFileURL(join(HERE, 'wechat', 'index.js')).href)
  const wxHttp = await import(pathToFileURL(join(HERE, 'wechat', 'http.js')).href)
  const root = mkroot('fatiao-wechat-pair-')
  const channelsRoot = join(root, 'bots', 'channels')
  writeJson(join(channelsRoot, 'config.json'), { enabled: false })
  const events = []
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: {
      runAgent: async () => ({ ok: true }),
      onStateChanged: (ev) => events.push(ev),
    },
    log: () => {},
    warn: () => {},
  })
  const jsonRes = (obj) => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    ok: true,
    body: Buffer.from(JSON.stringify(obj), 'utf8'),
  })
  wxHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    if (url.includes('/ilink/bot/get_bot_qrcode')) {
      return jsonRes({ ret: 0, qrcode: 'QR-SELFCHECK', qrcode_img_content: 'https://weixin.qq.com/selfcheck' })
    }
    if (url.includes('/ilink/bot/get_qrcode_status')) {
      return jsonRes({
        ret: 0,
        status: 'confirmed',
        ilink_bot_id: 'bot-selfcheck',
        bot_token: 'token-selfcheck',
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_user_id: 'user-selfcheck',
      })
    }
    return jsonRes({ ret: 0, msgs: [], get_updates_buf: '' })
  })
  const runtime = wxIndex.createRuntime(deps)
  try {
    const added = await runtime.service('botsAdd', { skipLogin: true, label: 'Scan Draft' })
    const botId = added.id
    await runtime.service('loginStart', { botId })
    const deadline = Date.now() + 3000
    let result = null
    while (Date.now() < deadline) {
      result = runtime.service('pairingResult')
      if (result?.status === 'confirmed') break
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(result, 'pairingResult must resolve for a normal first-time scan')
    assert.equal(result.status, 'confirmed')
    assert.equal(result.botId, botId)
    assert.equal(result.draftId, botId)
    assert.equal(result.adopted, false)
    assert.ok(
      events.some((ev) => ev.channel === 'wechat' && ev.kind === 'paired' && ev.botId === botId),
      `paired event missing: ${JSON.stringify(events)}`,
    )
    assert.ok(
      events.some((ev) => ev.channel === 'wechat' && ev.kind === 'pairing:confirmed' && ev.botId === botId),
      `pairing phase event missing: ${JSON.stringify(events)}`,
    )
  } finally {
    wxHttp.setTransportForTest(undefined)
    await runtime.stop()
  }
})

await check('F4 qq PAIR_POLL_MS is 1000ms', async () => {
  const qPair = await import(pathToFileURL(join(HERE, 'qq', 'pair.js')).href)
  assert.equal(qPair.PAIR_POLL_MS, 1000)
})


// ════════════════════════════════════════════════════════════════════════════
// G. Feishu/Signal removal back-compat, connection pushes, credential takeover,
//    jail, and Telegram media routing
// ════════════════════════════════════════════════════════════════════════════

const fakeJsonResponse = (obj, status = 200) => ({
  status,
  headers: { 'content-type': 'application/json' },
  ok: status >= 200 && status < 300,
  body: Buffer.from(JSON.stringify(obj), 'utf8'),
})

await check('G1 legacy unknown-channel binding is tolerated, pruned on boot, status/unbind stay clean', async () => {
  const root = mkDataRoot()
  const channelsRoot = join(root, 'bots', 'channels')
  const bot = botStore.createBot(root, { name: 'Legacy Feishu' })
  bindingsMod.bind(channelsRoot, { botId: bot.id, channel: 'feishu', accountId: 'feishu-acc' })
  const staleDir = join(channelsRoot, 'feishu', 'accounts', 'feishu-acc')
  mkdirSync(staleDir, { recursive: true })
  writeFileSync(join(staleDir, 'config.json'), JSON.stringify({ token: 'STALE-FEISHU' }), 'utf8')

  await boot(root)
  assert.equal(
    bindingsMod.readBindings(channelsRoot).some((row) => row.channel === 'feishu'),
    false,
    'boot reconciliation must prune a binding to a removed channel',
  )

  // A stale row written after boot reads exactly like an unbound bot.
  bindingsMod.bind(channelsRoot, { botId: bot.id, channel: 'feishu', accountId: 'feishu-acc' })
  const view = manager.channelStatusForBot(bot.id)
  assert.equal(view.bound, false)
  assert.equal(view.channel, '')
  assert.equal(view.accountId, '')
  assert.equal(view.enabled, false)
  assert.equal(view.connected, false)
  assert.deepEqual(view.accounts, [])
  assert.deepEqual(view.label, { zh: '', en: '' })

  const cleared = await manager.unbindBotChannel(bot.id)
  assert.equal(cleared.botId, bot.id)
  assert.equal(cleared.channel, 'feishu')
  assert.equal(manager.channelBindingForBot(bot.id), null, 'unbind must drop the stale binding')
  assert.equal(existsSync(staleDir), false, 'unbind must purge the stale account credential dir')
  await manager.shutdownChannelManager()
})

await check('G1b legacy signal channel binding and data dir are ignored cleanly on boot', async () => {
  const root = mkDataRoot()
  const channelsRoot = join(root, 'bots', 'channels')
  const bot = botStore.createBot(root, { name: 'Legacy Signal' })
  bindingsMod.bind(channelsRoot, { botId: bot.id, channel: 'signal', accountId: 'default' })
  const staleDir = join(channelsRoot, 'signal', 'accounts', 'default')
  mkdirSync(staleDir, { recursive: true })
  writeFileSync(join(staleDir, 'config.json'), JSON.stringify({ token: 'STALE-SIGNAL' }), 'utf8')
  writeJson(join(channelsRoot, 'signal', 'bots.json'), {
    version: 1,
    nextNum: 2,
    bots: [{ id: 'default', label: 'Signal legacy', enabled: true, createdAt: 1, account: '+15550001111', hasAccount: true }],
  })

  await boot(root)
  assert.deepEqual(manager.channelRuntimeIds(), CHANNEL_IDS, 'signal runtime must not be discovered')
  assert.deepEqual(
    manager.listChannelCatalog().map((row) => row.channel),
    CHANNEL_IDS,
    'signal must not appear in the catalog',
  )
  assert.equal(manager.channelStatus('signal').accounts.length, 0, 'stale signal status must be empty')
  assert.equal(
    bindingsMod.readBindings(channelsRoot).some((row) => row.channel === 'signal'),
    false,
    'boot reconciliation must prune a legacy signal binding',
  )
  assert.equal(manager.channelBindingForBot(bot.id), null, 'legacy signal binding must be gone after boot')
  const view = manager.channelStatusForBot(bot.id)
  assert.equal(view.bound, false)
  assert.equal(view.channel, '')
  assert.equal(view.accountId, '')
  assert.equal(view.enabled, false)
  assert.equal(view.connected, false)
  assert.deepEqual(view.accounts, [])

  // A stale signal row written after boot also reads like an unbound bot.
  bindingsMod.bind(channelsRoot, { botId: bot.id, channel: 'signal', accountId: 'default' })
  const staleView = manager.channelStatusForBot(bot.id)
  assert.equal(staleView.bound, false)
  assert.equal(staleView.channel, '')
  assert.deepEqual(staleView.accounts, [])
  assert.equal(existsSync(staleDir), true, 'boot must not delete legacy signal credential data')

  const cleared = await manager.unbindBotChannel(bot.id)
  assert.equal(cleared.channel, 'signal')
  assert.equal(manager.channelBindingForBot(bot.id), null, 'unbind must drop the stale signal binding')
  assert.equal(existsSync(staleDir), false, 'unbind must purge the stale signal account credential dir')
  await manager.shutdownChannelManager()
})

await check('G2 Telegram handshake success and failure both push connection notifyChange', async () => {
  const tIndex = await import(pathToFileURL(join(HERE, 'telegram', 'index.js')).href)
  const tBots = await import(pathToFileURL(join(HERE, 'telegram', 'bots.js')).href)
  const tHttp = await import(pathToFileURL(join(HERE, 'telegram', 'http.js')).href)
  const root = mkroot('fatiao-tg-notify-')
  const channelsRoot = join(root, 'bots', 'channels')
  const dir = join(channelsRoot, 'telegram')
  writeJson(join(channelsRoot, 'config.json'), { enabled: true })
  writeJson(join(dir, 'config.json'), { enabled: true, baseUrl: 'https://api.telegram.org' })
  const okToken = '123456789:AAFakeTokenForSelfcheck1234567890'
  const badToken = '987654321:BBFakeTokenForSelfcheck9876543210'
  const okBot = tBots.addBot(dir, { label: 'OK', secret: { token: okToken }, enabled: true })
  const badBot = tBots.addBot(dir, { label: 'Bad', secret: { token: badToken }, enabled: true })
  const events = []
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }), onStateChanged: (ev) => events.push(ev) },
    log: () => {},
    warn: () => {},
  })
  tHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    if (url.includes(`/bot${badToken}/`)) {
      return fakeJsonResponse({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)
    }
    if (url.endsWith('/deleteWebhook')) return fakeJsonResponse({ ok: true, result: true })
    if (url.endsWith('/getMe')) return fakeJsonResponse({ ok: true, result: { id: 777, is_bot: true, username: 'notify_bot' } })
    if (url.endsWith('/getUpdates')) return fakeJsonResponse({ ok: true, result: [] })
    return fakeJsonResponse({ ok: true, result: true })
  })
  const runtime = tIndex.createRuntime(deps)
  try {
    await runtime.start()
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const okRow = runtime.status().bots.find((b) => b.id === okBot.id)
      const badRow = runtime.status().bots.find((b) => b.id === badBot.id)
      const gotOk = events.some((ev) => ev.channel === 'telegram' && ev.kind === 'connection' && ev.botId === okBot.id)
      const gotBad = events.some((ev) => ev.channel === 'telegram' && ev.kind === 'connection' && ev.botId === badBot.id)
      if (gotOk && okRow?.connected && gotBad && String(badRow?.lastError || '').includes('401')) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const okRow = runtime.status().bots.find((b) => b.id === okBot.id)
    const badRow = runtime.status().bots.find((b) => b.id === badBot.id)
    assert.equal(okRow?.connected, true, 'handshake success must mark the bot connected')
    assert.ok(
      events.some((ev) => ev.channel === 'telegram' && ev.kind === 'connection' && ev.botId === okBot.id),
      'handshake success must emit connection notifyChange',
    )
    assert.ok(String(badRow?.lastError || '').includes('401'), 'handshake failure must record lastError')
    assert.ok(
      events.some((ev) => ev.channel === 'telegram' && ev.kind === 'connection' && ev.botId === badBot.id),
      'handshake failure must emit connection notifyChange',
    )
  } finally {
    await runtime.stop()
    tHttp.setTransportForTest(undefined)
  }
})

function qqOfflineHarness(root, events = []) {
  const channelsRoot = join(root, 'bots', 'channels')
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }), onStateChanged: (ev) => events.push(ev) },
    log: () => {},
    warn: () => {},
  })
  return { channelsRoot, deps }
}

await check('G3a QQ botsUpdate rebinds duplicate appId: old bot stopped/removed, host unbound, bot-taken, token cache cleared', async () => {
  const qIndex = await import(pathToFileURL(join(HERE, 'qq', 'index.js')).href)
  const qBots = await import(pathToFileURL(join(HERE, 'qq', 'bots.js')).href)
  const qHttp = await import(pathToFileURL(join(HERE, 'qq', 'http.js')).href)
  const qOpenapi = await import(pathToFileURL(join(HERE, 'qq', 'openapi.js')).href)
  const qqbot = await import(pathToFileURL(join(HERE, 'qq', 'qqbot.js')).href)
  const root = mkroot('fatiao-qq-takeover-update-')
  writeJson(join(root, 'bots', 'channels', 'config.json'), { enabled: false })
  const { channelsRoot, deps } = qqOfflineHarness(root)
  const dir = join(channelsRoot, 'qq')
  writeJson(join(dir, 'config.json'), { enabled: false })
  qBots.addBot(dir, { id: 'q1', label: 'Old', appId: 'app-dup', appSecret: 'old-secret', enabled: true })
  qBots.addBot(dir, { id: 'q2', label: 'New', appId: 'app-other', appSecret: 'new-secret', enabled: true })
  bindingsMod.bind(channelsRoot, { botId: 'host-old', channel: 'qq', accountId: 'q1' })
  bindingsMod.bind(channelsRoot, { botId: 'host-new', channel: 'qq', accountId: 'q2' })
  const tokenFetches = []
  qHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : ''
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    if (url.includes('/app/getAppAccessToken')) {
      tokenFetches.push({ appId: parsed?.appId, secret: parsed?.clientSecret })
      return fakeJsonResponse({ access_token: `tok-${parsed?.appId}-${parsed?.clientSecret}`, expires_in: 7200 })
    }
    if (url.includes('/gateway')) return fakeJsonResponse({ url: 'wss://fake.example/gateway' })
    return fakeJsonResponse({})
  })
  qqbot.setWsFactoryForTest(() => ({
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {},
  }))
  qOpenapi.clearTokenCache()
  const runtime = qIndex.createRuntime(deps)
  try {
    await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-dup', appSecret: 'old-secret' })
    const before = tokenFetches.filter((f) => f.appId === 'app-dup' && f.secret === 'old-secret').length
    assert.equal(before, 1, 'fixture: old secret token must be cached once')

    await runtime.service('botsUpdate', { id: 'q2', patch: { appId: 'app-dup', appSecret: 'new-secret' } })
    const bots = qBots.readBots(dir)
    assert.deepEqual(bots.map((b) => b.id), ['q2'], 'duplicate QQ record must be removed')
    assert.equal(bots[0].appId, 'app-dup')
    assert.equal(bots[0].appSecret, 'new-secret')
    assert.equal(bindingsMod.bindingForAccount(channelsRoot, 'qq', 'q1'), null, 'old host bot binding must be released')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-old'), null, 'old host bot must be unbound')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-new')?.accountId, 'q2', 'new host bot keeps its binding')
    const events = readJson(join(channelsRoot, 'events.json'))?.events || []
    assert.ok(
      events.some((e) => e.channel === 'qq' && e.reason === 'bot-taken' && e.from === 'host-old' && e.to === 'host-new'),
      `bot-taken event missing: ${JSON.stringify(events)}`,
    )
    assert.equal(runtime.status().bots.find((b) => b.id === 'q1'), undefined, 'removed bot must disappear from status')
    const row = runtime.status().bots.find((b) => b.id === 'q2')
    assert.equal(row?.lastError || '', '', 'takeover must clear the new bot lastError')

    await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-dup', appSecret: 'old-secret' })
    const after = tokenFetches.filter((f) => f.appId === 'app-dup' && f.secret === 'old-secret').length
    assert.ok(after > before, 'clearTokenCache(appId) must evict the old secret token entry')
  } finally {
    await runtime.stop()
    qOpenapi.clearTokenCache()
    qHttp.setTransportForTest(undefined)
    qqbot.setWsFactoryForTest(null)
  }
})

await check('G3b QQ botsAdd rebinds duplicate appId and releases the previous host bot', async () => {
  const qIndex = await import(pathToFileURL(join(HERE, 'qq', 'index.js')).href)
  const qBots = await import(pathToFileURL(join(HERE, 'qq', 'bots.js')).href)
  const root = mkroot('fatiao-qq-takeover-add-')
  writeJson(join(root, 'bots', 'channels', 'config.json'), { enabled: false })
  const { channelsRoot, deps } = qqOfflineHarness(root)
  const dir = join(channelsRoot, 'qq')
  writeJson(join(dir, 'config.json'), { enabled: false })
  qBots.addBot(dir, { id: 'q1', label: 'Old', appId: 'app-add-1', appSecret: 'old', enabled: false })
  bindingsMod.bind(channelsRoot, { botId: 'host-old', channel: 'qq', accountId: 'q1' })
  const runtime = qIndex.createRuntime(deps)
  try {
    await runtime.service('botsAdd', { id: 'q2', label: 'New', appId: 'app-add-1', appSecret: 'new', enabled: false })
    const bots = qBots.readBots(dir)
    assert.deepEqual(bots.map((b) => b.id), ['q2'], 'botsAdd takeover must keep only the new record')
    assert.equal(bots[0].appId, 'app-add-1')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-old'), null, 'old host bot binding must be released')
    const events = readJson(join(channelsRoot, 'events.json'))?.events || []
    assert.ok(
      events.some((e) => e.channel === 'qq' && e.reason === 'bot-taken' && e.from === 'host-old' && e.to === 'q2'),
      `bot-taken event missing: ${JSON.stringify(events)}`,
    )
  } finally {
    await runtime.stop()
  }
})

await check('G3c QQ pairer.onBound adopts duplicate appId and releases the previous host bot', async () => {
  const qIndex = await import(pathToFileURL(join(HERE, 'qq', 'index.js')).href)
  const qBots = await import(pathToFileURL(join(HERE, 'qq', 'bots.js')).href)
  const qHttp = await import(pathToFileURL(join(HERE, 'qq', 'http.js')).href)
  const qqbot = await import(pathToFileURL(join(HERE, 'qq', 'qqbot.js')).href)
  const root = mkroot('fatiao-qq-takeover-pair-')
  writeJson(join(root, 'bots', 'channels', 'config.json'), { enabled: false })
  const changeEvents = []
  const { channelsRoot, deps } = qqOfflineHarness(root, changeEvents)
  const dir = join(channelsRoot, 'qq')
  writeJson(join(dir, 'config.json'), { enabled: false })
  qBots.addBot(dir, { id: 'q1', label: 'Old', appId: 'app-pair-1', appSecret: 'old', enabled: false })
  qBots.addBot(dir, { id: 'q2', label: 'Shell', appId: '', appSecret: '', enabled: false })
  bindingsMod.bind(channelsRoot, { botId: 'host-old', channel: 'qq', accountId: 'q1' })
  let pairKey = ''
  qHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : ''
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    if (url.includes('/lite/create_bind_task')) {
      pairKey = String(parsed?.key || '')
      return fakeJsonResponse({ retcode: 0, data: { task_id: 'task-selfcheck' } })
    }
    if (url.includes('/lite/poll_bind_result')) {
      const iv = Buffer.alloc(12, 7)
      const cipher = createCipheriv('aes-256-gcm', Buffer.from(pairKey, 'base64'), iv)
      const ct = Buffer.concat([cipher.update('pair-secret', 'utf8'), cipher.final()])
      const blob = Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64')
      return fakeJsonResponse({
        retcode: 0,
        data: { status: 2, bot_appid: 'app-pair-1', bot_encrypt_secret: blob, user_openid: 'openid-1' },
      })
    }
    if (url.includes('/app/getAppAccessToken')) {
      return fakeJsonResponse({ access_token: `tok-${parsed?.appId}-${parsed?.clientSecret}`, expires_in: 7200 })
    }
    if (url.includes('/gateway')) return fakeJsonResponse({ url: 'wss://fake.example/gateway' })
    return fakeJsonResponse({})
  })
  qqbot.setWsFactoryForTest(() => ({
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send() {},
    close() {},
  }))
  const runtime = qIndex.createRuntime(deps)
  try {
    await runtime.service('pairStart', { botId: 'q2' })
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const target = qBots.findBot(qBots.readBots(dir), 'q2')
      if (target && target.appId === 'app-pair-1' && !qBots.findBot(qBots.readBots(dir), 'q1')) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const bots = qBots.readBots(dir)
    assert.deepEqual(bots.map((b) => b.id), ['q2'], 'pairing must remove the duplicate previous bot')
    assert.equal(bots[0].appId, 'app-pair-1')
    assert.equal(bots[0].appSecret, 'pair-secret')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-old'), null, 'previous host binding must be released')
    const events = readJson(join(channelsRoot, 'events.json'))?.events || []
    assert.ok(
      events.some((e) => e.channel === 'qq' && e.reason === 'bot-taken' && e.from === 'host-old' && e.to === 'q2'),
      `bot-taken event missing: ${JSON.stringify(events)}`,
    )
    assert.ok(
      changeEvents.some((e) => e.channel === 'qq' && e.kind === 'paired' && e.botId === 'q2'),
      `paired notifyChange missing: ${JSON.stringify(changeEvents)}`,
    )
  } finally {
    runtime.service('pairCancel')
    await runtime.stop()
    qHttp.setTransportForTest(undefined)
    qqbot.setWsFactoryForTest(null)
  }
})

await check('G3d QQ start self-heals duplicate appId records: keeps newest, removes older, unbinds host, readable bot-taken', async () => {
  const qIndex = await import(pathToFileURL(join(HERE, 'qq', 'index.js')).href)
  const qBots = await import(pathToFileURL(join(HERE, 'qq', 'bots.js')).href)
  const root = mkroot('fatiao-qq-start-dedupe-')
  writeJson(join(root, 'bots', 'channels', 'config.json'), { enabled: false })
  const { channelsRoot, deps } = qqOfflineHarness(root)
  const dir = join(channelsRoot, 'qq')
  writeJson(join(dir, 'config.json'), { enabled: false })
  writeJson(join(dir, 'bots.json'), {
    version: 1,
    bots: [
      { id: 'q-old', label: '旧账号', appId: 'app-start-dup', appSecret: 'old-secret', enabled: false, createdAt: 100 },
      { id: 'q-new', label: '新账号', appId: 'app-start-dup', appSecret: 'new-secret', enabled: false, createdAt: 200 },
    ],
  })
  bindingsMod.bind(channelsRoot, { botId: 'host-old', channel: 'qq', accountId: 'q-old' })
  bindingsMod.bind(channelsRoot, { botId: 'host-new', channel: 'qq', accountId: 'q-new' })
  const runtime = qIndex.createRuntime(deps)
  try {
    runtime.start()
    const bots = qBots.readBots(dir)
    assert.deepEqual(bots.map((b) => b.id), ['q-new'], 'start must keep the newer QQ bot and remove the older duplicate')
    assert.equal(bots[0].label, '新账号')
    assert.equal(bindingsMod.bindingForAccount(channelsRoot, 'qq', 'q-old'), null, 'older host bot account binding must be released')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-old'), null, 'older host bot must be unbound')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-new')?.accountId, 'q-new', 'newer host bot keeps its binding')
    const events = readJson(join(channelsRoot, 'events.json'))?.events || []
    const taken = events.find(
      (e) => e.channel === 'qq' && e.reason === 'bot-taken' && e.from === 'host-old' && e.to === 'host-new',
    )
    assert.ok(taken, `readable bot-taken event missing: ${JSON.stringify(events)}`)
    assert.ok(taken.detail.includes('新账号'), `bot-taken detail must name the new bot: ${taken.detail}`)
    assert.ok(taken.detail.includes('旧账号'), `bot-taken detail must name the replaced bot: ${taken.detail}`)
  } finally {
    runtime.stop()
  }
})

await check('G4 QQ token cache isolates secrets per appId and clearTokenCache evicts all appId entries', async () => {
  const qOpenapi = await import(pathToFileURL(join(HERE, 'qq', 'openapi.js')).href)
  const fetches = []
  qOpenapi.setFetchForTest(async (req) => {
    const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : ''
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    if (String(req.url || '').includes('/app/getAppAccessToken')) {
      fetches.push({ appId: parsed?.appId, secret: parsed?.clientSecret })
      return fakeJsonResponse({ access_token: `tok-${parsed?.appId}-${parsed?.clientSecret}`, expires_in: 7200 })
    }
    return fakeJsonResponse({})
  })
  try {
    qOpenapi.clearTokenCache()
    const t1 = await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-A', appSecret: 'secret-1' })
    const t2 = await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-A', appSecret: 'secret-2' })
    assert.notEqual(t1, t2, 'different secrets for the same appId must not share a cached token')
    assert.equal(fetches.length, 2, 'each secret must fetch its own token')
    const t1Again = await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-A', appSecret: 'secret-1' })
    assert.equal(t1Again, t1, 'same appId+secret must hit the cache')
    assert.equal(fetches.length, 2, 'cached secret-1 must not refetch')

    const b1 = await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-B', appSecret: 'secret-x' })
    assert.equal(fetches.length, 3)
    qOpenapi.clearTokenCache('app-A')
    const countA = fetches.filter((f) => f.appId === 'app-A').length
    await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-A', appSecret: 'secret-1' })
    await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-A', appSecret: 'secret-2' })
    assert.equal(
      fetches.filter((f) => f.appId === 'app-A').length,
      countA + 2,
      'clearTokenCache(appId) must evict every secret variant for that appId',
    )
    assert.equal(
      await qOpenapi.getAccessToken({ baseUrl: 'https://api.example.test', appId: 'app-B', appSecret: 'secret-x' }),
      b1,
      'clearing one appId must not evict another appId entry',
    )
    assert.equal(fetches.filter((f) => f.appId === 'app-B').length, 1, 'app-B token must still be cached')
  } finally {
    qOpenapi.clearTokenCache()
    qOpenapi.setFetchForTest(undefined)
  }
})

await check('G5 Telegram duplicate token takeover removes previous bot and unbinds its host bot', async () => {
  const tIndex = await import(pathToFileURL(join(HERE, 'telegram', 'index.js')).href)
  const tBots = await import(pathToFileURL(join(HERE, 'telegram', 'bots.js')).href)
  const root = mkroot('fatiao-tg-takeover-')
  const channelsRoot = join(root, 'bots', 'channels')
  const dir = join(channelsRoot, 'telegram')
  writeJson(join(channelsRoot, 'config.json'), { enabled: false })
  writeJson(join(dir, 'config.json'), { enabled: false })
  const token1 = '123456789:AAFakeTokenForSelfcheck1234567890'
  const token2 = '987654321:BBFakeTokenForSelfcheck9876543210'
  const first = tBots.addBot(dir, { label: 'First', secret: { token: token1 }, enabled: false })
  const second = tBots.addBot(dir, { label: 'Second', secret: { token: token2 }, enabled: false })
  bindingsMod.bind(channelsRoot, { botId: 'host-old', channel: 'telegram', accountId: first.id })
  bindingsMod.bind(channelsRoot, { botId: 'host-new', channel: 'telegram', accountId: second.id })
  const events = []
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }), onStateChanged: (ev) => events.push(ev) },
    log: () => {},
    warn: () => {},
  })
  const runtime = tIndex.createRuntime(deps)
  try {
    await runtime.service('botsUpdate', { botId: second.id, token: token1 })
    let bots = tBots.listBots(dir)
    assert.deepEqual(bots.map((b) => b.id), [second.id], 'duplicate Telegram token record must be removed')
    assert.equal(bots[0].secret.token, token1)
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-old'), null, 'previous host bot must be unbound')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-new')?.accountId, second.id)
    let fileEvents = readJson(join(channelsRoot, 'events.json'))?.events || []
    assert.ok(
      fileEvents.some((e) => e.channel === 'telegram' && e.reason === 'bot-taken' && e.from === 'host-old' && e.to === 'host-new'),
      `telegram bot-taken event missing: ${JSON.stringify(fileEvents)}`,
    )

    await runtime.service('botsAdd', { label: 'Third', secret: { token: token1 }, enabled: false })
    bots = tBots.listBots(dir)
    assert.equal(bots.length, 1, 'botsAdd duplicate takeover must leave one record')
    assert.equal(bots[0].label, 'Third')
    assert.equal(bots[0].secret.token, token1)
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-new'), null, 'botsAdd takeover must release host-new')
    fileEvents = readJson(join(channelsRoot, 'events.json'))?.events || []
    assert.ok(
      fileEvents.some((e) => e.channel === 'telegram' && e.reason === 'bot-taken' && e.from === 'host-new'),
      `telegram botsAdd bot-taken event missing: ${JSON.stringify(fileEvents)}`,
    )
  } finally {
    await runtime.stop()
  }
})

await check('G5b Telegram start self-heals duplicate token records: keeps newest, removes older, unbinds host, readable bot-taken', async () => {
  const tIndex = await import(pathToFileURL(join(HERE, 'telegram', 'index.js')).href)
  const tBots = await import(pathToFileURL(join(HERE, 'telegram', 'bots.js')).href)
  const root = mkroot('fatiao-tg-start-dedupe-')
  const channelsRoot = join(root, 'bots', 'channels')
  const dir = join(channelsRoot, 'telegram')
  writeJson(join(channelsRoot, 'config.json'), { enabled: false })
  writeJson(join(dir, 'config.json'), { enabled: false, baseUrl: 'https://api.telegram.org' })
  const token = '123456789:AAFakeTokenForSelfcheck1234567890'
  writeJson(join(dir, 'bots.json'), {
    version: 1,
    nextNum: 3,
    bots: [
      { id: 'b1', label: '旧账号', enabled: false, secret: { token }, createdAt: 100 },
      { id: 'b2', label: '新账号', enabled: false, secret: { token }, createdAt: 200 },
    ],
  })
  bindingsMod.bind(channelsRoot, { botId: 'host-old', channel: 'telegram', accountId: 'b1' })
  bindingsMod.bind(channelsRoot, { botId: 'host-new', channel: 'telegram', accountId: 'b2' })
  const events = []
  const deps = registry.createChannelDeps({
    dataRoot: root,
    channelsRoot,
    botStore: { listBots: () => [], getBot: () => null },
    hooks: { runAgent: async () => ({ ok: true }), onStateChanged: (ev) => events.push(ev) },
    log: () => {},
    warn: () => {},
  })
  const runtime = tIndex.createRuntime(deps)
  try {
    await runtime.start()
    const bots = tBots.listBots(dir)
    assert.deepEqual(bots.map((b) => b.id), ['b2'], 'start must keep the newer Telegram bot and remove the older duplicate')
    assert.equal(bots[0].label, '新账号')
    assert.equal(bindingsMod.bindingForAccount(channelsRoot, 'telegram', 'b1'), null, 'older host bot account binding must be released')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-old'), null, 'older host bot must be unbound')
    assert.equal(bindingsMod.bindingForBot(channelsRoot, 'host-new')?.accountId, 'b2', 'newer host bot keeps its binding')
    const fileEvents = readJson(join(channelsRoot, 'events.json'))?.events || []
    const taken = fileEvents.find(
      (e) => e.channel === 'telegram' && e.reason === 'bot-taken' && e.from === 'host-old' && e.to === 'host-new',
    )
    assert.ok(taken, `readable telegram bot-taken event missing: ${JSON.stringify(fileEvents)}`)
    assert.ok(taken.detail.includes('新账号'), `bot-taken detail must name the new bot: ${taken.detail}`)
    assert.ok(taken.detail.includes('旧账号'), `bot-taken detail must name the replaced bot: ${taken.detail}`)
  } finally {
    await runtime.stop()
  }
})

await check('G6 isDeniedSendPath blocks agent/bots channels/credentials while allowing sessions in all 3 channels', async () => {
  const root = mkroot('fatiao-send-jail-')
  const agentFile = join(root, 'agent', 'secret.json')
  const channelsFile = join(root, 'bots', 'channels', 'telegram', 'bots.json')
  const credentialsFile = join(root, 'bots', 'credentials', 'credentials.enc')
  const sessionFile = join(root, 'sessions', 'sid-1', 'file.txt')
  const deliverable = join(root, 'artifact.txt')
  for (const file of [agentFile, channelsFile, credentialsFile, sessionFile, deliverable]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'fixture', 'utf8')
  }
  const linkPath = join(root, 'sessions', 'sid-1', 'link-to-credentials.txt')
  try {
    symlinkSync(credentialsFile, linkPath)
  } catch {
    /* symlink creation can fail on some filesystems; the direct checks still run */
  }
  const modules = {
    telegram: await import(pathToFileURL(join(HERE, 'telegram', 'outbound.js')).href),
    qq: await import(pathToFileURL(join(HERE, 'qq', 'outbound.js')).href),
    wechat: await import(pathToFileURL(join(HERE, 'wechat', 'outbound.js')).href),
  }
  for (const [channel, mod] of Object.entries(modules)) {
    assert.equal(mod.isDeniedSendPath(agentFile, root), true, `${channel}: agent dir must be denied`)
    assert.equal(mod.isDeniedSendPath(channelsFile, root), true, `${channel}: bots/channels must be denied`)
    assert.equal(mod.isDeniedSendPath(credentialsFile, root), true, `${channel}: bots/credentials must be denied`)
    assert.equal(mod.isDeniedSendPath(sessionFile, root), false, `${channel}: sessions/<sid> files must be sendable`)
    assert.equal(mod.isDeniedSendPath(deliverable, root), false, `${channel}: project deliverables must be sendable`)
    if (existsSync(linkPath)) {
      assert.equal(mod.isDeniedSendPath(linkPath, root), true, `${channel}: symlink into credentials must be denied`)
    }
  }
})

await check('G7 Telegram sendMediaFile routes native media and falls back to sendDocument on HTTP 400', async () => {
  const tOutbound = await import(pathToFileURL(join(HERE, 'telegram', 'outbound.js')).href)
  const tHttp = await import(pathToFileURL(join(HERE, 'telegram', 'http.js')).href)
  const root = mkroot('fatiao-tg-media-')
  const files = {}
  for (const name of ['photo.png', 'video.mp4', 'song.mp3', 'voice.ogg', 'doc.pdf', 'note.txt', 'silk.silk']) {
    const file = join(root, name)
    writeFileSync(file, Buffer.from(`fixture:${name}`, 'utf8'))
    files[name] = file
  }
  const calls = []
  let failVideo400 = false
  tHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? '')
    calls.push({ url, body })
    if (failVideo400 && url.endsWith('/sendVideo')) {
      return fakeJsonResponse({ ok: false, error_code: 400, description: 'Bad Request: unsupported video' }, 400)
    }
    return fakeJsonResponse({ ok: true, result: { message_id: calls.length } })
  })
  const send = (filePath) =>
    tOutbound.sendMediaFile({
      baseUrl: 'https://api.telegram.org',
      token: '123456789:AAFakeTokenForSelfcheck1234567890',
      chatId: '42',
      filePath,
      maxFileMB: 50,
      sleep: async () => {},
    })
  try {
    const expectations = [
      ['photo.png', 'sendPhoto', 'photo', 'photo'],
      ['video.mp4', 'sendVideo', 'video', 'video'],
      ['song.mp3', 'sendAudio', 'audio', 'audio'],
      ['voice.ogg', 'sendVoice', 'voice', 'voice'],
      ['doc.pdf', 'sendDocument', 'document', 'document'],
      ['note.txt', 'sendDocument', 'document', 'document'],
      ['silk.silk', 'sendDocument', 'document', 'document'],
    ]
    for (const [name, method, field, kind] of expectations) {
      calls.length = 0
      const result = await send(files[name])
      assert.equal(result.kind, kind, `${name}: unexpected kind ${result.kind}`)
      assert.equal(calls.length, 1, `${name}: expected one upload`)
      assert.ok(calls[0].url.endsWith(`/${method}`), `${name}: expected ${method}, got ${calls[0].url}`)
      assert.ok(calls[0].body.includes(`name="${field}"`), `${name}: multipart field must be ${field}`)
    }

    failVideo400 = true
    calls.length = 0
    const fallback = await send(files['video.mp4'])
    assert.equal(fallback.kind, 'document', 'HTTP 400 on sendVideo must fall back to document')
    assert.equal(calls.length, 2, 'fallback must retry exactly once')
    assert.ok(calls[0].url.endsWith('/sendVideo'), 'first attempt must be the native method')
    assert.ok(calls[1].url.endsWith('/sendDocument'), 'second attempt must be sendDocument')
    assert.ok(calls[1].body.includes('name="document"'), 'fallback multipart field must be document')
  } finally {
    tHttp.setTransportForTest(undefined)
  }
})

await check('H1 Telegram outbound supports reply_markup, callback answers and graceful edits', async () => {
  const tOut = await import(pathToFileURL(join(HERE, 'telegram', 'outbound.js')).href)
  const tHttp = await import(pathToFileURL(join(HERE, 'telegram', 'http.js')).href)
  const calls = []
  let notModified = false
  tHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? '')
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    calls.push({ url, method: url.split('/').pop(), body: parsed })
    if (url.endsWith('/sendMessage')) return fakeJsonResponse({ ok: true, result: { message_id: 321 } })
    if (url.endsWith('/answerCallbackQuery')) return fakeJsonResponse({ ok: true, result: true })
    if ((url.endsWith('/editMessageReplyMarkup') || url.endsWith('/editMessageText')) && notModified) {
      return fakeJsonResponse({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }, 400)
    }
    if (url.endsWith('/editMessageReplyMarkup') || url.endsWith('/editMessageText')) {
      return fakeJsonResponse({ ok: true, result: { message_id: 321 } })
    }
    return fakeJsonResponse({ ok: true, result: true })
  })
  try {
    const sent = await tOut.sendText({
      baseUrl: 'https://api.telegram.org',
      token: '123:abc',
      chatId: '42',
      text: 'hello',
      replyMarkup: { inline_keyboard: [[{ text: 'A', callback_data: 'ap:o:x' }]] },
      sleep: async () => {},
    })
    assert.equal(sent.sent, 1)
    assert.equal(sent.lastMessageId, 321)
    assert.equal(sent.chunks[0], 'hello')
    const sendMsgCall = calls.find((c) => c.method === 'sendMessage')
    assert.equal(sendMsgCall.body.reply_markup.inline_keyboard[0][0].text, 'A')
    await tOut.answerCallbackQuery({
      baseUrl: 'https://api.telegram.org',
      token: '123:abc',
      callbackQueryId: 'cb1',
      text: 'done',
      sleep: async () => {},
    })
    const cbCall = calls.find((c) => c.method === 'answerCallbackQuery')
    assert.equal(cbCall.body.callback_query_id, 'cb1')
    assert.equal(cbCall.body.text, 'done')
    notModified = true
    const r1 = await tOut.editMessageReplyMarkup({
      baseUrl: 'https://api.telegram.org',
      token: '123:abc',
      chatId: '42',
      messageId: 321,
      replyMarkup: { inline_keyboard: [] },
      sleep: async () => {},
    })
    assert.equal(r1, null)
    const r2 = await tOut.editMessageText({
      baseUrl: 'https://api.telegram.org',
      token: '123:abc',
      chatId: '42',
      messageId: 321,
      text: 'updated',
      replyMarkup: { inline_keyboard: [] },
      sleep: async () => {},
    })
    assert.equal(r2, null)
    notModified = false
    await tOut.editMessageText({
      baseUrl: 'https://api.telegram.org',
      token: '123:abc',
      chatId: '42',
      messageId: 321,
      text: 'updated',
      replyMarkup: { inline_keyboard: [] },
      sleep: async () => {},
    })
    const editCall = [...calls].reverse().find((c) => c.method === 'editMessageText' && c.body && c.body.link_preview_options)
    assert.deepEqual(editCall.body.link_preview_options, { is_disabled: true })
    assert.equal(editCall.body.reply_markup.inline_keyboard.length, 0)
  } finally {
    tHttp.setTransportForTest(undefined)
  }
})

await check('H2 Telegram approval hooks render inline keyboard and clear stale buttons', async () => {
  const tHooks = await import(pathToFileURL(join(HERE, 'telegram', 'hooks.js')).href)
  const sent = []
  const metas = []
  const edits = []
  const bot = { id: 'b1', enabled: true, secret: { token: 'tok' }, dmPolicy: 'open' }
  const session = { sessionId: 's1', botId: 'b1', chatId: '42', messageThreadId: 0, peerKey: 'chat:42' }
  const hooks = tHooks.createHooks({
    dataRoot: '/tmp/x',
    dataDir: '/tmp/y',
    readPackConfig: () => ({ enabled: true }),
    readChannelConfig: () => ({ enabled: true, baseUrl: 'https://api.telegram.org' }),
    log: () => {},
    bots: { getBot: () => bot },
    outbound: {
      sendText: async (arg) => {
        sent.push(arg)
        return { chunks: [arg.text], sent: 1, lastMessageId: 900 }
      },
      sendMediaFile: async () => {},
      isDeniedSendPath: () => false,
    },
    editMessageReplyMarkup: async (arg) => {
      edits.push(arg)
      return null
    },
    editMessageText: async () => null,
    setApprovalMessageMeta: (id, meta) => metas.push({ id, meta }),
  })
  const buttons = [
    { choice: 'once', label: 'Allow once', visitedLabel: 'Allow once', callbackData: 'ap:o:req', replyCommand: '1', style: 'primary', unsupportTips: 'x' },
    { choice: 'session', label: 'Session', visitedLabel: 'Session', callbackData: 'ap:s:req', replyCommand: '2', style: 'secondary', unsupportTips: 'x' },
    { choice: 'always', label: 'Always', visitedLabel: 'Always', callbackData: 'ap:a:req', replyCommand: '3', style: 'secondary', unsupportTips: 'x' },
    { choice: 'deny', label: 'Deny', visitedLabel: 'Deny', callbackData: 'ap:d:req', replyCommand: '0', style: 'danger', unsupportTips: 'x' },
  ]
  await hooks.approvalPrompt({ session, event: { request: { requestId: 'req1' }, text: 'plain', interactiveText: 'interactive', buttons } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, 'interactive')
  const rows = sent[0].replyMarkup.inline_keyboard
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0].map((x) => x.callback_data), ['ap:o:req', 'ap:d:req'])
  assert.deepEqual(rows[1].map((x) => x.callback_data), ['ap:s:req', 'ap:a:req'])
  assert.equal(metas.length, 1)
  assert.equal(metas[0].id, 'req1')
  assert.equal(metas[0].meta.messageId, 900)
  assert.equal(metas[0].meta.chatId, '42')
  await hooks.approvalResolved({ session, event: { resolved: {}, text: '', answeredFromChannel: true, meta: metas[0].meta } })
  assert.equal(edits.length, 1)
  assert.equal(edits[0].messageId, 900)
  assert.deepEqual(edits[0].replyMarkup, { inline_keyboard: [] })
  assert.equal(sent.length, 1)
  await hooks.approvalResolved({ session, event: { resolved: {}, text: 'Approved on desktop.', answeredFromChannel: false, meta: metas[0].meta } })
  assert.equal(edits.length, 2)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].text, 'Approved on desktop.')
})

await check('H3 Telegram callback_query resolves approval, answers and edits the message with fallback', async () => {
  const tInbound = await import(pathToFileURL(join(HERE, 'telegram', 'inbound.js')).href)
  const calls = { answer: [], editText: [], editMarkup: [], send: [], chain: 0, actions: [] }
  let failEdit = false
  let actionResult = { handled: true, resolved: true, requestId: 'req', replyText: 'Approved' }
  const pipeline = tInbound.createInboundPipeline({
    channel: 'telegram',
    readConfig: () => ({ enabled: true, baseUrl: 'https://api.telegram.org' }),
    dataDir: '/tmp/telegram-inbound',
    resolveAgentForBot: () => ({ id: 'bot-a' }),
    roomKeyFor: (agentId, ch, botId, peerKey) => `${agentId}|${ch}|${botId}|${peerKey}`,
    sessionIdFor: (roomKey) => `sid:${roomKey}`,
    rememberSessionId: () => {},
    rememberSession: () => {},
    sessionContext: () => null,
    ensureSession: async () => ({}),
    runAgent: async () => ({ ok: true }),
    patchBotRuntime: () => {},
    startTyping: () => () => {},
    runSerialized: async (_s, fn) => fn(),
    chainPerPeer: async () => {
      calls.chain++
    },
    sendText: async (arg) => {
      calls.send.push(arg)
    },
    handleCommand: async () => false,
    allowedUser: () => true,
    handleApprovalAction: (args) => {
      calls.actions.push(args)
      return actionResult
    },
    answerCallbackQuery: async (arg) => {
      calls.answer.push(arg)
    },
    editMessageText: async (arg) => {
      if (failEdit) throw new Error('cannot edit')
      calls.editText.push(arg)
    },
    editMessageReplyMarkup: async (arg) => {
      calls.editMarkup.push(arg)
    },
    warn: () => {},
  })
  const runner = {}
  const bot = { id: 'b1', dmPolicy: 'open', secret: { token: 'tok' }, groupPolicy: 'off', chunkChars: 500, chunkDelayMs: 0 }
  const update = {
    update_id: 7,
    callback_query: {
      id: 'cb1',
      from: { id: 99, username: 'u' },
      data: 'ap:o:req',
      message: { message_id: 55, text: 'approval prompt', chat: { id: 42, type: 'private' } },
    },
  }
  await pipeline.dispatchUpdate(runner, bot, update)
  assert.equal(calls.answer.length, 1)
  assert.equal(calls.answer[0].callbackQueryId, 'cb1')
  assert.equal(calls.answer[0].text, 'Approved')
  assert.equal(calls.actions[0].callbackData, 'ap:o:req')
  assert.equal(calls.actions[0].channel, 'telegram')
  assert.equal(calls.actions[0].botId, 'b1')
  assert.equal(calls.actions[0].peerKey, 'chat:42')
  assert.equal(calls.actions[0].sessionId, 'sid:bot-a|telegram|b1|chat:42')
  assert.equal(calls.editText.length, 1)
  assert.equal(calls.editText[0].text, 'approval prompt\n\nApproved')
  assert.deepEqual(calls.editText[0].replyMarkup, { inline_keyboard: [] })
  assert.equal(calls.chain, 0)

  calls.answer.length = 0
  calls.editText.length = 0
  calls.editMarkup.length = 0
  calls.send.length = 0
  failEdit = true
  await pipeline.dispatchUpdate(runner, bot, { ...update, update_id: 8 })
  assert.equal(calls.answer.length, 1)
  assert.equal(calls.editMarkup.length, 1)
  assert.equal(calls.send.length, 1)
  assert.equal(calls.send[0].text, 'Approved')
  assert.equal(calls.chain, 0)

  calls.answer.length = 0
  calls.editText.length = 0
  calls.editMarkup.length = 0
  calls.send.length = 0
  failEdit = false
  actionResult = { handled: true, resolved: false, replyText: '' }
  await pipeline.dispatchUpdate(runner, bot, { ...update, update_id: 9 })
  assert.equal(calls.answer.length, 1)
  assert.equal(calls.answer[0].text, '')
  assert.equal(calls.editMarkup.length, 1)
  assert.deepEqual(calls.editMarkup[0].replyMarkup, { inline_keyboard: [] })
  assert.equal(calls.chain, 0)
})

await check('H4 QQ approval hooks build markdown command keyboard and fall back to plain text', async () => {
  const qqHooks = await import(pathToFileURL(join(HERE, 'qq', 'hooks.js')).href)
  const markdowns = []
  const texts = []
  let failMarkdown = false
  const bot = { id: 'acc1', enabled: true, appId: 'app', appSecret: 'sec', maxFileMB: 10 }
  const sessionRecord = { sessionId: 'qq-approval-s', botId: 'acc1', peerId: 'peer-1', scope: 'c2c', lastMsgId: 'm1', lastInboundAt: Date.now() }
  const hooks = qqHooks.createHooks({
    channel: 'qq',
    dataDir: '/tmp/qq-hooks',
    dataRoot: '/tmp/qq-hooks',
    readPackConfig: () => ({ enabled: true }),
    readChannelConfig: () => ({ enabled: true, baseUrl: 'https://example.invalid' }),
    drain: async () => {},
    log: () => {},
    bots: {
      botsFileMtime: () => 1,
      readBots: () => [bot],
      findBot: (bots, id) => bots.find((b) => b.id === id) || null,
    },
    sessionmap: { readSession: () => sessionRecord },
    outbox: { enqueue: () => 1 },
    outbound: {
      sendText: async (arg) => {
        texts.push(arg)
        return {}
      },
      sendMarkdownWithKeyboard: async (arg) => {
        if (failMarkdown) throw new Error('markdown rejected')
        markdowns.push(arg)
        return {}
      },
      sendMediaFile: async () => {},
      isDeniedSendPath: () => false,
      passiveUsable: () => true,
    },
  })
  const session = { sessionId: 'qq-approval-s' }
  const buttons = [
    { choice: 'once', label: 'Allow once', visitedLabel: 'Allow once', callbackData: 'ap:o:req', replyCommand: '1', style: 'primary', unsupportTips: 'x' },
    { choice: 'session', label: 'Session', visitedLabel: 'Session', callbackData: 'ap:s:req', replyCommand: '2', style: 'secondary', unsupportTips: 'x' },
    { choice: 'always', label: 'Always', visitedLabel: 'Always', callbackData: 'ap:a:req', replyCommand: '3', style: 'secondary', unsupportTips: 'x' },
    { choice: 'deny', label: 'Deny', visitedLabel: 'Deny', callbackData: 'ap:d:req', replyCommand: '0', style: 'danger', unsupportTips: 'x' },
  ]
  await hooks.approvalPrompt({ session, event: { text: 'plain', markdownText: '**md**', buttons } })
  assert.equal(markdowns.length, 1)
  assert.equal(markdowns[0].markdown, '**md**')
  const rows = markdowns[0].keyboard.content.rows
  assert.equal(rows.length, 2)
  assert.ok(Array.isArray(rows[0].buttons))
  assert.ok(Array.isArray(rows[1].buttons))
  assert.equal(rows[0].buttons[0].render_data.style, 1)
  assert.equal(rows[0].buttons[1].render_data.style, 0)
  assert.equal(rows[0].buttons[0].action.type, 2)
  assert.equal(rows[0].buttons[0].action.data, '1')
  assert.equal(rows[0].buttons[0].action.enter, true)
  assert.equal(rows[0].buttons[0].render_data.label, 'Allow once')
  assert.equal(rows[0].buttons[0].render_data.visited_label, 'Allow once')
  failMarkdown = true
  await hooks.approvalPrompt({ session, event: { text: 'plain fallback', markdownText: '**md**', buttons } })
  assert.equal(texts.length, 1)
  assert.equal(texts[0].text, 'plain fallback')
  await hooks.approvalResolved({ session, event: { text: '', answeredFromChannel: true } })
  assert.equal(texts.length, 1)
})

await check('H5 QQ sendMarkdownWithKeyboard sends msg_type 2 with markdown + keyboard and no top-level content', async () => {
  const qOut = await import(pathToFileURL(join(HERE, 'qq', 'outbound.js')).href)
  const qHttp = await import(pathToFileURL(join(HERE, 'qq', 'http.js')).href)
  const qOpenapi = await import(pathToFileURL(join(HERE, 'qq', 'openapi.js')).href)
  const calls = []
  qHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? '')
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    if (url.includes('/app/getAppAccessToken')) return fakeJsonResponse({ access_token: 'tok', expires_in: 7200 })
    calls.push({ url, body: parsed })
    return fakeJsonResponse({ id: 'msg1' })
  })
  try {
    qOpenapi.clearTokenCache()
    await qOut.sendMarkdownWithKeyboard({
      creds: { baseUrl: 'https://api.example.test', appId: 'app-md', appSecret: 'sec' },
      scope: 'c2c',
      peer: 'user1',
      markdown: '**hi**',
      keyboard: { content: { rows: [{ buttons: [{ id: 'ap_once' }] }] } },
      msgId: 'm-in',
      passive: true,
      sleep: async () => {},
      log: () => {},
    })
    assert.equal(calls.length, 1)
    const body = calls[0].body
    assert.equal(body.msg_type, 2)
    assert.equal(body.markdown.content, '**hi**')
    assert.equal(body.content, undefined)
    assert.ok(body.keyboard)
    assert.deepEqual(body.keyboard, { content: { rows: [{ buttons: [{ id: 'ap_once' }] }] } })
    assert.equal(body.msg_id, 'm-in')
    assert.ok(body.msg_seq > 0)
  } finally {
    qOpenapi.clearTokenCache()
    qHttp.setTransportForTest(undefined)
  }
})

await check('H6 WeChat inbound media sniffs image extensions and preserves non-image names', async () => {
  const inbound = await import(pathToFileURL(join(HERE, 'wechat', 'inbound.js')).href)
  const protocol = await import(pathToFileURL(join(HERE, 'wechat', 'protocol.js')).href)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1a, 0x00, 0x00, 0x00]), Buffer.from('WEBPVP8 ')])
  const bmp = Buffer.from([0x42, 0x4d, 0x00, 0x00])
  const unknown = Buffer.from('not an image payload')

  assert.equal(inbound.sniffImageExt(png), '.png')
  assert.equal(inbound.sniffImageExt(new Uint8Array(png)), '.png')
  assert.equal(inbound.sniffImageExt(jpeg), '.jpg')
  assert.equal(inbound.sniffImageExt(gif), '.gif')
  assert.equal(inbound.sniffImageExt(webp), '.webp')
  assert.equal(inbound.sniffImageExt(bmp), '.bmp')
  assert.equal(inbound.sniffImageExt(unknown), '')

  const mediaRoot = mkroot('fatiao-wechat-media-')
  const land = async (dirName, item, bytes) => {
    const descs = inbound.inboundMedia([item])
    assert.equal(descs.length, 1, 'fixture: expected one media descriptor')
    const sessionDir = join(mediaRoot, dirName)
    const result = await inbound.landMedia({
      sessionDir,
      media: descs,
      download: async () => bytes,
    })
    assert.deepEqual(result.failed, [], 'media landing must not fail')
    return { result, sessionDir, desc: descs[0] }
  }
  const imageItem = (extra = {}) => ({
    type: protocol.ITEM_IMAGE,
    image_item: { media: { encrypt_query_param: 'img' }, ...extra },
  })

  const pngLanding = await land('png', imageItem(), png)
  assert.equal(pngLanding.desc.name, 'image-1.jpg', 'fixture: inbound default extension')
  assert.equal(pngLanding.result.attachments[0].name, 'image-1.png')
  assert.equal(pngLanding.result.attachments[0].relPath, 'uploads/image-1.png')
  assert.ok(existsSync(join(pngLanding.sessionDir, 'uploads', 'image-1.png')))

  const secondPng = await inbound.landMedia({
    sessionDir: pngLanding.sessionDir,
    media: [pngLanding.desc],
    download: async () => png,
  })
  assert.equal(secondPng.attachments[0].name, 'image-1-2.png', 'second PNG must collide cleanly')

  const webpLanding = await land('webp', imageItem(), webp)
  assert.equal(webpLanding.result.attachments[0].name, 'image-1.webp')
  const gifLanding = await land('gif', imageItem(), gif)
  assert.equal(gifLanding.result.attachments[0].name, 'image-1.gif')
  const jpegLanding = await land('jpeg', imageItem(), jpeg)
  assert.equal(jpegLanding.result.attachments[0].name, 'image-1.jpg')

  const unknownLanding = await land('unknown', imageItem(), unknown)
  assert.equal(unknownLanding.result.attachments[0].name, 'image-1.jpg', 'unknown bytes keep .jpg fallback')

  const explicitJpeg = await land('explicit-jpeg', imageItem({ file_name: 'photo.jpeg' }), jpeg)
  assert.equal(explicitJpeg.desc.name, 'photo.jpeg', 'fixture: explicit .jpeg filename')
  assert.equal(explicitJpeg.result.attachments[0].name, 'photo.jpeg', 'matching .jpeg must be preserved')

  const explicitJpegPng = await land('explicit-mismatch', imageItem({ file_name: 'photo.jpeg' }), png)
  assert.equal(explicitJpegPng.result.attachments[0].name, 'photo.png', 'mismatched image extension replaced')

  const fileLanding = await land(
    'file',
    { type: protocol.ITEM_FILE, file_item: { file_name: 'original.jpg', media: { encrypt_query_param: 'file' } } },
    png,
  )
  assert.equal(fileLanding.desc.kind, 'file')
  assert.equal(fileLanding.result.attachments[0].name, 'original.jpg', 'non-image kind must keep its filename')
})

await check('I1 channelCopy localizes cancellation/failure/shared/help/commands across all nine locales', async () => {
  const copy = await import(pathToFileURL(join(HERE, 'channelCopy.js')).href)
  assert.deepEqual(copy.SUPPORTED_CHANNEL_LOCALES, ['zh', 'zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es'])
  assert.equal(copy.normalizeChannelLocale('zh-Hant'), 'zh-hant')
  assert.equal(copy.normalizeChannelLocale('zh_TW'), 'zh-hant')
  assert.equal(copy.normalizeChannelLocale('zh-HK'), 'zh-hant')
  assert.equal(copy.normalizeChannelLocale('zh-CN'), 'zh')
  assert.equal(copy.normalizeChannelLocale('zh-Hans'), 'zh')
  assert.equal(copy.normalizeChannelLocale('en-US'), 'en')
  assert.equal(copy.normalizeChannelLocale('ja-JP'), 'ja')
  assert.equal(copy.normalizeChannelLocale('ko_KR'), 'ko')
  assert.equal(copy.normalizeChannelLocale('ru-RU'), 'ru')
  assert.equal(copy.normalizeChannelLocale('vi-VN'), 'vi')
  assert.equal(copy.normalizeChannelLocale('ar-SA'), 'ar')
  assert.equal(copy.normalizeChannelLocale('es-MX'), 'es')
  assert.equal(copy.normalizeChannelLocale(''), 'zh')
  assert.equal(copy.normalizeChannelLocale('xx-YY'), 'zh')

  const expectedCancelled = {
    zh: '任务已取消。',
    'zh-hant': '任務已取消。',
    en: 'Task cancelled.',
    ja: 'タスクをキャンセルしました。',
    ko: '작업이 취소되었습니다.',
    ru: 'Задача отменена.',
    vi: 'Đã hủy tác vụ.',
    ar: 'تم إلغاء المهمة.',
    es: 'Tarea cancelada.',
  }
  const nonCjk = new Set(['en', 'ko', 'ru', 'vi', 'ar', 'es'])
  const cjk = /[\u4e00-\u9fff]/

  for (const loc of copy.SUPPORTED_CHANNEL_LOCALES) {
    for (const reason of ['cancelled', 'Request was aborted.', 'operation aborted', 'E_CANCELLED', 'canceled', 'Aborted。']) {
      assert.equal(copy.isCancelledReason(reason), true, `${loc}: ${reason} must be recognized as cancelled`)
      assert.equal(
        copy.formatChannelFailureNotice(reason, loc),
        expectedCancelled[loc],
        `${loc}: ${reason} must return clean cancellation copy`,
      )
    }
    assert.equal(copy.isCancelledReason('upstream 502'), false)

    const failure = copy.formatChannelFailureNotice('upstream 502', loc)
    assert.ok(failure.includes('upstream 502'), `${loc}: failure notice must include the reason`)
    assert.ok(!failure.includes('{reason}'), `${loc}: failure notice must interpolate the reason`)
    assert.notEqual(failure, expectedCancelled[loc], `${loc}: failure notice must differ from cancellation copy`)

    const plain = copy.formatChannelFailureNotice('', loc)
    assert.ok(plain.trim().length > 0, `${loc}: empty-reason failure notice must be non-empty`)
    assert.ok(!/[（(]\s*[)）]/.test(plain), `${loc}: empty reason must not leave empty parentheses`)
    assert.ok(!plain.includes('{reason}'), `${loc}: empty reason must not leave a placeholder`)

    const texts = {
      shared: copy.formatSharedMainSessionNotice(loc),
      help: copy.formatHelpText(loc),
      newSession: copy.formatNewSessionReply(loc),
      unboundNew: copy.formatUnboundNewSessionReply(loc),
      stopTrue: copy.formatStopReply(true, loc),
      stopFalse: copy.formatStopReply(false, loc),
      unboundStop: copy.formatUnboundStopReply(loc),
      qqStatus: copy.formatStatusReply(
        {
          botDisplay: 'Bot A',
          agentName: 'Agent A',
          state: 'online',
          statusField: 'connection',
          progressLevel: 'chat',
          queueCount: 2,
          noMessages: true,
          lastError: 'boom',
        },
        loc,
      ),
      tgStatus: copy.formatStatusReply(
        {
          botDisplay: 'TG (@bot)',
          agentName: '',
          state: 'connected',
          statusField: 'status',
          progressLevel: 'verbose',
          userId: 99,
          username: 'u',
        },
        loc,
      ),
      wxStatus: copy.formatStatusReply(
        {
          channel: 'wechat',
          state: 'disabled',
          statusField: 'status',
          progressLevel: 'off',
          channelDisabled: true,
          accountId: 'acc-1',
        },
        loc,
      ),
      progressChat: copy.formatProgressLabel('chat', loc),
      progressVerbose: copy.formatProgressLabel('verbose', loc),
      progressOff: copy.formatProgressLabel('off', loc),
      stateOnline: copy.formatStateLabel('online', loc),
      stateWechat: copy.formatStateLabel('waiting-qr', loc),
      unknownState: copy.formatStateLabel('', loc),
    }
    for (const [key, value] of Object.entries(texts)) {
      assert.ok(typeof value === 'string' && value.trim().length > 0, `${loc}/${key} must be non-empty`)
      if (nonCjk.has(loc)) {
        assert.equal(cjk.test(value), false, `${loc}/${key} must not contain CJK: ${value}`)
      }
    }
    assert.equal(texts.help.split('\n').length, 5, `${loc}: /help must be five lines`)
    for (const token of ['/new', '/status', '/stop', '/help']) {
      assert.ok(texts.help.includes(token), `${loc}: /help must mention ${token}`)
    }
    assert.ok(texts.qqStatus.includes('Bot A'), `${loc}: QQ status must include the bot display`)
    assert.ok(texts.tgStatus.includes('99'), `${loc}: Telegram status must include the user id`)
    assert.ok(texts.tgStatus.includes('@u'), `${loc}: Telegram status must include the username`)
    assert.ok(texts.wxStatus.includes('acc-1'), `${loc}: WeChat status must include the account id`)

    if (loc === 'zh') {
      assert.equal(
        texts.help,
        ['可用命令：', '/new — 开启新会话', '/status — 查看渠道状态', '/stop — 停止当前任务', '/help — 本说明'].join('\n'),
      )
      assert.ok(texts.unboundNew.includes('发条'), 'zh unbound /new must use 发条')
    } else if (loc === 'zh-hant') {
      assert.ok(texts.unboundNew.includes('發條'), 'zh-hant unbound /new must use 發條')
    } else {
      assert.ok(texts.unboundNew.includes('Fatiao'), `${loc}: unbound /new must use Fatiao`)
    }
    if (loc === 'ja') {
      assert.ok(texts.unboundNew.includes('Fatiao'), 'ja unbound /new must use Fatiao')
      assert.ok(!texts.unboundNew.includes('発条'), 'ja must never use 発条')
    }
  }
})

await check('I2 live ui-locale file switch updates replyFailure and commands.handleCommand in qq/telegram/wechat', async () => {
  const copy = await import(pathToFileURL(join(HERE, 'channelCopy.js')).href)
  const qqInbound = await import(pathToFileURL(join(HERE, 'qq', 'inbound.js')).href)
  const tgInbound = await import(pathToFileURL(join(HERE, 'telegram', 'inbound.js')).href)
  const wxInbound = await import(pathToFileURL(join(HERE, 'wechat', 'inbound.js')).href)
  const qqCommands = await import(pathToFileURL(join(HERE, 'qq', 'commands.js')).href)
  const tgCommands = await import(pathToFileURL(join(HERE, 'telegram', 'commands.js')).href)
  const wxCommands = await import(pathToFileURL(join(HERE, 'wechat', 'commands.js')).href)
  const qqHttp = await import(pathToFileURL(join(HERE, 'qq', 'http.js')).href)
  const qqOpenapi = await import(pathToFileURL(join(HERE, 'qq', 'openapi.js')).href)

  const root = mkroot('fatiao-chan-locale-')
  const localeFile = join(root, 'ui-locale')
  const oldDataRoot = process.env.FATIAO_DATA_ROOT
  const oldUiLocale = process.env.FATIAO_UI_LOCALE
  process.env.FATIAO_DATA_ROOT = root
  delete process.env.FATIAO_UI_LOCALE

  const qqSent = []
  const tgSent = []
  const wxSent = []

  qqHttp.setTransportForTest(async (req) => {
    const url = String(req.url || '')
    const raw =
      typeof req.body === 'string'
        ? req.body
        : Buffer.isBuffer(req.body)
          ? req.body.toString('utf8')
          : String(req.body ?? '')
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    if (url.includes('/app/getAppAccessToken')) return fakeJsonResponse({ access_token: 'tok-locale', expires_in: 7200 })
    if (typeof parsed?.content === 'string') qqSent.push(parsed.content)
    return fakeJsonResponse({ id: 'm-locale' })
  })
  qqOpenapi.clearTokenCache()

  const qqIn = qqInbound.createInboundPipeline({
    channel: 'qq',
    readConfig: () => ({ enabled: true, baseUrl: 'https://api.example.test' }),
    botCreds: () => ({ baseUrl: 'https://api.example.test', appId: 'app-locale', appSecret: 'sec-locale' }),
    sendText: async (arg) => {
      qqSent.push(arg.text)
    },
    warn: () => {},
  })
  const tgIn = tgInbound.createInboundPipeline({
    channel: 'telegram',
    readConfig: () => ({ enabled: true, baseUrl: 'https://api.telegram.org' }),
    sendText: async (arg) => {
      tgSent.push(arg.text)
    },
    warn: () => {},
  })
  const wxIn = wxInbound.createInboundPipeline({
    channel: 'wechat',
    botId: 'account',
    dataDir: root,
    readConfig: () => ({ enabled: true, baseUrl: 'https://ilink.example.test' }),
    readAccount: () => ({ userId: 'owner' }),
    sendText: async (arg) => {
      wxSent.push(arg.text)
    },
    warn: () => {},
  })

  const qqCmd = qqCommands.createCommands({
    channel: 'qq',
    dataDir: () => root,
    readConfig: () => ({ enabled: true, baseUrl: 'https://api.example.test' }),
    sessionIdFor: (roomKey) => `sid:${roomKey}`,
    rotateRoom: () => {},
    botState: () => ({}),
    connState: () => ({ status: 'online' }),
    progressLevelFor: () => 'off',
    cancelAgent: async () => ({ ok: true }),
    botCreds: () => ({ baseUrl: 'https://api.example.test', appId: 'app-locale', appSecret: 'sec-locale' }),
    readSession: () => null,
    warn: () => {},
  })
  const tgCmd = tgCommands.createCommands({
    channel: 'telegram',
    readConfig: () => ({ enabled: true, baseUrl: 'https://api.telegram.org' }),
    sessionIdFor: (roomKey) => `sid:${roomKey}`,
    rotateRoom: () => {},
    botState: () => 'connected',
    progressLevelFor: () => 'off',
    cancelAgent: async () => ({ ok: true }),
    sendText: async (arg) => {
      tgSent.push(arg.text)
    },
    sendChatAction: async () => {},
    warn: () => {},
  })
  const wxCmd = wxCommands.createCommands({
    channel: 'wechat',
    dataDir: root,
    sessionIdFor: (roomKey) => `sid:${roomKey}`,
    rotateRoom: () => {},
    stateLabel: () => 'connected',
    progressLevelFor: () => 'off',
    cancelAgent: async () => ({ ok: true }),
    sendText: async (arg) => {
      wxSent.push(arg.text)
    },
    sendTyping: async () => {},
    fetchTypingTicket: async () => '',
    warn: () => {},
  })

  try {
    for (const loc of ['en', 'ja', 'zh']) {
      writeFileSync(localeFile, loc, 'utf8')

      // ── replyFailure: cancellation and failure notices read the live locale ──
      const qqBot = { id: 'b1', label: 'Bot', enabled: true, chunkChars: 500, chunkDelayMs: 0 }
      const qqEv = { scope: 'c2c', peer: 'u:1' }
      qqSent.length = 0
      await qqIn.replyFailure(qqBot, qqEv, new Error('Request was aborted.'))
      assert.equal(qqSent.at(-1), copy.formatChannelFailureNotice('Request was aborted.', loc), `qq replyFailure cancelled ${loc}`)
      qqSent.length = 0
      await qqIn.replyFailure(qqBot, qqEv, new Error('upstream 502'))
      assert.equal(qqSent.at(-1), copy.formatChannelFailureNotice('upstream 502', loc), `qq replyFailure failed ${loc}`)

      const tgBot = { id: 'b1', secret: { token: 'tok' }, chunkChars: 500, chunkDelayMs: 0 }
      const tgRoom = { chatId: '42', messageThreadId: 0 }
      tgSent.length = 0
      await tgIn.replyFailure(tgBot, tgRoom, new Error('Request was aborted.'), 0)
      assert.equal(tgSent.at(-1), copy.formatChannelFailureNotice('Request was aborted.', loc), `telegram replyFailure cancelled ${loc}`)
      tgSent.length = 0
      await tgIn.replyFailure(tgBot, tgRoom, new Error('upstream 502'), 0)
      assert.equal(tgSent.at(-1), copy.formatChannelFailureNotice('upstream 502', loc), `telegram replyFailure failed ${loc}`)

      const wxCfg = { enabled: true, botToken: 'tok', baseUrl: 'https://ilink.example.test', chunkChars: 500, chunkDelayMs: 0 }
      wxSent.length = 0
      await wxIn.replyFailure(wxCfg, 'peer-1', new Error('Request was aborted.'))
      assert.equal(wxSent.at(-1), copy.formatChannelFailureNotice('Request was aborted.', loc), `wechat replyFailure cancelled ${loc}`)
      wxSent.length = 0
      await wxIn.replyFailure(wxCfg, 'peer-1', new Error('upstream 502'))
      assert.equal(wxSent.at(-1), copy.formatChannelFailureNotice('upstream 502', loc), `wechat replyFailure failed ${loc}`)

      // ── commands.handleCommand: /help /new /status /stop follow the live locale ──
      qqSent.length = 0
      await qqCmd.handleCommand(qqBot, { ...qqEv, text: '/help', msgId: '', receivedAt: Date.now() }, { name: 'Agent' }, 'room')
      assert.equal(qqSent.at(-1), copy.formatHelpText(loc), `qq /help ${loc}`)
      qqSent.length = 0
      await qqCmd.handleCommand(qqBot, { ...qqEv, text: '/new', msgId: '', receivedAt: Date.now() }, { name: 'Agent' }, 'room')
      assert.equal(qqSent.at(-1), copy.formatNewSessionReply(loc), `qq /new ${loc}`)
      qqSent.length = 0
      await qqCmd.handleCommand(qqBot, { ...qqEv, text: '/status', msgId: '', receivedAt: Date.now() }, { name: 'Agent' }, 'room')
      assert.equal(
        qqSent.at(-1),
        copy.formatStatusReply(
          {
            botDisplay: 'Bot',
            agentName: 'Agent',
            state: 'online',
            statusField: 'connection',
            progressLevel: 'off',
            queueCount: 0,
            noMessages: true,
            lastError: '',
          },
          loc,
        ),
        `qq /status ${loc}`,
      )
      qqSent.length = 0
      await qqCmd.handleCommand(qqBot, { ...qqEv, text: '/stop', msgId: '', receivedAt: Date.now() }, { name: 'Agent' }, 'room')
      assert.equal(qqSent.at(-1), copy.formatStopReply(true, loc), `qq /stop ${loc}`)

      tgSent.length = 0
      await tgCmd.handleCommand(
        { id: 'b1', label: 'Bot', botUsername: 'tgbot', secret: { token: 'tok' }, chunkChars: 500, chunkDelayMs: 0 },
        tgRoom,
        { command: '/help' },
        { message_id: 7, from: { id: 99, username: 'u' } },
        { name: 'Agent' },
        'room',
      )
      assert.equal(tgSent.at(-1), copy.formatHelpText(loc), `telegram /help ${loc}`)
      tgSent.length = 0
      await tgCmd.handleCommand(
        { id: 'b1', label: 'Bot', botUsername: 'tgbot', secret: { token: 'tok' }, chunkChars: 500, chunkDelayMs: 0 },
        tgRoom,
        { command: '/new' },
        { message_id: 7, from: { id: 99, username: 'u' } },
        { name: 'Agent' },
        'room',
      )
      assert.equal(tgSent.at(-1), copy.formatNewSessionReply(loc), `telegram /new ${loc}`)
      tgSent.length = 0
      await tgCmd.handleCommand(
        { id: 'b1', label: 'Bot', botUsername: 'tgbot', secret: { token: 'tok' }, chunkChars: 500, chunkDelayMs: 0 },
        tgRoom,
        { command: '/status' },
        { message_id: 7, from: { id: 99, username: 'u' } },
        { name: 'Agent' },
        'room',
      )
      assert.equal(
        tgSent.at(-1),
        copy.formatStatusReply(
          {
            botDisplay: 'Bot (@tgbot)',
            agentName: 'Agent',
            state: 'connected',
            statusField: 'status',
            progressLevel: 'off',
            userId: '99',
            username: 'u',
            lastError: '',
          },
          loc,
        ),
        `telegram /status ${loc}`,
      )
      tgSent.length = 0
      await tgCmd.handleCommand(
        { id: 'b1', label: 'Bot', botUsername: 'tgbot', secret: { token: 'tok' }, chunkChars: 500, chunkDelayMs: 0 },
        tgRoom,
        { command: '/stop' },
        { message_id: 7, from: { id: 99, username: 'u' } },
        { name: 'Agent' },
        'room',
      )
      assert.equal(tgSent.at(-1), copy.formatStopReply(true, loc), `telegram /stop ${loc}`)

      const wxCmdCfg = { enabled: true, botToken: 'tok', baseUrl: 'https://ilink.example.test', chunkChars: 500, chunkDelayMs: 0, accountId: 'acc-1' }
      wxSent.length = 0
      await wxCmd.handleCommand({ cfg: wxCmdCfg, peer: 'peer-1', text: '/help', agent: { name: 'Agent' }, roomKey: 'room' })
      assert.equal(wxSent.at(-1), copy.formatHelpText(loc), `wechat /help ${loc}`)
      wxSent.length = 0
      await wxCmd.handleCommand({ cfg: wxCmdCfg, peer: 'peer-1', text: '/new', agent: { name: 'Agent' }, roomKey: 'room' })
      assert.equal(wxSent.at(-1), copy.formatNewSessionReply(loc), `wechat /new ${loc}`)
      wxSent.length = 0
      await wxCmd.handleCommand({ cfg: wxCmdCfg, peer: 'peer-1', text: '/new', agent: { name: 'Agent' }, roomKey: null })
      assert.equal(wxSent.at(-1), copy.formatUnboundNewSessionReply(loc), `wechat unbound /new ${loc}`)
      wxSent.length = 0
      await wxCmd.handleCommand({ cfg: wxCmdCfg, peer: 'peer-1', text: '/status', agent: { name: 'Agent' }, roomKey: 'room' })
      assert.equal(
        wxSent.at(-1),
        copy.formatStatusReply(
          {
            channel: 'wechat',
            agentName: 'Agent',
            state: 'connected',
            statusField: 'status',
            channelDisabled: false,
            progressLevel: 'off',
            accountId: 'acc-1',
          },
          loc,
        ),
        `wechat /status ${loc}`,
      )
      wxSent.length = 0
      await wxCmd.handleCommand({ cfg: wxCmdCfg, peer: 'peer-1', text: '/stop', agent: { name: 'Agent' }, roomKey: 'room' })
      assert.equal(wxSent.at(-1), copy.formatStopReply(true, loc), `wechat /stop ${loc}`)
    }
  } finally {
    if (oldDataRoot === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = oldDataRoot
    if (oldUiLocale === undefined) delete process.env.FATIAO_UI_LOCALE
    else process.env.FATIAO_UI_LOCALE = oldUiLocale
    qqOpenapi.clearTokenCache()
    qqHttp.setTransportForTest(undefined)
  }
})

await manager.shutdownChannelManager()
cleanup()

console.log(`\nhostChannels: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
}
process.exit(fail === 0 ? 0 : 1)