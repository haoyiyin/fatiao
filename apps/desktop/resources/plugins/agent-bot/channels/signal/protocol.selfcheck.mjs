// protocol.selfcheck.mjs — pure-function assertions for protocol.js + qr.js.
// No network, no filesystem. Run from the repository root:
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/protocol.selfcheck.mjs

import { createHash } from 'node:crypto'

import {
  DEFAULT_CHUNK_CHARS,
  DedupeWindow,
  ERR_RATE_LIMIT,
  ERR_SIGNAL_DOWN,
  ERR_UNTRUSTED,
  LINK_DEVICE_NAME,
  RPC_ERR_RATE_LIMIT,
  RPC_ERR_UNTRUSTED,
  RPC_ERR_USER,
  SIGNAL_CLI_VERSION,
  SLUG,
  attachmentKey,
  attachmentList,
  buildGetAttachmentParams,
  buildSendParams,
  buildTypingParams,
  attachmentFrameBytes,
  chunkText,
  classifyRpcError,
  clockTitle,
  dataMessageOf,
  envelopeId,
  inboundFileName,
  inboundText,
  isGroupMessage,
  isPhoneNumber,
  isSyncEnvelope,
  isUuid,
  kindForName,
  kindLabel,
  mediaGoal,
  normalizeNumber,
  parseAllowlist,
  parseLinkUri,
  peerInAllowlist,
  peerSafeReason,
  receiveParams,
  retryAfterMs,
  senderOf,
} from './protocol.js'
import { qrMatrix, qrMatrixText } from '../../qr.js'

let passed = 0
let fails = 0

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (ok) passed++
  else fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (cond) passed++
  else fails++
}

/** A receive notification in the shape the man page documents (automatic mode). */
function envelopeFrame(overrides = {}) {
  const envelope = {
    source: '+491711111111',
    sourceNumber: '+491711111111',
    sourceUuid: '11111111-1111-4111-8111-111111111111',
    sourceName: 'Ada',
    sourceDevice: 2,
    timestamp: 1631458508784,
    dataMessage: {
      timestamp: 1631458508784,
      message: 'hello',
      expiresInSeconds: 0,
      viewOnce: false,
      mentions: [],
      attachments: [],
      contacts: [],
    },
    ...overrides,
  }
  return { method: 'receive', params: { envelope, account: '+491700000000' } }
}

function main() {
  // ── identity ──
  assert('slug', SLUG, 'signal')
  assert('signal-cli version pin', SIGNAL_CLI_VERSION, '0.14.8')
  assert('device name shown on the phone', LINK_DEVICE_NAME, 'fatiao')

  // ── JSON-RPC error codes (SignalJsonRpcCommandHandler.java) ──
  assert('rpc codes', [RPC_ERR_USER, RPC_ERR_RATE_LIMIT, RPC_ERR_UNTRUSTED], [-1, -5, -4])
  assert('classify -5', classifyRpcError(RPC_ERR_RATE_LIMIT), ERR_RATE_LIMIT)
  assert('classify -4', classifyRpcError(RPC_ERR_UNTRUSTED), ERR_UNTRUSTED)
  assert('classify other', classifyRpcError(-1), 'E_RPC')
  assert('retryAfterMs', retryAfterMs({ results: [{ retryAfterSeconds: 3 }, { retryAfterSeconds: 10 }] }), 10000)
  assert('retryAfterMs absent', retryAfterMs({}), 0)
  assert('retryAfterMs junk', retryAfterMs(null), 0)
  // Real wire shape: the error `data` is `{response: <command result>}`
  // (SignalJsonRpcCommandHandler.getErrorDataNode) and the send result is
  // `{timestamp, results: [...]}` (SendMessageResultUtils.outputResult).
  assert(
    'retryAfterMs reads the wrapped send result',
    retryAfterMs({ response: { timestamp: 1, results: [{ type: 'RATE_LIMIT_FAILURE', retryAfterSeconds: 30 }] } }),
    30000,
  )
  assert(
    'retryAfterMs takes the largest hint in a wrapped batch',
    retryAfterMs({ response: { results: [{ retryAfterSeconds: 5 }, { retryAfterSeconds: 45 }, { type: 'SUCCESS' }] } }),
    45000,
  )
  assert('retryAfterMs ignores a wrapped success', retryAfterMs({ response: { results: [{ type: 'SUCCESS' }] } }), 0)
  // The stdout ceiling a base64 getAttachment response needs must exceed the
  // RPC default frame cap, or the frame is dropped and the fetch times out.
  assertTrue('attachmentFrameBytes covers the configured file size', attachmentFrameBytes(25) > 25 * 1024 * 1024)
  assertTrue('attachmentFrameBytes is base64-sized', attachmentFrameBytes(25) >= Math.ceil(25 * (4 / 3) * 1024 * 1024))
  assertTrue('attachmentFrameBytes has a sane default', attachmentFrameBytes(0) === attachmentFrameBytes(25))

  // ── peer-facing error text must not carry local paths ──
  assert(
    'peerSafeReason strips a quoted path',
    peerSafeReason("ENOENT: no such file or directory, stat '/Users/me/docs/report.docx'"),
    "ENOENT: no such file or directory, stat '…'",
  )
  assert('peerSafeReason strips a windows path', peerSafeReason('cannot open C:\\Users\\me\\x.txt'), 'cannot open <path>')
  assert('peerSafeReason keeps ordinary text', peerSafeReason('文件超过上限：12 字节 > 4 字节'), '文件超过上限：12 字节 > 4 字节')
  assertTrue('peerSafeReason survives junk', peerSafeReason(null) === '' && peerSafeReason(undefined) === '')

  // ── chunking ──
  assert('chunk empty', chunkText('', 10), [])
  assert('chunk short', chunkText('hello', 10), ['hello'])
  assert('chunk default size', chunkText('x'.repeat(DEFAULT_CHUNK_CHARS + 1)).length, 2)
  {
    const text = `${'a'.repeat(20)}。${'b'.repeat(20)}`
    assert('chunk prefers sentence boundary', chunkText(text, 25), [`${'a'.repeat(20)}。`, 'b'.repeat(20)])
    const long = 'c'.repeat(100)
    const out = chunkText(long, 30)
    assertTrue('chunk hard-splits when no boundary', out.length === 4 && out.every((c) => c.length <= 30))
    assertTrue('chunk never drops characters', out.join('') === long)
    const mixed = '中文。English sentence. 更多中文。混合 mixed content'
    assertTrue('chunk round-trips mixed text', chunkText(mixed, 12).join('') === mixed)
  }

  // ── dedupe ──
  {
    const d = new DedupeWindow(50)
    assertTrue('dedupe first sighting', d.isDuplicate('a') === false)
    assertTrue('dedupe second sighting', d.isDuplicate('a') === true)
    assertTrue('dedupe different key', d.isDuplicate('b') === false)
    d.clear()
    assertTrue('dedupe cleared', d.isDuplicate('a') === false)
  }

  // ── receive frames ──
  {
    const auto = receiveParams(envelopeFrame().params)
    assertTrue('receiveParams automatic mode', Boolean(auto) && auto.account === '+491700000000')
    assertTrue('receiveParams keeps the envelope', auto.envelope.timestamp === 1631458508784)

    // subscribeReceive (manual mode) wraps the payload in {subscription, result}
    const manual = receiveParams({ subscription: 0, result: envelopeFrame().params })
    assertTrue('receiveParams subscription mode', Boolean(manual) && manual.envelope.dataMessage.message === 'hello')
    assert('receiveParams junk', receiveParams({ hello: 1 }), null)
    assert('receiveParams null', receiveParams(null), null)
  }

  // ── envelope decoding ──
  {
    const env = envelopeFrame().params.envelope
    const data = dataMessageOf(env)
    assert('text of a data message', inboundText(data), 'hello')
    assertTrue('sync envelope is not inbound', isSyncEnvelope({ ...env, syncMessage: { sentMessage: {} } }) === true)
    assertTrue('plain envelope is not sync', isSyncEnvelope(env) === false)
    assertTrue('group message detected', isGroupMessage({ groupInfo: { groupId: 'g' } }) === true)
    assertTrue('direct message has no groupInfo', isGroupMessage(data) === false)

    const sender = senderOf(env)
    assert('sender peer key prefers the number', sender.peerKey, '+491711111111')
    assert('sender number', sender.number, '+491711111111')
    assert('sender name', sender.name, 'Ada')
    assert('envelope id', envelopeId(env, sender), '+491711111111:1631458508784:2')
    assert('envelope id without timestamp', envelopeId({}, sender), '')

    // A uuid-only sender (phone number hidden) must still be addressable.
    const uuidOnly = senderOf({ sourceUuid: 'abc', source: '' })
    assert('uuid-only sender', uuidOnly.peerKey, 'abc')
  }

  // ── attachments ──
  {
    const list = attachmentList({
      attachments: [
        { contentType: 'image/jpeg', filename: 'photo.jpg', id: 'abc', size: 1234 },
        { contentType: 'text/plain', id: 'def' },
        { noId: true },
        'junk',
      ],
    })
    assert('attachment list length', list.length, 2)
    assert('attachment fields', list[0], { id: 'abc', filename: 'photo.jpg', contentType: 'image/jpeg', size: 1234 })
    assert('attachment without filename', list[1].filename, '')
    assert('attachment key', attachmentKey(list[0]), 'abc:photo.jpg:1234')
    assert('attachment key is whitespace-free', attachmentKey(list[1]), 'def::0')
    assert('attachmentList tolerates junk', attachmentList({ attachments: 'nope' }), [])

    assert('kind image by content type', kindForName('', 'image/png'), 'image')
    assert('kind image by extension', kindForName('a.PNG', ''), 'image')
    assert('kind video', kindForName('clip.mov', ''), 'video')
    assert('kind audio', kindForName('note.m4a', ''), 'audio')
    assert('kind file', kindForName('deck.pptx', ''), 'file')
    assert('kind label', [kindLabel('image'), kindLabel('audio'), kindLabel('file')], ['[图片]', '[语音]', '[文件]'])

    assert('inbound name keeps the name', inboundFileName({ filename: 'a/b/照片.jpg' }, 'image', 1), '照片.jpg')
    assert('inbound name strips separators', inboundFileName({ filename: 'a\\b:c*d?.txt' }, 'file', 1), 'b_c_d_.txt')
    assert('inbound name fallback uses kind + index', inboundFileName({}, 'image', 2), 'image-2.jpg')
    assertTrue('inbound name clips length', inboundFileName({ filename: 'x'.repeat(400) }, 'file', 1).length === 120)
  }

  // ── link URI ──
  {
    const uri = 'sgnl://linkdevice?uuid=KvBEikdZXNfW4SXcNXFB&pub_key=BTKN4MZQxRHxkFQnLkYAAAAA'
    assert('parse bare uri', parseLinkUri(uri), uri)
    assert('parse uri in noisy output', parseLinkUri(`QR code: ${uri} — valid for 60s`), uri)
    assert('parse uri absent', parseLinkUri('nothing here'), '')
    assert('parse uri ignores junk', parseLinkUri('sgnl://otherthing?x=1'), '')
  }

  // ── outbound params (multi-account: every send names its sender) ──
  {
    assert('send params text only', buildSendParams({ recipient: '+49', message: 'hi' }), { recipient: ['+49'], message: 'hi' })
    assert('send params with attachments', buildSendParams({ recipient: '+49', message: '', attachments: ['/tmp/a.pdf'] }), {
      recipient: ['+49'],
      attachments: ['/tmp/a.pdf'],
    })
    assert('send params numbers quoted', buildSendParams({ recipient: 49 }).recipient, ['49'])
    // The sender identity: signal-cli requires `account` in multi-account mode.
    assert('send params carry the account', buildSendParams({ recipient: '+49', message: 'hi', account: '+491700000000' }), {
      recipient: ['+49'],
      message: 'hi',
      account: '+491700000000',
    })
    assert('an empty account is omitted (not sent as "")', buildSendParams({ recipient: '+49', message: 'hi', account: '  ' }), {
      recipient: ['+49'],
      message: 'hi',
    })
    assert('typing params start', buildTypingParams({ recipient: '+49' }), { recipient: ['+49'], stop: false })
    assert('typing params stop', buildTypingParams({ recipient: '+49', stop: true }), { recipient: ['+49'], stop: true })
    assert('typing params carry the account', buildTypingParams({ recipient: '+49', account: '+491700000000' }), {
      recipient: ['+49'],
      stop: false,
      account: '+491700000000',
    })
    assert('getAttachment params name the account', buildGetAttachmentParams({ id: 'a1', recipient: '+49', account: '+491700000000' }), {
      id: 'a1',
      recipient: '+49',
      account: '+491700000000',
    })
  }

  // ── numbers / allowlist ──
  {
    assertTrue('e164 accepted', isPhoneNumber('+491711111111'))
    assertTrue('too short rejected', isPhoneNumber('+123') === false)
    assertTrue('uuid recognised', isUuid('11111111-1111-4111-8111-111111111111'))
    assertTrue('uuid rejected for number', isPhoneNumber('11111111-1111-4111-8111-111111111111') === false)
    assert('normalize spaces', normalizeNumber('+49 171 111-1111'), '+491711111111')
    assert('normalize parens', normalizeNumber('+86 (138) 0000-0000'), '+8613800000000')
    assert('normalize without plus', normalizeNumber('8613800000000'), '+8613800000000')
    assert('normalize junk', normalizeNumber('hello'), '')
    assert('allowlist parse', parseAllowlist('+49\n, +86;  '), ['+49', '+86'])

    const sender = { peerKey: '+491711111111', number: '+491711111111', uuid: 'u-1' }
    assertTrue('allowlist exact number', peerInAllowlist(['+491711111111'], sender))
    assertTrue('allowlist formatted number', peerInAllowlist(['+49 171 111-1111'], sender))
    assertTrue('allowlist uuid', peerInAllowlist(['u-1'], sender))
    assertTrue('allowlist miss', peerInAllowlist(['+490000000000'], sender) === false)
    assertTrue('allowlist empty list', peerInAllowlist([], sender) === false)
  }

  // ── titles / goals ──
  {
    const t = clockTitle(new Date(2026, 8, 29, 7, 5, 9))
    assert('clock title is local stamp', t, '20260929070509')
    assert('media goal', mediaGoal([{ kind: 'image', name: 'a.jpg' }, { kind: 'file', name: 'b.pdf' }]), '[图片] a.jpg；[文件] b.pdf')
  }

  // ── qr.js still works on a real link URI (the copy must not drift) ──
  {
    const uri = 'sgnl://linkdevice?uuid=KvBEikdZXNfW4SXcNXFB&pub_key=BTKN4MZQxRHxkFQnLkYAAAAA'
    const m = qrMatrix(uri)
    assertTrue('qr matrix is square and sized', m.length === m[0].length && m.length >= 21)
    const rows = m.map((r) => r.map((b) => (b ? '1' : '0')).join(''))
    const fp = createHash('sha256').update(rows.join('\n')).digest('hex')
    assert('qr matrix fingerprint', fp, 'e8de0e81ea9a394b37adcf047cf373f62d63e6974adccf5b7ff0ae4e464aef59')
    const wire = qrMatrixText(uri)
    assert('qr matrix text size', wire.size, m.length)
    assert('qr matrix text rows', wire.rows, rows)
    assertTrue('qr matrix text shape', wire.rows.every((r) => r.length === wire.size && /^[01]+$/.test(r)))
  }

  console.log(`\nsignal/protocol.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
