// inbound.js — one inbound QQ message → one fatiao run.
//
// Split out of backend.js so the gateway plumbing and the delivery rules stay
// readable (both under 500 LoC). Everything external is injected through `env`,
// which is what makes the backend selfcheck drive real deliveries with a fake
// gateway and a stub host bridge.
//
// Order of decisions, and why:
//   1. normalize  — anything that is not a message this pack routes is dropped.
//   2. dedupe     — the platform may push the same msg_id twice (docs, verbatim).
//   3. policy     — allowlist / group policy, fail-closed (never answer a peer
//                   that is not allowed, and never create a session for one).
//   4. commands   — /new /reset /status /stop /help never reach the agent.
//   5. session    — room key = <botId>|<peerKey>; sticky across tombstone rebinds.
//   6. attachments→ session uploads dir (the host then renders file cards).
//   7. run        — host.call('agentRun') with permissionMode auto, serialized
//                   per room so two messages never interleave.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

import { clockTitle, dedupeKey, normalizeEvent } from './protocol.js'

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
 * Allowlist / group policy. Fail-closed: an empty allowlist denies everybody,
 * and the denial is recorded on the bot so the UI can offer "allow this one"
 * (there is no QR pairing on QQ — the user must add the openid by hand).
 *
 * The allowlist is the IDENTITY gate for both surfaces (plan §3: it matches
 * `user_openid` for c2c and `member_openid` for groups); `groupPolicy` then
 * decides which group events are routed at all. `dmPolicy: 'open'` is the only
 * way to switch the identity gate off.
 */
export function policyAllows(bot, ev) {
  if (!bot) return false
  if (bot.dmPolicy !== 'open') {
    const list = Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds : []
    if (!list.includes(ev.authorId)) return false
  }
  if (ev.scope === 'c2c') return true
  if (bot.groupPolicy === 'off') return false
  if (ev.type === 'GROUP_AT_MESSAGE_CREATE') return true
  // GROUP_MESSAGE_CREATE only arrives when the user enabled 接收所有消息 in the
  // platform console; treat it as opt-in via groupPolicy='all'.
  return bot.groupPolicy === 'all'
}

function mediaGoal(labels) {
  return labels.join('；')
}

function truncateReason(e) {
  const s = (e instanceof Error ? e.message : String(e ?? '')).replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/**
 * Handles one gateway dispatch.
 *
 * @param env.dataDir        pack data dir
 * @param env.hostCall       (name, args) => Promise
 * @param env.dedupe         DedupeWindow (in-memory)
 * @param env.markDelivered  (key) => void   persists across restarts
 * @param env.resolveSession (roomKey) => Promise<{ sessionId, isNew, roomKey }>
 * @param env.handleCommand  (env, bot, ev) => Promise<boolean>
 * @param env.download       ({url, maxBytes}) => Promise<Buffer>
 * @param env.startTyping    optional (bot, ev) => void
 * @param env.runSerialized  (sessionId, fn) => Promise
 * @param env.noteDenied     optional (bot, ev) => void
 * @param env.log            (...args) => void
 * @returns {Promise<{action:string, sessionId?:string}>}
 */
export async function handleEvent(env, bot, type, d) {
  const log = typeof env?.log === 'function' ? env.log : () => {}
  const ev = normalizeEvent(type, d)
  if (!ev) {
    // Non-message events (FRIEND_ADD, GROUP_ADD_ROBOT, …): logged, never routed.
    if (type && !String(type).startsWith('C2C_') && !String(type).startsWith('GROUP_')) return { action: 'ignored' }
    return { action: 'ignored' }
  }
  if (!ev.msgId && !ev.text && ev.attachments.length === 0) return { action: 'ignored' }

  // ── dedupe (identity first; content fingerprint only when the platform gave no id) ──
  const idKey = `${bot.id}|${dedupeKey(ev)}`
  if (ev.msgId) {
    if (env.dedupe.isDuplicate(`id:${idKey}`)) return { action: 'duplicate' }
    // Persist before the (long) dispatch: a crash mid-run must not replay it.
    env.markDelivered?.(idKey)
  } else {
    const src = ev.text || ev.attachments.map((a) => a.url).join('|')
    const fingerprint = createHash('md5').update(src, 'utf8').digest('hex')
    if (env.dedupe.isDuplicate(`content:${bot.id}|${ev.peer}|${fingerprint}`)) return { action: 'duplicate' }
  }

  // ── policy ──
  if (!policyAllows(bot, ev)) {
    env.noteDenied?.(bot, ev)
    log(`denied ${ev.scope} sender ${ev.authorId} (bot ${bot.id})`)
    return { action: 'denied' }
  }

  // ── pack-level commands ──
  if (String(ev.text).trim().startsWith('/') && (await env.handleCommand(env, bot, ev))) {
    return { action: 'command' }
  }

  const roomKey = `${bot.id}|${ev.peer}`
  const resolved = await env.resolveSession(roomKey)
  const sessionId = String(resolved?.sessionId || '')
  if (!sessionId) return { action: 'ignored' }
  // A rotated room (`/new`) has its own key; a rebound id must be remembered
  // under THAT key or the next message would derive a different session.
  const sessionKey = String(resolved?.roomKey || roomKey)
  // `isNew` = this room has never had a session file, i.e. the title is still
  // free to be written (the index title is write-once).
  const isNewSession = Boolean(resolved?.isNew)

  // ── attachments ──
  // Host re-broadcasts whatever text we pass as the live row title, so only the
  // FIRST message of a conversation may carry a title.
  const firstMessage = ev.text || clockTitle(new Date(ev.receivedAt || Date.now()))
  const ensured = await env.hostCall('ensureSessionDir', {
    sessionId,
    ...(isNewSession ? { firstMessage } : {}),
    permissionMode: { approvals: 'auto' },
  })
  const runSessionId = String(ensured?.sessionId || sessionId)
  if (runSessionId !== sessionId) {
    log(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
    await env.rememberSession?.(sessionKey, runSessionId)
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
        const buf = await env.download({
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

  await env.writeSession?.(runSessionId, {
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

  // "typing…" in the QQ client while the agent works (C2C only).
  try { env.startTyping?.(bot, ev, runSessionId) } catch { /* decoration */ }

  let goal = ev.text
  if (!goal && ev.attachments.length > 0 && attachments.length === 0) {
    goal = mediaGoal(ev.attachments.map((a) => `${KIND_LABEL[kindOfAttachment(a.contentType)] || '[附件]'} ${a.name || ''}`.trim()))
  }
  if (failedLabels.length > 0) goal += `\n（附件下载失败：${failedLabels.join('、')}）`

  const opts = { sessionId: runSessionId, goal, permissionMode: { approvals: 'auto' } }
  if (attachments.length > 0) opts.attachments = attachments
  const res = await env.runSerialized(runSessionId, () => env.hostCall('agentRun', opts))
  if (res && res.ok === false) {
    log(`agentRun failed: ${truncateReason(res.message)}`)
    return { action: 'run-failed', sessionId: runSessionId }
  }
  return { action: 'delivered', sessionId: runSessionId }
}
