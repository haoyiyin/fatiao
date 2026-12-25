// inbound.js — one inbound QQ message → one agent run.
//
// Split out of index.js so the gateway plumbing and the delivery rules stay
// readable. Everything external is injected through the pipeline deps, which is
// what makes the runtime selfcheck drive real deliveries with a fake gateway and
// a stub host.
//
// Order of decisions, and why:
//   1. normalize  — anything that is not a message this channel routes is dropped.
//   2. dedupe     — the platform may push the same msg_id twice (docs, verbatim).
//   3. policy     — allowlist / group policy, fail-closed (never answer a peer
//                   that is not allowed, and never create a session for one).
//   4. commands   — /new /reset /status /stop /help never reach the agent.
//   5. binding    — the bot must belong to exactly one agent (fail-closed).
//   6. session    — roomKey = <agentId>|qq|<botId>|<peerKey>; sticky across
//                   tombstone rebinds (deps.sessionIdFor).
//   7. attachments→ session uploads dir (the host then renders file cards).
//   8. run        — deps.runAgent with permissionMode auto, serialized per
//                   session so two messages never interleave.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

import { clockTitle, dedupeKey, normalizeEvent } from './protocol.js'
import { isMainChatId } from '../registry.js'
import { formatChannelFailureNotice, formatSharedMainSessionNotice } from '../channelCopy.js'

/** Content-type → extension for inbound attachments without a filename. */
const EXT_BY_CONTENT_TYPE = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'voice': '.silk', // QQ's own label for a voice message
  'file': '.bin', // QQ's label for a group file
}

const KIND_LABEL = { image: '[图片]', video: '[视频]', voice: '[语音]', file: '[文件]' }

export function kindOfAttachment(contentType) {
  const ct = String(contentType || '')
  if (ct.startsWith('image/')) return 'image'
  if (ct.startsWith('video/')) return 'video'
  if (ct === 'voice') return 'voice'
  return 'file'
}

/** A filesystem-safe name, never empty, never a path. */
export function safeName(raw, fallback) {
  const base = String(raw || '').split(/[\\/]/).pop() || ''
  const cleaned = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  const clipped = cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned
  return clipped || fallback
}

/** Adds `-2`, `-3`, … instead of overwriting an existing upload. */
export function uniqueName(dir, name) {
  const ext = extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let candidate = name
  for (let i = 2; existsSync(join(dir, candidate)); i++) {
    candidate = `${stem}-${i}${ext}`
    if (i > 1000) {
      candidate = `${stem}-${createHash('sha1').update(`${name}:${i}`).digest('hex').slice(0, 6)}${ext}`
      break
    }
  }
  return candidate
}

/** Name for one attachment (platform filename, else id-derived, else by type). */
export function attachmentName(att, index) {
  const ct = String(att?.contentType || '')
  const ext = EXT_BY_CONTENT_TYPE[ct] || '.bin'
  if (att?.filename) return safeName(att.filename, `file-${index}${ext}`)
  return `qq-${index}${ext}`
}

/**
 * Allowlist / group policy. Returns a SHORT reason code when the message is
 * dropped, or '' when it is allowed (fail-closed: an empty allowlist denies
 * everybody). The codes feed the diagnostics ring / status page; `policyAllows`
 * stays as the boolean the ported callers expect.
 *
 * The allowlist is the IDENTITY gate for both surfaces (it matches
 * `user_openid` for c2c and `member_openid` for groups); `groupPolicy` then
 * decides which group events are routed at all. `dmPolicy: 'open'` is the only
 * way to switch the identity gate off.
 */
export function policyDenial(bot, ev) {
  if (!bot) return 'not-allowed'
  if (bot.dmPolicy !== 'open') {
    const list = Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds : []
    if (!list.includes(ev.authorId)) return 'not-allowed'
  }
  if (ev.scope === 'c2c') return ''
  if (bot.groupPolicy === 'off') return 'group-policy'
  if (ev.type === 'GROUP_AT_MESSAGE_CREATE') return ''
  // GROUP_MESSAGE_CREATE only arrives when the user enabled 接收所有消息 in the
  // platform console; treat it as opt-in via groupPolicy='all'.
  return bot.groupPolicy === 'all' ? '' : 'group-policy'
}

export function policyAllows(bot, ev) {
  return policyDenial(bot, ev) === ''
}

function mediaGoal(labels) {
  return labels.join('；')
}

function truncateReason(e) {
  const s = (e instanceof Error ? e.message : String(e ?? '')).replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/**
 * @param deps {{
 *   channel: string,                              // 'qq'
 *   dataDir: string,
 *   readConfig: () => object,                     // channel config (enabled/baseUrl)
 *   dedupe: DedupeWindow,
 *   markDelivered: (key) => void,
 *   resolveAgentForBot: (channel, botId) => object|null,
 *   roomKeyFor: (agentId, channel, botId, peerKey) => string,
 *   sessionIdFor: (roomKey, channel) => string,
 *   rememberSessionId: (roomKey, sessionId, channel) => void,
 *   rememberSession: (record) => void,
 *   sessionContext: (sessionId) => object|null,
 *   patchBotRuntime: (botId, patch) => void,
 *   ensureSession: (sessionId, firstMessage?, target?) => Promise<{sessionId, absolutePath}>, // target = {agent, channel, botId} for the titler
 *   runAgent: (args) => Promise<any>,
 *   runSerialized: (sessionId, fn) => Promise<any>,
 *   download: ({url, maxBytes}) => Promise<Buffer>,
 *   sendText: (args) => Promise<any>,
 *   noteDenied: (bot, ev) => void,
 *   onInbound: (event) => void,
 *   startTyping?: (bot, ev) => void,
 *   handleCommand: (bot, ev, agent, roomKey) => Promise<boolean>,
 *   warn: (message) => void,
 * }}
 */
export function createInboundPipeline(deps) {
  const log = (m) => deps.warn(`[qq] ${m}`)

  /** Best-effort notice so a failed turn is never silent. */
  async function replyFailure(bot, ev, err) {
    try {
      const cfg = deps.readConfig()
      if (!cfg.enabled) return
      await deps.sendText({
        creds: deps.botCreds(bot, cfg.baseUrl),
        scope: ev.scope,
        peer: String(ev.peer || '').replace(/^[ug]:/, ''),
        text: formatChannelFailureNotice(truncateReason(err)),
        chunkChars: bot.chunkChars,
        chunkDelayMs: bot.chunkDelayMs,
        log: () => {},
      })
    } catch (e) {
      log(`failure notice failed: ${truncateReason(e)}`)
    }
  }

  /**
   * Handles one gateway dispatch.
   *
   * @returns {Promise<{action:string, sessionId?:string}>}
   */
  async function handleEvent(bot, type, d) {
    const ev = normalizeEvent(type, d)
    if (!ev) {
      deps.onInbound?.({ channel: deps.channel, kind: 'dropped', reason: 'unparsable-event', detail: 'event payload could not be normalized', botId: bot.id, at: Date.now() })
      return { action: 'ignored' }
    }
    if (!ev.msgId && !ev.text && ev.attachments.length === 0) {
      deps.onInbound?.({ channel: deps.channel, kind: 'dropped', reason: 'unparsable-event', detail: 'event carried no routable content', botId: bot.id, at: Date.now() })
      return { action: 'ignored' }
    }

    // ── dedupe (identity first; content fingerprint only when the platform gave no id) ──
    const idKey = `${bot.id}|${dedupeKey(ev)}`
    if (ev.msgId) {
      if (deps.dedupe.isDuplicate(`id:${idKey}`)) return { action: 'duplicate' }
      // Persist before the (long) dispatch: a crash mid-run must not replay it.
      deps.markDelivered?.(idKey)
    } else {
      const src = ev.text || ev.attachments.map((a) => a.url).join('|')
      const fingerprint = createHash('md5').update(src, 'utf8').digest('hex')
      if (deps.dedupe.isDuplicate(`content:${bot.id}|${ev.peer}|${fingerprint}`)) return { action: 'duplicate' }
    }

    // ── policy ──
    const denial = policyDenial(bot, ev)
    if (denial) {
      // Only the allowlist gate records a peer: the UI's "allow this one" must
      // not point at a group-policy drop (that is a routing choice, not a person).
      if (denial === 'not-allowed') deps.noteDenied?.(bot, ev)
      log(`denied ${ev.scope} sender ${ev.authorId} (bot ${bot.id}, ${denial})`)
      deps.onInbound?.({
        channel: deps.channel,
        kind: 'dropped',
        reason: denial,
        detail:
          denial === 'not-allowed'
            ? `sender ${ev.authorId} is not in the bot allowlist`
            : `group policy '${bot.groupPolicy}' ignores this message`,
        botId: bot.id,
        ...(denial === 'not-allowed' ? { senderId: ev.authorId } : {}),
        at: Date.now(),
      })
      return { action: 'denied' }
    }

    // ── binding: this bot must belong to exactly one agent (fail-closed) ──
    const agent = deps.resolveAgentForBot(deps.channel, bot.id)
    if (!agent) {
      deps.warn(`bot ${bot.id} is not bound to any agent — message dropped`)
      deps.onInbound?.({ channel: deps.channel, kind: 'dropped', reason: 'unbound-bot', detail: `bot ${bot.id} is not bound to any agent`, botId: bot.id, at: Date.now() })
      return { action: 'ignored' }
    }

    // ── channel commands ──
    const roomKey = deps.roomKeyFor(agent.id, deps.channel, bot.id, ev.peer)
    const sessionId = deps.sessionIdFor(roomKey, deps.channel)

    // A plain-text approval reply must bypass both commands and the run queue:
    // the pending run is waiting on this exact answer, so serializing it behind
    // the run would deadlock.
    const approval = deps.handleApprovalReply?.({
      sessionId,
      channel: deps.channel,
      botId: bot.id,
      peerKey: ev.peer,
      text: ev.text,
    })
    if (approval?.handled) {
      try {
        const prev = typeof deps.readSession === 'function' ? deps.readSession(sessionId) : null
        if (prev) {
          deps.writeSession(sessionId, {
            lastMsgId: ev.msgId,
            lastInboundAt: Date.now(),
          })
        }
      } catch (e) {
        log(`approval session update failed: ${truncateReason(e)}`)
      }
      if (approval.replyText) {
        try {
          const cfg = deps.readConfig()
          if (cfg.enabled && typeof deps.sendText === 'function') {
            const creds = typeof deps.botCreds === 'function' ? deps.botCreds(bot, cfg.baseUrl) : undefined
            await deps.sendText({
              ...(creds ? { creds } : {}),
              scope: ev.scope,
              peer: String(ev.peer || '').replace(/^[ug]:/, ''),
              text: approval.replyText,
              msgId: ev.msgId,
              chunkChars: bot.chunkChars,
              chunkDelayMs: bot.chunkDelayMs,
              log: () => {},
            })
          }
        } catch (e) {
          log(`approval reply failed: ${truncateReason(e)}`)
        }
      }
      return { action: 'approval', sessionId }
    }

    const rawCmd = String(ev.text).trim().toLowerCase().split(/\s+/)[0]
    if ((rawCmd === '/new' || rawCmd === '/reset') && isMainChatId(sessionId)) {
      // Main chat is shared with the desktop surface: /new must not pretend it
      // opened an independent conversation (or rotate anything).
      try {
        const cfg = deps.readConfig()
        if (cfg.enabled && typeof deps.sendText === 'function') {
          const creds = typeof deps.botCreds === 'function' ? deps.botCreds(bot, cfg.baseUrl) : undefined
          await deps.sendText({
            ...(creds ? { creds } : {}),
            scope: ev.scope,
            peer: String(ev.peer || '').replace(/^[ug]:/, ''),
            text: formatSharedMainSessionNotice(),
            chunkChars: bot.chunkChars,
            chunkDelayMs: bot.chunkDelayMs,
            log: () => {},
          })
        }
      } catch (e) {
        log(`command reply failed: ${truncateReason(e)}`)
      }
      return { action: 'command' }
    }
    if (String(ev.text).trim().startsWith('/') && (await deps.handleCommand(bot, ev, agent, roomKey))) {
      return { action: 'command' }
    }

    // `isNew` = this room has never had a context record, i.e. the title is still
    // free to be written (the index title is write-once).
    const isNewSession = !deps.sessionContext(sessionId)

    // ── attachments ──
    // Host re-broadcasts whatever text we pass as the live row title, so only the
    // FIRST message of a conversation may carry a title.
    const firstMessage = ev.text || clockTitle(new Date(ev.receivedAt || Date.now()))
    const ensured = await deps.ensureSession(sessionId, isNewSession ? firstMessage : undefined, { agent, channel: deps.channel, botId: bot.id })
    const runSessionId = String(ensured?.sessionId || sessionId)
    if (runSessionId !== sessionId) {
      log(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      deps.rememberSessionId(roomKey, runSessionId, deps.channel)
    }

    const attachments = []
    const failedLabels = []
    if (ev.attachments.length > 0) {
      const sessionDir = String(ensured?.absolutePath || '')
      let uploads = ''
      if (sessionDir) {
        uploads = join(sessionDir, 'uploads')
        mkdirSync(uploads, { recursive: true })
      }
      for (let i = 0; i < ev.attachments.length; i++) {
        const att = ev.attachments[i]
        const kind = kindOfAttachment(att.contentType)
        const name = attachmentName(att, i + 1)
        try {
          if (!uploads) throw new Error('session directory unavailable')
          const buf = await deps.download({
            url: att.url,
            // Bounded read: an allowed peer must not be able to OOM the host with
            // a giant attachment.
            maxBytes: Math.max(bot.maxFileMB, 20) * 1024 * 1024,
          })
          const unique = uniqueName(uploads, name)
          writeFileSync(join(uploads, unique), buf)
          attachments.push({ name: unique, relPath: `uploads/${unique}`, size: buf.length })
        } catch (e) {
          failedLabels.push(KIND_LABEL[kind] || '[附件]')
          log(`attachment download failed (${name}): ${truncateReason(e)}`)
        }
      }
    }

    deps.patchBotRuntime?.(bot.id, { lastInboundAt: Date.now() })
    deps.onInbound?.({
      channel: deps.channel,
      kind: 'inbound',
      botId: bot.id,
      peerKey: ev.peer,
      sessionId: runSessionId,
      agentId: agent.id,
      at: Date.now(),
    })

    // "typing…" in the QQ client while the agent works (C2C only).
    try { deps.startTyping?.(bot, ev) } catch { /* decoration */ }

    let goal = ev.text
    if (!goal && ev.attachments.length > 0 && attachments.length === 0) {
      goal = mediaGoal(ev.attachments.map((a) => `${KIND_LABEL[kindOfAttachment(a.contentType)] || '[附件]'} ${a.name || ''}`.trim()))
    }
    if (failedLabels.length > 0) goal += `\n（附件下载失败：${failedLabels.join('、')}）`

    const res = await deps.runSerialized(runSessionId, async () => {
      // The channel record holds the QQ facts the outbound side needs (passive
      // msg_id, scope); the pack context record is what routes the extension.
      // Written inside the serialized section right before the run so peers
      // sharing the Bot main session never clobber each other mid-run.
      deps.writeSession(runSessionId, {
        sessionId: runSessionId,
        botId: bot.id,
        peerId: ev.peer,
        scope: ev.scope,
        groupOpenid: ev.groupOpenid,
        authorId: ev.authorId,
        lastMsgId: ev.msgId,
        lastMsgIdx: ev.msgIdx,
        lastInboundAt: Date.now(),
      })
      deps.rememberSession({
        sessionId: runSessionId,
        roomKey,
        agentId: agent.id,
        channel: deps.channel,
        botId: bot.id,
        peerKey: ev.peer,
        chatType: ev.scope === 'c2c' ? 'private' : 'group',
        lastInboundAt: Date.now(),
      })
      return deps.runAgent({
        sessionId: runSessionId,
        goal,
        attachments,
        agent,
        room: {
          roomKey,
          agentId: agent.id,
          channel: deps.channel,
          botId: bot.id,
          peerKey: ev.peer,
          chatType: ev.scope === 'c2c' ? 'private' : 'group',
          lastInboundAt: Date.now(),
        },
      })
    })
    if (res && res.ok === false) {
      log(`agentRun failed: ${truncateReason(res.message)}`)
      deps.onInbound?.({
        channel: deps.channel,
        kind: 'dropped',
        reason: 'run-failed',
        detail: truncateReason(res.message) || 'agent run failed',
        botId: bot.id,
        peerKey: ev.peer,
        sessionId: runSessionId,
        at: Date.now(),
      })
      await replyFailure(bot, ev, new Error(String(res.message || 'agent run failed')))
      return { action: 'run-failed', sessionId: runSessionId }
    }
    return { action: 'delivered', sessionId: runSessionId }
  }

  return { handleEvent, replyFailure }
}
