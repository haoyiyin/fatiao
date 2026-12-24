#!/usr/bin/env node
/**
 * Gift card canvas + QR encoder selfcheck.
 *
 * why: the 1200×756 festive gift card is the shareable face of gift card
 *      redemption. A broken QR encoder silently produces an unscannable image,
 *      a missing logo draw breaks the brand badge, a static PNG import crashes
 *      node selfchecks, and masking/hide-amount toggles must actually redact
 *      the rendered text without changing the scannable redemption URL.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/layout/giftCardCanvas.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TSX_LOADED =
  process.execArgv.some((arg) => arg.includes('tsx')) || String(process.env.NODE_OPTIONS ?? '').includes('tsx')
if (!TSX_LOADED) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
  })
  process.exit(child.status ?? 1)
}

let passed = 0
let failed = 0
function check(name, condition, detail) {
  if (condition) {
    passed++
    console.log(`  PASS ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const {
  GIFT_CARD_WIDTH,
  GIFT_CARD_HEIGHT,
  GIFT_CARD_FACES,
  giftCardFaceById,
  giftCardFaceGradient,
  giftCardFileName,
  buildGiftCardRedeemUrl,
  maskGiftCardCode,
  buildGiftCardShareText,
  getBundledGiftCardLogoUrl,
  loadGiftCardLogo,
  ensureGiftCardLogoReady,
  renderGiftCardCanvas,
} = await import('./giftCardCanvas.ts')
const { qrMatrixForText, drawGiftCardQr } = await import('./giftCardQr.ts')
const { t } = await import('../i18n/i18n.ts')

function makeMockCanvas() {
  const calls = []
  const texts = []
  const gradients = []
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    lineCap: 'butt',
    save() { calls.push(['save']) },
    restore() { calls.push(['restore']) },
    clip() { calls.push(['clip']) },
    beginPath() { calls.push(['beginPath']) },
    closePath() { calls.push(['closePath']) },
    moveTo(...args) { calls.push(['moveTo', ...args]) },
    lineTo(...args) { calls.push(['lineTo', ...args]) },
    quadraticCurveTo(...args) { calls.push(['quadraticCurveTo', ...args]) },
    arc(...args) { calls.push(['arc', ...args]) },
    ellipse(...args) { calls.push(['ellipse', ...args]) },
    translate(...args) { calls.push(['translate', ...args]) },
    rotate(...args) { calls.push(['rotate', ...args]) },
    scale(...args) { calls.push(['scale', ...args]) },
    fill() { calls.push(['fill']) },
    stroke() { calls.push(['stroke']) },
    fillRect(...args) { calls.push(['fillRect', ...args]) },
    drawImage(...args) { calls.push(['drawImage', ...args]) },
    fillText(text, x, y) { texts.push({ text: String(text), x, y }) },
    measureText(text) { return { width: String(text).length * 7.5 } },
    createLinearGradient(...args) {
      const gradient = {
        kind: 'linear',
        args,
        stops: [],
        addColorStop(position, color) { this.stops.push([position, color]) },
      }
      gradients.push(gradient)
      return gradient
    },
    createRadialGradient(...args) {
      const gradient = {
        kind: 'radial',
        args,
        stops: [],
        addColorStop(position, color) { this.stops.push([position, color]) },
      }
      gradients.push(gradient)
      return gradient
    },
  }
  const canvas = {
    width: 0,
    height: 0,
    getContext(kind) { return kind === '2d' ? ctx : null },
    toDataURL() { return 'data:image/png;base64,AAAA' },
  }
  return { canvas, ctx, calls, texts, gradients }
}

// ── independent QR verifier (GF(256) 0x11d + mask extraction) ─────────────
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let value = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = value
    GF_LOG[value] = i
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}
function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}
const QR_SPECS = {
  21: { data: 19, ec: 7, align: [] },
  25: { data: 34, ec: 10, align: [6, 18] },
  29: { data: 55, ec: 15, align: [6, 22] },
  33: { data: 80, ec: 20, align: [6, 26] },
  37: { data: 108, ec: 26, align: [6, 30] },
}
function functionMap(size) {
  const map = Array.from({ length: size }, () => new Array(size).fill(false))
  const mark = (r, c) => {
    if (r >= 0 && r < size && c >= 0 && c < size) map[r][c] = true
  }
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      mark(r, c)
      mark(r, size - 1 - c)
      mark(size - 1 - r, c)
    }
  }
  for (let i = 0; i < size; i++) {
    mark(6, i)
    mark(i, 6)
  }
  const spec = QR_SPECS[size]
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (r === 6 && c === 6) continue
      if (r === 6 && c === size - 7) continue
      if (r === size - 7 && c === 6) continue
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(r + dy, c + dx)
    }
  }
  // Format info reservation.
  for (let i = 0; i <= 5; i++) mark(i, 8)
  mark(7, 8)
  mark(8, 8)
  mark(8, 7)
  for (let i = 9; i < 15; i++) mark(8, 14 - i)
  for (let i = 0; i < 8; i++) mark(8, size - 1 - i)
  for (let i = 8; i < 15; i++) mark(size - 15 + i, 8)
  mark(size - 8, 8)
  return map
}
function extractQrCodewords(matrix) {
  const size = matrix.length
  const spec = QR_SPECS[size]
  const isFunc = functionMap(size)
  const bits = []
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const col = right - j
        const upward = ((right + 1) & 2) === 0
        const row = upward ? size - 1 - vert : vert
        if (isFunc[row][col]) continue
        let bit = matrix[row][col]
        if ((row + col) % 2 === 0) bit ^= 1
        bits.push(bit)
      }
    }
  }
  const totalBits = (spec.data + spec.ec) * 8
  const bytes = []
  for (let i = 0; i < totalBits; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    bytes.push(byte)
  }
  return { bytes, bits, spec }
}
function decodeQrPayload(bits, spec) {
  const mode = (bits[0] << 3) | (bits[1] << 2) | (bits[2] << 1) | bits[3]
  const length = (bits[4] << 7) | (bits[5] << 6) | (bits[6] << 5) | (bits[7] << 4) |
    (bits[8] << 3) | (bits[9] << 2) | (bits[10] << 1) | bits[11]
  const payload = []
  for (let i = 0; i < length; i++) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[12 + i * 8 + j]
    payload.push(byte)
  }
  return { mode, length, payload }
}
function rsSyndromesZero(bytes, ecLen) {
  for (let rootIndex = 0; rootIndex < ecLen; rootIndex++) {
    const root = GF_EXP[rootIndex]
    let syndrome = 0
    for (const byte of bytes) syndrome = gfMul(syndrome, root) ^ byte
    if (syndrome !== 0) return false
  }
  return true
}

try {
  console.log('\n[1] constants, faces, aliases, gradients')
  check('card dimensions are 1200 x 756', GIFT_CARD_WIDTH === 1200 && GIFT_CARD_HEIGHT === 756)
  check('six curated festive faces in order',
    JSON.stringify(GIFT_CARD_FACES.map((f) => [f.id, f.motif, f.light])) ===
      JSON.stringify([
        ['crimson', 'starburst', false],
        ['obsidian', 'firework', false],
        ['starlight', 'snowflake', false],
        ['emerald', 'holly', false],
        ['champagne', 'filigree', true],
        ['lantern', 'lantern', false],
      ]))
  check('face label keys match the shared web console contract',
    GIFT_CARD_FACES.every((f) => f.labelKey === `oauth.sharing.giftCardFace${f.id[0].toUpperCase()}${f.id.slice(1)}`))
  check('face palette fields are complete',
    GIFT_CARD_FACES.every((f) =>
      Array.isArray(f.stops) && f.stops.length >= 3 && f.accent && f.ink && f.muted &&
      f.border && f.ribbon.length === 3 && f.ribbonEdge && f.glow && f.line && f.sheen &&
      f.plateBg && f.plateBorder && f.plateInk && f.plateMuted && f.badgeBg &&
      f.badgeBorder && f.badgeInk && f.logoPlateBg && f.logoPlateBorder && f.sparkle))
  check('default face is crimson',
    giftCardFaceById().id === 'crimson' && giftCardFaceById('unknown').id === 'crimson')
  check('legacy aliases resolve to canonical faces',
    giftCardFaceById('cobalt').id === 'starlight' &&
      giftCardFaceById('sunset').id === 'lantern' &&
      giftCardFaceById('porcelain').id === 'champagne')
  check('gradient helper emits linear-gradient(135deg) with percent stops',
    giftCardFaceGradient(giftCardFaceById('crimson')) ===
      'linear-gradient(135deg, #7c0f24 0%, #a61734 52%, #540818 100%)',
    giftCardFaceGradient(giftCardFaceById('crimson')))
  check('filename helper uses canonical face id',
    giftCardFileName() === 'fatiaoai-giftcard-crimson.png' &&
      giftCardFileName('obsidian') === 'fatiaoai-giftcard-obsidian.png' &&
      giftCardFileName('cobalt') === 'fatiaoai-giftcard-starlight.png')

  console.log('\n[2] redeem URL, masking, share text')
  const code = 'FTGC-AAAA-BBBB-CCCC-DDDD'
  check('redeem URL anchors on fatiaoai.com with redeem query',
    buildGiftCardRedeemUrl(code, 'en') === `https://fatiaoai.com/?redeem=${code}` &&
      buildGiftCardRedeemUrl(code, 'zh') === `https://fatiaoai.com/?redeem=${code}`,
    buildGiftCardRedeemUrl(code, 'zh'))
  check('redeem URL percent-encodes the code',
    buildGiftCardRedeemUrl('A B&C', 'en') === 'https://fatiaoai.com/?redeem=A%20B%26C',
    buildGiftCardRedeemUrl('A B&C', 'en'))
  check('masked code hides all middle groups',
    maskGiftCardCode(code) === 'FTGC-****-****-****-XXXX',
    maskGiftCardCode(code))
  const enShare = buildGiftCardShareText({ amountText: '$5.00', code, locale: 'en' })
  const zhShare = buildGiftCardShareText({ amountText: '$5.00', code, locale: 'zh' })
  const hiddenShare = buildGiftCardShareText({ amountText: '$5.00', code, locale: 'en', hideAmount: true })
  check('share text includes amount, code and redeem link (en/zh)',
    enShare.includes('$5.00') && enShare.includes(code) && enShare.includes(buildGiftCardRedeemUrl(code, 'en')) &&
      zhShare.includes('$5.00') && zhShare.includes(code) && zhShare.includes(buildGiftCardRedeemUrl(code, 'zh')) &&
      enShare !== zhShare)
  check('hideAmount share text excludes the amount but keeps code + link',
    !hiddenShare.includes('$5.00') && hiddenShare.includes(code) &&
      hiddenShare.includes(buildGiftCardRedeemUrl(code, 'en')),
    hiddenShare)

  console.log('\n[3] logo contract + bounded loader')
  const canvasSrc = readFileSync(fileURLToPath(new URL('./giftCardCanvas.ts', import.meta.url)), 'utf8')
  const qrSrc = readFileSync(fileURLToPath(new URL('./giftCardQr.ts', import.meta.url)), 'utf8')
  const modalSrc = readFileSync(fileURLToPath(new URL('./FatiaoSharingModal.tsx', import.meta.url)), 'utf8')
  check('no static binary import in giftCardCanvas / modal',
    !/import\s+[^;\n]*from\s+['"][^'"]+\.(png|jpe?g|gif|svg|webp)['"]/.test(canvasSrc) &&
      !/import\s+[^;\n]*from\s+['"][^'"]+\.(png|jpe?g|gif|svg|webp)['"]/.test(modalSrc))
  check('logo URL resolves via new URL(..., import.meta.url).href',
    canvasSrc.includes("new URL('../assets/logo.png', import.meta.url).href") &&
      getBundledGiftCardLogoUrl() === new URL('../assets/logo.png', import.meta.url).href,
    getBundledGiftCardLogoUrl())
  check('zero emoji in canvas/QR/modal source',
    !/\p{Extended_Pictographic}/u.test(canvasSrc) &&
      !/\p{Extended_Pictographic}/u.test(qrSrc) &&
      !/\p{Extended_Pictographic}/u.test(modalSrc))
  check('no Image global in node resolves logo to null without throwing',
    (await loadGiftCardLogo()) === null && (await ensureGiftCardLogoReady(5)) === null)
  {
    let constructed = 0
    let lastImg = null
    globalThis.Image = class FakeImage {
      constructor() {
        constructed++
        lastImg = this
        this.onload = null
        this.onerror = null
        this.src = ''
        this.complete = false
        this.naturalWidth = 0
      }
    }
    // timeout path: image never loads -> fallback null in bounded time
    const started = Date.now()
    const timedOut = await ensureGiftCardLogoReady(25)
    const elapsed = Date.now() - started
    check('ensureGiftCardLogoReady times out and resolves null for a never-loading Image',
      timedOut === null && elapsed < 500 && constructed === 1, `${elapsed}ms`)
    // next attempt succeeds and is cached
    const first = loadGiftCardLogo()
    const second = loadGiftCardLogo()
    assert.equal(second, first)
    lastImg.src = getBundledGiftCardLogoUrl()
    lastImg.complete = true
    lastImg.naturalWidth = 64
    lastImg.onload()
    const loaded = await first
    check('loadGiftCardLogo constructs one Image, sets asset URL and caches the result',
      constructed === 2 && loaded === lastImg &&
        loaded.src === getBundledGiftCardLogoUrl() &&
        (await loadGiftCardLogo()) === loaded,
      JSON.stringify({ constructed, src: loaded?.src }))
  }

  console.log('\n[4] ISO 18004 QR encoder — versions 1–5 ECC-L, byte mode')
  const versionCases = [
    [17, 21, 'V1 max 17 bytes'],
    [18, 25, 'V2 starts at 18 bytes'],
    [32, 25, 'V2 max 32 bytes'],
    [33, 29, 'V3 starts at 33 bytes'],
    [53, 29, 'V3 max 53 bytes'],
    [54, 33, 'V4 starts at 54 bytes'],
    [78, 33, 'V4 max 78 bytes'],
    [79, 37, 'V5 starts at 79 bytes'],
    [106, 37, 'V5 max 106 UTF-8 bytes'],
  ]
  for (const [length, expectedSize, label] of versionCases) {
    const matrix = qrMatrixForText('A'.repeat(length))
    check(`${label} -> ${expectedSize}x${expectedSize}`,
      matrix !== null && matrix.length === expectedSize && matrix.every((row) => row.length === expectedSize),
      matrix ? `${matrix.length}` : 'null')
  }
  check('107 bytes exceeds V5 byte-mode capacity and returns null',
    qrMatrixForText('A'.repeat(107)) === null)
  check('multi-byte UTF-8 counts encoded bytes (53 x 2 = 106 fits, 54 x 2 = 108 fails)',
    qrMatrixForText('é'.repeat(53))?.length === 37 && qrMatrixForText('é'.repeat(54)) === null)
  check('matrix cells are strictly 0/1',
    qrMatrixForText(buildGiftCardRedeemUrl(code, 'en')).every((row) => row.every((v) => v === 0 || v === 1)))

  const fullUrl = buildGiftCardRedeemUrl('FTGC-1234-5678-90AB-CDEF', 'en')
  const matrix = qrMatrixForText(fullUrl)
  const size = matrix.length
  const finderAt = (row0, col0) => {
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        const ring = dy === 0 || dy === 6 || dx === 0 || dx === 6
        const center = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4
        if (matrix[row0 + dy][col0 + dx] !== (ring || center ? 1 : 0)) return false
      }
    }
    return true
  }
  check('three 7x7 finder patterns are placed at the corners',
    finderAt(0, 0) && finderAt(0, size - 7) && finderAt(size - 7, 0))
  check('separators around finders are light',
    Array.from({ length: 8 }, (_, i) => matrix[7][i] === 0 && matrix[i][7] === 0).every(Boolean))
  check('timing patterns alternate on row 6 and column 6',
    Array.from({ length: size - 16 }, (_, idx) => {
      const i = idx + 8
      return matrix[6][i] === (i % 2 === 0 ? 1 : 0) && matrix[i][6] === (i % 2 === 0 ? 1 : 0)
    }).every(Boolean))
  check('dark module sits at (size-8, 8)',
    matrix[size - 8][8] === 1)
  const expectedFormat = '111011111000100'
  const formatValue = parseInt(expectedFormat, 2)
  const formatBit = (i) => ((formatValue >>> i) & 1)
  const firstFormat = []
  for (let i = 0; i <= 5; i++) firstFormat.push(matrix[i][8])
  firstFormat.push(matrix[7][8], matrix[8][8], matrix[8][7])
  for (let i = 9; i < 15; i++) firstFormat.push(matrix[8][14 - i])
  const secondFormat = []
  for (let i = 0; i < 8; i++) secondFormat.push(matrix[8][size - 1 - i])
  for (let i = 8; i < 15; i++) secondFormat.push(matrix[size - 15 + i][8])
  check('both format information copies match ECC-L Mask 0 = 111011111000100',
    Array.from({ length: 15 }, (_, i) => firstFormat[i] === formatBit(i) && secondFormat[i] === formatBit(i)).every(Boolean),
    JSON.stringify({ firstFormat, secondFormat }))

  for (const [label, payload] of [
    ['V1 URL', buildGiftCardRedeemUrl('FTGC-SHORT', 'en')],
    ['V2 URL', buildGiftCardRedeemUrl('FTGC-AAAA-BBBB-CCCC-DDDD', 'en')],
    ['V5 106-byte URL', fullUrl + 'x'.repeat(106 - fullUrl.length)],
    ['UTF-8 payload', 'Fatiao 礼品卡 12'],
  ]) {
    const testMatrix = qrMatrixForText(payload)
    const extracted = extractQrCodewords(testMatrix)
    const decoded = decodeQrPayload(extracted.bits, extracted.spec)
    const decodedText = new TextDecoder().decode(Uint8Array.from(decoded.payload))
    check(`${label}: mode=byte, length, payload and RS syndromes verified`,
      decoded.mode === 4 &&
        decoded.length === new TextEncoder().encode(payload).length &&
        decodedText === payload &&
        rsSyndromesZero(extracted.bytes, extracted.spec.ec),
      JSON.stringify({ label, mode: decoded.mode, length: decoded.length, text: decodedText }))
  }
  {
    const mock = makeMockCanvas()
    const drew = drawGiftCardQr(mock.ctx, fullUrl, 10, 20, 216)
    const darkCount = matrix.flat().filter((v) => v === 1).length
    const rectCalls = mock.calls.filter((c) => c[0] === 'fillRect')
    check('drawGiftCardQr draws one fillRect per dark module inside the box',
      drew === true && rectCalls.length === darkCount &&
        rectCalls.every(([, x, y, w, h]) => x >= 10 && y >= 20 && x + w <= 226 && y + h <= 236),
      JSON.stringify({ darkCount, rects: rectCalls.length }))
    check('drawGiftCardQr returns false when the payload is too large',
      drawGiftCardQr(mock.ctx, 'A'.repeat(107), 0, 0, 100) === false)
  }

  console.log('\n[5] canvas rendering across all 6 faces')
  for (const face of GIFT_CARD_FACES) {
    const mock = makeMockCanvas()
    const sentinelLogo = { marker: `logo-${face.id}` }
    renderGiftCardCanvas(
      mock.canvas,
      {
        code,
        amountText: '$12.34',
        note: 'Happy holidays from Fatiao',
      },
      { locale: 'en', faceId: face.id, logo: sentinelLogo },
    )
    const drawnTexts = mock.texts.map((entry) => entry.text)
    const faceText = t('en', face.labelKey)
    const backdrop = mock.gradients.find((g) => g.kind === 'linear' && g.stops.length === face.stops.length)
    const drawImageCalls = mock.calls.filter((c) => c[0] === 'drawImage')
    check(`face ${face.id}: sets 1200x756 and paints its diagonal gradient stops`,
      mock.canvas.width === 1200 && mock.canvas.height === 756 &&
        backdrop !== undefined &&
        backdrop.stops.every(([pos, color], idx) => pos === face.stops[idx][0] && color === face.stops[idx][1]),
      JSON.stringify(backdrop?.stops))
    check(`face ${face.id}: draws logo via drawImage(logo, 67, 65, 64, 64) inside the 86x86 badge`,
      drawImageCalls.length === 1 &&
        drawImageCalls[0][1] === sentinelLogo &&
        drawImageCalls[0][2] === 67 && drawImageCalls[0][3] === 65 &&
        drawImageCalls[0][4] === 64 && drawImageCalls[0][5] === 64,
      JSON.stringify(drawImageCalls))
    check(`face ${face.id}: renders brand, canvas labels, code, amount, redeem URL, face label and QR caption`,
      drawnTexts.includes('Fatiao AI') &&
        drawnTexts.includes(t('en', 'oauth.sharing.giftCardCanvasBadge')) &&
        drawnTexts.includes(t('en', 'oauth.sharing.giftCardCanvasAmount')) &&
        drawnTexts.includes(t('en', 'oauth.sharing.giftCardCanvasCode')) &&
        drawnTexts.includes(t('en', 'oauth.sharing.giftCardCanvasRedeemUrl')) &&
        drawnTexts.includes(t('en', 'oauth.sharing.giftCardCanvasScanCaption')) &&
        drawnTexts.includes(code) &&
        drawnTexts.includes('$12.34') &&
        drawnTexts.includes('fatiaoai.com') &&
        !drawnTexts.includes('fatiaoai.com/console/') &&
        drawnTexts.includes(faceText) &&
        drawnTexts.includes('Happy holidays from Fatiao'),
      JSON.stringify(drawnTexts.slice(-20)))
    const qrFills = mock.calls.filter((c) => c[0] === 'fillRect')
    const renderMatrix = qrMatrixForText(buildGiftCardRedeemUrl(code, 'en'))
    const darkModules = renderMatrix.flat().filter((v) => v === 1).length
    check(`face ${face.id}: paints the white QR frame and module rects`,
      qrFills.length >= darkModules && darkModules > 0,
      `fillRect count=${qrFills.length}, darkModules=${darkModules}`)
  }

  console.log('\n[6] logo fallback, redaction toggles, locale labels')
  {
    const mock = makeMockCanvas()
    renderGiftCardCanvas(
      mock.canvas,
      { code, amountText: '$5.00', note: '' },
      { locale: 'en', faceId: 'crimson', logo: null, maskCode: false, hideAmount: false },
    )
    check('no logo: no drawImage call, vector fallback drawn inside badge',
      mock.calls.filter((c) => c[0] === 'drawImage').length === 0 &&
        mock.calls.some((c) => c[0] === 'arc' && c[1] === 99 && c[2] === 97))
    check('unmasked + visible amount renders full code and $5.00',
      mock.texts.some((x) => x.text === code) &&
        mock.texts.some((x) => x.text === '$5.00') &&
        !mock.texts.some((x) => x.text === maskGiftCardCode(code)) &&
        !mock.texts.some((x) => x.text === '****'))
  }
  {
    const mock = makeMockCanvas()
    renderGiftCardCanvas(
      mock.canvas,
      { code, amountText: '$5.00', note: 'for bob' },
      { locale: 'en', faceId: 'champagne', logo: null, maskCode: true, hideAmount: true },
    )
    check('masked code + hidden amount replaces rendered code/amount with mask and ****',
      mock.texts.some((x) => x.text === maskGiftCardCode(code)) &&
        !mock.texts.some((x) => x.text === code) &&
        mock.texts.some((x) => x.text === '****') &&
        !mock.texts.some((x) => x.text === '$5.00'),
      JSON.stringify(mock.texts.map((x) => x.text)))
  }
  {
    const mock = makeMockCanvas()
    renderGiftCardCanvas(
      mock.canvas,
      { code, amountText: '$5.00' },
      { locale: 'zh', faceId: 'starlight', logo: null },
    )
    const drawn = mock.texts.map((x) => x.text)
    check('zh locale renders localized badge/amount/code/redeem/caption/face labels',
      drawn.includes(t('zh', 'oauth.sharing.giftCardCanvasBadge')) &&
        drawn.includes(t('zh', 'oauth.sharing.giftCardCanvasAmount')) &&
        drawn.includes(t('zh', 'oauth.sharing.giftCardCanvasCode')) &&
        drawn.includes(t('zh', 'oauth.sharing.giftCardCanvasRedeemUrl')) &&
        drawn.includes(t('zh', 'oauth.sharing.giftCardCanvasScanCaption')) &&
        drawn.includes(t('zh', 'oauth.sharing.giftCardFaceStarlight')))
  }
  {
    const mock = makeMockCanvas()
    const throwingCtx = {
      ...mock.ctx,
      drawImage() { throw new Error('broken logo') },
    }
    const canvas = {
      width: 0,
      height: 0,
      getContext(kind) { return kind === '2d' ? throwingCtx : null },
    }
    let threw = false
    try {
      renderGiftCardCanvas(canvas, { code, amountText: '$5.00' }, { locale: 'en', logo: { bad: true } })
    } catch {
      threw = true
    }
    check('throwing drawImage falls back to the vector badge without crashing', threw === false)
  }

  console.log('\n[7] source hygiene')
  check('giftCardQr props: 0x11d, versions 1-5, format bits, mask rule present',
    /0x11d/.test(qrSrc) && /111011111000100/.test(qrSrc) && /\(row \+ col\) % 2 === 0/.test(qrSrc))
  check('canvas source contains no emoji and no static binary import',
    !/\p{Extended_Pictographic}/u.test(canvasSrc) && !/\.png['"]/.test(canvasSrc.replace(/new URL\('\.\.\/assets\/logo\.png', import\.meta\.url\)\.href/g, '')))
} finally {
  delete globalThis.Image
}

console.log(`\ngiftCardCanvas.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
