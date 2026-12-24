/**
 * Festive FatiaoAI gift card canvas renderer.
 *
 * Draws the 1200×756 shareable gift card matching the web console's six
 * curated holiday faces (crimson / obsidian / starlight / emerald /
 * champagne / lantern), including the logo badge, localized copy, masked or
 * full redemption code, and a scannable ISO-18004 QR code pointing at the
 * redeem URL.
 *
 * Pure canvas + i18n helpers only — no static image imports, no DOM globals
 * touched at module load, so it runs both in the renderer and under
 * `node --import tsx`.
 */
import { t } from '../i18n/i18n'
import { buildFatiaoWebUrl } from './quotaRingModel'
import { drawGiftCardQr } from './giftCardQr'

export const GIFT_CARD_WIDTH = 1200
export const GIFT_CARD_HEIGHT = 756

export type GiftCardMotif = 'starburst' | 'firework' | 'snowflake' | 'holly' | 'filigree' | 'lantern'

export interface GiftCardFace {
  id: string
  labelKey: string
  motif: GiftCardMotif
  light: boolean
  stops: Array<[number, string]>
  accent: string
  ink: string
  muted: string
  border: string
  ribbon: [string, string, string]
  ribbonEdge: string
  glow: string
  line: string
  sheen: string
  plateBg: string
  plateBorder: string
  plateInk: string
  plateMuted: string
  badgeBg: string
  badgeBorder: string
  badgeInk: string
  logoPlateBg: string
  logoPlateBorder: string
  sparkle: string
}

export const GIFT_CARD_FACES: readonly GiftCardFace[] = [
  {
    id: 'crimson',
    labelKey: 'oauth.sharing.giftCardFaceCrimson',
    motif: 'starburst',
    light: false,
    stops: [[0, '#7c0f24'], [0.52, '#a61734'], [1, '#540818']],
    accent: '#f6d27a',
    ink: '#fff8ef',
    muted: '#f3cfd2',
    border: 'rgba(246,210,122,.62)',
    ribbon: ['#f8df96', '#d9a441', '#9c6c1d'],
    ribbonEdge: 'rgba(255,244,210,.72)',
    glow: 'rgba(251,211,119,.24)',
    line: 'rgba(246,210,122,.20)',
    sheen: 'rgba(255,244,214,.08)',
    plateBg: 'rgba(42,6,14,.46)',
    plateBorder: 'rgba(246,210,122,.48)',
    plateInk: '#fff9f0',
    plateMuted: '#f5d5a0',
    badgeBg: 'rgba(246,210,122,.20)',
    badgeBorder: 'rgba(246,210,122,.60)',
    badgeInk: '#fce5a6',
    logoPlateBg: 'rgba(255,252,247,.94)',
    logoPlateBorder: 'rgba(246,210,122,.78)',
    sparkle: '#fde68a',
  },
  {
    id: 'obsidian',
    labelKey: 'oauth.sharing.giftCardFaceObsidian',
    motif: 'firework',
    light: false,
    stops: [[0, '#0c101a'], [0.55, '#17151c'], [1, '#241a11']],
    accent: '#ecc165',
    ink: '#faf5e8',
    muted: '#cfc09d',
    border: 'rgba(236,193,101,.58)',
    ribbon: ['#f8df9c', '#cfa045', '#87601c'],
    ribbonEdge: 'rgba(255,245,214,.68)',
    glow: 'rgba(236,193,101,.22)',
    line: 'rgba(236,193,101,.18)',
    sheen: 'rgba(255,255,255,.06)',
    plateBg: 'rgba(7,9,15,.54)',
    plateBorder: 'rgba(236,193,101,.44)',
    plateInk: '#fffaf0',
    plateMuted: '#e4cb90',
    badgeBg: 'rgba(236,193,101,.18)',
    badgeBorder: 'rgba(236,193,101,.56)',
    badgeInk: '#f8df9c',
    logoPlateBg: 'rgba(255,255,255,.94)',
    logoPlateBorder: 'rgba(236,193,101,.72)',
    sparkle: '#f6d686',
  },
  {
    id: 'starlight',
    labelKey: 'oauth.sharing.giftCardFaceStarlight',
    motif: 'snowflake',
    light: false,
    stops: [[0, '#071735'], [0.52, '#102e66'], [1, '#1a458c']],
    accent: '#a5d8ff',
    ink: '#f4f9ff',
    muted: '#b6d2f5',
    border: 'rgba(165,216,255,.58)',
    ribbon: ['#eef7ff', '#9ecbf8', '#4f80c2'],
    ribbonEdge: 'rgba(255,255,255,.76)',
    glow: 'rgba(125,196,255,.26)',
    line: 'rgba(179,221,255,.20)',
    sheen: 'rgba(255,255,255,.08)',
    plateBg: 'rgba(5,16,40,.52)',
    plateBorder: 'rgba(165,216,255,.46)',
    plateInk: '#f7fbff',
    plateMuted: '#bcd8fa',
    badgeBg: 'rgba(165,216,255,.18)',
    badgeBorder: 'rgba(165,216,255,.56)',
    badgeInk: '#dceeff',
    logoPlateBg: 'rgba(255,255,255,.95)',
    logoPlateBorder: 'rgba(165,216,255,.75)',
    sparkle: '#e0f2fe',
  },
  {
    id: 'emerald',
    labelKey: 'oauth.sharing.giftCardFaceEmerald',
    motif: 'holly',
    light: false,
    stops: [[0, '#05271f'], [0.54, '#0c4637'], [1, '#145a45']],
    accent: '#f2ca6d',
    ink: '#f2fff9',
    muted: '#b2decb',
    border: 'rgba(242,202,109,.56)',
    ribbon: ['#f9e2a2', '#d7a544', '#8e641b'],
    ribbonEdge: 'rgba(255,247,220,.70)',
    glow: 'rgba(94,234,212,.20)',
    line: 'rgba(242,202,109,.18)',
    sheen: 'rgba(255,255,255,.07)',
    plateBg: 'rgba(3,24,19,.52)',
    plateBorder: 'rgba(242,202,109,.44)',
    plateInk: '#f5fffb',
    plateMuted: '#d5e8c2',
    badgeBg: 'rgba(242,202,109,.18)',
    badgeBorder: 'rgba(242,202,109,.56)',
    badgeInk: '#fae3a4',
    logoPlateBg: 'rgba(255,255,255,.94)',
    logoPlateBorder: 'rgba(242,202,109,.74)',
    sparkle: '#fde68a',
  },
  {
    id: 'champagne',
    labelKey: 'oauth.sharing.giftCardFaceChampagne',
    motif: 'filigree',
    light: true,
    stops: [[0, '#fcf3df'], [0.55, '#f0d8a8'], [1, '#dfb56d']],
    accent: '#8c5414',
    ink: '#281908',
    muted: '#5c3d16',
    border: 'rgba(140,84,20,.46)',
    ribbon: ['#b87324', '#8e5113', '#68380b'],
    ribbonEdge: 'rgba(255,243,212,.72)',
    glow: 'rgba(255,255,255,.46)',
    line: 'rgba(140,84,20,.18)',
    sheen: 'rgba(255,255,255,.26)',
    plateBg: 'rgba(255,252,244,.78)',
    plateBorder: 'rgba(140,84,20,.38)',
    plateInk: '#231506',
    plateMuted: '#664318',
    badgeBg: 'rgba(140,84,20,.14)',
    badgeBorder: 'rgba(140,84,20,.42)',
    badgeInk: '#5c3309',
    logoPlateBg: 'rgba(255,255,255,.96)',
    logoPlateBorder: 'rgba(140,84,20,.42)',
    sparkle: '#9c6018',
  },
  {
    id: 'lantern',
    labelKey: 'oauth.sharing.giftCardFaceLantern',
    motif: 'lantern',
    light: false,
    stops: [[0, '#2b0f3d'], [0.46, '#641c55'], [0.80, '#a63648'], [1, '#d47435']],
    accent: '#fcd34d',
    ink: '#fff8f2',
    muted: '#f3cbd0',
    border: 'rgba(252,211,77,.58)',
    ribbon: ['#fde68a', '#e3a53a', '#9c5a18'],
    ribbonEdge: 'rgba(255,248,220,.72)',
    glow: 'rgba(252,211,77,.24)',
    line: 'rgba(253,224,158,.20)',
    sheen: 'rgba(255,245,225,.08)',
    plateBg: 'rgba(30,9,40,.52)',
    plateBorder: 'rgba(252,211,77,.46)',
    plateInk: '#fffaf5',
    plateMuted: '#f7d9a8',
    badgeBg: 'rgba(252,211,77,.20)',
    badgeBorder: 'rgba(252,211,77,.58)',
    badgeInk: '#fef08a',
    logoPlateBg: 'rgba(255,255,255,.94)',
    logoPlateBorder: 'rgba(252,211,77,.74)',
    sparkle: '#fef08a',
  },
]

const FACE_ALIASES: Record<string, string> = {
  cobalt: 'starlight',
  sunset: 'lantern',
  porcelain: 'champagne',
}

export function giftCardFaceById(id?: string): GiftCardFace {
  const normalized = String(id ?? '').trim().toLowerCase()
  const canonical = FACE_ALIASES[normalized] ?? normalized
  const found = GIFT_CARD_FACES.find((face) => face.id === canonical)
  return found ?? GIFT_CARD_FACES[0]
}

export function giftCardFaceGradient(face: GiftCardFace | string): string {
  const resolved = typeof face === 'string' ? giftCardFaceById(face) : face
  const stops = resolved.stops
    .map(([position, color]) => `${color} ${Math.round(position * 100)}%`)
    .join(', ')
  return `linear-gradient(135deg, ${stops})`
}

export function giftCardFileName(faceId?: string): string {
  return `fatiaoai-giftcard-${giftCardFaceById(faceId).id}.png`
}

export function buildGiftCardRedeemUrl(code: string, locale?: string): string {
  const base = buildFatiaoWebUrl('/console', locale || 'en')
  let origin = 'https://fatiaoai.com'
  try {
    origin = new URL(base).origin
  } catch {
    origin = base.replace(/\/console.*$/, '')
  }
  return `${origin}/?redeem=${encodeURIComponent(String(code ?? ''))}`
}

export function maskGiftCardCode(code: string): string {
  const trimmed = String(code ?? '').trim()
  const prefix = /^([A-Za-z]+)-/.exec(trimmed)?.[1]?.toUpperCase() ?? 'FTGC'
  return `${prefix}-****-****-****-XXXX`
}

export function buildGiftCardShareText(params: {
  amountText: string
  code: string
  locale: string
  hideAmount?: boolean
}): string {
  const code = String(params.code ?? '')
  const locale = params.locale || 'en'
  const url = buildGiftCardRedeemUrl(code, locale)
  if (params.hideAmount) {
    return t(locale, 'oauth.sharing.giftCardShareTextNoAmount', { code, url })
  }
  return t(locale, 'oauth.sharing.giftCardShareText', {
    amount: params.amountText || '****',
    code,
    url,
  })
}

export function getBundledGiftCardLogoUrl(): string {
  return new URL('../assets/logo.png', import.meta.url).href
}

export interface GiftCardLogoLike {
  src?: string
  complete?: boolean
  naturalWidth?: number
  onload?: ((ev?: unknown) => void) | null
  onerror?: ((ev?: unknown) => void) | null
}

let cachedLogo: GiftCardLogoLike | null = null
let logoInFlight: Promise<GiftCardLogoLike | null> | null = null

/** Load (and cache) the bundled logo; resolves `null` when no DOM Image exists. */
export function loadGiftCardLogo(): Promise<GiftCardLogoLike | null> {
  if (cachedLogo) return Promise.resolve(cachedLogo)
  if (logoInFlight) return logoInFlight
  const ImageCtor = (globalThis as { Image?: new () => GiftCardLogoLike }).Image
  if (typeof ImageCtor !== 'function') return Promise.resolve(null)

  const promise = new Promise<GiftCardLogoLike | null>((resolve) => {
    let settled = false
    const finish = (result: GiftCardLogoLike | null): void => {
      if (settled) return
      settled = true
      if (result) cachedLogo = result
      resolve(result)
    }
    try {
      const img = new ImageCtor()
      img.onload = () => finish(img)
      img.onerror = () => finish(null)
      img.src = getBundledGiftCardLogoUrl()
      if (
        img.complete === true &&
        (typeof img.naturalWidth !== 'number' || img.naturalWidth > 0)
      ) {
        finish(img)
      }
    } catch {
      finish(null)
    }
  })
  logoInFlight = promise
  void promise.then((result) => {
    if (!result && logoInFlight === promise) logoInFlight = null
  })
  return promise
}

/** Await the logo with a bounded timeout fallback (never rejects/throws). */
export function ensureGiftCardLogoReady(timeoutMs = 1500): Promise<GiftCardLogoLike | null> {
  if (cachedLogo) return Promise.resolve(cachedLogo)
  const load = loadGiftCardLogo()
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return load
  if (timeoutMs === 0) return Promise.resolve(cachedLogo)
  return new Promise<GiftCardLogoLike | null>((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      if (logoInFlight === load) logoInFlight = null
      resolve(cachedLogo)
    }, timeoutMs)
    load.then(
      (img) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(img ?? cachedLogo)
      },
      () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(cachedLogo)
      },
    )
  })
}

export interface GiftCardRenderCard {
  id?: string
  code: string
  amountText: string
  note?: string | null
  faceId?: string
  locale?: string
  hideAmount?: boolean
  maskCode?: boolean
}

export interface GiftCardRenderOptions {
  locale?: string
  faceId?: string
  face?: string | GiftCardFace
  hideAmount?: boolean
  maskCode?: boolean
  logo?: CanvasImageSource | GiftCardLogoLike | null
}

type Ctx = CanvasRenderingContext2D & {
  roundRect?: (x: number, y: number, w: number, h: number, r: number) => void
}

function roundRectPath(ctx: Ctx, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2))
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  if (r > 0 && typeof ctx.quadraticCurveTo === 'function') {
    ctx.quadraticCurveTo(x + w, y, x + w, y + r)
    ctx.lineTo(x + w, y + h - r)
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
    ctx.lineTo(x + r, y + h)
    ctx.quadraticCurveTo(x, y + h, x, y + h - r)
    ctx.lineTo(x, y + r)
    ctx.quadraticCurveTo(x, y, x + r, y)
  } else {
    ctx.lineTo(x + w, y)
    ctx.lineTo(x + w, y + h)
    ctx.lineTo(x, y + h)
    ctx.lineTo(x, y)
  }
  ctx.closePath()
}

function fillRoundRect(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  fill: string | CanvasGradient,
): void {
  ctx.save()
  roundRectPath(ctx, x, y, w, h, radius)
  ctx.clip()
  ctx.fillStyle = fill
  ctx.fillRect(x, y, w, h)
  ctx.restore()
}

function strokeRoundRect(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  stroke: string,
  lineWidth: number,
): void {
  roundRectPath(ctx, x, y, w, h, radius)
  ctx.strokeStyle = stroke
  ctx.lineWidth = lineWidth
  ctx.stroke()
}

function linearGradient(
  ctx: Ctx,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stops: readonly [number, string][],
  fallback: string,
): string | CanvasGradient {
  if (typeof ctx.createLinearGradient !== 'function') return fallback
  try {
    const gradient = ctx.createLinearGradient(x0, y0, x1, y1)
    for (const [position, color] of stops) gradient.addColorStop(position, color)
    return gradient
  } catch {
    return fallback
  }
}

function radialSpotlight(
  ctx: Ctx,
  cx: number,
  cy: number,
  radius: number,
  color: string,
): void {
  if (typeof ctx.createRadialGradient !== 'function') return
  try {
    const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius)
    gradient.addColorStop(0, color)
    gradient.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, GIFT_CARD_WIDTH, GIFT_CARD_HEIGHT)
  } catch {
    /* ignore incomplete mocks */
  }
}

function starPath(ctx: Ctx, cx: number, cy: number, outer: number, inner: number, points: number): void {
  ctx.beginPath()
  const total = points * 2
  for (let i = 0; i < total; i++) {
    const angle = (Math.PI * i) / points - Math.PI / 2
    const radius = i % 2 === 0 ? outer : inner
    const x = cx + Math.cos(angle) * radius
    const y = cy + Math.sin(angle) * radius
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.closePath()
}

function drawStar(
  ctx: Ctx,
  cx: number,
  cy: number,
  outer: number,
  inner: number,
  points: number,
  fill: string,
  alpha: number,
): void {
  ctx.save()
  ctx.globalAlpha = alpha
  starPath(ctx, cx, cy, outer, inner, points)
  ctx.fillStyle = fill
  ctx.fill()
  ctx.restore()
}

function drawSnowflake(
  ctx: Ctx,
  cx: number,
  cy: number,
  radius: number,
  color: string,
  alpha: number,
): void {
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.strokeStyle = color
  ctx.lineWidth = 2
  ctx.lineCap = 'round'
  for (let arm = 0; arm < 6; arm++) {
    const angle = (Math.PI / 3) * arm
    const dx = Math.cos(angle)
    const dy = Math.sin(angle)
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.lineTo(cx + dx * radius, cy + dy * radius)
    const branchX = cx + dx * radius * 0.62
    const branchY = cy + dy * radius * 0.62
    for (const spread of [-Math.PI / 4, Math.PI / 4]) {
      const branchAngle = angle + spread
      ctx.moveTo(branchX, branchY)
      ctx.lineTo(
        branchX + Math.cos(branchAngle) * radius * 0.32,
        branchY + Math.sin(branchAngle) * radius * 0.32,
      )
    }
    ctx.stroke()
  }
  ctx.restore()
}

function drawMotif(ctx: Ctx, face: GiftCardFace): void {
  ctx.save()
  switch (face.motif) {
    case 'starburst': {
      drawStar(ctx, 1044, 116, 42, 15, 8, face.sparkle, 0.48)
      drawStar(ctx, 1122, 82, 20, 7, 8, face.accent, 0.55)
      drawStar(ctx, 960, 78, 16, 6, 8, face.sparkle, 0.42)
      drawStar(ctx, 1094, 292, 24, 9, 8, face.accent, 0.32)
      drawStar(ctx, 62, 682, 18, 7, 8, face.sparkle, 0.26)
      break
    }
    case 'firework': {
      const bursts: Array<[number, number, number]> = [
        [1042, 118, 54],
        [1124, 236, 32],
        [948, 306, 26],
      ]
      for (const [cx, cy, radius] of bursts) {
        ctx.globalAlpha = 0.42
        ctx.strokeStyle = face.accent
        ctx.lineWidth = 2
        ctx.beginPath()
        for (let ray = 0; ray < 12; ray++) {
          const angle = (Math.PI * 2 * ray) / 12
          ctx.moveTo(cx + Math.cos(angle) * radius * 0.32, cy + Math.sin(angle) * radius * 0.32)
          ctx.lineTo(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius)
        }
        ctx.stroke()
        ctx.fillStyle = face.sparkle
        for (let dot = 0; dot < 12; dot++) {
          const angle = (Math.PI * 2 * dot) / 12 + 0.18
          ctx.beginPath()
          ctx.arc(cx + Math.cos(angle) * radius * 0.82, cy + Math.sin(angle) * radius * 0.82, 2, 0, Math.PI * 2)
          ctx.fill()
        }
      }
      ctx.globalAlpha = 1
      break
    }
    case 'snowflake': {
      drawSnowflake(ctx, 1042, 116, 42, face.sparkle, 0.5)
      drawSnowflake(ctx, 1122, 98, 20, face.accent, 0.46)
      drawSnowflake(ctx, 952, 72, 15, face.sparkle, 0.34)
      drawSnowflake(ctx, 1092, 292, 22, face.accent, 0.28)
      break
    }
    case 'holly': {
      ctx.globalAlpha = 0.42
      ctx.fillStyle = face.accent
      for (const [cx, cy, rot] of [
        [1030, 112, -0.5],
        [1084, 104, 0.3],
        [1072, 268, 0.7],
      ] as const) {
        ctx.save()
        ctx.translate(cx, cy)
        ctx.rotate(rot)
        ctx.beginPath()
        ctx.ellipse(0, 0, 30, 12, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }
      ctx.fillStyle = face.sparkle
      for (const [cx, cy, r] of [
        [1044, 142, 7],
        [1060, 150, 6],
        [1112, 130, 6],
      ] as const) {
        ctx.beginPath()
        ctx.arc(cx, cy, r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
      break
    }
    case 'filigree': {
      ctx.globalAlpha = 0.38
      ctx.strokeStyle = face.accent
      ctx.lineWidth = 2
      const curls: Array<[number, number, number]> = [
        [1044, 118, 30],
        [1108, 104, 20],
        [975, 84, 16],
        [1084, 286, 22],
        [100, 636, 18],
      ]
      for (const [cx, cy, r] of curls) {
        ctx.beginPath()
        ctx.arc(cx, cy, r, 0.35, Math.PI * 1.65)
        ctx.stroke()
        ctx.beginPath()
        ctx.arc(cx + r * 0.72, cy - r * 0.12, r * 0.36, Math.PI * 0.1, Math.PI * 1.8)
        ctx.stroke()
      }
      ctx.fillStyle = face.accent
      for (const [cx, cy] of [
        [1044, 136],
        [1108, 122],
      ] as const) {
        ctx.beginPath()
        ctx.moveTo(cx, cy - 6)
        ctx.lineTo(cx + 6, cy)
        ctx.lineTo(cx, cy + 6)
        ctx.lineTo(cx - 6, cy)
        ctx.closePath()
        ctx.fill()
      }
      ctx.globalAlpha = 1
      break
    }
    case 'lantern': {
      const lanterns: Array<[number, number, number]> = [
        [1016, 68, 1],
        [1096, 88, 0.78],
      ]
      for (const [cx, cy, scale] of lanterns) {
        ctx.save()
        ctx.globalAlpha = 0.5
        ctx.translate(cx, cy)
        ctx.scale(scale, scale)
        ctx.strokeStyle = face.accent
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.lineTo(0, 16)
        ctx.stroke()
        ctx.fillStyle = face.sparkle
        ctx.beginPath()
        ctx.ellipse(0, 42, 22, 28, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = face.accent
        ctx.fillRect(-13, 12, 26, 5)
        ctx.fillRect(-13, 67, 26, 5)
        ctx.beginPath()
        ctx.moveTo(0, 72)
        ctx.lineTo(0, 96)
        ctx.stroke()
        ctx.restore()
      }
      ctx.globalAlpha = 1
      break
    }
  }
  ctx.restore()
}

function drawRibbons(ctx: Ctx, face: GiftCardFace): void {
  const horizontal = linearGradient(
    ctx,
    0,
    192,
    0,
    232,
    [
      [0, face.ribbon[0]],
      [0.5, face.ribbon[1]],
      [1, face.ribbon[2]],
    ],
    face.ribbon[1],
  )
  ctx.fillStyle = horizontal
  ctx.fillRect(0, 192, GIFT_CARD_WIDTH, 40)
  ctx.strokeStyle = face.ribbonEdge
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(0, 192)
  ctx.lineTo(GIFT_CARD_WIDTH, 192)
  ctx.moveTo(0, 232)
  ctx.lineTo(GIFT_CARD_WIDTH, 232)
  ctx.stroke()

  const vertical = linearGradient(
    ctx,
    816,
    0,
    856,
    0,
    [
      [0, face.ribbon[0]],
      [0.5, face.ribbon[1]],
      [1, face.ribbon[2]],
    ],
    face.ribbon[1],
  )
  ctx.fillStyle = vertical
  ctx.fillRect(816, 0, 40, GIFT_CARD_HEIGHT)
  ctx.strokeStyle = face.ribbonEdge
  ctx.beginPath()
  ctx.moveTo(816, 0)
  ctx.lineTo(816, GIFT_CARD_HEIGHT)
  ctx.moveTo(856, 0)
  ctx.lineTo(856, GIFT_CARD_HEIGHT)
  ctx.stroke()

  // V-notched tails hanging from the bow (ending above y = 290).
  const tailGradient = linearGradient(
    ctx,
    836,
    212,
    836,
    290,
    [
      [0, face.ribbon[0]],
      [0.55, face.ribbon[1]],
      [1, face.ribbon[2]],
    ],
    face.ribbon[1],
  )
  const leftTail: Array<[number, number]> = [
    [826, 224],
    [792, 284],
    [806, 278],
    [814, 289],
    [838, 232],
  ]
  ctx.beginPath()
  leftTail.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)))
  ctx.closePath()
  ctx.fillStyle = tailGradient
  ctx.fill()
  ctx.strokeStyle = face.ribbonEdge
  ctx.lineWidth = 1.25
  ctx.stroke()

  const rightTail: Array<[number, number]> = [
    [846, 224],
    [866, 284],
    [854, 278],
    [848, 289],
    [834, 232],
  ]
  ctx.beginPath()
  rightTail.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)))
  ctx.closePath()
  ctx.fillStyle = tailGradient
  ctx.fill()
  ctx.stroke()

  // Bow loops + knot at (836, 212).
  const drawLoop = (cx: number, cy: number, rotation: number): void => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rotation)
    ctx.beginPath()
    if (typeof ctx.ellipse === 'function') {
      ctx.ellipse(0, 0, 27, 15, 0, 0, Math.PI * 2)
    } else {
      ctx.arc(0, 0, 20, 0, Math.PI * 2)
    }
    ctx.fillStyle = tailGradient
    ctx.fill()
    ctx.strokeStyle = face.ribbonEdge
    ctx.lineWidth = 1.25
    ctx.stroke()
    ctx.restore()
  }
  drawLoop(806, 204, -0.45)
  drawLoop(866, 204, 0.45)
  ctx.beginPath()
  ctx.arc(836, 212, 15, 0, Math.PI * 2)
  ctx.fillStyle = face.ribbon[1]
  ctx.fill()
  ctx.strokeStyle = face.ribbonEdge
  ctx.lineWidth = 1.5
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(832, 208, 5, 0, Math.PI * 2)
  ctx.fillStyle = face.ribbon[0]
  ctx.fill()
}

function wrapLines(ctx: Ctx, text: string, maxWidth: number, maxLines: number): string[] {
  const chars = Array.from(text)
  const lines: string[] = []
  let current = ''
  for (const char of chars) {
    const candidate = current + char
    const width =
      typeof ctx.measureText === 'function' ? ctx.measureText(candidate).width : candidate.length * 9
    if (width > maxWidth && current) {
      lines.push(current)
      current = char
      if (lines.length >= maxLines) break
    } else {
      current = candidate
    }
  }
  if (lines.length < maxLines && current) lines.push(current)
  return lines.slice(0, maxLines)
}

/**
 * Draw the complete festive gift card onto a canvas (sets 1200×756 dimensions).
 */
export function renderGiftCardCanvas(
  canvas: HTMLCanvasElement,
  card: GiftCardRenderCard,
  opts: GiftCardRenderOptions = {},
): void {
  if (!canvas) return
  canvas.width = GIFT_CARD_WIDTH
  canvas.height = GIFT_CARD_HEIGHT
  const ctx = canvas.getContext('2d') as Ctx | null
  if (!ctx) return

  const face = (() => {
    if (opts.face && typeof opts.face === 'object') return opts.face
    if (typeof opts.face === 'string') return giftCardFaceById(opts.face)
    return giftCardFaceById(opts.faceId ?? card.faceId)
  })()
  const locale = opts.locale ?? card.locale ?? 'en'
  const hideAmount = opts.hideAmount ?? card.hideAmount ?? false
  const maskCode = opts.maskCode ?? card.maskCode ?? false
  const code = String(card.code ?? '')
  const amountText = hideAmount ? '****' : String(card.amountText ?? '$0.00')
  const note = String(card.note ?? '').trim()
  const redeemUrl = buildGiftCardRedeemUrl(code, locale)
  const qrPayload = code ? redeemUrl : 'https://fatiaoai.com'

  ctx.save()
  roundRectPath(ctx, 0, 0, GIFT_CARD_WIDTH, GIFT_CARD_HEIGHT, 28)
  ctx.clip()

  // Base diagonal gradient.
  const backdrop = linearGradient(
    ctx,
    0,
    0,
    GIFT_CARD_WIDTH,
    GIFT_CARD_HEIGHT,
    face.stops,
    face.stops[Math.floor(face.stops.length / 2)]?.[1] ?? face.accent,
  )
  ctx.fillStyle = backdrop
  ctx.fillRect(0, 0, GIFT_CARD_WIDTH, GIFT_CARD_HEIGHT)

  // Warm/cool spotlights + diagonal silk sheen.
  radialSpotlight(ctx, 960, 100, 440, face.glow)
  radialSpotlight(ctx, 180, 680, 380, face.glow)
  ctx.save()
  ctx.globalAlpha = 0.8
  ctx.fillStyle = face.sheen
  ctx.beginPath()
  ctx.moveTo(0, 520)
  ctx.lineTo(520, 0)
  ctx.lineTo(720, 0)
  ctx.lineTo(80, 756)
  ctx.lineTo(0, 756)
  ctx.closePath()
  ctx.fill()
  ctx.restore()

  // Subtle logo mark watermark.
  ctx.save()
  ctx.globalAlpha = face.light ? 0.06 : 0.05
  ctx.strokeStyle = face.ink
  ctx.lineWidth = 18
  ctx.beginPath()
  ctx.arc(606, 580, 126, 0, Math.PI * 2)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(606, 580, 64, 0, Math.PI * 2)
  ctx.stroke()
  ctx.restore()

  // Double foil border + corner flourishes.
  strokeRoundRect(ctx, 18, 18, GIFT_CARD_WIDTH - 36, GIFT_CARD_HEIGHT - 36, 22, face.border, 3)
  strokeRoundRect(ctx, 30, 30, GIFT_CARD_WIDTH - 60, GIFT_CARD_HEIGHT - 60, 16, face.line, 1)
  ctx.save()
  ctx.strokeStyle = face.border
  ctx.lineWidth = 2
  const corner = 52
  for (const [x, y, dx, dy] of [
    [44, 44, 1, 1],
    [GIFT_CARD_WIDTH - 44, 44, -1, 1],
    [44, GIFT_CARD_HEIGHT - 44, 1, -1],
    [GIFT_CARD_WIDTH - 44, GIFT_CARD_HEIGHT - 44, -1, -1],
  ] as const) {
    ctx.beginPath()
    ctx.moveTo(x + dx * corner, y)
    ctx.lineTo(x, y)
    ctx.lineTo(x, y + dy * corner)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(x + dx * 18, y + dy * 18, 11, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.restore()

  drawMotif(ctx, face)
  drawRibbons(ctx, face)

  // Logo badge (86×86 at 56,54) with 64×64 logo or clean vector fallback.
  fillRoundRect(ctx, 56, 54, 86, 86, 19, face.logoPlateBg)
  strokeRoundRect(ctx, 56, 54, 86, 86, 19, face.logoPlateBorder, 2)
  const logo = opts.logo ?? null
  if (logo && typeof ctx.drawImage === 'function') {
    try {
      ctx.drawImage(logo as CanvasImageSource, 67, 65, 64, 64)
    } catch {
      /* invalid image source — draw the vector fallback below */
      drawLogoFallback(ctx, face)
    }
  } else {
    drawLogoFallback(ctx, face)
  }

  // Brand + localized Gift Card pill.
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = face.ink
  ctx.font = '700 30px "Segoe UI", system-ui, sans-serif'
  ctx.fillText('Fatiao AI', 164, 78)
  const badgeText = t(locale, 'oauth.sharing.giftCardCanvasBadge')
  ctx.font = '600 13px "Segoe UI", system-ui, sans-serif'
  const badgeWidth =
    typeof ctx.measureText === 'function'
      ? Math.ceil(ctx.measureText(badgeText).width) + 26
      : badgeText.length * 8 + 26
  fillRoundRect(ctx, 164, 102, badgeWidth, 28, 14, face.badgeBg)
  strokeRoundRect(ctx, 164, 102, badgeWidth, 28, 14, face.badgeBorder, 1)
  ctx.fillStyle = face.badgeInk
  ctx.textAlign = 'center'
  ctx.fillText(badgeText, 164 + badgeWidth / 2, 117)

  // Right-aligned localized amount.
  ctx.textAlign = 'right'
  ctx.fillStyle = face.muted
  ctx.font = '600 13px "Segoe UI", system-ui, sans-serif'
  ctx.fillText(t(locale, 'oauth.sharing.giftCardCanvasAmount'), 1144, 78)
  ctx.fillStyle = face.ink
  ctx.font = '700 38px "Segoe UI", system-ui, sans-serif'
  ctx.fillText(amountText, 1144, 122)

  // Optional note with vertical accent bar.
  if (note) {
    const noteLines = wrapLines(ctx, note, 676, 2)
    ctx.fillStyle = face.accent
    ctx.fillRect(60, 276, 4, 42)
    ctx.fillStyle = face.ink
    ctx.font = '500 17px "Segoe UI", system-ui, sans-serif'
    ctx.textAlign = 'left'
    noteLines.forEach((line, index) => {
      ctx.fillText(line, 78, 288 + index * 24)
    })
  }

  // Frosted code plate.
  fillRoundRect(ctx, 56, 344, 724, 144, 16, face.plateBg)
  strokeRoundRect(ctx, 56, 344, 724, 144, 16, face.plateBorder, 1.5)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = face.plateMuted
  ctx.font = '600 13px "Segoe UI", system-ui, sans-serif'
  ctx.fillText(t(locale, 'oauth.sharing.giftCardCanvasCode'), 82, 378)
  ctx.fillStyle = face.plateInk
  ctx.font = '700 32px "SFMono-Regular", Consolas, "Liberation Mono", monospace'
  const displayedCode = maskCode ? maskGiftCardCode(code) : code
  ctx.fillText(displayedCode, 82, 432)

  // Foil rule, redeem URL label/value and localized face pill.
  ctx.fillStyle = face.accent
  ctx.globalAlpha = 0.72
  ctx.fillRect(56, 522, 724, 2)
  ctx.globalAlpha = 1
  ctx.fillStyle = face.muted
  ctx.font = '600 12px "Segoe UI", system-ui, sans-serif'
  ctx.fillText(t(locale, 'oauth.sharing.giftCardCanvasRedeemUrl'), 56, 548)
  ctx.fillStyle = face.ink
  ctx.font = '600 17px "SFMono-Regular", Consolas, monospace'
  ctx.fillText('fatiaoai.com', 56, 574)

  const faceText = t(locale, face.labelKey)
  ctx.font = '600 14px "Segoe UI", system-ui, sans-serif'
  const faceWidth =
    typeof ctx.measureText === 'function'
      ? Math.ceil(ctx.measureText(faceText).width) + 30
      : faceText.length * 9 + 30
  fillRoundRect(ctx, 56, 612, faceWidth, 34, 17, face.badgeBg)
  strokeRoundRect(ctx, 56, 612, faceWidth, 34, 17, face.badgeBorder, 1)
  ctx.fillStyle = face.badgeInk
  ctx.textAlign = 'center'
  ctx.fillText(faceText, 56 + faceWidth / 2, 630)

  // White-padded QR frame at 906,434 252×252 + localized scan caption.
  fillRoundRect(ctx, 906, 434, 252, 252, 18, '#ffffff')
  strokeRoundRect(ctx, 906, 434, 252, 252, 18, face.border, 2)
  drawGiftCardQr(ctx, qrPayload, 924, 452, 216)
  ctx.fillStyle = face.muted
  ctx.font = '600 13px "Segoe UI", system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.fillText(t(locale, 'oauth.sharing.giftCardCanvasScanCaption'), 1032, 712)

  ctx.restore()
}

function drawLogoFallback(ctx: Ctx, face: GiftCardFace): void {
  ctx.save()
  ctx.strokeStyle = face.accent
  ctx.fillStyle = face.accent
  ctx.lineWidth = 6
  ctx.beginPath()
  ctx.arc(99, 97, 22, 0, Math.PI * 2)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(99, 97, 8, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.moveTo(99, 66)
  ctx.lineTo(99, 72)
  ctx.moveTo(99, 122)
  ctx.lineTo(99, 128)
  ctx.moveTo(68, 97)
  ctx.lineTo(74, 97)
  ctx.moveTo(124, 97)
  ctx.lineTo(130, 97)
  ctx.stroke()
  ctx.restore()
}
