// phone/providers/mock.js — an in-memory stand-in for the Twilio adapter.
//
// Used by two things, and both matter:
//   1. the selfchecks, which must drive the real tool path (tools → provider → store)
//      without touching the network or the user's Twilio account;
//   2. `FATIAO_PHONE_PROVIDER=mock` on a dev box, so the panel and the call/SMS flows can
//      be exercised end to end before any credential exists.
//
// It is deliberately NOT a fake-success stub: sendSms reports segment counts, a queued
// message only becomes `delivered` when the test advances it, and placeCall can be told to
// fail, so a selfcheck can assert the error path too.

import { estimateSegments } from '../twiml.js'

let seq = 0
function nextSid(prefix) {
  seq += 1
  return `${prefix}${String(seq).padStart(4, '0')}`
}

/** Same shape as the real adapter so the page renders identically in mock mode. */
export const MOCK_LINKS = {
  provider: 'Mock',
  buyNumber: 'https://example.com/mock/buy-number',
  numbers: 'https://example.com/mock/numbers',
  credentials: 'https://example.com/mock/credentials',
}

export function createMockProvider(opts = {}) {
  const state = {
    messages: new Map(),
    calls: new Map(),
    recordings: new Map(),
    /** Test fixture: inbound messages the poller should discover. */
    inbound: [],
    failWith: opts.failWith ?? null,
    balance: opts.balance ?? '20.00',
    isTrial: opts.isTrial ?? false,
    numbers: opts.numbers ?? [
      { phone: '+15550001111', label: '测试号码一', canSms: true, canCall: true },
      { phone: '+15550002222', label: '测试号码二', canSms: true, canCall: true },
    ],
  }

  function maybeFail() {
    if (state.failWith) {
      const err = new Error(state.failWith)
      err.name = 'TwilioError'
      err.code = 21211
      throw err
    }
  }

  /**
   * Twilio answers newest-first, honours PageSize and hands back a cursor; the fixture has to
   * behave the same way or the history walk's "one page per check" cannot be tested here.
   */
  async function listMessagesPage({ to, sinceIso, throughIso, pageToken, pageSize = 50 }) {
    maybeFail()
    const since = sinceIso ? Date.parse(`${sinceIso}T00:00:00Z`) : 0
    const through = throughIso ? Date.parse(`${throughIso}T00:00:00Z`) + 86400_000 : Infinity
    const all = [...state.messages.values(), ...state.inbound]
      .filter((m) => m.ourNumber === to && m.at >= since && m.at < through)
      .sort((a, b) => b.at - a.at)
    const offset = Number(String(pageToken || '').replace(/^off/, '')) || 0
    const page = all.slice(offset, offset + pageSize)
    const next = offset + page.length < all.length ? `off${offset + page.length}` : null
    return { messages: page, nextToken: next }
  }

  async function listMessages(opts) {
    return (await listMessagesPage(opts)).messages
  }


  return {
    listMessagesPage,
    listMessages,
    id: 'mock',
    __state: state,

    /** Same shape as the real adapter, from the static table above. */
    links: MOCK_LINKS,

    /** Fixture hook: make the next poll see a received message. */
    __injectInbound({ to, from, text, at = Date.now(), sid = null }) {
      const msg = {
        sid: sid || nextSid('SMIN'),
        direction: 'in',
        ourNumber: to,
        peer: from,
        text,
        status: 'received',
        errorCode: null,
        errorRaw: '',
        price: null,
        segments: 1,
        at,
      }
      state.inbound.push(msg)
      return msg
    },

    /** Test hook: flip a queued outbound message/call to its final state. */
    __settle(sid, patch) {
      const msg = state.messages.get(sid)
      if (msg) { state.messages.set(sid, { ...msg, ...patch }); return true }
      const call = state.calls.get(sid)
      if (call) { state.calls.set(sid, { ...call, ...patch }); return true }
      return false
    },

    async verify() {
      maybeFail()
      return { ok: true, accountName: 'Mock Account', status: 'active', isTrial: state.isTrial, accountType: state.isTrial ? 'Trial' : 'Full' }
    },

    async balance() {
      maybeFail()
      return { balance: state.balance, currency: 'USD' }
    },

    async listIncomingNumbers() {
      maybeFail()
      return state.numbers
    },

    async sendSms({ from, to, body }) {
      maybeFail()
      const sid = nextSid('SMOUT')
      const msg = {
        sid,
        direction: 'out',
        ourNumber: from,
        peer: to,
        text: body,
        status: 'queued',
        errorCode: null,
        errorRaw: '',
        price: null,
        segments: estimateSegments(body),
        at: Date.now(),
      }
      state.messages.set(sid, msg)
      return { sid, status: 'queued', segments: msg.segments, price: null }
    },

    async getMessage(sid) {
      maybeFail()
      const m = state.messages.get(sid)
      if (!m) throw new Error(`mock: no message ${sid}`)
      return {
        sid: m.sid,
        status: m.status,
        errorCode: m.errorCode,
        errorRaw: m.errorRaw,
        price: m.price,
        segments: m.segments,
      }
    },


    async listMessages(opts) {
      return (await listMessagesPage(opts)).messages
    },

    async placeCall({ from, to, twiml, record }) {
      maybeFail()
      const sid = nextSid('CA')
      const call = {
        sid,
        direction: 'out',
        peer: to,
        ourNumber: from,
        status: 'queued',
        durationSeconds: null,
        price: null,
        answeredBy: '',
        to,
        from,
        twiml,
        record: !!record,
        at: Date.now(),
      }
      state.calls.set(sid, call)
      return { sid, status: 'queued' }
    },

    async getCall(sid) {
      maybeFail()
      const c = state.calls.get(sid)
      if (!c) throw new Error(`mock: no call ${sid}`)
      return {
        sid: c.sid,
        status: c.status,
        durationSeconds: c.durationSeconds,
        errorCode: c.errorCode ?? null,
        errorRaw: c.errorRaw ?? '',
        price: c.price,
        answeredBy: c.answeredBy,
        to: c.to,
        from: c.from,
      }
    },

    async listCalls() {
      maybeFail()
      return [...state.calls.values()]
    },

    async endCall(sid) {
      maybeFail()
      const c = state.calls.get(sid)
      if (!c) throw new Error(`mock: no call ${sid}`)
      const next = { ...c, status: 'completed' }
      state.calls.set(sid, next)
      return { sid, status: 'completed' }
    },

    async listRecordings(callSid) {
      maybeFail()
      const rec = state.recordings.get(callSid)
      return rec ? [{ sid: rec, durationSeconds: 12, at: Date.now() }] : []
    },

    async downloadRecording(recordingSid) {
      maybeFail()
      return Buffer.from(`mock-recording:${recordingSid}`, 'utf-8')
    },
  }
}
