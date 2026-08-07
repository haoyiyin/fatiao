/**
 * IMAP polling engine — checks inbox for new mail every POLL_INTERVAL_MS.
 *
 * ## Cursor persistence
 *
 * The UID cursor is stored per-IMAP-account in `{dataRoot}/pi/imap-cursor.json`:
 *   { "lastUid": number }
 *
 * This is a small file kept alongside imap.json so the cursor survives restarts.
 * We chose a separate file (not hooks.json configState) because the cursor is
 * per-IMAP-account, not per-hook — multiple hooks can share one IMAP config.
 *
 * ## Design
 *
 * - Idempotent start/stop: calling start multiple times is safe (no-op);
 *   stop clears the timer.
 * - Config missing or no enabled imap hooks → poller idles (no connect attempts).
 * - Errors (auth, network, etc) are logged via the `onError` callback and hooks
 *   are marked `lastStatus:'fail'`; the poller continues on next tick.
 * - New mail detection: UID > cursor.lastUid → emit payload, advance cursor.
 * - Payload: { from, subject, date, textPreview } — textPreview truncated to 8KB,
 *   no attachments fetched.
 * - Password never logged.
 */

import { join } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import type { ImapConfig } from './imapConfig'
import type { Hook } from './hooksStore'
import { markHookFired, listHooks } from './hooksStore'

// ── Constants ──

/** Polling interval in milliseconds. */
const POLL_INTERVAL_MS = 60_000

/** Maximum size of textPreview in bytes (8 KB). */
const MAX_PREVIEW_BYTES = 8192

// ── Types ──

export interface NewMailPayload {
  from: string
  subject: string
  date: string
  textPreview?: string
}

export interface ImapPollerCallbacks {
  /** Return the current IMAP config, or null if not configured. */
  getConfig: () => ImapConfig | null
  /** Called for each new mail found. */
  onNewMail: (hook: Hook, payload: NewMailPayload) => void
  /** Log / error reporting. */
  onError: (hookId: string, message: string) => void
}

interface CursorData {
  lastUid: number
}

// ── State ──

let pollTimer: ReturnType<typeof setInterval> | null = null
let dataRoot: string | null = null
/** In-flight promise — prevents overlapping polls when a poll takes > POLL_INTERVAL_MS. */
let pollInFlight: Promise<void> | null = null

// ── Cursor persistence ──

function setImapDataRootForPoller(root: string): void {
  dataRoot = root
}

function cursorFilePath(): string {
  if (!dataRoot) throw new Error('IMAP poller dataRoot not set')
  return join(dataRoot, 'pi', 'imap-cursor.json')
}

function readCursor(): CursorData | null {
  const fp = cursorFilePath()
  try {
    if (!existsSync(fp)) return null
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw) as unknown
    if (!json || typeof json !== 'object') return null
    const o = json as Record<string, unknown>
    if (typeof o.lastUid !== 'number' || o.lastUid < 0) return null
    return { lastUid: o.lastUid }
  } catch {
    return null
  }
}

function writeCursor(cursor: CursorData): void {
  const root = dataRoot
  if (!root) return
  const dir = join(root, 'pi')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(cursorFilePath(), JSON.stringify(cursor, null, 2), 'utf-8')
}

// ── MIME helpers ──

/** Extract the text/plain body from a raw RFC822 message source.
 *  Handles multipart (with boundary) and single-part messages. */
function extractTextPreview(source: string): string {
  // Try multipart first: find boundary and extract text/plain part
  const boundaryMatch = source.match(/boundary="([^"]+)"/i)
  if (boundaryMatch) {
    const boundary = boundaryMatch[1]
    // Split by '--' + boundary (part delimiter), skip the preamble before first boundary
    const parts = source.split('--' + boundary)
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]
      // Stop at closing boundary (ends with '--')
      if (part.startsWith('--')) break
      if (/content-type:\s*text\/plain/i.test(part)) {
        const bodyStart = part.indexOf('\r\n\r\n')
        if (bodyStart >= 0) return part.slice(bodyStart + 4).trim()
        const bodyStartLf = part.indexOf('\n\n')
        if (bodyStartLf >= 0) return part.slice(bodyStartLf + 2).trim()
      }
    }
  }

  // Non-multipart: body starts after blank line separating headers from body
  const bodyStart = source.indexOf('\r\n\r\n')
  if (bodyStart >= 0) return source.slice(bodyStart + 4).trim()
  const bodyStartLf = source.indexOf('\n\n')
  if (bodyStartLf >= 0) return source.slice(bodyStartLf + 2).trim()

  return ''
}

// ── Poll logic ──

async function pollOnce(callbacks: ImapPollerCallbacks): Promise<void> {
  const cfg = callbacks.getConfig()
  if (!cfg) return // No config — idle

  // Find enabled IMAP hooks
  const imapHooks = listHooks().filter(
    (h) => h.enabled && h.source.kind === 'imap',
  )
  if (imapHooks.length === 0) return // No enabled IMAP hooks — idle

  // Dynamically import imapflow (only loaded when actually needed)
  let ImapFlow: typeof import('imapflow').ImapFlow
  try {
    const mod = await import('imapflow')
    ImapFlow = mod.ImapFlow
  } catch (err) {
    const msg = `imapflow 模块加载失败: ${err instanceof Error ? err.message : String(err)}`
    callbacks.onError(imapHooks[0].id, msg)
    for (const h of imapHooks) markHookFired(h.id, 'fail')
    return
  }

  const cursor = readCursor()
  const lastUid = cursor?.lastUid ?? 0

  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 993,
    auth: {
      user: cfg.user,
      pass: cfg.password,
    },
    logger: false,
  })

  try {
    await client.connect()
    const mailbox = await client.mailboxOpen('INBOX')
    if (!mailbox) return // Could not open mailbox

    // Fetch metadata for new messages.
    // imapflow fetchAll returns an array so we can iterate freely.
    let messages: Array<{ uid: number; envelope: unknown; seq: number }>

    if (lastUid === 0) {
      // First poll ever: only fetch the single latest message to avoid flooding
      if (mailbox.exists === 0) return // Empty mailbox
      messages = (await client.fetchAll(
        `${mailbox.exists}`,
        { uid: true, envelope: true },
      )) as Array<{ uid: number; envelope: unknown; seq: number }>
    } else {
      // Fetch all messages with UID > lastUid
      try {
        messages = (await client.fetchAll(
          { uid: `${lastUid + 1}:*` },
          { uid: true, envelope: true },
        )) as Array<{ uid: number; envelope: unknown; seq: number }>
      } catch {
        // UID range invalid (e.g. all messages expired) — reset cursor
        writeCursor({ lastUid: 0 })
        return
      }
    }

    if (messages.length === 0) return

    // Sort by UID ascending
    messages.sort((a, b) => a.uid - b.uid)

    let maxUid = lastUid

    for (const msg of messages) {
      if (msg.uid <= lastUid) continue

      const env = msg.envelope as {
        from?: Array<{ address?: string; name?: string }>
        subject?: string
        date?: Date | string
      }

      const fromAddr =
        env?.from?.[0]?.address ?? env?.from?.[0]?.name ?? '(unknown)'
      const subject = env?.subject ?? '(no subject)'
      const date =
        env?.date instanceof Date
          ? env.date.toISOString()
          : typeof env?.date === 'string'
            ? env.date
            : new Date().toISOString()

      // Try to get a text/plain preview for this message
      let textPreview: string | undefined
      try {
        const full = await client.fetchOne(msg.seq, { source: true })
        if (full) {
          const src =
            full.source instanceof Buffer
              ? full.source.toString('utf-8')
              : typeof full.source === 'string'
                ? full.source
                : ''
          const extracted = extractTextPreview(src)
          if (extracted) {
            textPreview = extracted.slice(0, MAX_PREVIEW_BYTES)
          }
        }
      } catch {
        // text preview is best-effort
      }

      const payload: NewMailPayload = {
        from: fromAddr,
        subject,
        date,
        ...(textPreview ? { textPreview } : {}),
      }

      // Fire for each enabled IMAP hook
      for (const hook of imapHooks) {
        callbacks.onNewMail(hook, payload)
      }

      if (msg.uid > maxUid) maxUid = msg.uid
    }

    // Persist new cursor
    if (maxUid > lastUid) {
      writeCursor({ lastUid: maxUid })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Never log password
    const safeMsg = msg.replace(/pass(word)?\s*[=:]\s*\S+/gi, 'pass=***')
    const hookId = imapHooks[0]?.id ?? ''
    callbacks.onError(hookId, `IMAP 轮询错误: ${safeMsg}`)
    for (const h of imapHooks) markHookFired(h.id, 'fail')
  } finally {
    try {
      await client.logout()
    } catch {
      // ignore logout errors
    }
  }
}

// ── Public API ──

export function startImapPolling(callbacks: ImapPollerCallbacks): void {
  if (pollTimer) return // Already running

  // Do an immediate first poll, then every POLL_INTERVAL_MS
  pollInFlight = pollOnce(callbacks).finally(() => {
    pollInFlight = null
  })

  pollTimer = setInterval(() => {
    // Skip this tick if the previous poll is still in flight (overlap guard)
    if (pollInFlight) return
    pollInFlight = pollOnce(callbacks).finally(() => {
      pollInFlight = null
    })
  }, POLL_INTERVAL_MS)
}

export function stopImapPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  pollInFlight = null
}

export function setImapPollerDataRoot(root: string): void {
  setImapDataRootForPoller(root)
}
