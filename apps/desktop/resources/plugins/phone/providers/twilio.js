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

const API_BASE = 'https://api.twilio.com/2010-04-01'

/**
 * Twilio error codes a beginner actually hits, with the sentence that unblocks them.
 * Anything else is surfaced verbatim (code + upstream text) — never swallowed.
 */
const ERROR_HINTS = {
  20003: '账号或密钥不对：检查 Account SID 和 Auth Token（Auth Token 被重置过的话要重新复制）。',
  20404: 'Twilio 说找不到这个资源（号码或消息 id）。',
  21211: '收件人号码格式不对，要用国际格式，例如 +8613800138000。',
  21214: '这个「发信号码」不能发短信，换一个号码或去 Twilio 确认它的短信能力。',
  21606: '发信号码不是这个账号的号码。',
  21608: '试用账号只能发给你在 Twilio 验证过的号码：先去控制台验证这个手机号。',
  21610: '对方已经退订（回 STOP 过的号码收不到短信）。',
  21612: '这个号码无法从当前线路发出，Twilio 不支持这条路由。',
  21614: '这个号码不是手机号，收不了短信。',
  13224: '主叫号码没有语音能力，换一个号码。',
  21215: '国际通话被账号的权限限制挡下了。',
}

export class TwilioError extends Error {
  constructor(message, { code = null, status = null, moreInfo = '' } = {}) {
    super(message)
    this.name = 'TwilioError'
    this.code = code
    this.status = status
    this.moreInfo = moreInfo
  }
}

function hintFor(code, upstreamMessage) {
  const hint = code && ERROR_HINTS[code]
  const tail = upstreamMessage ? `（Twilio 原文：${upstreamMessage}）` : ''
  return hint ? `${hint}${code ? ` [${code}]` : ''}${tail}` : `${upstreamMessage || 'Twilio 请求失败'}${code ? ` [${code}]` : ''}`
}

/**
 * @param {{accountSid: string, user: string, secret: string}} credentials
 * @param {{fetchImpl?: typeof fetch}} [opts]
 */
export function createTwilioProvider(credentials, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const { accountSid, user, secret } = credentials
  if (!accountSid || !user || !secret) throw new TwilioError('缺少 Twilio 凭证')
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
      throw new TwilioError(`连不上 Twilio：${err instanceof Error ? err.message : String(err)}`)
    }
    if (expect === 'buffer') {
      if (!res.ok) throw new TwilioError(`下载录音失败（HTTP ${res.status}）`, { status: res.status })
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
      const message = body ? hintFor(code, body.message) : `Twilio 返回 HTTP ${res.status}（响应不是 Twilio 的错误格式，可能是网络/代理问题）`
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
        errorMessage: m?.error_message ?? '',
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
        errorMessage: m.error_message ?? '',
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
        errorMessage: c?.error_message ?? '',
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
