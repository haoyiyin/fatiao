// brands.js — the ONLY place the two services are named.
//
// The pack serves both Feishu (China, open.feishu.cn) and Lark (international,
// open.larksuite.com): each BOT carries a brand and every host is derived from
// it. Nothing else in the pack may hardcode either service host — the brand
// lock selfcheck (scripts/channelBrands.selfcheck.mjs) enforces that.
//
// Pure constants + pure functions (no I/O): the module is imported by the
// backend, the pi-extension and (via the status payload) reflected in the UI.

export const DEFAULT_BRAND = 'feishu'

// Keyed by id, frozen: a bot record stores the id only, everything else is
// derived here so a stored bot can never smuggle a foreign host into requests.
export const BRANDS = Object.freeze({
  feishu: Object.freeze({
    id: 'feishu',
    // REST / long-connection host.
    apiBase: 'https://open.feishu.cn',
    // Device-authorization + QR landing host (the app-registration flow always
    // bootstraps on the Feishu accounts host; see pair.js).
    accountsBase: 'https://accounts.feishu.cn',
    // Developer console root (not an API endpoint).
    appUrl: 'https://open.feishu.cn/app',
    // Event-subscription doc for `im.message.receive_v1` (UI hint link).
    receiveDocUrl:
      'https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive',
    label: '飞书',
    labelEn: 'Feishu',
    botLabel: '飞书机器人',
  }),
  lark: Object.freeze({
    id: 'lark',
    apiBase: 'https://open.larksuite.com',
    accountsBase: 'https://accounts.larksuite.com',
    appUrl: 'https://open.larksuite.com/app',
    receiveDocUrl:
      'https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive',
    label: 'Lark',
    labelEn: 'Lark',
    botLabel: 'Lark 机器人',
  }),
})

export const BRAND_IDS = Object.freeze(Object.keys(BRANDS))

/**
 * Unknown / missing / junk values read as the default brand: `bots.json`
 * entries written before the merge (no brand field) must keep working as
 * Feishu bots, and a hand-edited value must never select a foreign service.
 */
export function normalizeBrand(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return s === 'lark' ? 'lark' : DEFAULT_BRAND
}

/** The host set + display labels of one brand (normalized). */
export function brandHosts(brand) {
  return BRANDS[normalizeBrand(brand)]
}

/** Developer console URL of a brand. */
export function consoleUrl(brand) {
  return brandHosts(brand).appUrl
}

/** CLI fallback landing page (`.../page/cli?user_code=…`) of a brand. */
export function qrPageUrl(brand, userCode) {
  return `${brandHosts(brand).apiBase}/page/cli?user_code=${encodeURIComponent(String(userCode ?? ''))}`
}

/** Human label of a brand in the UI language (`zh` anything else → English). */
export function brandLabel(brand, lang) {
  const hosts = brandHosts(brand)
  return lang === 'zh' ? hosts.label : hosts.labelEn
}
