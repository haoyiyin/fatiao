import * as net from 'node:net'
import * as tls from 'node:tls'
import type { Observation } from './types'

// ── Constants ──
const TIMEOUT_MS = 30_000
const MAX_SUBJECT = 998
const MAX_BODY = 256 * 1024

// ── Types ──
interface MailArgs {
  host: string
  port: number
  user: string
  password: string
  to: string
  subject: string
  body: string
  secure?: boolean
  tlsInsecure?: boolean
}

// ── Helpers ──
function b64(s: string): string {
  return Buffer.from(s, 'utf-8').toString('base64')
}

/** Reject fields containing CR, LF, or null — SMTP injection guard */
function assertNoControl(field: string, name: string): Observation | null {
  if (/[\r\n\0]/.test(field)) return { ok: false, message: `${name} contains illegal characters` }
  return null
}

/** Encode non-ASCII subject per RFC 2047 */
function encodeSubject(subject: string): string {
  if (/^[\x00-\x7F]*$/.test(subject)) return subject
  return `=?UTF-8?B?${b64(subject)}?=`
}

/** Read a complete SMTP response (handles multiline NNN-... NNN ...) */
function readResponse(sock: net.Socket): Promise<{ code: number; lines: string[] }> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf-8')
      const lines = buf.split('\r\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (line.length >= 4 && line[3] === ' ') {
          sock.removeListener('data', onData)
          sock.removeListener('error', onErr)
          resolve({ code: parseInt(line.substring(0, 3), 10), lines: lines.slice(0, i + 1) })
          return
        }
      }
    }
    const onErr = (err: Error) => {
      sock.removeListener('data', onData)
      reject(err)
    }
    sock.on('data', onData)
    sock.once('error', onErr)
  })
}

function sendCommand(sock: net.Socket, cmd: string): Promise<{ code: number; lines: string[] }> {
  sock.write(cmd + '\r\n')
  return readResponse(sock)
}

function isPositive(code: number): boolean {
  return code >= 200 && code < 400
}

// ── SMTP session ──
async function smtpSession(args: MailArgs): Promise<Observation> {
  const { host, port, user, password, to, subject, body, tlsInsecure } = args
  const useTls = args.secure ?? (port === 465)

  // Reject CRLF / null injection in header/command fields
  const injectionErr =
    assertNoControl(host, 'host') ||
    assertNoControl(user, 'user') ||
    assertNoControl(password, 'password') ||
    assertNoControl(to, 'to') ||
    assertNoControl(subject, 'subject')
  if (injectionErr) return injectionErr

  // Validate lengths
  if (subject.length > MAX_SUBJECT) {
    return { ok: false, message: `subject exceeds ${MAX_SUBJECT} chars` }
  }
  if (body.length > MAX_BODY) {
    return { ok: false, message: `body exceeds ${MAX_BODY} bytes` }
  }

  return new Promise((resolve) => {
    let socket: net.Socket
    try {
      socket = useTls
        ? tls.connect({ host, port, rejectUnauthorized: !tlsInsecure })
        : net.connect({ host, port })
    } catch (e) {
      resolve({ ok: false, message: e instanceof Error ? e.message : String(e) })
      return
    }

    socket.setTimeout(TIMEOUT_MS)
    let finished = false

    const done = (result: Observation) => {
      if (finished) return
      finished = true
      if (!socket.destroyed) {
        try { socket.write('QUIT\r\n') } catch { /* ignore */ }
        socket.end()
        socket.destroy()
      }
      resolve(result)
    }

    socket.once('error', (err) => done({ ok: false, message: err.message }))
    socket.once('timeout', () => done({ ok: false, message: 'SMTP connection timed out' }))

    socket.once('connect', async () => {
      try {
        // 1. Read greeting
        let resp = await readResponse(socket)
        if (!isPositive(resp.code)) {
          return done({ ok: false, message: `SMTP greeting error: ${resp.code}` })
        }

        // 2. EHLO
        resp = await sendCommand(socket, 'EHLO fatiao')
        if (!isPositive(resp.code)) {
          return done({ ok: false, message: `EHLO failed: ${resp.code}` })
        }

        const ehloLines = resp.lines.join('\n')

        // 3. STARTTLS if plain connection and server supports it
        if (!useTls && ehloLines.includes('STARTTLS')) {
          resp = await sendCommand(socket, 'STARTTLS')
          if (resp.code !== 220) {
            return done({ ok: false, message: `STARTTLS rejected: ${resp.code}` })
          }

          // Upgrade to TLS over existing socket
          const tlsSocket = tls.connect({
            socket,
            host,
            rejectUnauthorized: !tlsInsecure,
          })

          await new Promise<void>((res, rej) => {
            tlsSocket.once('secureConnect', res)
            tlsSocket.once('error', rej)
          })

          // Transfer timeout and error handling to upgraded socket
          tlsSocket.setTimeout(TIMEOUT_MS)
          tlsSocket.once('error', (err) => done({ ok: false, message: err.message }))
          tlsSocket.once('timeout', () => done({ ok: false, message: 'SMTP connection timed out' }))

          socket = tlsSocket

          // Re-EHLO after STARTTLS
          resp = await sendCommand(socket, 'EHLO fatiao')
          if (!isPositive(resp.code)) {
            return done({ ok: false, message: `EHLO after STARTTLS failed: ${resp.code}` })
          }
        }

        // 4. AUTH LOGIN
        resp = await sendCommand(socket, 'AUTH LOGIN')
        if (resp.code !== 334) {
          return done({ ok: false, message: `AUTH LOGIN not supported: ${resp.code}` })
        }

        resp = await sendCommand(socket, b64(user))
        if (resp.code !== 334) {
          return done({ ok: false, message: 'SMTP auth rejected (user)' })
        }

        resp = await sendCommand(socket, b64(password))
        if (resp.code !== 235) {
          return done({ ok: false, message: 'SMTP auth failed (password)' })
        }

        // 5. MAIL FROM
        resp = await sendCommand(socket, `MAIL FROM:<${user}>`)
        if (!isPositive(resp.code)) {
          return done({ ok: false, message: `MAIL FROM rejected: ${resp.code}` })
        }

        // 6. RCPT TO
        resp = await sendCommand(socket, `RCPT TO:<${to}>`)
        if (!isPositive(resp.code)) {
          return done({ ok: false, message: `RCPT TO rejected: ${resp.code}` })
        }

        // 7. DATA
        resp = await sendCommand(socket, 'DATA')
        if (resp.code !== 354) {
          return done({ ok: false, message: `DATA rejected: ${resp.code}` })
        }

        // Build and send email
        const emailContent = [
          `From: <${user}>`,
          `To: <${to}>`,
          `Subject: ${encodeSubject(subject)}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64',
          '',
          b64(body),
          '.',
          '',
        ].join('\r\n')

        socket.write(emailContent)

        resp = await readResponse(socket)
        if (!isPositive(resp.code)) {
          return done({ ok: false, message: `Send failed: ${resp.code}` })
        }

        done({ ok: true })
      } catch (e) {
        done({ ok: false, message: e instanceof Error ? e.message : String(e) })
      }
    })
  })
}

/** mail.send — SMTP AUTH LOGIN, plain text. TLS verified by default;
 *  set tlsInsecure: true to skip cert validation (dangerous, self-signed only). */
export async function mailSendTool(args: unknown): Promise<Observation> {
  return smtpSession(args as MailArgs)
}
