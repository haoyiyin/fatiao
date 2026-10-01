// phone/providers/twilio.js — the Twilio REST adapter.
//
// Plain ESM + global fetch (Electron main has it). Everything HTTP lives here so the
// pack's tools stay about intent, and so the selfcheck can inject a fake fetch instead of
// touching the network.
//
// Only two things are needed to start: an Account SID and either an Auth Token or an API
// Key. Both arrive as `{accountSid, user, secret}` from config.credentialsOf().
//
// Endpoints used (2010-04-01):
//   GET  /Accounts/{sid}.json                     — verify + account name/type
//   GET  /Accounts/{sid}/Balance.json             — balance (shown in the panel)
//   GET  /Accounts/{sid}/IncomingPhoneNumbers.json— the numbers the account owns
//   POST /Accounts/{sid}/Messages.json            — send SMS
//   GET  /Accounts/{sid}/Messages.json            — sent *and* received (inbound included)
//   GET  /Accounts/{sid}/Messages/{sid}.json      — delivery status / error code
//   POST /Accounts/{sid}/Calls.json               — place a call (inline TwiML: no public URL)
//   GET  /Accounts/{sid}/Calls/{sid}.json         — call status / duration / price
//   POST /Accounts/{sid}/Calls/{sid}.json         — hang up
//   GET  /Accounts/{sid}/Recordings.json          — recordings of one call
//   GET  /Accounts/{sid}/Recordings/{sid}.wav     — download (auth required)

import { lookup, t, normalizeLocale } from '../i18n.js'

const API_BASE = 'https://api.twilio.com/2010-04-01'

/**
 * Twilio error codes a beginner actually hits. The sentences live in the pack's
 * locales.json under `twilio.h<code>` (so they follow the locale); the codes
 * listed here are the ones we ship a human sentence for. Anything else is
 * surfaced verbatim (code + upstream text) — never swallowed.
 *
 * 30034/30006/30007 come from a real trial-account run: a US long code cannot
 * deliver application-to-person SMS until A2P 10DLC registration is approved,
 * so an undelivered message used to show an EMPTY reason. The message mapping
 * below now always composes a reason from the code.
 */
export const KNOWN_ERROR_CODES = [
  20003, 20404, 21211, 21214, 21606, 21608, 21610, 21612, 21614, 13224, 21215, 30034, 30006, 30007,
]

export class TwilioError extends Error {
  constructor(message, { code = null, status = null, moreInfo = '' } = {}) {
    super(message)
    this.name = 'TwilioError'
    this.code = code
    this.status = status
    this.moreInfo = moreInfo
  }
}

function hintFor(code, upstreamMessage, locale) {
  const hint = code ? lookup(`twilio.h${code}`, locale) : null
  const tail = upstreamMessage ? t('twilio.upstream', { message: upstreamMessage }, locale) : ''
  return hint
    ? `${hint}${code ? ` [${code}]` : ''}${tail}`
    : `${upstreamMessage || t('twilio.requestFailed', null, locale)}${code ? ` [${code}]` : ''}`
}

/**
 * The reason stored on a record when Twilio reports an error code but no
 * error_message. A real trial-account US send came back exactly like that:
 * status=undelivered, error_code=30034, error_message=null, and the pack's
 * record showed an EMPTY reason (the user saw a failure with no explanation).
 * Never empty when a code is present: prefer the upstream sentence, else the
 * code's human hint, else the bare code.
 */
export function composeErrorReason(code, upstreamMessage, locale = 'zh') {
  const upstream = String(upstreamMessage ?? '').trim()
  if (upstream) return upstream
  if (code) return lookup(`twilio.h${code}`, locale) || t('twilio.errorCodeOnly', { code }, locale)
  return ''
}

/**
 * The console pages this pack links out to. The pack itself neither buys numbers nor walks a
 * beginner through credential reset, so it hands the person the provider's own page. Kept as
 * a static export so the pages are reachable BEFORE credentials exist — the whole point of
 * "buy a number" is the state where the account has none. A different upstream supplies its
 * own table and the UI never opens a URL that came from a caller.
 */
export const TWILIO_LINKS = {
  provider: 'Twilio',
  buyNumber: 'https://console.twilio.com/us1/develop/phone-numbers/manage/search',
  numbers: 'https://console.twilio.com/us1/develop/phone-numbers/manage/incoming',
  credentials: 'https://console.twilio.com/us1/account/keys-credentials/api-keys',
}

/**
 * @param {{accountSid: string, user: string, secret: string}} credentials
 * @param {{fetchImpl?: typeof fetch, locale?: string}} [opts]
 */
export function createTwilioProvider(credentials, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const locale = normalizeLocale(opts.locale) || 'zh'
  const { accountSid, user, secret } = credentials
  if (!accountSid || !user || !secret) throw new TwilioError(t('twilio.missingCreds', null, locale))
  const authHeader = `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`

  async function request(path, { method = 'GET', form = null, expect = 'json' } = {}) {
    const url = `${API_BASE}/Accounts/${accountSid}${path}`
    let res
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          authorization: authHeader,
          accept: expect === 'json' ? 'application/json' : '*/*',
          ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
      })
    } catch (err) {
      throw new TwilioError(t('twilio.connectFailed', { message: err instanceof Error ? err.message : String(err) }, locale))
    }
    if (expect === 'buffer') {
      if (!res.ok) throw new TwilioError(t('twilio.downloadHttp', { status: res.status }, locale), { status: res.status })
      return Buffer.from(await res.arrayBuffer())
    }
    const text = await res.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (!res.ok) {
      const code = body?.code ?? null
      // A gateway/HTML error page has no Twilio body: the HTTP status is then the only
      // diagnostic we have, so it must not be swallowed into a generic sentence.
      const message = body ? hintFor(code, body.message, locale) : t('twilio.http', { status: res.status }, locale)
      throw new TwilioError(message, { code, status: res.status, moreInfo: body?.more_info ?? '' })
    }
    return body
  }

  function qs(params) {
    const search = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue
      search.set(k, String(v))
    }
    const s = search.toString()
    return s ? `?${s}` : ''
  }

  return {
    id: 'twilio',

    /** The pages the pack links out to; the static table is exported above. */
    links: TWILIO_LINKS,

    /** One authenticated call that proves the credentials and describes the account. */
    async verify() {
      const account = await request(`.json`)
      const type = String(account?.type ?? '')
      return {
        ok: true,
        accountName: account?.friendly_name ?? '',
        status: account?.status ?? '',
        isTrial: type.toLowerCase() === 'trial',
        accountType: type,
      }
    },

    async balance() {
      const b = await request(`/Balance.json`)
      return { balance: b?.balance ?? '', currency: b?.currency ?? '' }
    },

    async listIncomingNumbers() {
      const body = await request(`/IncomingPhoneNumbers.json${qs({ PageSize: 200 })}`)
      return (body?.incoming_phone_numbers ?? []).map((n) => ({
        phone: n.phone_number,
        label: n.friendly_name ?? '',
        canSms: !!n.capabilities?.sms,
        canCall: !!n.capabilities?.voice,
      }))
    },

    async sendSms({ from, to, body }) {
      const msg = await request(`/Messages.json`, {
        method: 'POST',
        form: { To: to, From: from, Body: body },
      })
      return {
        sid: msg?.sid ?? '',
        status: msg?.status ?? 'queued',
        segments: msg?.num_segments ?? null,
        price: msg?.price ?? null,
      }
    },

    async getMessage(sid) {
      const m = await request(`/Messages/${sid}.json`)
      return {
        sid: m?.sid ?? sid,
        status: m?.status ?? '',
        errorCode: m?.error_code ?? null,
        // Raw upstream text only: the reason is composed when it is SHOWN, so a stored record
        // never keeps the language it happened to be fetched in.
        errorRaw: m?.error_message ?? '',
        price: m?.price ?? null,
        segments: m?.num_segments ?? null,
      }
    },

    /**
     * Messages to/from one number. `sinceIso` (YYYY-MM-DD) is Twilio's day-granularity
     * filter — we still re-filter locally on exact timestamps, so a day boundary can only
     * ever give us extra rows to compare, never a missed message.
     */
    async listMessages({ to, sinceIso, pageSize = 50 }) {
      const body = await request(`/Messages.json${qs({ To: to, 'DateSent>': sinceIso, PageSize: pageSize })}`)
      return (body?.messages ?? []).map((m) => ({
        sid: m.sid,
        direction: m.direction === 'inbound' ? 'in' : 'out',
        ourNumber: m.direction === 'inbound' ? m.to : m.from,
        peer: m.direction === 'inbound' ? m.from : m.to,
        text: m.body ?? '',
        status: m.status ?? '',
        errorCode: m.error_code ?? null,
        // Same rule as getMessage: raw upstream text, composed when the record is shown.
        errorRaw: m?.error_message ?? '',
        price: m.price ?? null,
        segments: m.num_segments ?? null,
        at: Date.parse(m.date_sent || m.date_created || '') || Date.now(),
      }))
    },

    async placeCall({ from, to, twiml, record = false, ringSeconds = 30 }) {
      const call = await request(`/Calls.json`, {
        method: 'POST',
        form: {
          To: to,
          From: from,
          Twiml: twiml,
          Timeout: String(Math.max(5, Math.min(120, Math.round(ringSeconds)))),
          Record: record ? 'true' : 'false',
        },
      })
      return { sid: call?.sid ?? '', status: call?.status ?? 'queued' }
    },

    async getCall(sid) {
      const c = await request(`/Calls/${sid}.json`)
      return {
        sid: c?.sid ?? sid,
        status: c?.status ?? '',
        durationSeconds: c?.duration ? Number(c.duration) : null,
        errorCode: c?.error_code ?? null,
        errorRaw: c?.error_message ?? '',
        price: c?.price ?? null,
        answeredBy: c?.answered_by ?? '',
        to: c?.to ?? '',
        from: c?.from ?? '',
      }
    },

    async listCalls({ pageSize = 50, startIso = '' } = {}) {
      const body = await request(`/Calls.json${qs({ PageSize: pageSize, 'StartTime>': startIso })}`)
      return (body?.calls ?? []).map((c) => ({
        sid: c.sid,
        direction: c.direction === 'inbound' ? 'in' : 'out',
        peer: c.direction === 'inbound' ? c.from : c.to,
        ourNumber: c.direction === 'inbound' ? c.to : c.from,
        status: c.status ?? '',
        durationSeconds: c.duration ? Number(c.duration) : null,
        price: c.price ?? null,
        at: Date.parse(c.start_time || c.date_created || '') || Date.now(),
      }))
    },

    async endCall(sid) {
      const c = await request(`/Calls/${sid}.json`, { method: 'POST', form: { Status: 'completed' } })
      return { sid: c?.sid ?? sid, status: c?.status ?? 'completed' }
    },

    async listRecordings(callSid) {
      const body = await request(`/Recordings.json${qs({ CallSid: callSid, PageSize: 20 })}`)
      return (body?.recordings ?? []).map((r) => ({
        sid: r.sid,
        durationSeconds: r.duration ? Number(r.duration) : null,
        at: Date.parse(r.date_created || '') || Date.now(),
      }))
    },

    /** `format` = 'wav' (playable everywhere) or 'mp3'. */
    async downloadRecording(recordingSid, format = 'wav') {
      return request(`/Recordings/${recordingSid}.${format}`, { expect: 'buffer' })
    },
  }
}
