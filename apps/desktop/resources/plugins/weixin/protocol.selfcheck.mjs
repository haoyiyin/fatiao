// protocol.selfcheck.mjs — pure-function assertions for protocol.js + qr.js.
// No network: http.js gets a fake transport. Exit 1 on any failure.

import { createHash } from 'node:crypto'
import {
  ILINK_BASE_URL,
  CDN_BASE_URL,
  EP_GET_UPDATES,
  EP_SEND_MESSAGE,
  ITEM_TEXT,
  ITEM_IMAGE,
  ITEM_FILE,
  ITEM_VIDEO,
  MEDIA_IMAGE,
  MEDIA_VIDEO,
  MEDIA_FILE,
  MEDIA_VOICE,
  ERR_TOKEN_EXPIRED,
  ERR_RATE_LIMIT,
  APP_ID,
  CHANNEL_VERSION,
  APP_CLIENT_VERSION,
  buildAppClientVersion,
  buildHeaders,
  buildBaseInfo,
  parseWeixinJson,
  chunkText,
  DedupeWindow,
  textItem,
  imageItem,
  fileItem,
  videoItem,
  mediaTypeForPath,
  sanitizeBotAgent,
  randomUin,
  SURFACE_CAPS,
} from './protocol.js'
import { qrMatrix, qrSvgDataUrl } from './qr.js'
import { postJson, getJson, postBytes, getBytes, setTransportForTest } from './http.js'

let fails = 0
function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (!ok) fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (!cond) fails++
}

async function main() {
  // ── constants ──
  assert('ILINK_BASE_URL', ILINK_BASE_URL, 'https://ilinkai.weixin.qq.com')
  assert('CDN_BASE_URL', CDN_BASE_URL, 'https://novac2c.cdn.weixin.qq.com/c2c')
  assert('EP_GET_UPDATES', EP_GET_UPDATES, '/ilink/bot/getupdates')
  assert('EP_SEND_MESSAGE', EP_SEND_MESSAGE, '/ilink/bot/sendmessage')
  assert('item types', [ITEM_TEXT, ITEM_IMAGE, ITEM_FILE, ITEM_VIDEO], [1, 2, 4, 5])
  assert('media types', [MEDIA_IMAGE, MEDIA_VIDEO, MEDIA_FILE, MEDIA_VOICE], [1, 2, 3, 4])
  assert('error codes', [ERR_TOKEN_EXPIRED, ERR_RATE_LIMIT], [-14, -2])
  assert('app id', APP_ID, 'bot')
  assert('channel version', CHANNEL_VERSION, '2.4.9')
  assert('client version build', buildAppClientVersion(2, 4, 9), (2 << 16) | (4 << 8) | 9)
  assert('client version const', APP_CLIENT_VERSION, (2 << 16) | (4 << 8) | 9)

  // ── headers ──
  {
    const h = buildHeaders()
    assert('headers app id', h['iLink-App-Id'], 'bot')
    assert('headers client version', h['iLink-App-ClientVersion'], String(APP_CLIENT_VERSION))
    assert('headers content type', h['Content-Type'], 'application/json')
    assert('headers auth type', h.AuthorizationType, 'ilink_bot_token')
    assertTrue('headers no Authorization without token', h.Authorization === undefined)
    const uin = Buffer.from(h['X-WECHAT-UIN'], 'base64').toString('utf8')
    assertTrue('headers uin is uint32 decimal', /^\d{1,10}$/.test(uin) && Number(uin) >= 0 && Number(uin) <= 0xffffffff)
    assert('forced uin', buildHeaders({ uin: 42 })['X-WECHAT-UIN'], Buffer.from('42', 'utf8').toString('base64'))
    assert('token header', buildHeaders({ token: 'tok' }).Authorization, 'Bearer tok')
    const r = randomUin()
    assertTrue('randomUin is uint32', Number.isInteger(r) && r >= 0 && r <= 0xffffffff)
  }

  // ── base_info ──
  assert('base_info default', buildBaseInfo(), { channel_version: CHANNEL_VERSION, bot_agent: sanitizeBotAgent('') })
  assert('base_info custom', buildBaseInfo({ channelVersion: '9.9.9', botAgent: 'MyBot/2.0(win)' }), { channel_version: '9.9.9', bot_agent: 'MyBot/2.0(win)' })
  assert('base_info fallback agent', buildBaseInfo({ botAgent: 'not a valid agent' }).bot_agent, 'Fatiao/1.0.0')
  assert('base_info long agent fallback', buildBaseInfo({ botAgent: 'x'.repeat(40) }).bot_agent, 'Fatiao/1.0.0')

  // ── uint64 quoting ──
  {
    const parsed = parseWeixinJson('{"ret":0,"message_id":1234567890123456789,"msg":{"msg_id":9007199254740993,"svr_id":123}}')
    assert('uint64 message_id string', parsed.message_id, '1234567890123456789')
    assert('uint64 msg_id beyond 2^53', parsed.msg.msg_id, '9007199254740993')
    assert('uint64 svr_id small kept string', parsed.msg.svr_id, '123')
    assert('uint64 small ret stays number', parsed.ret, 0)
    const fromBuf = parseWeixinJson(Buffer.from('{"message_id":18}', 'utf8'))
    assert('uint64 from buffer', fromBuf.message_id, '18')
    const insideString = parseWeixinJson('{"text":"see \\"message_id\\":123 docs","message_id":5}')
    assert('uint64 lookalike inside string untouched', insideString.text, 'see "message_id":123 docs')
    assert('uint64 next to string still quoted', insideString.message_id, '5')
  }

  // ── chunkText ──
  assert('chunk empty', chunkText('', 10), [])
  assert('chunk exact length', chunkText('a'.repeat(10), 10), ['aaaaaaaaaa'])
  assert('chunk 1 char pieces', chunkText('abc', 1), ['a', 'b', 'c'])
  assert('chunk newline boundary', chunkText('aaa\nbbb\nccc', 5), ['aaa\n', 'bbb\n', 'ccc'])
  {
    const cjk = '你好世界，这是一段很长的中文文本。'.repeat(20)
    const parts = chunkText(cjk, 10)
    assertTrue('chunk no empty chunk', parts.every((p) => p.length > 0))
    assert('chunk CJK concat round-trip', parts.join(''), cjk)
    assertTrue('chunk CJK all <= 10', parts.every((p) => p.length <= 10))
    const noPunct = 'a'.repeat(100)
    const hard = chunkText(noPunct, 7)
    assertTrue('chunk hard split no empty', hard.every((p) => p.length > 0))
    assert('chunk hard split concat', hard.join(''), noPunct)
    assertTrue('chunk hard split size', hard.every((p) => p.length <= 7))
  }

  // ── dedupe TTL ──
  {
    const realNow = Date.now
    let t = 0
    Date.now = () => t
    const d = new DedupeWindow(1000)
    assert('dedupe first', d.isDuplicate('a'), false)
    assert('dedupe second', d.isDuplicate('a'), true)
    assert('dedupe other key', d.isDuplicate('b'), false)
    t = 500
    assert('dedupe refresh b', d.isDuplicate('b'), true)
    t = 900
    assert('dedupe within ttl', d.isDuplicate('a'), true)
    t = 1400
    assert('dedupe refresh b again', d.isDuplicate('b'), true)
    t = 1950 // 1050ms since a's last refresh at 900 -> a expired
    assert('dedupe after ttl', d.isDuplicate('a'), false)
    assert('dedupe other survives window', d.isDuplicate('b'), true)
    Date.now = realNow
  }

  // ── item shapes ──
  assert('text item', textItem('hi'), { type: 1, text_item: { text: 'hi' } })
  const mediaFields = {
    encryptedQueryParam: 'enc-param',
    aesKeyForApi: 'a2V5',
    ciphertextSize: 32,
    plaintextSize: 20,
    fileName: 'a.txt',
    rawMd5: 'deadbeef',
  }
  // Per-type payloads (official client shapes): image/video carry only the
  // ciphertext size; adding file_item fields makes the server reject the send.
  assert('image item', imageItem(mediaFields), {
    type: 2,
    image_item: { media: { encrypt_query_param: 'enc-param', aes_key: 'a2V5', encrypt_type: 1 }, mid_size: 32 },
  })
  assert('file item', fileItem(mediaFields), {
    type: 4,
    file_item: { media: { encrypt_query_param: 'enc-param', aes_key: 'a2V5', encrypt_type: 1 }, file_name: 'a.txt', len: '20' },
  })
  assert('video item', videoItem(mediaFields), {
    type: 5,
    video_item: { media: { encrypt_query_param: 'enc-param', aes_key: 'a2V5', encrypt_type: 1 }, video_size: 32 },
  })
  {
    let threw = false
    try { fileItem({ aesKeyForApi: 'x' }) } catch { threw = true }
    assertTrue('media item missing param throws', threw)
  }

  // ── media type mapping ──
  assert('media png', mediaTypeForPath('/a/b/pic.PNG'), MEDIA_IMAGE)
  assert('media mp4', mediaTypeForPath('clip.mp4'), MEDIA_VIDEO)
  // Audio ships as a plain FILE: the voice slot needs silk transcoding we do not do.
  assert('media mp3', mediaTypeForPath('voice.mp3'), MEDIA_FILE)
  assert('media txt', mediaTypeForPath('notes.txt'), MEDIA_FILE)
  assert('media no ext', mediaTypeForPath('Makefile'), MEDIA_FILE)

  // ── surface caps ──
  assert('caps editable', SURFACE_CAPS.editable, false)
  assert('caps buttons', SURFACE_CAPS.buttons, 0)
  assert('caps textChunk', SURFACE_CAPS.textChunk, { chars: 1800, delayMs: 1500 })
  assertTrue('caps frozen', Object.isFrozen(SURFACE_CAPS) && Object.isFrozen(SURFACE_CAPS.textChunk))

  // ── http transport injection routes every helper ──
  {
    const seen = []
    setTransportForTest(async (req) => {
      seen.push(req)
      return { status: 200, headers: { 'x-test': '1' }, body: Buffer.from(JSON.stringify({ ok: true })), ok: true }
    })
    const j = await postJson({ url: 'https://x/y', headers: {}, body: { a: 1 } })
    assert('postJson json', j.json, { ok: true })
    assert('postJson method', seen.at(-1).method, 'POST')
    assert('postJson body serialized', seen.at(-1).body, '{"a":1}')
    await getJson({ url: 'https://x/y', headers: {} })
    assert('getJson method', seen.at(-1).method, 'GET')
    await postBytes({ url: 'https://x/y', headers: {}, body: Buffer.from([1, 2, 3]) })
    assert('postBytes request body is raw buffer', Buffer.isBuffer(seen.at(-1).body) && seen.at(-1).body.equals(Buffer.from([1, 2, 3])), true)
    assert('postBytes method', seen.at(-1).method, 'POST')
    await getBytes({ url: 'https://x/y', headers: {} })
    assert('getBytes method', seen.at(-1).method, 'GET')
    setTransportForTest(null)
  }

  // ── QR structural invariants ──
  {
    const url = 'https://liteapp.weixin.qq.com/q/' + 'Ab3D9fGh1Jk2Lm4nPq5Rs6Tu7Vw8Xy0z'.repeat(3)
    assertTrue('qr url ~120 ascii', url.length >= 110 && url.length <= 140 && /^[\x20-\x7e]+$/.test(url))
    const m = qrMatrix(url)
    const n = m.length
    assertTrue('qr version-appropriate size', n >= 21 && n <= 177 && n % 4 === 1)
    const version = (n - 17) / 4
    assert('qr size = version*4+17', n, version * 4 + 17)

    function finderAt(x0, y0) {
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 7; x++) {
          const dark = Math.max(Math.abs(x - 3), Math.abs(y - 3)) !== 2
          if (m[y0 + y][x0 + x] !== dark) return false
        }
      }
      return true
    }
    assertTrue('qr finder top-left', finderAt(0, 0))
    assertTrue('qr finder top-right', finderAt(n - 7, 0))
    assertTrue('qr finder bottom-left', finderAt(0, n - 7))
    assertTrue('qr timing row', [8, 9, 10, 11, 12].every((x) => m[6][x] === (x % 2 === 0)))
    assertTrue('qr timing col', [8, 9, 10, 11, 12].every((y) => m[y][6] === (y % 2 === 0)))
    assertTrue('qr dark module', m[n - 8][8] === true)

    const rows = m.map((r) => r.map((b) => (b ? '1' : '0')).join(''))
    const fp = createHash('sha256').update(rows.join('\n')).digest('hex')
    assert('qr matrix fingerprint', fp, '78c19a183902bff91569b4af2d555055cddb5452fdad97b5604aa7fefbf6b209')

    const svg = qrSvgDataUrl(url, { size: 256 })
    assertTrue('qr svg data url prefix', svg.startsWith('data:image/svg+xml'))
    const decoded = decodeURIComponent(svg.slice(svg.indexOf(',') + 1))
    assertTrue('qr svg contains svg', decoded.includes('<svg') && decoded.includes('</svg>') && decoded.includes('width="256"'))
  }

  console.log(`\nprotocol.selfcheck: ${fails === 0 ? 'PASS' : 'FAIL'} (${fails} failed)`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
