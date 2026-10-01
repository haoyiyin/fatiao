// phone/twiml.js — the call script, built here and handed to Twilio inline.
//
// Passing the TwiML in the create-call request (instead of pointing Twilio at a URL) is
// what makes outbound calling work with no public endpoint at all: the instructions are
// complete before the call starts. That also fixes the shape of the feature — everything
// a call does is decided up front (speak, or bridge two legs), and nothing is decided
// while the call is live.

const RECORDING_NOTICE = '本通话会被录音。'

export function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function say(text, voice) {
  return `<Say language="${escapeXml(voice.language)}" voice="${escapeXml(voice.voice)}">${escapeXml(text)}</Say>`
}

/**
 * Speak one announcement, then hang up. `record` only affects billing/legal posture — the
 * caller decides; the notice is spoken first so the person hears it before the content.
 */
export function speakTwiml({ text, voice, record = false }) {
  const parts = ['<Response>']
  if (record) parts.push(say(RECORDING_NOTICE, voice), '<Pause length="1"/>')
  parts.push(say(text, voice))
  parts.push('<Pause length="1"/>', '<Hangup/>', '</Response>')
  return parts.join('')
}

/**
 * Bridge two legs: the callee of THIS call (the number we dialed first, usually the
 * user's own phone) gets an optional notice, then Twilio connects them to `to` with the
 * virtual number as caller ID. `callerId` must be a voice-capable number on the account.
 */
export function connectTwiml({ to, callerId, voice, notice = '' }) {
  const parts = ['<Response>']
  if (notice) parts.push(say(notice, voice), '<Pause length="1"/>')
  parts.push(
    `<Dial callerId="${escapeXml(callerId)}" timeout="45" answerOnBridge="true">${escapeXml(to)}</Dial>`,
    '</Response>',
  )
  return parts.join('')
}

/**
 * How many SMS segments a body will cost. GSM-7 (ASCII) is 160 chars for one segment and
 * 153 per extra; anything non-ASCII falls to UCS-2 (70 / 67). This is an estimate for the
 * guard rail — the authoritative count comes back from Twilio as `num_segments`.
 */
export function estimateSegments(text) {
  const s = String(text ?? '')
  if (!s.length) return 1
  // eslint-disable-next-line no-control-regex
  const ascii = /^[\x00-\x7F]*$/.test(s)
  const single = ascii ? 160 : 70
  const multi = ascii ? 153 : 67
  if (s.length <= single) return 1
  return Math.ceil(s.length / multi)
}

export const RECORDING_NOTICE_TEXT = RECORDING_NOTICE
