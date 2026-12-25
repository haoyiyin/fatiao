#!/usr/bin/env node
// agentBridge.selfcheck — the host channel <-> agent loop bridge.
//
// Run: node --import tsx apps/desktop/src/main/bots/channels/agentBridge.selfcheck.mjs
//
// WHY THIS GATE EXISTS
//   The three IM channel adapters' outbound hooks (beforeAgentStart, messageEnd,
//   toolStart, toolEnd, toolResult, agentSettled), the channel prompt appendix
//   and the `channel.send_file` host tool must be wired through the host agent
//   loop without exposing credentials to the sandboxed worker. A regression here
//   silently drops replies / progress / files for every external chat.
//
// Covers:
//   1. non-channel sessions get an inert observer and an empty appendix;
//   2. a channel run invokes the adapter hooks in strict order, with the interim
//      tool-call messageEnd before toolStart/toolEnd/toolResult and the final
//      text-only messageEnd before agentSettled;
//   3. `retry_reset` clears buffered partial text so retries never double-send;
//   4. `onSettled()` is idempotent (calling it twice delivers once);
//   5. pending onboarding guidance is appended to the channel prompt appendix;
//   6. `channel.send_file` routes to the active channel runtime and refuses a
//      desktop session cleanly;
//   7. all three SHIPPED adapters' real hooks objects deliver their final reply
//      when driven through the observer with mocked outbound/outbox capture.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const manager = await import(pathToFileURL(join(HERE, 'manager.ts')).href)
const bridge = await import(pathToFileURL(join(HERE, 'agentBridge.ts')).href)
const { withAgentSessionId } = await import(
  pathToFileURL(join(HERE, '..', '..', 'agent', 'runContext.ts')).href
)
const { getTool, unregister } = await import(
  pathToFileURL(join(HERE, '..', '..', 'tools', 'registry.ts')).href
)
const approvalBridge = await import(pathToFileURL(join(HERE, 'approvalBridge.ts')).href)
const approvalUi = await import(
  pathToFileURL(join(HERE, '..', '..', 'agent', 'approvalUi.ts')).href
)

const realHookModules = {
  qq: await import(pathToFileURL(join(HERE, 'qq', 'hooks.js')).href),
  telegram: await import(pathToFileURL(join(HERE, 'telegram', 'hooks.js')).href),
  wechat: await import(pathToFileURL(join(HERE, 'wechat', 'hooks.js')).href),
}

let pass = 0
let fail = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    failures.push(name)
    console.error(`FAIL - ${name}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`)
  }
}

const roots = []
function mkroot(tag) {
  const dir = mkdtempSync(join(tmpdir(), tag))
  roots.push(dir)
  return dir
}
function writeGatewayOff(root) {
  const dir = join(root, 'bots', 'channels')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ enabled: false }), 'utf8')
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

function makeFakeStaticChannels(order, calls, approvalHooks = {}) {
  const runtime = {
    start: async () => {},
    stop: async () => {},
    status: () => ({ enabled: false, bots: [] }),
    service: () => ({}),
    hooks: {
      beforeAgentStart(ctx) {
        order.push('beforeAgentStart')
        calls.push({ hook: 'beforeAgentStart', ctx })
      },
      async messageEnd(ctx) {
        order.push('messageEnd')
        calls.push({ hook: 'messageEnd', ctx })
      },
      async toolStart(ctx) {
        order.push('toolStart')
        calls.push({ hook: 'toolStart', ctx })
      },
      async toolEnd(ctx) {
        order.push('toolEnd')
        calls.push({ hook: 'toolEnd', ctx })
      },
      async toolResult(ctx) {
        order.push('toolResult')
        calls.push({ hook: 'toolResult', ctx })
      },
      async agentSettled(ctx) {
        order.push('agentSettled')
        calls.push({ hook: 'agentSettled', ctx })
      },
      async approvalPrompt(ctx) {
        order.push('approvalPrompt')
        calls.push({ hook: 'approvalPrompt', ctx })
        if (typeof approvalHooks.onPrompt === 'function') await approvalHooks.onPrompt(ctx)
      },
      async approvalResolved(ctx) {
        order.push('approvalResolved')
        calls.push({ hook: 'approvalResolved', ctx })
        if (typeof approvalHooks.onResolved === 'function') await approvalHooks.onResolved(ctx)
      },
    },
    tools: {
      'send-file': async (args, ctx) => {
        order.push('send-file')
        calls.push({ hook: 'send-file', args, ctx })
        return { sent: true, args, ctx }
      },
    },
  }
  return {
    fakechan: {
      id: 'fakechan',
      label: { zh: 'Fake', en: 'Fake' },
      caps: { multiAccount: true },
      promptAppendix: 'FAKE_CHANNEL_APPENDIX',
      createRuntime: () => runtime,
    },
  }
}

const ports = {
  runAgent: async () => ({ ok: true }),
  cancelAgent: () => ({ ok: true }),
  ensureSession: (args) => ({ sessionId: args.sessionId }),
  setSessionTitle: () => ({ ok: true }),
}

// ════════════════════════════════════════════════════════════════════════════
// A. Fake adapter runtime — exact hook order, retry reset, idempotence,
//    onboarding guidance, send_file routing.
// ════════════════════════════════════════════════════════════════════════════
{
  const root = mkroot('fatiao-agentbridge-fake-')
  const order = []
  const calls = []
  const approvalHooks = {}
  writeGatewayOff(root)
  try {
    await manager.initChannelManager({
      dataRoot: root,
      channelsDir: '',
      staticChannels: makeFakeStaticChannels(order, calls, approvalHooks),
      ports,
      log: () => {},
      warn: () => {},
    })
    const deps = manager.channelDeps()
    const progressArgs = []
    deps.progressLevelFor = (agent) => {
      progressArgs.push(agent)
      return 'chat'
    }
    const SID = 'plugin_sess_bot_fake000000000001'
    const BOT_ID = 'bot-fake-1'
    deps.rememberSession({
      sessionId: SID,
      roomKey: `${BOT_ID}|fakechan|acc1|peer-1`,
      agentId: BOT_ID,
      channel: 'fakechan',
      botId: 'acc1',
      peerKey: 'peer-1',
      chatId: 'chat-1',
      messageThreadId: 0,
      chatType: 'c2c',
      lastInboundAt: Date.now(),
    })

    await check('A1 non-channel session gets active:false observer + empty appendix', () => {
      assert.equal(bridge.channelPromptAppendixForSession('desktop-session-1'), '')
      const obs = bridge.createChannelRunObserver({ sessionId: 'desktop-session-1', botId: BOT_ID })
      assert.equal(obs.active, false)
      assert.equal(obs.channel, '')
      assert.equal(obs.promptAppendix, '')
      assert.equal(order.length, 0)
      assert.equal(calls.length, 0)
    })

    await check('A2 channel session returns the adapter promptAppendix', () => {
      assert.equal(bridge.channelPromptAppendixForSession(SID), 'FAKE_CHANNEL_APPENDIX')
      assert.equal(bridge.channelPromptAppendixForSession(SID, BOT_ID), 'FAKE_CHANNEL_APPENDIX')
    })

    let firstObserver
    await check('A3 hooks fire in strict order and carry the exact payloads', async () => {
      const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
      firstObserver = obs
      assert.equal(obs.active, true)
      assert.equal(obs.channel, 'fakechan')
      assert.equal(obs.promptAppendix, 'FAKE_CHANNEL_APPENDIX')
      await obs.onBeforeStart()
      obs.onEvent({
        sessionId: SID,
        runId: 'r1',
        kind: 'assistant_text',
        text: '先看看',
        ts: 1,
      })
      obs.onEvent({
        sessionId: SID,
        runId: 'r1',
        kind: 'tool_start',
        ts: 2,
        call: { toolCallId: 'tc1', name: 'bash', args: { cmd: 'ls' } },
      })
      obs.onEvent({
        sessionId: SID,
        runId: 'r1',
        kind: 'tool_end',
        ts: 3,
        call: { toolCallId: 'tc1', name: 'bash', args: { cmd: 'ls' } },
        ok: true,
        result: 'ok',
      })
      obs.onEvent({
        sessionId: SID,
        runId: 'r1',
        kind: 'assistant_text',
        text: '最终回答',
        ts: 4,
      })
      await obs.onSettled()

      assert.deepEqual(order, [
        'beforeAgentStart',
        'messageEnd',
        'toolStart',
        'toolEnd',
        'toolResult',
        'messageEnd',
        'agentSettled',
      ])

      const before = calls[0]
      assert.equal(before.hook, 'beforeAgentStart')
      assert.equal(before.ctx.progress, 'chat')
      assert.equal(before.ctx.api.seat, 'host')
      assert.equal(before.ctx.api.cwd, root)
      assert.equal(before.ctx.api.sessionId, SID)
      assert.equal(before.ctx.session.sessionId, SID)
      assert.equal(before.ctx.session.botId, 'acc1')
      assert.equal(before.ctx.session.peerKey, 'peer-1')
      assert.equal(progressArgs.length, 7)
      assert.ok(progressArgs.every((a) => a && a.id === BOT_ID))

      const interim = calls[1]
      assert.equal(interim.hook, 'messageEnd')
      const interimContent = interim.ctx.event.message.content
      assert.equal(interimContent[0].type, 'text')
      assert.equal(interimContent[0].text, '先看看')
      assert.equal(interimContent[1].type, 'toolCall')
      assert.equal(interimContent[1].id, 'tc1')
      assert.equal(interimContent[1].name, 'bash')
      assert.deepEqual(interimContent[1].arguments, { cmd: 'ls' })

      assert.equal(calls[2].hook, 'toolStart')
      assert.equal(calls[2].ctx.event.toolName, 'bash')
      assert.deepEqual(calls[2].ctx.event.args, { cmd: 'ls' })

      assert.equal(calls[3].hook, 'toolEnd')
      assert.equal(calls[3].ctx.event.toolName, 'bash')
      assert.equal(calls[3].ctx.event.isError, false)
      assert.equal(calls[3].ctx.event.result, 'ok')

      assert.equal(calls[4].hook, 'toolResult')
      assert.equal(calls[4].ctx.event.toolName, 'bash')
      assert.equal(calls[4].ctx.event.isError, false)
      assert.equal(calls[4].ctx.event.content, 'ok')
      assert.equal(calls[4].ctx.event.details, 'ok')

      const final = calls[5]
      assert.equal(final.hook, 'messageEnd')
      assert.equal(final.ctx.event.message.content.length, 1)
      assert.equal(final.ctx.event.message.content[0].type, 'text')
      assert.equal(final.ctx.event.message.content[0].text, '最终回答')

      assert.equal(calls[6].hook, 'agentSettled')
    })

    await check('A3b artifact.import tool_start args reach toolResult with unwrapped content', async () => {
      order.length = 0
      calls.length = 0
      const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
      const content = [{ type: 'text', text: 'Imported /tmp/report.pdf' }]
      obs.onEvent({
        sessionId: SID,
        runId: 'r-art',
        kind: 'tool_start',
        ts: 21,
        call: { toolCallId: 'tc-art', name: 'artifact.import', args: { path: '/tmp/report.pdf' } },
      })
      obs.onEvent({
        sessionId: SID,
        runId: 'r-art',
        kind: 'tool_end',
        ts: 22,
        // The real loop may omit `call.args` on tool_end; the observer must
        // remember the args captured at tool_start.
        call: { toolCallId: 'tc-art', name: 'artifact.import' },
        ok: true,
        result: { content },
      })
      await obs.onSettled()
      const resultCall = calls.find((c) => c.hook === 'toolResult')
      assert.ok(resultCall, 'toolResult hook was not invoked')
      assert.equal(resultCall.ctx.event.toolName, 'artifact.import')
      assert.equal(resultCall.ctx.event.input?.path, '/tmp/report.pdf')
      assert.deepEqual(resultCall.ctx.event.content, content)
    })

    await check('A4 onSettled is idempotent (second call delivers nothing again)', async () => {
      assert.ok(firstObserver)
      const beforeOrder = order.slice()
      const beforeCalls = calls.length
      await firstObserver.onSettled()
      await firstObserver.onSettled()
      assert.deepEqual(order, beforeOrder)
      assert.equal(calls.length, beforeCalls)
    })

    await check('A5 retry_reset clears buffered partial text before the real reply', async () => {
      order.length = 0
      calls.length = 0
      progressArgs.length = 0
      const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
      await obs.onBeforeStart()
      obs.onEvent({
        sessionId: SID,
        runId: 'r2',
        kind: 'assistant_text',
        text: '被丢弃的草稿',
        ts: 10,
      })
      obs.onEvent({ sessionId: SID, runId: 'r2', kind: 'retry_reset', ts: 11 })
      obs.onEvent({
        sessionId: SID,
        runId: 'r2',
        kind: 'assistant_text',
        text: '正确回答',
        ts: 12,
      })
      await obs.onSettled()
      assert.deepEqual(order, ['beforeAgentStart', 'messageEnd', 'agentSettled'])
      const msgEnd = calls.find((c) => c.hook === 'messageEnd')
      const texts = msgEnd.ctx.event.message.content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('')
      assert.equal(texts, '正确回答')
      assert.ok(!texts.includes('被丢弃'))
    })

    await check('A6 pending onboarding guidance is appended to the channel appendix', () => {
      writeJson(join(root, 'bots', 'channels', 'onboarding.json'), {
        version: 1,
        records: {
          [BOT_ID]: {
            botId: BOT_ID,
            channel: 'fakechan',
            locale: 'zh',
            startedAt: Date.now(),
            answered: { name: false, persona: false },
            done: false,
          },
        },
      })
      const view = manager.channelOnboardingState(BOT_ID)
      assert.equal(view.pending, true)
      const appendix = bridge.channelPromptAppendixForSession(SID, BOT_ID)
      assert.ok(appendix.startsWith('FAKE_CHANNEL_APPENDIX'), appendix)
      assert.ok(appendix.includes(view.question), 'pending onboarding question missing')
      assert.ok(
        view.resolution.length === 0 || appendix.includes(view.resolution[0]),
        'pending onboarding resolution missing',
      )
    })

    await check('A7 channel.send_file routes to the channel runtime and refuses desktop', async () => {
      // idempotent registration
      bridge.registerChannelTools()
      bridge.registerChannelTools()
      const def = getTool('channel.send_file')
      assert.ok(def, 'channel.send_file not registered')
      assert.equal(def.schema.safeParse({ path: '/tmp/a.txt' }).success, true)
      assert.equal(def.schema.safeParse({ path: '/tmp/a.txt', caption: 'hi' }).success, true)
      assert.equal(def.schema.safeParse({ path: '' }).success, false)
      assert.ok(!def.description.includes('飞书') && !def.description.includes('Lark'))
      assert.ok(def.description.includes('QQ') && def.description.includes('Telegram') && def.description.includes('微信'))
      assert.ok(def.schema.safeParse({ path: '' }).error.issues[0].message.length > 0)

      order.length = 0
      calls.length = 0
      const routed = await withAgentSessionId(SID, () =>
        def.fn({ path: '/tmp/a.txt', caption: 'hi' }),
      )
      assert.equal(routed.ok, true)
      assert.equal(routed.value.sent, true)
      assert.deepEqual(routed.value.args, { path: '/tmp/a.txt', caption: 'hi' })
      assert.deepEqual(routed.value.ctx, { sessionId: SID })
      assert.deepEqual(order, ['send-file'])

      // A relative path resolves against the session workspace; absolute paths
      // pass through unchanged.
      order.length = 0
      calls.length = 0
      const rel = await withAgentSessionId(SID, () =>
        def.fn({ path: 'uploads/report.txt', caption: 'report' }),
      )
      assert.equal(rel.ok, true)
      assert.equal(rel.value.args.path, join(root, 'workspace', 'uploads', 'report.txt'))
      assert.equal(rel.value.args.caption, 'report')
      const relHello = await withAgentSessionId(SID, () => def.fn({ path: 'hello.txt' }))
      assert.equal(relHello.ok, true)
      assert.equal(relHello.value.args.path, join(root, 'workspace', 'hello.txt'))
      const abs = await withAgentSessionId(SID, () => def.fn({ path: '/tmp/keep-abs.txt' }))
      assert.equal(abs.ok, true)
      assert.equal(abs.value.args.path, '/tmp/keep-abs.txt')

      order.length = 0
      calls.length = 0
      const refused = await withAgentSessionId('desktop-session-1', () =>
        def.fn({ path: '/tmp/a.txt' }),
      )
      assert.equal(refused.ok, false)
      assert.equal(refused.message, '当前会话不是外部渠道会话，无法通过渠道发送文件')
      assert.deepEqual(order, [])
      assert.equal(calls.length, 0)
    })

    await check('A8 desktop run on main never inherits a persisted channel context', async () => {
      // Simulate an earlier channel conversation persisting a `main` record in
      // sessions.json. The desktop run on that same main session must stay inert.
      deps.rememberSession({
        sessionId: 'main',
        roomKey: `${BOT_ID}|fakechan|acc1|peer-main`,
        agentId: BOT_ID,
        channel: 'fakechan',
        botId: 'acc1',
        peerKey: 'peer-main',
        chatId: 'chat-main',
        messageThreadId: 0,
        chatType: 'c2c',
        lastInboundAt: Date.now(),
      })
      assert.equal(
        bridge.channelPromptAppendixForSession('main', BOT_ID),
        '',
        'desktop main session must not get a channel prompt appendix',
      )
      const desktopObs = bridge.createChannelRunObserver({ sessionId: 'main', botId: BOT_ID })
      assert.equal(desktopObs.active, false, 'desktop main observer must be inert')
      const def = getTool('channel.send_file')
      assert.ok(def, 'channel.send_file not registered')
      const refused = await withAgentSessionId('main', () => def.fn({ path: '/tmp/desktop.txt' }))
      assert.equal(refused.ok, false, 'desktop main run must not send via channel.send_file')
      assert.equal(refused.message, '当前会话不是外部渠道会话，无法通过渠道发送文件')
    })

    await check('A9 channel run on main is active only while its context token lives', async () => {
      const channelCtx = {
        roomKey: `${BOT_ID}|fakechan|acc1|peer-main`,
        agentId: BOT_ID,
        channel: 'fakechan',
        botId: 'acc1',
        peerKey: 'peer-main',
        chatId: 'chat-main',
        messageThreadId: 0,
        chatType: 'c2c',
        sessionId: 'main',
        lastInboundAt: Date.now(),
      }
      const token = bridge.beginActiveChannelContext('main', channelCtx)
      let mainObserver
      try {
        assert.ok(
          bridge
            .channelPromptAppendixForSession('main', BOT_ID)
            .startsWith('FAKE_CHANNEL_APPENDIX'),
          'active channel context must activate the prompt appendix on main',
        )
        order.length = 0
        calls.length = 0
        const obs = bridge.createChannelRunObserver({
          sessionId: 'main',
          botId: BOT_ID,
          cwd: root,
          channelContext: channelCtx,
        })
        mainObserver = obs
        assert.equal(obs.active, true)
        assert.equal(obs.channel, 'fakechan')
        assert.ok(obs.promptAppendix.startsWith('FAKE_CHANNEL_APPENDIX'))
        await obs.onBeforeStart()
        obs.onEvent({
          sessionId: 'main',
          runId: 'r-main',
          kind: 'assistant_text',
          text: 'MAIN_CHANNEL_REPLY',
          ts: 1,
        })
        await obs.onSettled()
        assert.ok(
          calls.some(
            (c) =>
              c.hook === 'messageEnd' &&
              JSON.stringify(c.ctx.event.message.content).includes('MAIN_CHANNEL_REPLY'),
          ),
          'channel run on main must deliver its reply to the hooks',
        )
        const def = getTool('channel.send_file')
        assert.ok(def, 'channel.send_file not registered')
        const routed = await withAgentSessionId('main', () => def.fn({ path: '/tmp/main.txt' }))
        assert.equal(routed.ok, true, 'channel run on main must allow channel.send_file')
        assert.deepEqual(routed.value.ctx, { sessionId: 'main' })
      } finally {
        bridge.endActiveChannelContext('main', token)
      }
      // After the token ends the shared main session is a desktop session again.
      assert.equal(bridge.channelPromptAppendixForSession('main', BOT_ID), '')
      const after = bridge.createChannelRunObserver({ sessionId: 'main', botId: BOT_ID })
      assert.equal(after.active, false)
      const def = getTool('channel.send_file')
      const refusedAfter = await withAgentSessionId('main', () => def.fn({ path: '/tmp/main-after.txt' }))
      assert.equal(refusedAfter.ok, false, 'channel.send_file must be refused after context cleanup')
      assert.ok(mainObserver, 'channel observer should have run')
    })

    await check('A10 approval_resolved before approvalPrompt finishes still delivers message meta', async () => {
      const runRace = async (mode) => {
        order.length = 0
        calls.length = 0
        const requestId = `req-race-${mode}`
        const meta = {
          chatId: 'chat-race',
          messageThreadId: 0,
          messageId: 9001,
          promptText: 'prompt',
        }
        let releasePrompt = () => {}
        const promptGate = new Promise((resolve) => {
          releasePrompt = resolve
        })
        let markPromptEntered = () => {}
        const promptEntered = new Promise((resolve) => {
          markPromptEntered = resolve
        })
        approvalHooks.onPrompt = async (ctx) => {
          const id = String(ctx?.event?.request?.requestId || '')
          markPromptEntered()
          await promptGate
          if (id) approvalBridge.setChannelApprovalMessageMeta(id, meta)
        }
        try {
          const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: BOT_ID, cwd: root })
          await obs.onBeforeStart()
          if (mode === 'channel') {
            approvalUi.beginApprovalRunContext(SID, `run-${mode}`, (e) => obs.onEvent(e))
            const pending = approvalUi.requestUserApproval({
              sessionId: SID,
              runId: `run-${mode}`,
              toolName: 'bash',
              title: 'Race channel',
              command: 'touch race-channel.txt',
              description: 'selfcheck',
              allowSession: true,
              allowPermanent: true,
            })
            await promptEntered
            const reply = approvalBridge.tryHandleChannelApprovalReply({
              sessionId: SID,
              channel: 'fakechan',
              botId: 'acc1',
              peerKey: 'peer-1',
              text: '1',
            })
            assert.equal(reply.handled, true)
            assert.equal(reply.resolved, true)
            assert.equal((await pending).outcome, 'approved_once')
          } else {
            const request = {
              requestId,
              toolName: 'bash',
              title: 'Race desktop',
              allowSession: true,
              allowPermanent: true,
              expiresAt: Date.now() + 60_000,
            }
            obs.onEvent({
              sessionId: SID,
              runId: `run-${mode}`,
              kind: 'approval_request',
              ts: 1,
              requestId,
              approvalRequest: request,
            })
            await promptEntered
            obs.onEvent({
              sessionId: SID,
              runId: `run-${mode}`,
              kind: 'approval_resolved',
              ts: 2,
              requestId,
              approvalResolved: {
                requestId,
                toolName: 'bash',
                outcome: 'approved_once',
                choice: 'once',
              },
            })
          }
          releasePrompt()
          await obs.onSettled()
          const resolvedCall = calls.find((c) => c.hook === 'approvalResolved')
          assert.ok(resolvedCall, `${mode}: approvalResolved hook was not invoked`)
          assert.equal(resolvedCall.ctx.event.answeredFromChannel, mode === 'channel')
          assert.deepEqual(resolvedCall.ctx.event.meta, meta, `${mode}: meta was dropped`)
          if (mode === 'desktop') {
            assert.ok(
              String(resolvedCall.ctx.event.text).includes('已在桌面端通过审批'),
              'desktop: resolution receipt text missing',
            )
          } else {
            assert.equal(resolvedCall.ctx.event.text, '', 'channel text reply must not resend receipt')
          }
        } finally {
          if (mode === 'channel') approvalUi.endApprovalRunContext(SID)
          delete approvalHooks.onPrompt
        }
      }
      await runRace('desktop')
      await runRace('channel')
    })
  } finally {
    unregister('channel.send_file')
    await manager.shutdownChannelManager()
    manager.__resetChannelManager()
  }
}

// ════════════════════════════════════════════════════════════════════════════
// B. The three SHIPPED adapters' real hooks objects with mocked transports.
// ════════════════════════════════════════════════════════════════════════════
{
  const root = mkroot('fatiao-agentbridge-real-')
  const captured = { qq: [], telegram: [], wechat: [] }
  const dataDir = (ch) => join(root, 'bots', 'channels', ch)
  for (const ch of Object.keys(captured)) mkdirSync(dataDir(ch), { recursive: true })
  writeGatewayOff(root)

  const qqBot = {
    id: 'acc1',
    enabled: true,
    appId: 'qq-app',
    appSecret: 'qq-secret',
    maxFileMB: 10,
  }
  const telegramBot = {
    id: 'acc1',
    enabled: true,
    secret: { token: 'tg-token' },
    maxFileMB: 10,
  }
  const wechatAcc = { id: 'acc1', enabled: true }

  const realHooks = {
    qq: realHookModules.qq.createHooks({
      channel: 'qq',
      dataDir: dataDir('qq'),
      dataRoot: root,
      readPackConfig: () => ({ enabled: true }),
      readChannelConfig: () => ({ enabled: true, baseUrl: 'https://example.invalid' }),
      drain: async () => {},
      log: () => {},
      bots: {
        botsFileMtime: () => 1,
        readBots: () => [qqBot],
        findBot: (bots, id) => bots.find((b) => b.id === id) || null,
      },
      sessionmap: {
        readSession: () => ({
          sessionId: 'plugin_sess_bot_realqq00000000001',
          botId: 'acc1',
          peerId: 'peer-1',
          scope: 'c2c',
          lastMsgId: 'msg-1',
          lastInboundAt: Date.now(),
        }),
      },
      outbox: { enqueue: (_dir, entry) => (captured.qq.push(entry), 1) },
      outbound: {
        sendText: async (arg) => (captured.qq.push(arg), {}),
        sendMediaFile: async (arg) => (captured.qq.push(arg), {}),
        isDeniedSendPath: () => false,
        passiveUsable: () => true,
      },
    }),
    telegram: realHookModules.telegram.createHooks({
      dataRoot: root,
      dataDir: dataDir('telegram'),
      readPackConfig: () => ({ enabled: true }),
      readChannelConfig: () => ({ enabled: true, baseUrl: 'https://example.invalid' }),
      log: () => {},
      bots: { getBot: () => telegramBot },
      outbox: { enqueue: (_dir, entry) => (captured.telegram.push(entry), 1) },
      outbound: {
        sendText: async (arg) => (captured.telegram.push(arg), {}),
        sendMediaFile: async (arg) => (captured.telegram.push(arg), {}),
        isDeniedSendPath: () => false,
      },
    }),
    wechat: realHookModules.wechat.createHooks({
      dataRoot: root,
      dataDir: dataDir('wechat'),
      readPackConfig: () => ({ enabled: true }),
      readChannelConfig: () => ({
        enabled: true,
        chunkChars: 200,
        chunkDelayMs: 0,
        maxFileMB: 10,
        botAgent: '',
      }),
      log: () => {},
      sessionmap: {
        readSession: () => ({
          sessionId: 'plugin_sess_bot_realwechat0000001',
          peerId: 'peer-1',
          lastContextToken: 'ctx-token',
          typingTicketAt: Date.now(),
        }),
      },
      readAccountConfig: () => ({
        botToken: 'wechat-token',
        baseUrl: 'https://example.invalid',
        dmPolicy: 'allowlist',
        allowedUserIds: '',
        userId: '',
      }),
      readAccountRecord: () => wechatAcc,
      sessionDir: () => dataDir('wechat'),
      outbox: { enqueue: (_dir, entry) => (captured.wechat.push(entry), 1) },
      outbound: {
        sendText: async (arg) => (captured.wechat.push(arg), {}),
        sendMediaFile: async (arg) => (captured.wechat.push(arg), {}),
        isDeniedSendPath: () => false,
        sendTyping: async () => {},
        fetchTypingTicket: async () => '',
      },
    }),
  }

  const staticChannels = {}
  for (const ch of Object.keys(captured)) {
    staticChannels[ch] = {
      id: ch,
      label: { zh: ch, en: ch },
      caps: { multiAccount: true },
      promptAppendix: realHookModules[ch].CHANNEL_APPENDIX,
      createRuntime: () => ({
        start: async () => {},
        stop: async () => {},
        status: () => ({ enabled: false, bots: [] }),
        service: () => ({}),
        hooks: realHooks[ch],
        tools: { 'send-file': async () => ({ status: 'ok' }) },
      }),
    }
  }

  try {
    await manager.initChannelManager({
      dataRoot: root,
      channelsDir: '',
      staticChannels,
      ports,
      log: () => {},
      warn: () => {},
    })
    const deps = manager.channelDeps()

    for (const ch of Object.keys(captured)) {
      const SID = `plugin_sess_bot_real${ch.padEnd(14, '0')}`
      deps.rememberSession({
        sessionId: SID,
        roomKey: `bot-real|${ch}|acc1|peer-1`,
        agentId: 'bot-real',
        channel: ch,
        botId: 'acc1',
        peerKey: 'peer-1',
        chatId: 'chat-1',
        messageThreadId: 0,
        chatType: 'c2c',
        lastInboundAt: Date.now(),
      })
      await check(`B-${ch} real hooks deliver the final assistant text`, async () => {
        assert.equal(
          bridge.channelPromptAppendixForSession(SID, 'bot-real'),
          realHookModules[ch].CHANNEL_APPENDIX,
        )
        const obs = bridge.createChannelRunObserver({ sessionId: SID, botId: 'bot-real', cwd: root })
        assert.equal(obs.active, true)
        assert.equal(obs.channel, ch)
        assert.equal(obs.promptAppendix, realHookModules[ch].CHANNEL_APPENDIX)
        await obs.onBeforeStart()
        obs.onEvent({
          sessionId: SID,
          runId: `run-${ch}`,
          kind: 'assistant_text',
          text: `FINAL-${ch}`,
          ts: 1,
        })
        await obs.onSettled()
        const delivered = captured[ch].some(
          (entry) =>
            entry &&
            typeof entry === 'object' &&
            typeof entry.text === 'string' &&
            entry.text.includes(`FINAL-${ch}`),
        )
        assert.equal(
          delivered,
          true,
          `${ch} did not deliver final text; captured=${JSON.stringify(captured[ch])}`,
        )
      })
    }
  } finally {
    await manager.shutdownChannelManager()
    manager.__resetChannelManager()
  }
}

for (const dir of roots) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

console.log(`\nagentBridge: ${pass} passed, ${fail} failed`)
if (fail > 0) {
  console.error('failed checks:')
  for (const name of failures) console.error(`  - ${name}`)
  process.exit(1)
}
