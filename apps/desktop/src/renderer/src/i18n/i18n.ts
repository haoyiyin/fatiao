import arDict from './locales/ar.json' with { type: 'json' }
import esDict from './locales/es.json' with { type: 'json' }
import jaDict from './locales/ja.json' with { type: 'json' }
import koDict from './locales/ko.json' with { type: 'json' }
import ruDict from './locales/ru.json' with { type: 'json' }
import viDict from './locales/vi.json' with { type: 'json' }
import zhHantDict from './locales/zh-hant.json' with { type: 'json' }

export type AppLocale = string

const SUPPORTED_BASE_LOCALES = new Set(['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es'])

/**
 * Normalize any BCP-47-ish caller tag (`zh-CN`, `zh_TW`, `en-US`, `ja-JP`) to a
 * shipped UI locale id. Simplified Chinese → `zh`, Traditional → `zh-hant`,
 * English → `en`; other exact overlay/base matches win, else the primary
 * subtag when supported, else `en`.
 */
export function normalizeLocale(raw: string | undefined | null): AppLocale {
  const tag = String(raw ?? '').trim().toLowerCase().replace(/_/g, '-')
  if (!tag) return DEFAULT_LOCALE
  if (tag === 'zh-hant' || tag.startsWith('zh-hant-') || tag === 'zh-tw' || tag === 'zh-hk' || tag === 'zh-mo' || tag.startsWith('zh-tw-') || tag.startsWith('zh-hk-') || tag.startsWith('zh-mo-')) return 'zh-hant'
  if (tag === 'zh' || tag === 'zh-cn' || tag === 'zh-sg' || tag === 'zh-hans' || tag.startsWith('zh-hans-') || tag.startsWith('zh-cn-') || tag.startsWith('zh-sg-')) return 'zh'
  if (tag === 'en' || tag.startsWith('en-')) return 'en'
  if (tag === 'zh-hant') return 'zh-hant'
  const base = tag.split('-')[0]
  // Exact overlay match first (e.g. a plugin locale `fr` or `pt-br` registered
  // at runtime), then the shipped base language.
  if (overlay.has(tag)) return tag
  if (base === 'zh') return /hant|tw|hk|mo/.test(tag) ? 'zh-hant' : 'zh'
  if (SUPPORTED_BASE_LOCALES.has(base) || LOCALE_DISPLAY_NAMES[base] || overlay.has(base)) return base
  if (LOCALE_DISPLAY_NAMES[tag]) return tag
  return 'en'
}

export function detectLocale(): string {
  if (typeof navigator === 'undefined' || !navigator.language) return 'en'
  return normalizeLocale(navigator.language)
}

let currentLocale = 'zh'
export function setCurrentLocale(l: string): void {
  const next = normalizeLocale(l)
  if (next === currentLocale) return
  currentLocale = next
  // localeListeners is declared further down; by the time callers invoke this
  // (after module init) it exists. Guard via try for any early-init call.
  try { bumpLocales() } catch { /* listeners not initialized yet */ }
}
export function getCurrentLocale(): string {
  return currentLocale
}

const RTL_PREFIX = new Set(['ar', 'he', 'fa', 'ur'])

/** locale code → BCP-47 tag for `<html lang>` (unknown codes pass through as-is). */
const LANG_TAG: Record<string, string> = {
  zh: 'zh-CN',
  'zh-hans': 'zh-Hans',
  'zh-hant': 'zh-Hant',
  'pt-br': 'pt-BR',
}
export function localeToLangTag(code: string): string {
  const raw = String(code || '').trim().toLowerCase().replace(/_/g, '-')
  const c = normalizeLocale(code)
  const base = raw.split('-')[0]
  if (SUPPORTED_BASE_LOCALES.has(base) || LANG_TAG[raw] || LANG_TAG[c] || overlay.has(raw)) return LANG_TAG[c] ?? c
  return raw
}

export function isRtlLocale(code: string): boolean {
  const sub = String(code || '').trim().toLowerCase().replace(/_/g, '-').split('-')[0]
  return RTL_PREFIX.has(sub)
}

export function applyDocumentDir(code: string): void {
  if (typeof document === 'undefined') return
  document.documentElement.dir = isRtlLocale(code) ? 'rtl' : 'ltr'
  // `lang` drives screen-reader pronunciation and CJK font fallback/line-breaking,
  // so it must follow the UI locale, not the static zh-CN in index.html.
  const tag = localeToLangTag(code)
  if (tag) document.documentElement.lang = tag
}

export type MessageKey =
  | 'nav.newTask'
  | 'nav.emptyTasks'
  | 'nav.session.rename'
  | 'nav.skills'
  | 'nav.settings'
  | 'nav.tavern'
  | 'nav.sider.collapse'
  | 'nav.sider.expand'
  | 'nav.err.running'
  // 侧栏顶部导航与「会话」区（2026-10-23 产品决定）：主 chat 永远叫 Fatiao，
  // 下面一项是活动页；列表区标题是「会话」，右侧 + 号新建独立上下文的会话。
  | 'nav.mainChat'
  | 'nav.activity'
  | 'nav.ideas'
  | 'oauth.section.title'
  | 'oauth.section.subtitle'
  | 'oauth.fatiao.sectionTitle'
  | 'oauth.fatiao.sectionSubtitle'
  | 'oauth.fatiao.signInButton'
  | 'oauth.fatiao.steamDirectButton'
  | 'oauth.fatiao.steamDirectHint'
  | 'oauth.fatiao.bindEmailSubmit'
  | 'oauth.fatiao.redeemGiftCardButton'
  | 'oauth.addLogin'
  | 'oauth.mode.used'
  | 'oauth.mode.left'
  | 'oauth.refresh'
  | 'oauth.status.connected'
  | 'oauth.status.not_connected'
  | 'oauth.status.expired'
  | 'oauth.status.actionRequired'
  | 'oauth.error.antigravityCliMissing'
  | 'oauth.stale'
  | 'oauth.quota.unavailable'
  | 'oauth.quota.external'
  | 'oauth.quota.afterFirstRequest'
  | 'oauth.actions.signin'
  | 'oauth.actions.reauth'
  | 'oauth.actions.signout'
  | 'oauth.actions.refresh'
  | 'oauth.actions.cancel'
  | 'oauth.actions.collapse'
  | 'oauth.actions.submit'
  | 'oauth.actions.openUrl'
  | 'oauth.actions.copyCode'
  | 'oauth.actions.manageModels'
  | 'oauth.actions.subscribe'
  | 'oauth.actions.subscribeHint'
  | 'oauth.models.title'
  | 'oauth.models.refresh'
  | 'oauth.models.refreshing'
  | 'oauth.models.add'
  | 'oauth.models.idPlaceholder'
  | 'oauth.models.invalidId'
  | 'oauth.models.namePlaceholder'
  | 'oauth.models.searchPlaceholder'
  | 'oauth.models.filterAll'
  | 'oauth.models.filterActive'
  | 'oauth.models.filterHidden'
  | 'oauth.models.restoreAll'
  | 'oauth.models.sourceCustom'
  | 'oauth.models.sourceDiscovered'
  | 'oauth.models.delete'
  | 'oauth.models.hide'
  | 'oauth.models.restore'
  | 'oauth.models.empty'
  | 'oauth.models.summary'
  | 'oauth.models.clickHint'
  | 'oauth.form.provider'
  | 'oauth.form.region'
  | 'oauth.form.githubHost'
  | 'oauth.form.enterpriseDomain'
  | 'oauth.form.enterpriseDomainRequired'
  | 'oauth.region.kimiCn'
  | 'oauth.region.kimiGlobal'
  | 'oauth.region.minimaxCn'
  | 'oauth.region.minimaxGlobal'
  | 'oauth.region.githubCom'
  | 'oauth.region.githubGhe'
  | 'oauth.authKind.pkce'
  | 'oauth.authKind.deviceCode'
  | 'oauth.authKind.cliBridge'
  | 'oauth.authKind.emailPassword'
  // FatiaoAI first-party account: an email + password form instead of a redirect,
  // plus a USD wallet readout (and the Steam-owner $5 credit stages).
  | 'oauth.fatiao.mode.bind'
  | 'oauth.fatiao.mode.login'
  | 'oauth.fatiao.email'
  | 'oauth.fatiao.confirmEmail'
  | 'oauth.fatiao.password'
  | 'oauth.fatiao.confirmPassword'
  | 'oauth.fatiao.emailCode'
  | 'oauth.fatiao.sendCode'
  | 'oauth.fatiao.resendCodeIn'
  | 'oauth.fatiao.codeSent'
  | 'oauth.fatiao.codeSentExisting'
  | 'oauth.fatiao.bindNewEmailHint'
  | 'oauth.fatiao.linkExistingCodeHint'
  | 'oauth.fatiao.bindEmailButton'
  | 'oauth.fatiao.linkSteamButton'
  | 'oauth.fatiao.linkSteamBusy'
  | 'oauth.fatiao.linkSteamSuccess'
  | 'oauth.fatiao.linkExistingSubmit'
  | 'oauth.fatiao.bindHint'
  | 'oauth.fatiao.loginHint'
  | 'oauth.fatiao.bindSubmit'
  | 'oauth.fatiao.loginSubmit'
  | 'oauth.fatiao.balance'
  | 'oauth.fatiao.balanceLoading'
  | 'oauth.fatiao.balance.held'
  | 'oauth.fatiao.balance.menuAria'
  | 'oauth.fatiao.menu.pricing'
  | 'oauth.fatiao.menu.usageDetails'
  | 'oauth.fatiao.bonus.claimable'
  | 'oauth.fatiao.bonus.stage1_granted'
  | 'oauth.fatiao.bonus.unlocked'
  | 'oauth.fatiao.bonus.frozen'
  | 'oauth.fatiao.bonus.ineligible'
  | 'oauth.fatiao.error.emailInvalid'
  | 'oauth.fatiao.error.emailMismatch'
  | 'oauth.fatiao.error.passwordTooShort'
  | 'oauth.fatiao.error.passwordMismatch'
  | 'oauth.fatiao.error.codeRequired'
  | 'oauth.fatiao.error.passwordRequired'
  | 'oauth.fatiao.error.sendCodeFirst'
  | 'oauth.fatiao.error.E_EMAIL_TAKEN'
  | 'oauth.fatiao.error.E_EMAIL_ALREADY_BOUND'
  | 'oauth.fatiao.error.E_STEAM_OWNERSHIP_REQUIRED'
  | 'oauth.fatiao.error.E_STEAM_TICKET_UNAVAILABLE'
  | 'oauth.fatiao.error.E_INVALID_CREDENTIALS'
  | 'oauth.fatiao.error.E_REGISTRATION_CLOSED'
  | 'oauth.fatiao.error.E_TOO_MANY_ATTEMPTS'
  | 'oauth.fatiao.error.E_INVALID_CODE'
  | 'oauth.fatiao.error.E_CODE_EXPIRED'
  | 'oauth.fatiao.error.E_MAIL_DELIVERY_FAILED'
  | 'oauth.fatiao.error.E_MAIL_NOT_CONFIGURED'
  | 'oauth.fatiao.error.E_STEAM_ALREADY_LINKED'
  | 'oauth.fatiao.error.E_IDENTITY_TAKEN'
  | 'oauth.fatiao.error.E_NO_STEAM'
  | 'oauth.fatiao.error.E_STATE_INVALID'
  | 'oauth.fatiao.topup.button'
  | 'oauth.fatiao.topup.title'
  | 'oauth.fatiao.topup.balance'
  | 'oauth.fatiao.topup.stage1Hint'
  | 'oauth.fatiao.topup.sandbox'
  | 'oauth.fatiao.topup.disabled'
  | 'oauth.fatiao.topup.feeNote'
  | 'oauth.fatiao.topup.payAmount'
  | 'oauth.fatiao.topup.creditAmount'
  | 'oauth.fatiao.topup.promoPayAmount'
  | 'oauth.fatiao.topup.promoBreakdown'
  | 'oauth.fatiao.topup.promoTotalCredit'
  | 'oauth.fatiao.topup.loading'
  | 'oauth.fatiao.topup.loadError'
  | 'oauth.fatiao.topup.initiating'
  | 'oauth.fatiao.topup.awaitingOverlay'
  | 'oauth.fatiao.topup.finalizing'
  | 'oauth.fatiao.topup.succeeded'
  | 'oauth.fatiao.topup.cancelled'
  | 'oauth.fatiao.topup.cancel'
  | 'oauth.fatiao.topup.finalize'
  | 'oauth.fatiao.topup.close'
  | 'oauth.fatiao.topup.error.generic'
  | 'oauth.fatiao.topup.error.E_STEAM_MICROTXN_DISABLED'
  | 'oauth.fatiao.topup.error.E_NO_STEAM'
  | 'oauth.fatiao.topup.error.E_STEAM_UNAVAILABLE'
  | 'oauth.fatiao.topup.error.E_DAILY_CAP_EXCEEDED'
  | 'oauth.fatiao.topup.error.E_MONTHLY_CAP_EXCEEDED'
  | 'oauth.fatiao.topup.error.E_ACCOUNT_SUSPENDED'
  | 'oauth.fatiao.topup.error.E_OAUTH_EXPIRED'
  | 'oauth.fatiao.topup.error.E_TOPUP_TIMEOUT'
  | 'oauth.fatiao.topup.error.E_TOPUP_IN_PROGRESS'
  | 'oauth.fatiao.topup.error.E_ORDER_NOT_FINALIZABLE'
  | 'oauth.fatiao.topup.giftCard.title'
  | 'oauth.fatiao.topup.giftCard.description'
  | 'oauth.fatiao.topup.giftCard.codeLabel'
  | 'oauth.fatiao.topup.giftCard.submit'
  | 'oauth.fatiao.topup.giftCard.redeeming'
  | 'oauth.fatiao.topup.giftCard.succeeded'
  | 'oauth.fatiao.topup.giftCard.error.generic'
  | 'oauth.fatiao.topup.giftCard.error.E_INVALID_GIFT_CARD_CODE'
  | 'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_NOT_FOUND'
  | 'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_VOIDED'
  | 'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_ALREADY_REDEEMED'
  | 'oauth.fatiao.topup.giftCard.error.E_ACCOUNT_SUSPENDED'
  | 'oauth.fatiao.topup.giftCard.error.E_RATE_LIMITED'
  // FatiaoAI web entry points (pricing + billing docs) at the three decision
  // points: the signed-in wallet, the top-up modal and the model modal.
  | 'oauth.fatiao.links.pricing'
  | 'oauth.fatiao.links.docs'
  | 'oauth.fatiao.links.viewPricing'
  | 'oauth.fatiao.links.billingGuide'
  | 'oauth.fatiao.links.livePricing'
  | 'oauth.sharing.masterLabel'
  | 'oauth.sharing.helpAriaLabel'
  | 'oauth.sharing.helpTitle'
  | 'oauth.sharing.helpDesc'
  | 'oauth.sharing.helpBulletKeys'
  | 'oauth.sharing.helpBulletControl'
  | 'oauth.sharing.helpBulletEarnings'
  | 'oauth.sharing.helpLearnMore'
  | 'oauth.sharing.openEarnings'
  | 'oauth.sharing.viewDetails'
  | 'oauth.sharing.statusOn'
  | 'oauth.sharing.statusPaused'
  | 'oauth.sharing.statusCoolingDown'
  | 'oauth.sharing.statusDowngraded'
  | 'oauth.sharing.earningsSummary'
  | 'oauth.sharing.providerToggleAria'
  | 'oauth.sharing.errorGeneric'
  | 'oauth.sharing.autoPause.quotaExhaustedResume'
  | 'oauth.sharing.autoPause.quotaExhausted'
  | 'oauth.sharing.autoPause.insufficientBalance'
  | 'oauth.sharing.autoPause.planExpired'
  | 'oauth.sharing.autoPause.accountBanned'
  | 'oauth.sharing.autoPause.quotaUnavailable'
  | 'oauth.sharing.autoPause.rateLimited'
  | 'oauth.sharing.autoPause.upstreamRejected'
  | 'oauth.sharing.error.quotaExhaustedResume'
  | 'oauth.sharing.error.quotaExhausted'
  | 'oauth.sharing.error.insufficientBalance'
  | 'oauth.sharing.error.planExpired'
  | 'oauth.sharing.error.accountBanned'
  | 'oauth.sharing.error.quotaUnavailable'
  | 'oauth.sharing.error.noEligibleQuota'
  | 'oauth.sharing.modalTitle'
  | 'oauth.sharing.available'
  | 'oauth.sharing.pending'
  | 'oauth.sharing.committed'
  | 'oauth.sharing.netEarnings'
  | 'oauth.sharing.shareSplit'
  | 'oauth.sharing.tabWithdraw'
  | 'oauth.sharing.tabTransfer'
  | 'oauth.sharing.minPayout'
  | 'oauth.sharing.bscEnabledHint'
  | 'oauth.sharing.bscDisabledHint'
  | 'oauth.sharing.addressLabel'
  | 'oauth.sharing.addressPlaceholder'
  | 'oauth.sharing.addressInvalid'
  | 'oauth.sharing.bindAddressHint'
  | 'oauth.sharing.bindAddressSubmit'
  | 'oauth.sharing.boundAddressLabel'
  | 'oauth.sharing.editAddress'
  | 'oauth.sharing.editAddressHint'
  | 'oauth.sharing.saveAddress'
  | 'oauth.sharing.cancelAddressEdit'
  | 'oauth.sharing.addressBindSuccess'
  | 'oauth.sharing.addressUpdateSuccess'
  | 'oauth.sharing.boundEmailNote'
  | 'oauth.sharing.emailBindHint'
  | 'oauth.sharing.emailLabel'
  | 'oauth.sharing.emailPlaceholder'
  | 'oauth.sharing.emailInvalid'
  | 'oauth.sharing.codeLabel'
  | 'oauth.sharing.codePlaceholder'
  | 'oauth.sharing.sendCode'
  | 'oauth.sharing.sendingCode'
  | 'oauth.sharing.resendCodeIn'
  | 'oauth.sharing.codeSentNotice'
  | 'oauth.sharing.addressAndEmailBindSubmit'
  | 'oauth.sharing.addressAndEmailBindSuccess'
  | 'oauth.sharing.amountLabel'
  | 'oauth.sharing.amountPlaceholder'
  | 'oauth.sharing.maxAmount'
  | 'oauth.sharing.withdrawSubmit'
  | 'oauth.sharing.withdrawSuccess'
  | 'oauth.sharing.payoutHistory'
  | 'oauth.sharing.payoutHistoryEmpty'
  | 'oauth.sharing.payoutStatusWithdrawing'
  | 'oauth.sharing.payoutStatusCompleted'
  | 'oauth.sharing.payoutStatusFailed'
  | 'oauth.sharing.payoutCopy'
  | 'oauth.sharing.payoutCopied'
  | 'oauth.sharing.payoutViewExplorer'
  | 'oauth.sharing.payoutFailureNotice'
  | 'oauth.sharing.payoutFailureTxReverted'
  | 'oauth.sharing.payoutFailureBroadcast'
  | 'oauth.sharing.payoutFailureInvalidAddress'
  | 'oauth.sharing.payoutFailureTimeout'
  | 'oauth.sharing.transferWarning'
  | 'oauth.sharing.transferConfirm'
  | 'oauth.sharing.transferSubmit'
  | 'oauth.sharing.transferSuccess'
  | 'oauth.sharing.transferHistory'
  | 'oauth.sharing.transferHistoryEmpty'
  | 'oauth.sharing.amountInvalid'
  | 'oauth.sharing.amountExceeds'
  | 'oauth.sharing.amountBelowMin'
  | 'oauth.sharing.insufficient'
  | 'oauth.sharing.actionFailed'
  | 'oauth.sharing.close'
  | 'oauth.sharing.processing'
  | 'oauth.sharing.limitsSummary'
  | 'oauth.sharing.limitsTriggerAria'
  | 'oauth.sharing.limitsTitle'
  | 'oauth.sharing.limitsConcurrencyLabel'
  | 'oauth.sharing.limitsRpmLabel'
  | 'oauth.sharing.limitsRiskNote'
  | 'oauth.sharing.limitsSave'
  | 'oauth.sharing.limitsSaving'
  | 'oauth.sharing.limitsErrorRange'
  | 'oauth.sharing.limitsRangeHint'
  | 'oauth.sharing.limitsSaveFailed'
  | 'oauth.sharing.modelsSummary'
  | 'oauth.sharing.modelsSummaryEmpty'
  | 'oauth.sharing.modelsTriggerAria'
  | 'oauth.sharing.modelsTitle'
  | 'oauth.sharing.modelsNote'
  | 'oauth.sharing.modelsSelectAll'
  | 'oauth.sharing.modelsEmpty'
  | 'oauth.sharing.modelsCoolingDown'
  | 'oauth.sharing.modelsSaveFailed'
  | 'oauth.sharing.tabGiftCards'
  | 'oauth.sharing.giftCardsHint'
  | 'oauth.sharing.giftCardsActiveCount'
  | 'oauth.sharing.giftCardAmountLabel'
  | 'oauth.sharing.giftCardMinAmount'
  | 'oauth.sharing.giftCardNoteLabel'
  | 'oauth.sharing.giftCardNotePlaceholder'
  | 'oauth.sharing.giftCardSubmit'
  | 'oauth.sharing.giftCardCreating'
  | 'oauth.sharing.giftCardAmountTooSmall'
  | 'oauth.sharing.giftCardAmountExceeds'
  | 'oauth.sharing.giftCardCreatedTitle'
  | 'oauth.sharing.giftCardCreatedHint'
  | 'oauth.sharing.giftCardCopy'
  | 'oauth.sharing.giftCardCopied'
  | 'oauth.sharing.giftCardListTitle'
  | 'oauth.sharing.giftCardListEmpty'
  | 'oauth.sharing.giftCardStatusActive'
  | 'oauth.sharing.giftCardStatusRedeemed'
  | 'oauth.sharing.giftCardStatusVoided'
  | 'oauth.sharing.giftCardDelete'
  | 'oauth.sharing.giftCardDeleting'
  | 'oauth.sharing.giftCardDeleteConfirmPrompt'
  | 'oauth.sharing.giftCardDeleteConfirm'
  | 'oauth.sharing.giftCardDeleteCancel'
  | 'oauth.sharing.giftCardDeleteSuccess'
  | 'oauth.sharing.giftCardDeleteFailed'
  | 'oauth.sharing.giftCardCreateSuccess'
  | 'oauth.sharing.giftCardLimitReached'
  | 'oauth.sharing.giftCardFacePickerLabel'
  | 'oauth.sharing.giftCardDraftPreviewLabel'
  | 'oauth.sharing.giftCardFaceCrimson'
  | 'oauth.sharing.giftCardFaceObsidian'
  | 'oauth.sharing.giftCardFaceStarlight'
  | 'oauth.sharing.giftCardFaceEmerald'
  | 'oauth.sharing.giftCardFaceChampagne'
  | 'oauth.sharing.giftCardFaceLantern'
  | 'oauth.sharing.giftCardCanvasBadge'
  | 'oauth.sharing.giftCardCanvasAmount'
  | 'oauth.sharing.giftCardCanvasCode'
  | 'oauth.sharing.giftCardCanvasRedeemUrl'
  | 'oauth.sharing.giftCardCanvasScanCaption'
  | 'oauth.sharing.giftCardDownloadPng'
  | 'oauth.sharing.giftCardShareImage'
  | 'oauth.sharing.giftCardCopyRedeemLink'
  | 'oauth.sharing.giftCardCopyShareText'
  | 'oauth.sharing.giftCardLargePreview'
  | 'oauth.sharing.giftCardCardImage'
  | 'oauth.sharing.giftCardHideAmount'
  | 'oauth.sharing.giftCardMaskCode'
  | 'oauth.sharing.giftCardPreviewTitle'
  | 'oauth.sharing.giftCardImageSaved'
  | 'oauth.sharing.giftCardImageSaveCanceled'
  | 'oauth.sharing.giftCardImageCopied'
  | 'oauth.sharing.giftCardRedeemLinkCopied'
  | 'oauth.sharing.giftCardShareTextCopied'
  | 'oauth.sharing.giftCardImageFailed'
  | 'oauth.sharing.giftCardShareText'
  | 'oauth.sharing.giftCardShareTextNoAmount'
  | 'oauth.chatgpt.downgradeNotice'
  | 'oauth.chatgpt.downgradeNoticeActual'
  | 'oauth.chatgpt.downgradeNoticeProbe'
  | 'oauth.chatgpt.recheck'
  | 'oauth.chatgpt.rechecking'
  | 'oauth.chatgpt.recheckCooldown'
  | 'oauth.chatgpt.recheckError'
  | 'oauth.empty'
  | 'oauth.pending.deviceCodeHint'
  | 'oauth.pending.authUrlHint'
  | 'oauth.pending.promptPlaceholder'
  | 'oauth.pending.inFlight'
  | 'oauth.source.active'
  | 'oauth.source.passive'
  | 'oauth.legend.normal'
  | 'oauth.legend.warn'
  | 'oauth.legend.exhausted'
  | 'oauth.legend.unlimited'
  | 'oauth.quota.resetDone'
  | 'oauth.quota.resetInHm'
  | 'oauth.quota.resetInDm'
  | 'oauth.quota.resetOnDate'
  | 'oauth.quota.ariaLabel'
  | 'oauth.quota.tooltipUsed'
  | 'oauth.quota.tooltipLeft'
  | 'oauth.quota.tooltipUnlimited'
  | 'oauth.quota.tooltipUnavailable'
  | 'oauth.quota.tooltipPool'
  | 'oauth.quota.tooltipModels'
  // Steam-owner prompt for the FatiaoAI $5 credit (mounted in the chat view).
  | 'steamBonus.banner.title'
  | 'steamBonus.banner.subtitle'
  | 'steamBonus.banner.claim'
  | 'steamBonus.banner.dismiss'
  | 'nav.projectDefault'
  | 'nav.projectEdit'
  | 'nav.projectRemove'
  | 'nav.projectRenameTitle'
  | 'nav.projectRenamePlaceholder'
  | 'nav.projectRemoveConfirm'
  | 'nav.projectRunning'
  | 'nav.projectOperationFailed'
  | 'nav.sessions'
  | 'rail.bots'
  | 'rail.newBot'
  | 'rail.workbench'
  | 'nav.botNoChannel'
  | 'bot.config'
  | 'bot.notFound'
  | 'bot.tab.general'
  | 'bot.tab.memory'
  | 'bot.tab.skills'
  | 'bot.tab.cron'
  | 'bot.tab.channels'
  | 'bot.general.name'
  | 'bot.general.avatar'
  | 'bot.general.soul'
  | 'bot.general.model'
  | 'bot.general.save'
  | 'bot.general.saved'
  | 'bot.general.saveFailed'
  | 'bot.create.title'
  | 'bot.create.name'
  | 'bot.create.avatar'
  | 'bot.create.soul'
  | 'bot.create.model'
  | 'bot.create.submit'
  | 'bot.create.failed'
  | 'bot.avatar.clickToGenerate'
  | 'bot.avatar.generateTemplate'
  | 'bot.avatar.choose'
  | 'bot.avatar.collapse'
  | 'bot.avatar.generate'
  | 'bot.delete.zone'
  | 'bot.delete.warn'
  | 'bot.delete.confirm'
  | 'bot.delete.action'
  | 'bot.delete.lastLocked'
  | 'bot.delete.failed'
  | 'nav.market'
  | 'marketplace.tab.bots'
  | 'bot.menu.publish'
  | 'workshop.botPublishNotice'
  | 'workshop.botUnsubscribed'
  | 'workshop.botSubscribed'
  | 'workshop.uploadBot'
  | 'bot.delete.impact.sessions'
  | 'bot.delete.impact.memory'
  | 'bot.delete.impact.skills'
  | 'bot.delete.impact.cron'
  | 'bot.delete.impact.channels'
  | 'bot.menu'
  | 'bot.memory.add'
  | 'bot.memory.addPlaceholder'
  | 'bot.memory.addFailed'
  | 'bot.memory.remove'
  | 'bot.memory.removeFailed'
  | 'bot.memory.empty'
  | 'bot.memory.scheduleAt'
  | 'bot.memory.lastRun'
  | 'bot.memory.neverRun'
  | 'bot.memory.organize'
  | 'bot.memory.organizeDone'
  | 'bot.memory.organizeFailed'
  | 'bot.memory.loadFailed'
  | 'bot.memory.pendingTitle'
  | 'bot.memory.accept'
  | 'bot.memory.dismiss'
  | 'bot.memory.resolvedAccepted'
  | 'bot.memory.resolvedDismissed'
  | 'bot.memory.resolveFailed'
  | 'bot.memory.tab.core'
  | 'bot.memory.tab.facts'
  | 'bot.memory.tab.log'
  | 'bot.memory.target.user'
  | 'bot.memory.target.memory'
  | 'bot.memory.target.failure'
  | 'bot.memory.budget'
  | 'bot.memory.addTarget'
  | 'bot.memory.filterTarget'
  | 'bot.memory.filter.all'
  | 'bot.memory.edit'
  | 'bot.memory.deleteConfirm'
  | 'bot.memory.save'
  | 'bot.memory.saveFailed'
  | 'bot.memory.updated'
  | 'bot.memory.facts.searchPlaceholder'
  | 'bot.memory.facts.status.active'
  | 'bot.memory.facts.status.ended'
  | 'bot.memory.facts.status.all'
  | 'bot.memory.facts.status.merged'
  | 'bot.memory.facts.category.all'
  | 'bot.memory.facts.category.user_pref'
  | 'bot.memory.facts.category.project'
  | 'bot.memory.facts.category.tool'
  | 'bot.memory.facts.category.general'
  | 'bot.memory.facts.origin.said'
  | 'bot.memory.facts.origin.confirmed'
  | 'bot.memory.facts.origin.inferred'
  | 'bot.memory.facts.origin.unknown'
  | 'bot.memory.facts.trust'
  | 'bot.memory.facts.version'
  | 'bot.memory.facts.addPlaceholder'
  | 'bot.memory.facts.add'
  | 'bot.memory.facts.addFailed'
  | 'bot.memory.facts.added'
  | 'bot.memory.facts.empty'
  | 'bot.memory.facts.loadFailed'
  | 'bot.memory.facts.entitiesPlaceholder'
  | 'bot.memory.facts.entitiesLabel'
  | 'bot.memory.facts.edit'
  | 'bot.memory.facts.editTitle'
  | 'bot.memory.facts.modeLabel'
  | 'bot.memory.facts.mode.correct'
  | 'bot.memory.facts.mode.change'
  | 'bot.memory.facts.save'
  | 'bot.memory.facts.saveFailed'
  | 'bot.memory.facts.saved'
  | 'bot.memory.facts.end'
  | 'bot.memory.facts.endConfirm'
  | 'bot.memory.facts.endFailed'
  | 'bot.memory.facts.ended'
  | 'bot.memory.facts.history'
  | 'bot.memory.facts.historyTitle'
  | 'bot.memory.facts.historyEmpty'
  | 'bot.memory.facts.historyFailed'
  | 'bot.memory.facts.forget'
  | 'bot.memory.facts.forgetConfirm'
  | 'bot.memory.facts.forgetFailed'
  | 'bot.memory.facts.forgotten'
  | 'bot.memory.facts.contentLabel'
  | 'bot.memory.facts.categoryLabel'
  | 'bot.memory.facts.originLabel'
  | 'bot.memory.log.trigger.manual'
  | 'bot.memory.log.trigger.scheduled'
  | 'bot.memory.log.trigger.catchup'
  | 'bot.memory.log.status.ok'
  | 'bot.memory.log.status.noop'
  | 'bot.memory.log.status.error'
  | 'bot.memory.log.empty'
  | 'bot.memory.log.fileTitle'
  | 'bot.memory.log.fileEmpty'
  | 'bot.memory.log.runStats'
  | 'bot.memory.suggestion.kind.confirm_inferred'
  | 'bot.memory.suggestion.kind.resolve_conflict'
  | 'bot.memory.suggestion.kind.merge_duplicate'
  | 'bot.memory.suggestion.kind.prune_stale'
  | 'bot.memory.suggestion.kind.memory_pressure'
  | 'bot.cron.add'
  | 'bot.cron.addFailed'
  | 'bot.cron.at'
  | 'bot.cron.edit'
  | 'bot.cron.goal'
  | 'bot.cron.remove'
  | 'bot.cron.removeFailed'
  | 'bot.cron.save'
  | 'bot.cron.saveFailed'
  | 'bot.cron.target'
  | 'bot.cron.target.main'
  | 'bot.cron.target.new'
  | 'bot.cron.empty'
  | 'bot.channels.empty'
  | 'bot.channels.bind'
  | 'bot.channels.bound'
  | 'bot.channels.bindFailed'
  | 'bot.channels.unbind'
  | 'bot.channels.unbound'
  | 'bot.channels.status.connected'
  | 'bot.channels.status.waiting_qr'
  | 'bot.channels.status.connecting'
  | 'bot.channels.status.error'
  | 'bot.channels.status.paused'
  | 'bot.channels.status.setup_required'
  | 'bot.channels.refresh'
  | 'bot.channels.reconnect'
  | 'bot.channels.enable'
  | 'bot.channels.unbindFirstHint'
  | 'bot.channels.otherChannels'
  | 'bot.channels.configureHint'
  | 'bot.channels.saved'
  | 'bot.channels.saveFailed'
  | 'bot.channels.actionFailed'
  | 'bot.channels.deniedTitle'
  | 'bot.channels.deniedDesc'
  | 'bot.channels.allowSender'
  | 'bot.channels.setup.qq'
  | 'bot.channels.setup.wechat'
  | 'bot.channels.setup.telegram'
  | 'bot.channels.expandConfig'
  | 'bot.channels.collapseConfig'
  | 'bot.channels.paired'
  | 'bot.channels.brand'
  | 'bot.channels.appId'
  | 'bot.channels.appSecret'
  | 'bot.channels.botToken'
  | 'bot.channels.botTokenPlaceholder'
  | 'bot.channels.dmPolicy'
  | 'bot.channels.dmPolicy.allowlist'
  | 'bot.channels.dmPolicy.open'
  | 'bot.channels.allowedUserIds'
  | 'bot.channels.allowedUserIdsPlaceholder'
  | 'bot.channels.savePolicy'
  | 'bot.channels.saveAndConnect'
  | 'bot.channels.testConnection'
  | 'bot.channels.testSuccess'
  | 'bot.channels.diagnose'
  | 'bot.channels.diagnoseResult'
  | 'bot.channels.diagnoseOk'
  | 'bot.channels.manualCredentials'
  | 'bot.channels.scanToBind'
  | 'bot.channels.scanToCreate'
  | 'bot.channels.scanToSignIn'
  | 'bot.channels.qrHint'
  | 'bot.channels.qrExpiresIn'
  | 'bot.channels.qrExpired'
  | 'bot.channels.qrSuccess'
  | 'bot.channels.userCode'
  | 'bot.channels.phase.wait'
  | 'bot.channels.phase.scaned'
  | 'bot.channels.phase.confirmed'
  | 'bot.channels.phase.expired'
  | 'bot.channels.phase.error'
  | 'bot.channels.phase.cancelled'
  | 'bot.channels.phase.denied'
  | 'bot.channels.openConsole'
  | 'bot.channels.eventGuide'
  | 'bot.channels.openPlatform'
  | 'bot.channels.openBotFather'
  | 'bot.channels.openLoginLink'
  | 'bot.channels.signOut'
  | 'bot.channels.verifyToken'
  | 'bot.channels.verifiedAs'
  | 'bot.tab.credentials'
  | 'bot.delete.impact.credentials'
  | 'bot.credentials.section.logins'
  | 'bot.credentials.section.apiKeys'
  | 'bot.credentials.addLogin'
  | 'bot.credentials.addApiKey'
  | 'bot.credentials.empty.logins'
  | 'bot.credentials.empty.apiKeys'
  | 'bot.credentials.label'
  | 'bot.credentials.kind'
  | 'bot.credentials.kind.login'
  | 'bot.credentials.kind.apiKey'
  | 'bot.credentials.domains'
  | 'bot.credentials.allowedDomains'
  | 'bot.credentials.domainsHint'
  | 'bot.credentials.domainsPlaceholder'
  | 'bot.credentials.username'
  | 'bot.credentials.password'
  | 'bot.credentials.passwordPlaceholder'
  | 'bot.credentials.passwordKeepHint'
  | 'bot.credentials.apiKey'
  | 'bot.credentials.apiKeyPlaceholder'
  | 'bot.credentials.apiKeyKeepHint'
  | 'bot.credentials.authScheme'
  | 'bot.credentials.authScheme.bearer'
  | 'bot.credentials.authScheme.header'
  | 'bot.credentials.authScheme.basic'
  | 'bot.credentials.headerName'
  | 'bot.credentials.envVarName'
  | 'bot.credentials.allowBashEnv'
  | 'bot.credentials.envHint'
  | 'bot.credentials.bashEnvBadge'
  | 'bot.credentials.notes'
  | 'bot.credentials.notesPlaceholder'
  | 'bot.credentials.reveal'
  | 'bot.credentials.hide'
  | 'bot.credentials.copy'
  | 'bot.credentials.copied'
  | 'bot.credentials.copyFailed'
  | 'bot.credentials.edit'
  | 'bot.credentials.delete'
  | 'bot.credentials.deleteConfirm'
  | 'bot.credentials.createTitle'
  | 'bot.credentials.editTitle'
  | 'bot.credentials.save'
  | 'bot.credentials.saved'
  | 'bot.credentials.saveFailed'
  | 'bot.credentials.deleted'
  | 'bot.credentials.deleteFailed'
  | 'bot.credentials.loadFailed'
  | 'bot.credentials.revealFailed'
  | 'bot.credentials.validation.label'
  | 'bot.credentials.validation.domains'
  | 'bot.credentials.validation.username'
  | 'bot.credentials.validation.password'
  | 'bot.credentials.validation.apiKey'
  | 'bot.credentials.validation.headerName'
  | 'bot.credentials.validation.envVar'
  | 'vault.prompt.title.create'
  | 'vault.prompt.title.update'
  | 'vault.prompt.kind.login'
  | 'vault.prompt.kind.apiKey'
  | 'vault.prompt.reason'
  | 'vault.prompt.notice'
  | 'vault.prompt.label'
  | 'vault.prompt.domains'
  | 'vault.prompt.username'
  | 'vault.prompt.authScheme'
  | 'vault.prompt.authScheme.bearer'
  | 'vault.prompt.authScheme.header'
  | 'vault.prompt.authScheme.basic'
  | 'vault.prompt.headerName'
  | 'vault.prompt.allowBashEnv'
  | 'vault.prompt.envVarName'
  | 'vault.prompt.secret.login'
  | 'vault.prompt.secret.apiKey'
  | 'vault.prompt.secretPlaceholder'
  | 'vault.prompt.secretKeepHint'
  | 'vault.prompt.notes'
  | 'vault.prompt.save'
  | 'vault.prompt.cancel'
  | 'vault.prompt.failed'
  | 'vault.prompt.validation.label'
  | 'vault.prompt.validation.domains'
  | 'vault.prompt.validation.username'
  | 'vault.prompt.validation.headerName'
  | 'vault.prompt.validation.envVar'
  | 'vault.prompt.validation.secret'
  // #256 — unified participants: the human seat, external CLI agents and the
  // progress stream a CLI turn emits while it is still running.
  | 'mention.title'
  | 'a2a.trace'
  | 'a2a.status.running'
  | 'a2a.status.ok'
  | 'a2a.status.failed'
  | 'a2a.status.timeout'
  | 'a2a.status.cancelled'
  | 'a2a.status.cycle'
  | 'a2a.status.maxHops'
  | 'a2a.status.notFound'
  | 'a2a.status.deleting'
  | 'a2a.hops'
  | 'a2a.askTo'
  | 'a2a.replied'
  | 'a2a.working'
  | 'nav.newSession'
  | 'task.defaultTitle'
  | 'composer.placeholder'
  | 'composer.needTask'
  | 'composer.upload'
  | 'composer.removeAttachment'
  | 'attachment.label'
  | 'attachment.openPreview'
  | 'composer.running'
  | 'composer.send'
  | 'composer.sendBusy'
  | 'composer.attachLimit'
  | 'composer.attachTruncated'
  | 'composer.sendRejected'
  | 'composer.tooLong'
  | 'composer.model'
  | 'composer.model.default'
  | 'composer.model.custom'
  | 'composer.model.required'
  | 'composer.model.noneConfigured'
  | 'composer.model.placeholder'
  | 'composer.model.searchPlaceholder'
  | 'composer.model.noMatch'
  | 'composer.model.providerFilterLabel'
  | 'composer.model.allProviders'
  | 'composer.model.deleted'
  | 'composer.model.badge.free'
  | 'composer.model.badge.discount'
  // 全局思考强度（#84）：控件名 + 七档标签（极低/低/中/高/极高/最大/极致）。
  // 故意不用 `chat.thinking.*` —— 那一组是助手“思考过程”折叠面板的文案。
  | 'composer.thinking.label'
  | 'composer.thinking.level.minimal'
  | 'composer.thinking.level.low'
  | 'composer.thinking.level.medium'
  | 'composer.thinking.level.high'
  | 'composer.thinking.level.xhigh'
  | 'composer.thinking.level.max'
  | 'composer.thinking.level.ultra'
  | 'composer.context.usage'
  | 'composer.context.unknown'
  | 'composer.context.over'
  // + 插件座位面板（§4）：面板标题/空态/六个座位名/关闭 + 线性进度条百分比。
  | 'composer.seatMenu.title'
  | 'composer.seatMenu.empty'
  | 'composer.seatMenu.close'
  | 'composer.context.percent'
  | 'hero.noSelection.title'
  | 'hero.noSelection.sub'
  | 'hero.heatmap.day'
  | 'hero.heatmap.dayOne'
  | 'hero.heatmap.none'
  | 'hero.heatmap.summary'
  | 'hero.heatmap.summaryOne'
  | 'hero.heatmap.empty'
  | 'hero.heatmap.less'
  | 'hero.heatmap.more'
  | 'hero.heatmap.stat.total'
  | 'hero.heatmap.stat.active'
  | 'hero.heatmap.stat.streak'
  | 'hero.heatmap.stat.longest'
  // 活动页文案：热力图沿用上面的 hero.heatmap.*，这里只补「动态」时间线一组键。
  | 'activity.timeline'
  | 'activity.empty'
  | 'ideas.empty'
  | 'ideas.generating'
  | 'activity.kind.usage'
  | 'activity.kind.approval'
  | 'activity.kind.event'
  | 'activity.kind.artifact'
  | 'activity.approved'
  | 'activity.denied'
  | 'activity.usageTitle'
  | 'activity.loadError'
  | 'activity.eventsPending'
  | 'activity.all'
  | 'activity.usage.artifacts'
  | 'activity.usage.browsed'
  | 'activity.event.requests'
  | 'activity.event.requestOne'
  | 'activity.event.artifacts'
  | 'activity.artifact.missing'
  // 产物行的格式 / 状态文案：格式必须覆盖 schema.ts 的 ArtifactFormat 全 12 个成员，
  // 否则会回落到「文件」；状态只有 draft / final 两枚。
  | 'activity.artifact.format.file'
  | 'activity.artifact.format.html'
  | 'activity.artifact.format.image'
  | 'activity.artifact.format.pdf'
  | 'activity.artifact.format.doc'
  | 'activity.artifact.format.sheet'
  | 'activity.artifact.format.deck'
  | 'activity.artifact.format.app'
  | 'activity.artifact.status.draft'
  | 'activity.artifact.status.final'
  | 'activity.noTarget'
  | 'activity.openArtifact'
  // QA-174 §3b：日期分节标题（今天/昨天）+ 审批行 disclosure 的展开/收起文案。
  | 'activity.day.today'
  | 'activity.day.yesterday'
  | 'activity.approval.expand'
  | 'activity.approval.collapse'
  // QA-174 §3c：组行的「副标题模板」与「中性标题」—— 句子由主进程
  // activity/approvalGroups.ts 出（渲染端不重算），这里是与它一一对应的键。
  | 'activity.approval.allowed'
  | 'activity.approval.denied'
  | 'activity.approval.groupTitle'
  | 'activity.approval.groupTitleMixed'
  | 'output.empty'
  | 'output.expand'
  | 'output.collapse'
  | 'output.restore'
  | 'output.importOffice'
  | 'output.importOfficeFail'
  | 'output.showResults'
  | 'output.pdfPrevPage'
  | 'output.pdfNextPage'
  | 'output.pdfZoomOut'
  | 'output.pdfZoomIn'
  | 'output.pdfPageOf'
  | 'output.pdfNoTextLayer'
  | 'output.browserTab'
  | 'output.browserTabCap'
  | 'output.browserNewTab'
  | 'output.browserBack'
  | 'output.browserAddressPlaceholder'
  | 'output.browserClose'
  | 'output.computerTab'
  | 'output.computerNewTab'
  | 'output.computerUnavailable'
  | 'output.browserHome'
  | 'output.browserForward'
  | 'output.browserReload'
  | 'output.browserReopen'
  | 'output.browserAddressPlaceholder'
  | 'output.browserClose'
  | 'desktopView.title'
  | 'desktopView.status.disconnected'
  | 'desktopView.status.connecting'
  | 'desktopView.status.observing'
  | 'desktopView.status.takeover'
  | 'desktopView.owner'
  | 'desktopView.ownerOf.none'
  | 'desktopView.ownerOf.agent'
  | 'desktopView.ownerOf.user'
  | 'desktopView.takeOver'
  | 'desktopView.handBack'
  | 'desktopView.reconnect'
  | 'desktopView.address'
  | 'desktopView.frameAlt'
  | 'desktopView.takeoverBanner'
  | 'desktopView.empty.title'
  | 'desktopView.empty.detail'
  | 'desktopView.hint.observe'
  | 'desktopView.hint.takeover'
  | 'desktopView.virtual.mode'
  | 'desktopView.virtual.backToBrowser'
  | 'desktopView.virtual.start'
  | 'desktopView.virtual.starting'
  | 'desktopView.virtual.building'
  | 'desktopView.virtual.needDocker'
  | 'desktopView.virtual.reason.exited'
  | 'desktopView.virtual.reason.waitingPort'
  | 'desktopView.virtual.reason.portNotLoopback'
  | 'desktopView.virtual.reason.buildFailed'
  | 'desktopView.virtual.reason.runFailed'
  | 'desktopView.virtual.reason.stopFailed'
  | 'desktopView.virtual.reason.unsupported'

  | 'output.tabArtifactClose'
  | 'output.artifactEmpty'
  | 'output.artifactLoading'
  | 'output.dirty'
  | 'output.saved'
  | 'output.saving'
  | 'output.download'
  | 'output.exporting'
  | 'output.exportCancel'
  | 'output.exportDone'
  | 'output.exportHtml'
  | 'output.exportPdf'
  | 'output.exportPptx'
  | 'output.editingDisabled'
  | 'output.undo'
  | 'output.redo'
  | 'output.showCode'
  | 'output.showPreview'
  | 'output.dropImportHint'
  | 'output.dropImportBad'
  | 'settings.title'
  | 'settings.theme'
  | 'settings.themeDark'
  | 'settings.themeLight'
  | 'settings.themeSystem'
  | 'settings.language'
  | 'settings.langZh'
  | 'settings.langEn'
  | 'titlebar.minimize'
  | 'titlebar.maximize'
  | 'titlebar.restore'
  | 'titlebar.close'
  | 'chat.thinking.label'
  | 'chat.thinking.expand'
  | 'chat.thinking.collapse'
  | 'chat.thinking.active'
  | 'chat.thinking.done'
  | 'chat.toolRunning'
  | 'chat.toolArgs'
  | 'chat.toolNameless'
  | 'chat.toolResult'
  | 'chat.askTrace'
  | 'chat.askQuestion'
  | 'chat.running'
  | 'chat.stop'
  | 'chat.cancelled'
  | 'chat.failed'
  | 'chat.unknownError'
  | 'chat.sessionStartedAt'
  | 'chat.loadOlder'
  | 'chat.loadingOlder'
  | 'chat.jumpToBottom'
  | 'chat.jumpToLatest'
  | 'chat.gapDivider.today'
  | 'chat.gapDivider.yesterday'
  | 'chat.gapDivider.older'
  | 'chat.fatiao.topupAction'
  | 'chat.fatiao.balanceBannerTitle'
  | 'chat.fatiao.balanceBannerDismiss'
  | 'chat.notice.modelSwitched'
  | 'chat.notice.outputTruncated'
  | 'chat.err.E_NO_CREDENTIALS'
  | 'chat.err.E_MODEL_NOT_FOUND'
  | 'chat.err.E_NO_RESPONSE'
  | 'chat.err.E_MODEL_AUTH'
  | 'chat.err.E_MODEL_RATE'
  | 'chat.err.E_MODEL_BALANCE'
  | 'chat.err.E_MODEL_DAILY_LIMIT'
  | 'chat.err.E_MODEL_UNAVAILABLE'
  | 'chat.err.E_CHATGPT_DOWNGRADED'
  | 'chat.err.E_MODEL_NETWORK'
  | 'chat.err.E_MODEL_ERROR'
  | 'chat.err.E_CONTEXT_OVERFLOW'
  | 'chat.err.E_SANDBOX_UNAVAILABLE'
  | 'chat.err.E_SANDBOX_WRITE_DENIED'
  | 'chat.err.E_FREEAI_TRANSPORT'
  | 'chat.err.E_SESSION_RUNNING'
  | 'chat.err.E_SANDBOX_DENIED_RO'
  | 'chat.err.E_SANDBOX_DENIED'
  | 'chat.err.E_COMPOSER_DISABLED'
  | 'chat.err.E_BAD_ARG'
  | 'chat.err.E_ACCESS_DENIED'
  | 'chat.err.E_DENIED'
  | 'chat.err.SESSION_BUSY'
  | 'chat.err.E_SESSION_IDLE'
  | 'chat.err.E_QUEUE_FULL'
  | 'chat.err.E_IPC_SENDER'
  | 'chat.err.E_MOUNT_UNKNOWN'
  | 'chat.err.E_UPLOAD_OVERSIZE'
  | 'chat.err.E_UPLOAD_RESERVED_NAME'
  | 'chat.err.E_UPLOAD_FAILED'
  | 'chat.err.E_UPLOAD_NAME_UNUSABLE'
  | 'chat.err.E_UIPI'
  | 'chat.err.E_NEED_HELPER'
  | 'chat.err.E_HELPER_DENIED'
  | 'chat.err.E_HELPER_UNAVAILABLE'
  | 'chat.err.E_BIND_DX'
  | 'chat.err.E_FETCH_NETWORK'
  | 'chat.err.E_FETCH_SSRF'
  | 'chat.err.E_FETCH_TIMEOUT'
  | 'chat.err.E_FETCH_TOO_LARGE'
  | 'chat.err.E_FETCH_BAD_URL'
  | 'chat.err.E_FETCH_EMPTY'
  | 'chat.err.E_SEARCH_PROVIDER'
  | 'chat.err.E_SEARCH_RATE_LIMIT'
  | 'chat.err.E_ARTIFACT_NOT_FOUND'
  | 'chat.err.E_ARTIFACT_EXPORT_FAILED'
  | 'chat.err.E_ARTIFACT_INVALID_CONTENT'
  | 'chat.err.E_ARTIFACT_UNSUPPORTED_FORMAT'
  | 'chat.err.E_ARTIFACT_OUTPUT_TOO_LARGE'
  | 'chat.err.E_ARTIFACT_TIMEOUT'
  | 'chat.err.E_ARTIFACT_UNAVAILABLE'
  | 'chat.err.E_ARTIFACT_SHEET_SELECTION_REQUIRED'
  | 'chat.err.E_ARTIFACT_EXPORT_BUSY'
  | 'chat.err.E_OFFICE_ENGINE'
  | 'chat.err.E_OFFICE_BINARY_MISSING'
  | 'chat.err.E_OFFICE_UNSUPPORTED'
  | 'chat.err.E_AGENT_WORKER_NOT_READY'
  | 'chat.err.E_KB_SIDECAR_UNREACHABLE'
  | 'chat.err.E_KB_TIMEOUT'
  | 'chat.err.E_KB_BOOTSTRAP_FAILED'
  | 'chat.err.E_KB_PYTHON_NOT_FOUND'
  | 'chat.err.E_KB_PARSE_FAILED'
  | 'chat.err.E_KB_UNSUPPORTED_FORMAT'
  | 'chat.err.E_KB_TESSERACT_FAILED'
  | 'chat.err.E_KB_AUDIO_UNAVAILABLE'
  | 'chat.err.E_KB_EMBED_NOT_READY'
  | 'chat.err.E_KB_NOT_FOUND'
  | 'chat.err.E_KB_DUPLICATE_NAME'
  | 'chat.err.E_KB_NOT_INGESTED'
  | 'chat.err.E_PLUGIN_NEEDS_MANIFEST'
  | 'chat.err.E_PLUGIN_DISABLED'
  | 'chat.err.E_PLUGIN_PANE_TAKEN'
  | 'chat.err.E_PLUGIN_RESERVED_SLUG'
  | 'chat.err.E_PLUGIN_ASSET_NOT_FOUND'
  | 'chat.err.E_PLUGIN_ASSET_DENIED'
  | 'chat.err.E_PLUGIN_ASSET_BAD_NAME'
  | 'chat.err.E_PLUGIN_ASSET_TOO_LARGE'
  | 'chat.err.E_SCHEDULE_DENIED'
  | 'chat.err.E_STEAM_HELPER_MISSING'
  | 'chat.err.E_STEAM_HELPER_CRASHED'
  | 'chat.err.E_STEAM_HELPER_TIMEOUT'
  | 'chat.err.E_STEAM_X64_DOWNLOAD_FAILED'
  | 'chat.warn.E_UPLOAD_WARN_DUPLICATE'
  | 'chat.warn.E_UPLOAD_WARN_EMPTY'
  | 'chat.warn.E_UPLOAD_WARN_RENAMED'
  | 'chat.warn.E_UPLOAD_WARN_SKIPPED_NAMES'
  | 'chat.warn.E_UPLOAD_WARN_CSV_ROWS'
  | 'toolRow.command'
  | 'toolRow.preview'
  | 'toolRow.promptType'
  | 'toolRow.status'
  | 'toolRow.completed'
  | 'toolRow.truncated'
  | 'toolRow.withheld'
  | 'toolRow.duration'
  | 'toolRow.copy'
  | 'toolRow.copied'
  | 'toolRow.rawName'
  | 'toolRow.action.readFile'
  | 'toolRow.action.writeFile'
  | 'toolRow.action.editFile'
  | 'toolRow.action.runCommand'
  | 'toolRow.action.searchCode'
  | 'toolRow.action.webSearch'
  | 'toolRow.action.fetchWeb'
  | 'toolRow.action.delegateBot'
  | 'toolRow.action.memory'
  | 'toolRow.action.factStore'
  | 'toolRow.action.factFeedback'
  | 'toolRow.approvalNeeded'
  | 'toolRow.approvalDenied'
  | 'chat.toolFail'
  | 'chat.permissionMode'
  | 'chat.permissionAuto'
  | 'chat.permissionSkip'
  | 'chat.permissionAutoDesc'
  | 'chat.permissionSkipDesc'
  | 'chat.permissionSkipDangerNote'
  | 'chat.openDangerousFile'
  | 'chat.name.assistant'
  | 'chat.name.user'
  | 'chat.pending'
  // #293: turn process rail keys
  | 'chat.rail.summary'
  | 'chat.rail.summaryNoDuration'
  | 'chat.rail.summaryWithFailure'
  | 'chat.rail.failedBadge'
  | 'chat.rail.thinkingStep'
  | 'chat.phase.preparing'
  | 'chat.phase.synthesizing'
  | 'chat.project'
  | 'chat.projectNone'
  | 'chat.projectPick'
  | 'chat.projectNoneHint'
  | 'chat.projectPickHint'
  | 'chat.projectLocked'
  | 'storage.saveQuotaExceeded'
  | 'storage.saveFailed'
  | 'chat.followUps.label'
  | 'chat.copy'
  | 'chat.edit'
  | 'chat.editAndRerun'
  | 'chat.editEmpty'
  | 'chat.reaction.add'
  | 'chat.reaction.remove'
  | 'chat.reaction.agentReacted'
  | 'chat.reaction.userReacted'
  | 'chat.reaction.pickerLabel'
  | 'chat.copied'
  | 'queue.label'
  | 'queue.edit'
  | 'queue.save'
  | 'queue.cancel'
  | 'queue.delete'
  | 'queue.full'
  | 'queue.emptyReject'
  | 'queue.sendNow'
  | 'queue.editHint'
  | 'queue.held'
  | 'common.deleteConfirm'
  | 'common.cancel'
  | 'common.save'
  | 'common.confirm'
  | 'common.delete'
  | 'common.search'
  | 'common.noResults'
  | 'common.remove'
  | 'common.close'
  | 'common.edit'
  | 'automation.historyEmpty'
  | 'automation.deleteFail'
  | 'skills.title'
  | 'skills.empty'
  | 'skills.uninstall'
  | 'skills.uninstallConfirm'
  | 'skills.loadError'
  | 'skills.uninstallSuccess'
  | 'skills.uninstallError'
  | 'skills.toggle'
  | 'skills.toggleError'
  | 'skills.enabled'
  | 'skills.disabled'
  | 'skills.create'
  | 'skills.createTemplate'
  | 'nav.plugins'
  | 'nav.marketplace'
  | 'marketplace.section.manage'
  | 'marketplace.section.market'
  | 'marketplace.tab.skills'
  | 'marketplace.tab.plugins'
  | 'bot.tab.plugins'
  | 'plugins.title'
  | 'plugins.empty'
  | 'plugins.emptyHint'
  | 'plugins.authorHint'
  | 'plugins.uninstall'
  | 'plugins.uninstallConfirm'
  | 'plugins.uninstallSuccess'
  | 'plugins.uninstallError'
  | 'plugins.toggle'
  | 'plugins.toggleError'
  | 'plugins.loadError'
  | 'plugins.enabled'
  | 'plugins.disabled'
  | 'plugins.create'
  | 'plugins.factoryGroup'
  | 'common.ok'
  | 'plugins.createTemplate'
  | 'plugins.configTitle'
  | 'plugins.configEmpty'
  | 'plugins.configSave'
  | 'plugins.configSaved'
  | 'plugins.configSaveError'
  | 'plugins.configLoadError'
  | 'plugins.configBack'
  | 'plugins.configRequired'
  | 'plugins.pin.section'
  | 'plugins.pin.nav'
  | 'plugins.pin.settingsTab'
  | 'plugins.pin.at'
  | 'plugins.pin.saveError'
  | 'plugins.manifestInvalid'
  | 'plugins.uiError'
  | 'workshop.tab'
  | 'workshop.installedTab'
  | 'workshop.steamOffline'
  | 'workshop.openSteamStore'
  | 'workshop.steamStoreOpenFailed'
  | 'workshop.archUnsupported'
  | 'workshop.uploadArchUnsupported'
  | 'workshop.helperMissing'
  | 'workshop.helperMissingDev'
  | 'workshop.helperCrashed'
  | 'workshop.empty'
  | 'workshop.subscribe'
  | 'workshop.subscribing'
  | 'workshop.subscribed'
  | 'workshop.unsubscribe'
  | 'workshop.unsubscribing'
  | 'workshop.unsubscribed'
  | 'workshop.unsubscribeError'
  | 'workshop.install'
  | 'workshop.installing'
  | 'workshop.installed'
  | 'workshop.downloading'
  | 'workshop.reinstall'
  | 'workshop.error'
  | 'workshop.loadError'
  | 'workshop.upload'
  | 'workshop.uploadTitle'
  | 'workshop.uploadTag'
  | 'workshop.tagSkill'
  | 'workshop.tagPlugin'
  | 'workshop.uploading'
  | 'workshop.uploadSuccess'
  | 'workshop.uploadUpdated'
  | 'workshop.updateTitle'
  | 'workshop.notOwner'
  | 'workshop.legalAgreement'
  | 'workshop.uploadError'
  | 'workshop.uploadOffline'
  | 'workshop.pickItem'
  | 'workshop.noItems'
  | 'workshop.titleField'
  | 'workshop.descField'
  | 'workshop.changeNote'
  | 'workshop.changeNoteHint'
  | 'workshop.visibility'
  | 'workshop.visPublic'
  | 'workshop.visFriends'
  | 'workshop.visPrivate'
  | 'workshop.extraTags'
  | 'workshop.extraTagsHint'
  | 'workshop.preview'
  | 'workshop.previewPick'
  | 'workshop.previewInvalid'
  | 'workshop.agreementBanner'
  | 'workshop.agreementAction'
  | 'workshop.agreementHint'
  | 'workshop.agreementRestartHint'
  | 'workshop.agreementOpenFailed'
  | 'settings.sandbox'
  | 'settings.sandboxDesc'
  | 'settings.proactive'
  | 'settings.proactiveDesc'
  | 'ideas.try'
  | 'ideas.why'
  | 'ideas.refresh'
  | 'ideas.loadFailed'
  | 'ideas.dismiss'
  | 'proactive.cardLabel'
  | 'proactive.notifTitle'
  | 'settings.sandboxUnavailable'
  | 'settings.model'
  | 'settings.model.title'
  | 'settings.model.subtitle'
  | 'settings.model.addTitle'
  | 'settings.model.editTitle'
  | 'settings.model.enabled'
  | 'settings.model.addModel'
  | 'settings.model.empty'
  | 'settings.model.name'
  | 'settings.model.nameRequired'
  | 'settings.model.baseUrl'
  | 'settings.model.modelId'
  | 'settings.model.apiKey'
  | 'settings.model.apiKeyHint'
  | 'settings.model.contextWindow'
  | 'settings.model.maxTokens'
  | 'settings.model.limitsDefault'
  | 'settings.model.limitsCustom'
  | 'settings.model.hasKey'
  | 'settings.model.noKey'
  | 'settings.model.edit'
  | 'settings.model.remove'
  | 'settings.model.removeConfirm'
  | 'settings.model.saveOk'
  | 'settings.model.removeOk'
  | 'settings.model.invalidUrl'
  | 'settings.model.duplicateName'
  | 'settings.model.detecting'
  | 'settings.model.detected'
  | 'settings.model.detectedApply'
  | 'settings.model.detectFailed'
  | 'settings.model.detectEmpty'
  | 'settings.model.probeFailedSaved'
  | 'settings.model.limitsSummary'
  | 'composer.model.addCustom'
  | 'settings.tabGeneral'
  | 'settings.tabModel'
  | 'settings.tabAbout'
  | 'settings.about.title'
  | 'settings.about.copyright'
  | 'settings.about.version'
  | 'settings.about.ossTitle'
  | 'settings.about.ossIntro'
  | 'settings.about.apacheNote'
  | 'settings.about.ossMore'
  | 'askUser.title'
  | 'askUser.ok'
  | 'askUser.cancel'
  | 'askUser.typeSomething'
  | 'askUser.confirmHint'
  | 'askUser.other'
  | 'askUser.otherPlaceholder'
  | 'askUser.yes'
  | 'askUser.no'
  | 'todo.title'
  | 'todo.deleteHint'
  | 'todo.statusPending'
  | 'todo.statusInProgress'
  | 'todo.statusCompleted'
  | 'todo.statusDeleted'
  | 'todo.blockedBy'
  | 'todo.toggleHint'
  | 'subagent.title'
  | 'subagent.status.running'
  | 'subagent.status.queued'
  | 'subagent.status.completed'
  | 'subagent.status.failed'
  | 'subagent.status.cancelled'
  | 'subagent.activeTool'
  | 'artifact.format.doc'
  | 'artifact.format.sheet'
  | 'artifact.format.app'
  | 'artifact.draft'
  | 'artifact.err.notFound'
  | 'artifact.action.open'
  | 'artifact.action.saveAs'
  | 'artifact.sheet.emptyWorkbook'
  | 'artifact.sheet.previewLimited'
  | 'artifact.file.noPreview'
  | 'artifact.format.unsupportedPreview'
  | 'artifact.fidelity.note'
  | 'artifact.fidelity.view'
  | 'artifact.fidelity.back'
  | 'artifact.fidelity.originalKept'
  | 'artifact.html.loadFailed'
  | 'artifact.html.sourceLabel'
  | 'artifact.html.sourcePlaceholder'
  | 'artifact.html.previewTitle'
  | 'global.errorTitle'
  | 'global.errorReload'
  | 'global.errorResetSettings'
  | 'toolRow.command'
  | 'toolRow.preview'
  | 'toolRow.promptType'
  | 'toolRow.status'
  | 'toolRow.completed'
  | 'toolRow.truncated'
  | 'toolRow.withheld'
  | 'chat.err.E_COMPOSER_DISABLED'
  | 'chat.err.E_BAD_ARG'
  | 'chat.err.E_ACCESS_DENIED'
  | 'chat.err.E_DENIED'
  | 'chat.err.SESSION_BUSY'
  | 'chat.err.E_SESSION_IDLE'
  | 'browser.history'
  | 'output.workspace.missingToolchain'
  | 'output.workspace.missingToolchainBody'
  | 'output.workspace.docsLink'
  | 'output.workspace.copyInstallCmd'
  | 'output.workspace.title'
  | 'output.workspace.statusProbing'
  | 'output.workspace.statusStarting'
  | 'output.workspace.statusReady'
  | 'output.workspace.statusCrashed'
  | 'output.workspace.statusStopped'
  | 'output.workspace.statusUnavailable'
  | 'output.workspace.restart'
  | 'output.workspace.retry'
  | 'output.workspace.openInBrowser'
  | 'output.workspace.notAProject'
  | 'output.workspace.unsupportedArtifact'
  | 'output.workspace.exportPdf'
  | 'output.workspace.exportPptx'
  | 'output.workspace.restarts'
  | 'output.workspace.details'
  | 'editor.imageTooLarge'
  | 'editor.imageTotalTooLarge'
  | 'shell.automationDisabled'
  | 'shell.pluginPageDisabled'
  | 'editor.md.cannotLoad'
  | 'editor.md.placeholder'
  | 'editor.md.formattingToolbar'
  | 'editor.md.undo'
  | 'editor.md.redo'
  | 'editor.md.bold'
  | 'editor.md.italic'
  | 'editor.md.strikethrough'
  | 'editor.md.inlineCode'
  | 'editor.md.bulletList'
  | 'editor.md.numberedList'
  | 'editor.md.taskList'
  | 'editor.md.quote'
  | 'editor.md.codeBlock'
  | 'editor.md.table'
  | 'editor.md.link'
  | 'editor.md.image'
  | 'editor.md.horizontalRule'
  | 'editor.md.documentPlaceholder'
  | 'editor.md.insertLink'
  | 'editor.md.ok'
  | 'editor.md.cancel'
  | 'editor.md.linkUrl'
  | 'editor.csv.rowsOverLimit'
  | 'editor.csv.overLimit'
  | 'editor.csv.keptOriginal'
  | 'editor.csv.cannotLoad'
  | 'editor.csv.insertRow'
  | 'editor.csv.deleteRow'
  | 'editor.csv.insertColumn'
  | 'editor.csv.deleteColumn'
  | 'editor.exportSaveFailed'
  | 'editor.imageOnlyNoText'
  | 'editor.imageOnlyCovered'
  | 'editor.degradation.fonts'
  | 'editor.degradation.media'
  | 'editor.degradation.raster'
  | 'editor.degradation.engine'
  | 'editor.degraded'
  | 'editor.listSeparator'
  | 'editor.exportMarkdown'
  | 'editor.exportCurrentSheet'
  | 'editor.exportCsv'
  | 'editor.exportExcel'
  | 'editor.exportDocs'
  | 'editor.fidelityPreview'
  | 'editor.originalKept'
  | 'chat.topReached'
  | 'stream.category.tool'
  | 'stream.category.skill'
  | 'stream.category.plugin'
  | 'stream.category.terminal'
  | 'stream.category.prompt'
  // issue #192 lane L4：资源库页（LibraryPage + libraryRows）的整套文案键。
  // 新增一个键必须同时补 zh / en 两份字典 **和** 7 个 locale 包（`hostLocaleParity` 会逐键反问）。
  | 'nav.library'
  | 'library.search'
  | 'library.back'
  | 'library.group.artifacts'
  | 'library.group.media'
  | 'library.filter.all'
  | 'library.filter.documents'
  | 'library.filter.web'
  | 'library.filter.images'
  | 'library.filter.videos'
  | 'library.filter.podcasts'
  | 'library.empty'
  | 'library.select'
  | 'library.cancel'
  | 'library.delete'
  | 'library.download'
  | 'library.rename'
  | 'library.renameTitle'
  | 'library.modified'
  | 'library.deleteConfirm'
  | 'library.deleteConfirmKept'
  | 'library.batchDeleteConfirm'
  | 'library.createTemplate'
  | 'library.savedCount'
  | 'library.fileKept'
  | 'library.openFailed'
  | 'library.view.grid'
  | 'library.view.list'
  | 'library.actionFailed'
  | 'search.open'
  | 'search.placeholder'
  | 'search.clear'
  | 'search.close'
  | 'search.loading'
  | 'search.empty'
  | 'search.error'
  | 'search.truncated'
  | 'search.more'
  | 'search.group.sessions'
  | 'search.group.messages'
  | 'search.group.artifacts'
  | 'approval.card.title'
  | 'approval.card.expiresIn'
  | 'approval.card.guardianDenied'
  | 'approval.card.oneShotNote'
  | 'approval.card.denyReasonPlaceholder'
  | 'approval.card.allowOnce'
  | 'approval.card.allowSession'
  | 'approval.card.allowAlways'
  | 'approval.card.deny'
  | 'settings.approval.title'
  | 'settings.approval.allowTitle'
  | 'settings.approval.denyTitle'
  | 'settings.approval.patternEmpty'
  | 'settings.approval.patternPlaceholder'
  | 'settings.approval.add'
  | 'settings.approval.remove'
  | 'settings.approval.policyTitle'
  | 'settings.approval.smartPolicyLabel'
  | 'settings.approval.smartPolicyPlaceholder'
  | 'settings.approval.timeoutLabel'
  | 'settings.approval.save'
  | 'settings.approval.saved'
  | 'settings.approval.saveFailed'
  | 'settings.approval.memoryTitle'
  | 'settings.approval.memoryEmpty'
  | 'settings.approval.scopeSession'
  | 'settings.approval.scopeProject'
  | 'settings.approval.revoke'
  | 'settings.approval.clearAll'
  | 'settings.completionChime'
  | 'settings.completionChimeDesc'
  | 'settings.apiKeys.title'
  | 'settings.apiKeys.subtitle'
  | 'settings.apiKeys.configured'
  | 'settings.apiKeys.notConfigured'
  | 'settings.apiKeys.needsEndpoint'
  | 'settings.apiKeys.modelCount'
  | 'settings.apiKeys.configure'
  | 'settings.apiKeys.collapse'
  | 'settings.apiKeys.apiKeyLabel'
  | 'settings.apiKeys.apiKeyPlaceholder'
  | 'settings.apiKeys.apiKeyReplacePlaceholder'
  | 'settings.apiKeys.endpointLabel'
  | 'settings.apiKeys.endpointPlaceholder'
  | 'settings.apiKeys.hostLabel'
  | 'settings.apiKeys.save'
  | 'settings.apiKeys.clear'
  | 'settings.apiKeys.clearConfirm'
  | 'settings.apiKeys.saved'
  | 'settings.apiKeys.cleared'
  | 'settings.apiKeys.saveFailed'
  | 'settings.apiKeys.clearFailed'
  | 'settings.apiKeys.loadFailed'
  | 'settings.apiKeys.emptyKeyError'
  | 'settings.apiKeys.securityNote'
  | 'common.more'

export const DEFAULT_LOCALE: AppLocale = 'zh'

const zh: Record<MessageKey, string> = {
  'nav.newTask': '新建任务',
  'nav.emptyTasks': '暂无会话',
  'nav.session.rename': '重命名',
  'nav.skills': '技能',
  'nav.settings': '设置',
  'nav.tavern': '酒馆',
  'nav.sider.collapse': '收起侧栏',
  'nav.sider.expand': '展开侧栏',
  'nav.err.running': '会话运行中，请先停止后再删除。',
  // 主 chat 就是侧栏第一项，永远只有「Fatiao」这一个写法（zh/en 都一样，产品决定）。
  'nav.mainChat': 'Fatiao',
  'nav.activity': '动态',
  'nav.ideas': '灵感',
  'oauth.section.title': '第三方订阅',
  'oauth.section.subtitle': '第三方订阅的实时额度',
  'oauth.fatiao.sectionTitle': 'FatiaoAI',
  'oauth.fatiao.sectionSubtitle': 'FatiaoAI 账号与余额',
  'oauth.fatiao.signInButton': '登录 FatiaoAI',
  'oauth.fatiao.steamDirectButton': '使用 Steam 直接登录',
  'oauth.fatiao.steamDirectHint': '无需绑定邮箱，直接使用 Steam 账号按量付费调用模型（含免费模型）。',
  'oauth.fatiao.bindEmailSubmit': '绑定邮箱并领取 $5',
  'oauth.fatiao.redeemGiftCardButton': '兑换礼品卡',
  'oauth.addLogin': '登录',
  'oauth.mode.used': '已用 %',
  'oauth.mode.left': '剩余 %',
  'oauth.refresh': '刷新额度',
  'oauth.status.connected': '已登录',
  'oauth.status.not_connected': '未登录',
  'oauth.status.expired': '登录已过期',
  'oauth.status.actionRequired': '需要处理',
  'oauth.error.antigravityCliMissing': '自动检测/安装 Antigravity CLI（agy >= {version}）失败：未在 PATH 或常见位置找到，且自动下载未成功。请检查网络后重试，或手动安装 agy 并加入 PATH。',
  'oauth.stale': '已过期缓存',
  'oauth.quota.unavailable': '该服务未提供额度接口',
  'oauth.quota.external': '查看用量',
  'oauth.quota.afterFirstRequest': '首次请求后更新',
  'oauth.actions.signin': '开始授权',
  'oauth.actions.reauth': '重新授权',
  'oauth.actions.signout': '退出',
  'oauth.actions.refresh': '刷新',
  'oauth.actions.cancel': '取消',
  'oauth.actions.collapse': '收起',
  'oauth.actions.submit': '提交',
  'oauth.actions.openUrl': '打开链接',
  'oauth.actions.copyCode': '复制授权码',
  'oauth.actions.manageModels': '模型',
  'oauth.actions.subscribe': '订阅 ↗',
  'oauth.actions.subscribeHint': '前往官方页面开通或升级订阅',
  'oauth.models.title': '模型管理',
  'oauth.models.refresh': '刷新列表',
  'oauth.models.refreshing': '刷新中…',
  'oauth.models.add': '添加模型',
  'oauth.models.idPlaceholder': '模型 ID（如 grok-4.7）',
  'oauth.models.invalidId': '模型 ID 无效：不能为空，且不能包含「::」或控制字符',
  'oauth.models.namePlaceholder': '显示名称（可选）',
  'oauth.models.searchPlaceholder': '搜索此提供商的模型…',
  'oauth.models.filterAll': '全部',
  'oauth.models.filterActive': '已启用',
  'oauth.models.filterHidden': '已隐藏',
  'oauth.models.restoreAll': '全部恢复',
  'oauth.models.sourceCustom': '自定义',
  'oauth.models.sourceDiscovered': '自动发现',
  'oauth.models.delete': '删除',
  'oauth.models.hide': '移除',
  'oauth.models.restore': '恢复',
  'oauth.models.empty': '暂无匹配的模型',
  'oauth.models.summary': '已启用 {active} 个 · 已隐藏 {hidden} 个',
  'oauth.models.clickHint': '点击管理模型',
  'oauth.form.provider': '订阅服务',
  'oauth.form.region': '服务地区',
  'oauth.form.githubHost': 'GitHub 站点',
  'oauth.form.enterpriseDomain': 'Enterprise 域名',
  'oauth.form.enterpriseDomainRequired': '请输入 GitHub Enterprise 域名',
  'oauth.region.kimiCn': '中国区 (CN)',
  'oauth.region.kimiGlobal': '国际区 (Global)',
  'oauth.region.minimaxCn': '中国区 (CN)',
  'oauth.region.minimaxGlobal': '国际区 (Global)',
  'oauth.region.githubCom': 'GitHub.com',
  'oauth.region.githubGhe': 'GitHub Enterprise',
  'oauth.authKind.pkce': '浏览器 OAuth (PKCE)',
  'oauth.authKind.deviceCode': '设备码授权',
  'oauth.authKind.cliBridge': '本地 CLI 授权',
  'oauth.authKind.emailPassword': '邮箱密码登录',
  'oauth.fatiao.mode.bind': '绑定 Steam 账号',
  'oauth.fatiao.mode.login': '邮箱登录',
  'oauth.fatiao.email': '邮箱',
  'oauth.fatiao.confirmEmail': '确认邮箱',
  'oauth.fatiao.password': '密码',
  'oauth.fatiao.confirmPassword': '确认密码',
  'oauth.fatiao.emailCode': '邮箱验证码',
  'oauth.fatiao.sendCode': '发送验证码',
  'oauth.fatiao.resendCodeIn': '{seconds}s 后重发',
  'oauth.fatiao.codeSent': '验证码已发送到该邮箱，10 分钟内有效。',
  'oauth.fatiao.codeSentExisting': '检测到该邮箱已注册 Fatiao AI，验证码已发送，输入验证码即可绑定（无需输入密码）',
  'oauth.fatiao.bindNewEmailHint': '该邮箱尚未注册，请输入验证码并设置登录密码。',
  'oauth.fatiao.linkExistingCodeHint': '检测到该邮箱已注册 Fatiao AI，输入邮箱验证码即可将当前 Steam 账号关联过去，无需输入密码（纯 Steam 空壳账号会自动安全合并）。',
  'oauth.fatiao.bindEmailButton': '绑定邮箱',
  'oauth.fatiao.linkSteamButton': '绑定当前 Steam',
  'oauth.fatiao.linkSteamBusy': '正在绑定 Steam…',
  'oauth.fatiao.linkSteamSuccess': '已绑定当前 Steam 账号',
  'oauth.fatiao.linkExistingSubmit': '验证并绑定',
  'oauth.fatiao.bindHint': '输入邮箱并获取验证码：新邮箱将设置密码并注册，已注册 Fatiao AI 的邮箱可直接用验证码绑定；永久 Steam 拥有者还可在 Fatiao Agent 中领取 $5 余额。',
  'oauth.fatiao.loginHint': '使用 FatiaoAI 邮箱和密码登录。',
  'oauth.fatiao.bindSubmit': '绑定并登录',
  'oauth.fatiao.loginSubmit': '登录',
  'oauth.fatiao.balance': '余额',
  'oauth.fatiao.balanceLoading': '正在读取余额…',
  'oauth.fatiao.balance.held': '冻结中 {amount}',
  'oauth.fatiao.balance.menuAria': 'FatiaoAI 余额与账单菜单',
  'oauth.fatiao.menu.pricing': '价格',
  'oauth.fatiao.menu.usageDetails': '调用明细',
  'oauth.fatiao.bonus.claimable': '余额待领取',
  'oauth.fatiao.bonus.stage1_granted': '待解锁 {pending} · 剩余 {days} 天或首充解锁',
  'oauth.fatiao.bonus.unlocked': '余额已全部解锁',
  'oauth.fatiao.bonus.frozen': '已冻结 {amount}（Steam 退款）',
  'oauth.fatiao.bonus.ineligible': '当前账号没有可领余额',
  'oauth.fatiao.error.emailInvalid': '请输入有效的邮箱地址',
  'oauth.fatiao.error.emailMismatch': '两次输入的邮箱不一致',
  'oauth.fatiao.error.passwordTooShort': '密码至少需要 8 位',
  'oauth.fatiao.error.passwordMismatch': '两次输入的密码不一致',
  'oauth.fatiao.error.codeRequired': '请先输入收到的邮箱验证码。',
  'oauth.fatiao.error.passwordRequired': '请输入密码',
  'oauth.fatiao.error.sendCodeFirst': '请先点击发送验证码',
  'oauth.fatiao.error.E_EMAIL_TAKEN': '该邮箱已被注册',
  'oauth.fatiao.error.E_EMAIL_ALREADY_BOUND': '该邮箱已绑定其他 Steam 账号',
  'oauth.fatiao.error.E_STEAM_OWNERSHIP_REQUIRED': '需要 Steam 所有权才能绑定',
  'oauth.fatiao.error.E_STEAM_TICKET_UNAVAILABLE': '暂时读不到 Steam 凭证，请稍后再试',
  'oauth.fatiao.error.E_INVALID_CREDENTIALS': '邮箱或密码不正确',
  'oauth.fatiao.error.E_REGISTRATION_CLOSED': '当前未开放注册',
  'oauth.fatiao.error.E_TOO_MANY_ATTEMPTS': '尝试次数过多，请稍后再试',
  'oauth.fatiao.error.E_INVALID_CODE': '验证码不正确或已失效，请检查后重试。',
  'oauth.fatiao.error.E_CODE_EXPIRED': '验证码已过期，请重新发送。',
  'oauth.fatiao.error.E_MAIL_DELIVERY_FAILED': '验证码邮件发送失败，请稍后重试。',
  'oauth.fatiao.error.E_MAIL_NOT_CONFIGURED': '服务端暂未配置发信服务，请稍后再试。',
  'oauth.fatiao.error.E_STEAM_ALREADY_LINKED': '该账号已绑定其他 Steam 账号',
  'oauth.fatiao.error.E_IDENTITY_TAKEN': '该 Steam 账号已绑定到另一个已有数据的 Fatiao AI 账号',
  'oauth.fatiao.error.E_NO_STEAM': '未检测到已绑定的 Steam 账号',
  'oauth.fatiao.error.E_STATE_INVALID': '登录会话已失效，请重试',
  'oauth.fatiao.topup.button': '充值',
  'oauth.fatiao.topup.title': '充值 FatiaoAI 调用余额',
  'oauth.fatiao.topup.balance': '当前调用余额',
  'oauth.fatiao.topup.stage1Hint': '完成首次真实充值即可立即解锁剩余 {amount} 余额！',
  'oauth.fatiao.topup.sandbox': '沙盒环境',
  'oauth.fatiao.topup.disabled': '服务端暂未开放 Steam 应用内充值。',
  'oauth.fatiao.topup.feeNote': '含 Steam 平台费',
  'oauth.fatiao.topup.payAmount': '支付 {amount}',
  'oauth.fatiao.topup.creditAmount': '到账 {amount}',
  'oauth.fatiao.topup.promoPayAmount': '实付 {amount}',
  'oauth.fatiao.topup.promoBreakdown': '本金到账 {credit} + 加赠 {bonus}',
  'oauth.fatiao.topup.promoTotalCredit': '共到账 {total}',
  'oauth.fatiao.topup.loading': '正在加载充值档位…',
  'oauth.fatiao.topup.loadError': '无法加载充值档位，请稍后再试。',
  'oauth.fatiao.topup.initiating': '正在创建 Steam 订单…',
  'oauth.fatiao.topup.awaitingOverlay': '请在 Steam 浮层中完成购买…',
  'oauth.fatiao.topup.finalizing': '正在向 Steam 确认支付…',
  'oauth.fatiao.topup.succeeded': '+{amount} 已到账！',
  'oauth.fatiao.topup.cancelled': '已取消购买',
  'oauth.fatiao.topup.cancel': '取消',
  'oauth.fatiao.topup.finalize': '已付款？验证并入账',
  'oauth.fatiao.topup.close': '关闭',
  'oauth.fatiao.topup.error.generic': '充值失败，请稍后再试。',
  'oauth.fatiao.topup.error.E_STEAM_MICROTXN_DISABLED': 'Steam 应用内充值暂未开放。',
  'oauth.fatiao.topup.error.E_NO_STEAM': '未检测到 Steam，请先启动 Steam 客户端。',
  'oauth.fatiao.topup.error.E_STEAM_UNAVAILABLE': 'Steam 暂时不可用，请稍后再试。',
  'oauth.fatiao.topup.error.E_DAILY_CAP_EXCEEDED': '已达到今日充值上限。',
  'oauth.fatiao.topup.error.E_MONTHLY_CAP_EXCEEDED': '已达到本月充值上限。',
  'oauth.fatiao.topup.error.E_ACCOUNT_SUSPENDED': '账号已被暂停，暂时无法充值。',
  'oauth.fatiao.topup.error.E_OAUTH_EXPIRED': '登录已过期，请重新登录 FatiaoAI。',
  'oauth.fatiao.topup.error.E_TOPUP_TIMEOUT': '充值超时，请再试一次。',
  'oauth.fatiao.topup.error.E_TOPUP_IN_PROGRESS': '已有一笔充值正在进行中。',
  'oauth.fatiao.topup.error.E_ORDER_NOT_FINALIZABLE': '该订单当前无法确认入账。',
  'oauth.fatiao.topup.giftCard.title': '兑换礼品卡',
  'oauth.fatiao.topup.giftCard.description': '兑换 FatiaoAI 礼品卡，金额按 1:1 计入 FatiaoAI 调用余额，仅可用于调用消费。',
  'oauth.fatiao.topup.giftCard.codeLabel': '礼品卡兑换码',
  'oauth.fatiao.topup.giftCard.submit': '兑换',
  'oauth.fatiao.topup.giftCard.redeeming': '兑换中…',
  'oauth.fatiao.topup.giftCard.succeeded': '已入账 {amount}，当前余额 {balance}。',
  'oauth.fatiao.topup.giftCard.error.generic': '兑换礼品卡失败，请稍后再试。',
  'oauth.fatiao.topup.giftCard.error.E_INVALID_GIFT_CARD_CODE': '请输入有效的礼品卡兑换码。',
  'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_NOT_FOUND': '未找到该礼品卡。',
  'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_VOIDED': '该礼品卡已作废。',
  'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_ALREADY_REDEEMED': '该礼品卡已被兑换。',
  'oauth.fatiao.topup.giftCard.error.E_ACCOUNT_SUSPENDED': '账号已被暂停，暂时无法兑换礼品卡。',
  'oauth.fatiao.topup.giftCard.error.E_RATE_LIMITED': '尝试次数过多，请稍后再试。',
  'oauth.fatiao.links.pricing': '模型价格',
  'oauth.fatiao.links.docs': '文档',
  'oauth.fatiao.links.viewPricing': '查看模型价格',
  'oauth.fatiao.links.billingGuide': '计费与充值说明',
  'oauth.fatiao.links.livePricing': '实时价格表',
  'oauth.sharing.masterLabel': '模型共享',
  'oauth.sharing.helpAriaLabel': '什么是模型共享？',
  'oauth.sharing.helpTitle': '什么是模型共享？',
  'oauth.sharing.helpDesc': '开启后，可将你已登录且闲置的大模型订阅额度共享给社区其他用户调用，按实际用量自动获得收益（可提现至 BSC USDT 或转入 FatiaoAI 余额）。',
  'oauth.sharing.helpBulletKeys': '账号与密钥仅保存在本机，绝不上传',
  'oauth.sharing.helpBulletControl': '支持按供应商单独开关、自定义并发/速率限制，随时暂停',
  'oauth.sharing.helpBulletEarnings': '每笔共享调用与分成明细公开透明可查',
  'oauth.sharing.helpLearnMore': '查看完整共享说明 ↗',
  'oauth.sharing.openEarnings': '提现',
  'oauth.sharing.viewDetails': '共享明细',
  'oauth.sharing.statusOn': '开启',
  'oauth.sharing.statusPaused': '暂停',
  'oauth.sharing.statusCoolingDown': '额度冷却中',
  'oauth.sharing.statusDowngraded': '降智中',
  'oauth.sharing.earningsSummary': '共享收益 {amount}',
  'oauth.sharing.providerToggleAria': '切换 {name} 的模型共享',
  'oauth.sharing.errorGeneric': '共享状态更新失败，请稍后再试。',
  'oauth.sharing.autoPause.quotaExhaustedResume': '额度冷却中，后台已跳过调用，将于 {time} 自动恢复。',
  'oauth.sharing.autoPause.quotaExhausted': '额度冷却中，后台已跳过调用，等待额度重置后自动恢复。',
  'oauth.sharing.autoPause.insufficientBalance': '账号余额不足，共享已自动暂停。',
  'oauth.sharing.autoPause.planExpired': '订阅已过期，共享已自动暂停。',
  'oauth.sharing.autoPause.accountBanned': '账号已被封禁，共享已自动暂停。',
  'oauth.sharing.autoPause.quotaUnavailable': '暂时无法读取账号额度，共享已自动暂停。',
  'oauth.sharing.autoPause.rateLimited': '请求频率触发临时冷却，后台已跳过调用，稍后自动恢复。',
  'oauth.sharing.autoPause.upstreamRejected': '上游服务拒绝了共享请求，共享已自动暂停。',
  'oauth.sharing.error.quotaExhaustedResume': '无法开启共享：共享额度已用尽，将于 {time} 恢复。',
  'oauth.sharing.error.quotaExhausted': '无法开启共享：共享额度已用尽。',
  'oauth.sharing.error.insufficientBalance': '无法开启共享：账号余额不足。',
  'oauth.sharing.error.planExpired': '无法开启共享：订阅已过期。',
  'oauth.sharing.error.accountBanned': '无法开启共享：账号已被封禁。',
  'oauth.sharing.error.quotaUnavailable': '无法开启共享：暂时无法读取账号额度。',
  'oauth.sharing.error.noEligibleQuota': '无法开启共享：当前没有可用于共享的额度。',
  'oauth.sharing.modalTitle': '模型共享收益',
  'oauth.sharing.available': '可用收益',
  'oauth.sharing.pending': '已结算总额',
  'oauth.sharing.committed': '处理中',
  'oauth.sharing.netEarnings': '净收益',
  'oauth.sharing.shareSplit': '分成比例 {pct}',
  'oauth.sharing.tabWithdraw': '提现',
  'oauth.sharing.tabTransfer': '转入余额',
  'oauth.sharing.minPayout': '最低提现 {amount}',
  'oauth.sharing.bscEnabledHint': '提现将通过 BSC 链转账，地址为 0x 开头的 42 位钱包地址。',
  'oauth.sharing.bscDisabledHint': '当前未开放 BSC 提现，请改用转入余额。',
  'oauth.sharing.addressLabel': 'BSC 钱包地址',
  'oauth.sharing.addressPlaceholder': '0x…',
  'oauth.sharing.addressInvalid': '请输入有效的 BSC 地址（0x 开头共 42 位）。',
  'oauth.sharing.bindAddressHint': '首次提现请先绑定 BSC（BEP-20）收款地址，绑定后后续提现无需重复输入。',
  'oauth.sharing.bindAddressSubmit': '验证并绑定地址',
  'oauth.sharing.boundAddressLabel': '已绑定收款地址（BSC / BEP-20）',
  'oauth.sharing.editAddress': '修改地址',
  'oauth.sharing.editAddressHint': '修改后将立即用于后续所有提现。',
  'oauth.sharing.saveAddress': '验证并保存新地址',
  'oauth.sharing.cancelAddressEdit': '取消',
  'oauth.sharing.addressBindSuccess': '收款地址绑定成功。',
  'oauth.sharing.addressUpdateSuccess': '收款地址已更新。',
  'oauth.sharing.boundEmailNote': '验证码将发送至已绑定邮箱：{email}',
  'oauth.sharing.emailBindHint': '账号尚未绑定邮箱，请输入邮箱接收验证码，验证通过后将同时绑定邮箱账号与提现地址。',
  'oauth.sharing.emailLabel': '邮箱',
  'oauth.sharing.emailPlaceholder': 'you@example.com',
  'oauth.sharing.emailInvalid': '请输入有效的邮箱地址。',
  'oauth.sharing.codeLabel': '验证码',
  'oauth.sharing.codePlaceholder': '6 位验证码',
  'oauth.sharing.sendCode': '发送验证码',
  'oauth.sharing.sendingCode': '发送中…',
  'oauth.sharing.resendCodeIn': '重新发送（{seconds}s）',
  'oauth.sharing.codeSentNotice': '验证码已发送至 {email}',
  'oauth.sharing.addressAndEmailBindSubmit': '验证并绑定邮箱与地址',
  'oauth.sharing.addressAndEmailBindSuccess': '已成功绑定邮箱与 BSC 收款地址，后续提现无需重复输入。',
  'oauth.sharing.amountLabel': '金额 (USD)',
  'oauth.sharing.amountPlaceholder': '0.00',
  'oauth.sharing.maxAmount': '最大值',
  'oauth.sharing.withdrawSubmit': '申请提现',
  'oauth.sharing.withdrawSuccess': '提现申请已提交。',
  'oauth.sharing.payoutHistory': '提现记录',
  'oauth.sharing.payoutHistoryEmpty': '暂无提现记录。',
  'oauth.sharing.payoutStatusWithdrawing': '提现中',
  'oauth.sharing.payoutStatusCompleted': '已到账',
  'oauth.sharing.payoutStatusFailed': '提现失败',
  'oauth.sharing.payoutCopy': '复制',
  'oauth.sharing.payoutCopied': '已复制',
  'oauth.sharing.payoutViewExplorer': '查看链上交易',
  'oauth.sharing.payoutFailureNotice': '提现未成功，金额已退回可提现收益。',
  'oauth.sharing.payoutFailureTxReverted': '链上交易未确认，金额已退回可提现收益。',
  'oauth.sharing.payoutFailureBroadcast': '网络广播超时，金额已退回可提现收益。',
  'oauth.sharing.payoutFailureInvalidAddress': '收款地址无效，金额已退回可提现收益。',
  'oauth.sharing.payoutFailureTimeout': '提现处理超时，金额已退回可提现收益。',
  'oauth.sharing.transferWarning': '转入余额不可撤销：金额将立即转入 FatiaoAI 调用余额，无法退回共享收益。',
  'oauth.sharing.transferConfirm': '我确认此次转入不可撤销',
  'oauth.sharing.transferSubmit': '转入余额',
  'oauth.sharing.transferSuccess': '已成功转入余额。',
  'oauth.sharing.transferHistory': '转入记录',
  'oauth.sharing.transferHistoryEmpty': '暂无转入记录。',
  'oauth.sharing.amountInvalid': '请输入大于 0 的金额。',
  'oauth.sharing.amountExceeds': '金额不能超过可用收益 {amount}。',
  'oauth.sharing.amountBelowMin': '金额低于最低提现 {amount}。',
  'oauth.sharing.insufficient': '可用收益不足。',
  'oauth.sharing.actionFailed': '操作失败，请稍后再试。',
  'oauth.sharing.close': '关闭',
  'oauth.sharing.processing': '处理中…',
  'oauth.sharing.limitsSummary': '并发 {concurrency} · {rpm}/分',
  'oauth.sharing.limitsTriggerAria': '设置 {name} 的共享并发与频率限制',
  'oauth.sharing.limitsTitle': '并发与频率限制',
  'oauth.sharing.limitsConcurrencyLabel': '最大并发数',
  'oauth.sharing.limitsRpmLabel': '每分钟最大发出数 (RPM)',
  'oauth.sharing.limitsRiskNote': '并发数和每分钟发出数与风险和收益成正比：数值越高，潜在共享收益越高，但触发上游限流或账号风控降智的风险也会同步上升。默认：{concurrency} 并发、{rpm} 次/分钟。',
  'oauth.sharing.limitsSave': '保存',
  'oauth.sharing.limitsSaving': '保存中…',
  'oauth.sharing.limitsErrorRange': '并发数需为 1–{maxConcurrency} 的整数，每分钟发出数需为 1–{maxRpm} 的整数。',
  'oauth.sharing.limitsRangeHint': '可设置范围：并发 {minConcurrency}–{maxConcurrency}，每分钟 {minRpm}–{maxRpm} 次。',
  'oauth.sharing.limitsSaveFailed': '保存失败，请稍后再试。',
  'oauth.sharing.modelsSummary': '共享模型 {enabled}/{total}',
  'oauth.sharing.modelsSummaryEmpty': '共享模型',
  'oauth.sharing.modelsTriggerAria': '选择 {name} 参与共享的模型',
  'oauth.sharing.modelsTitle': '共享模型选择',
  'oauth.sharing.modelsNote': '仅控制对外共享的模型，不影响本地对话使用；后续新增的可共享模型默认开启共享。',
  'oauth.sharing.modelsSelectAll': '全部共享',
  'oauth.sharing.modelsEmpty': '当前暂无匹配的可共享模型。',
  'oauth.sharing.modelsCoolingDown': '冷却中',
  'oauth.sharing.modelsSaveFailed': '保存共享模型设置失败，请稍后再试。',
  'oauth.sharing.tabGiftCards': '礼品卡',
  'oauth.sharing.giftCardsHint': '创建礼品卡会立即从可用共享收益中扣除；未兑换的礼品卡可随时删除并全额退回；已兑换的礼品卡按 1:1 计入接收方的调用余额（不可提现）。',
  'oauth.sharing.giftCardsActiveCount': '生效中 {count} / {max}',
  'oauth.sharing.giftCardAmountLabel': '礼品卡金额 (USD)',
  'oauth.sharing.giftCardMinAmount': '最低创建金额 {amount}',
  'oauth.sharing.giftCardNoteLabel': '备注（可选）',
  'oauth.sharing.giftCardNotePlaceholder': '添加备注',
  'oauth.sharing.giftCardSubmit': '创建礼品卡',
  'oauth.sharing.giftCardCreating': '创建中…',
  'oauth.sharing.giftCardAmountTooSmall': '金额不能低于 {amount}。',
  'oauth.sharing.giftCardAmountExceeds': '金额不能超过可用收益 {amount}。',
  'oauth.sharing.giftCardCreatedTitle': '礼品卡创建成功',
  'oauth.sharing.giftCardCreatedHint': '请将兑换码发送给接收方；兑换码仅在生效期间完整显示。',
  'oauth.sharing.giftCardCopy': '复制',
  'oauth.sharing.giftCardCopied': '已复制',
  'oauth.sharing.giftCardListTitle': '我的礼品卡',
  'oauth.sharing.giftCardListEmpty': '暂无礼品卡。',
  'oauth.sharing.giftCardStatusActive': '生效中',
  'oauth.sharing.giftCardStatusRedeemed': '已兑换',
  'oauth.sharing.giftCardStatusVoided': '已作废',
  'oauth.sharing.giftCardDelete': '删除',
  'oauth.sharing.giftCardDeleting': '删除中…',
  'oauth.sharing.giftCardDeleteConfirmPrompt': '删除此礼品卡并将 {amount} 退回可用共享收益？',
  'oauth.sharing.giftCardDeleteConfirm': '确认删除并退款',
  'oauth.sharing.giftCardDeleteCancel': '取消',
  'oauth.sharing.giftCardDeleteSuccess': '礼品卡已删除并退回共享收益。',
  'oauth.sharing.giftCardDeleteFailed': '删除礼品卡失败，请稍后再试。',
  'oauth.sharing.giftCardCreateSuccess': '礼品卡创建成功。',
  'oauth.sharing.giftCardLimitReached': '生效中的礼品卡已达上限 {max} 张。',
  'oauth.sharing.giftCardFacePickerLabel': '卡面风格',
  'oauth.sharing.giftCardDraftPreviewLabel': '预览',
  'oauth.sharing.giftCardFaceCrimson': '圣诞绯红',
  'oauth.sharing.giftCardFaceObsidian': '曜石鎏金',
  'oauth.sharing.giftCardFaceStarlight': '星夜蓝',
  'oauth.sharing.giftCardFaceEmerald': '翡翠松绿',
  'oauth.sharing.giftCardFaceChampagne': '香槟金',
  'oauth.sharing.giftCardFaceLantern': '灯火紫',
  'oauth.sharing.giftCardCanvasBadge': '礼品卡',
  'oauth.sharing.giftCardCanvasAmount': '金额',
  'oauth.sharing.giftCardCanvasCode': '礼品卡兑换码',
  'oauth.sharing.giftCardCanvasRedeemUrl': '兑换链接',
  'oauth.sharing.giftCardCanvasScanCaption': '扫码自动填充并兑换',
  'oauth.sharing.giftCardDownloadPng': '下载 PNG',
  'oauth.sharing.giftCardShareImage': '分享 / 复制图片',
  'oauth.sharing.giftCardCopyRedeemLink': '复制兑换链接',
  'oauth.sharing.giftCardCopyShareText': '复制分享文案',
  'oauth.sharing.giftCardLargePreview': '大图预览',
  'oauth.sharing.giftCardCardImage': '卡面图片',
  'oauth.sharing.giftCardHideAmount': '隐藏金额',
  'oauth.sharing.giftCardMaskCode': '隐藏兑换码',
  'oauth.sharing.giftCardPreviewTitle': '礼品卡预览',
  'oauth.sharing.giftCardImageSaved': '图片已保存。',
  'oauth.sharing.giftCardImageSaveCanceled': '已取消保存。',
  'oauth.sharing.giftCardImageCopied': '图片已复制。',
  'oauth.sharing.giftCardRedeemLinkCopied': '兑换链接已复制。',
  'oauth.sharing.giftCardShareTextCopied': '分享文案已复制。',
  'oauth.sharing.giftCardImageFailed': '图片操作失败，请稍后再试。',
  'oauth.sharing.giftCardShareText': 'FatiaoAI 礼品卡 {amount}\n兑换码：{code}\n兑换链接：{url}',
  'oauth.sharing.giftCardShareTextNoAmount': 'FatiaoAI 礼品卡\n兑换码：{code}\n兑换链接：{url}',
  'oauth.chatgpt.downgradeNotice': '已检测到 ChatGPT 降智（请求 {requested} → 实际 {actual}），后台已跳过共享调用并暂停本地使用，恢复后自动恢复。',
  'oauth.chatgpt.downgradeNoticeActual': '已检测到 ChatGPT 降智（实际模型：{actual}），后台已跳过共享调用并暂停本地使用，恢复后自动恢复。',
  'oauth.chatgpt.downgradeNoticeProbe': '已检测到 ChatGPT 降智（主动探测未通过：{requested}），后台已跳过共享调用并暂停本地使用，恢复后自动恢复。',
  'oauth.chatgpt.recheck': '重新检测',
  'oauth.chatgpt.rechecking': '检测中…',
  'oauth.chatgpt.recheckCooldown': '重新检测 ({time})',
  'oauth.chatgpt.recheckError': '重新检测失败，请稍后再试。',
  'oauth.empty': '尚未登录任何第三方订阅，点击右上角「登录」添加账号',
  'oauth.pending.deviceCodeHint': '请在打开的页面输入此授权码完成登录',
  'oauth.pending.authUrlHint': '请在浏览器中完成授权',
  'oauth.pending.promptPlaceholder': '输入回复内容',
  'oauth.pending.inFlight': '授权进行中…',
  'oauth.source.active': '实时',
  'oauth.source.passive': '响应头',
  'oauth.legend.normal': '正常',
  'oauth.legend.warn': '预警',
  'oauth.legend.exhausted': '耗尽',
  'oauth.legend.unlimited': '无限',
  'oauth.quota.resetDone': '已重置',
  'oauth.quota.resetInHm': '{h}小时{m}分后',
  'oauth.quota.resetInDm': '{d}天{h}小时后',
  'oauth.quota.resetOnDate': '{date} 重置',
  'oauth.quota.ariaLabel': '{name} 额度：{value}',
  'oauth.quota.tooltipUsed': '已用 {pct}',
  'oauth.quota.tooltipLeft': '剩余 {pct}',
  'oauth.quota.tooltipUnlimited': '无限额度',
  'oauth.quota.tooltipUnavailable': '暂无额度数据',
  'oauth.quota.tooltipPool': '额度池：{pool}',
  'oauth.quota.tooltipModels': '适用模型：{models}',
  'steamBonus.banner.title': '免费领取 $5 余额',
  'steamBonus.banner.subtitle': '检测到你的 Steam 所有权，绑定 FatiaoAI 账号即可领取。',
  'steamBonus.banner.claim': '立即领取',
  'steamBonus.banner.dismiss': '暂不领取',
  'nav.sessions': '历史会话',
  'nav.projectDefault': '默认',
  'nav.projectEdit': '编辑文件夹名称',
  'nav.projectRemove': '移除项目',
  'nav.projectRenameTitle': '编辑项目文件夹名称',
  'nav.projectRenamePlaceholder': '文件夹名称',
  'nav.projectRemoveConfirm': '仅移除发条中的项目分组？本地文件夹和会话历史会保留。',
  'nav.projectRunning': '项目中有会话正在运行或排队，请先停止后再修改。',
  'nav.projectOperationFailed': '项目操作失败',
  'rail.bots': 'Bot',
  'rail.newBot': '新建 Bot',
  'rail.workbench': '工作台',
  'nav.botNoChannel': '未接入渠道',
  'bot.config': 'Bot 设置',
  'bot.notFound': '未找到该 Bot',
  'bot.tab.general': '常规',
  'bot.tab.memory': '记忆',
  'bot.tab.skills': '技能',
  'bot.tab.cron': '定时',
  'bot.tab.channels': '渠道',
  'bot.general.name': '名称',
  'bot.general.avatar': '头像',
  'bot.general.soul': '人设',
  'bot.general.model': '默认模型',
  'bot.general.save': '保存',
  'bot.general.saved': '已保存',
  'bot.general.saveFailed': '保存失败',
  'bot.create.title': '新建 Bot',
  'bot.create.name': '名称',
  'bot.create.avatar': '头像',
  'bot.create.soul': '人设',
  'bot.create.model': '默认模型',
  'bot.create.submit': '创建',
  'bot.create.failed': '创建失败',
  'bot.avatar.clickToGenerate': '点击生成 Bot 头像',
  'bot.avatar.generateTemplate': '帮我给「{name}」换个新头像，风格：',
  'bot.avatar.choose': '选择头像',
  'bot.avatar.collapse': '收起头像',
  'bot.avatar.generate': '生成头像',
  'bot.delete.zone': '危险操作',
  'bot.delete.warn': '删除后不可恢复：该 Bot 的会话、记忆、技能、定时任务与渠道绑定会一并移除。',
  'bot.delete.confirm': '删除 Bot',
  'bot.delete.action': '删除',
  'bot.delete.lastLocked': '至少保留一个 Bot，不可删除',
  'bot.delete.failed': '删除失败',
  'nav.market': '市场',
  'marketplace.tab.bots': 'Bot',
  'bot.menu.publish': '发布到市场',
  'workshop.botPublishNotice': '将打包此 Bot 的基础配置、已启用技能和已启用第三方插件；聊天记录、记忆、通道凭据、定时任务和密钥将被自动排除或脱敏。',
  'workshop.botUnsubscribed': '已退订，本地 Bot 及数据已保留',
  'workshop.uploadBot': '发布 Bot',
  'bot.delete.impact.sessions': '全部会话',
  'bot.delete.impact.memory': '全部记忆',
  'bot.delete.impact.skills': 'Bot 技能',
  'bot.delete.impact.cron': '定时任务',
  'bot.delete.impact.channels': '渠道绑定',
  'bot.menu': 'Bot 操作',
  'bot.memory.add': '添加',
  'bot.memory.addPlaceholder': '记一条关于这个 Bot 的事',
  'bot.memory.addFailed': '添加失败',
  'bot.memory.remove': '删除',
  'bot.memory.removeFailed': '删除失败',
  'bot.memory.empty': '还没有记忆',
  'bot.memory.scheduleAt': '每日 {time} 自动整理',
  'bot.memory.lastRun': '上次整理',
  'bot.memory.neverRun': '尚未整理',
  'bot.memory.organize': '立即整理',
  'bot.memory.organizeDone': '整理完成：提取 {extracted} · 合并 {merged} · 待确认 {suggestions}',
  'bot.memory.organizeFailed': '整理失败',
  'bot.memory.loadFailed': '加载记忆失败',
  'bot.memory.pendingTitle': '待确认建议',
  'bot.memory.accept': '采纳',
  'bot.memory.dismiss': '忽略',
  'bot.memory.resolvedAccepted': '已采纳建议',
  'bot.memory.resolvedDismissed': '已忽略建议',
  'bot.memory.resolveFailed': '处理建议失败',
  'bot.memory.tab.core': '常驻核心记忆',
  'bot.memory.tab.facts': '事实记忆库',
  'bot.memory.tab.log': '整理记录',
  'bot.memory.target.user': '用户档案',
  'bot.memory.target.memory': '长期记忆',
  'bot.memory.target.failure': '失败教训',
  'bot.memory.budget': '{used} / {limit} 字',
  'bot.memory.addTarget': '添加目标',
  'bot.memory.filterTarget': '筛选目标',
  'bot.memory.filter.all': '全部',
  'bot.memory.edit': '编辑',
  'bot.memory.deleteConfirm': '删除这条记忆？',
  'bot.memory.save': '保存',
  'bot.memory.saveFailed': '保存失败',
  'bot.memory.updated': '已更新',
  'bot.memory.facts.searchPlaceholder': '搜索事实…',
  'bot.memory.facts.status.active': '生效中',
  'bot.memory.facts.status.ended': '已结束',
  'bot.memory.facts.status.all': '全部状态',
  'bot.memory.facts.status.merged': '已合并',
  'bot.memory.facts.category.all': '全部分类',
  'bot.memory.facts.category.user_pref': '用户偏好',
  'bot.memory.facts.category.project': '项目',
  'bot.memory.facts.category.tool': '工具',
  'bot.memory.facts.category.general': '通用',
  'bot.memory.facts.origin.said': '对话得知',
  'bot.memory.facts.origin.confirmed': '已确认',
  'bot.memory.facts.origin.inferred': '推断',
  'bot.memory.facts.origin.unknown': '未知来源',
  'bot.memory.facts.trust': '信任 {value}%',
  'bot.memory.facts.version': '版本 {version}',
  'bot.memory.facts.addPlaceholder': '添加一条事实…',
  'bot.memory.facts.add': '添加事实',
  'bot.memory.facts.addFailed': '添加事实失败',
  'bot.memory.facts.added': '已添加事实',
  'bot.memory.facts.empty': '还没有事实记忆',
  'bot.memory.facts.loadFailed': '加载事实失败',
  'bot.memory.facts.entitiesPlaceholder': '实体，用逗号分隔',
  'bot.memory.facts.entitiesLabel': '实体',
  'bot.memory.facts.edit': '编辑',
  'bot.memory.facts.editTitle': '编辑事实',
  'bot.memory.facts.modeLabel': '更新方式',
  'bot.memory.facts.mode.correct': '修正内容',
  'bot.memory.facts.mode.change': '更新信息',
  'bot.memory.facts.save': '保存',
  'bot.memory.facts.saveFailed': '保存事实失败',
  'bot.memory.facts.saved': '事实已更新',
  'bot.memory.facts.end': '结束',
  'bot.memory.facts.endConfirm': '结束这条事实？它将保留在历史中。',
  'bot.memory.facts.endFailed': '结束事实失败',
  'bot.memory.facts.ended': '已结束',
  'bot.memory.facts.history': '历史',
  'bot.memory.facts.historyTitle': '事实历史',
  'bot.memory.facts.historyEmpty': '没有历史版本',
  'bot.memory.facts.historyFailed': '加载历史失败',
  'bot.memory.facts.forget': '彻底遗忘',
  'bot.memory.facts.forgetConfirm': '彻底遗忘这条事实？该操作不可撤销。',
  'bot.memory.facts.forgetFailed': '遗忘失败',
  'bot.memory.facts.forgotten': '已彻底遗忘',
  'bot.memory.facts.contentLabel': '内容',
  'bot.memory.facts.categoryLabel': '分类',
  'bot.memory.facts.originLabel': '来源',
  'bot.memory.log.trigger.manual': '手动',
  'bot.memory.log.trigger.scheduled': '定时',
  'bot.memory.log.trigger.catchup': '补跑',
  'bot.memory.log.status.ok': '成功',
  'bot.memory.log.status.noop': '无变更',
  'bot.memory.log.status.error': '失败',
  'bot.memory.log.empty': '还没有整理记录',
  'bot.memory.log.fileTitle': 'CONSOLIDATION.md 日志',
  'bot.memory.log.fileEmpty': '暂无日志内容',
  'bot.memory.log.runStats': '扫描 {scanned} 条新消息 · 提取 {extracted} · 晋升 {promoted} · 合并 {merged} · 待确认 {suggestions}',
  'bot.memory.suggestion.kind.confirm_inferred': '确认推断',
  'bot.memory.suggestion.kind.resolve_conflict': '解决冲突',
  'bot.memory.suggestion.kind.merge_duplicate': '合并重复',
  'bot.memory.suggestion.kind.prune_stale': '清理过期',
  'bot.memory.suggestion.kind.memory_pressure': '记忆容量',
  'bot.cron.add': '添加任务',
  'bot.cron.addFailed': '添加失败',
  'bot.cron.at': '时间',
  'bot.cron.edit': '编辑',
  'bot.cron.goal': '目标',
  'bot.cron.remove': '删除',
  'bot.cron.removeFailed': '删除失败',
  'bot.cron.save': '保存',
  'bot.cron.saveFailed': '保存失败',
  'bot.cron.target': '运行在',
  'bot.cron.target.main': '主对话',
  'bot.cron.target.new': '新会话',
  'bot.cron.empty': '还没有定时任务',
  'bot.channels.empty': '没有可用渠道',
  'bot.channels.bind': '绑定',
  'bot.channels.bound': '已绑定',
  'bot.channels.bindFailed': '绑定失败',
  'bot.channels.unbind': '解绑',
  'bot.channels.unbound': '已解绑',
  'bot.channels.status.connected': '已连接',
  'bot.channels.status.waiting_qr': '等待扫码',
  'bot.channels.status.connecting': '连接中',
  'bot.channels.status.error': '出错',
  'bot.channels.status.paused': '已暂停',
  'bot.channels.status.setup_required': '待配置',
  'bot.channels.refresh': '刷新',
  'bot.channels.reconnect': '重连',
  'bot.channels.enable': '启用',
  'bot.channels.unbindFirstHint': '请先解绑当前渠道',
  'bot.channels.otherChannels': '其他渠道',
  'bot.channels.configureHint': '完成下面的配置后即可开始收发消息',
  'bot.channels.saved': '已保存',
  'bot.channels.saveFailed': '保存失败',
  'bot.channels.actionFailed': '操作失败',
  'bot.channels.deniedTitle': '已拦截未授权发送者',
  'bot.channels.deniedDesc': '发送者 {id} 不在允许列表中',
  'bot.channels.allowSender': '允许此发送者',
  'bot.channels.expandConfig': '展开配置',
  'bot.channels.collapseConfig': '收起配置',
  'bot.channels.paired': '绑定成功',
  'bot.channels.setup.qq': '扫码绑定或填写 App ID / App Secret',
  'bot.channels.setup.wechat': '微信扫码登录',
  'bot.channels.setup.telegram': '在 @BotFather 获取 Bot Token',
  'bot.channels.brand': '服务品牌',
  'bot.channels.appId': 'App ID',
  'bot.channels.appSecret': 'App Secret',
  'bot.channels.botToken': 'Bot Token',
  'bot.channels.botTokenPlaceholder': '123456789:AA...',
  'bot.channels.dmPolicy': '私聊策略',
  'bot.channels.dmPolicy.allowlist': '仅允许列表',
  'bot.channels.dmPolicy.open': '所有人',
  'bot.channels.allowedUserIds': '允许的用户 ID（每行一个）',
  'bot.channels.allowedUserIdsPlaceholder': '每行一个用户 ID',
  'bot.channels.savePolicy': '保存策略',
  'bot.channels.saveAndConnect': '保存并连接',
  'bot.channels.testConnection': '测试连接',
  'bot.channels.testSuccess': '连接测试成功',
  'bot.channels.diagnose': '诊断',
  'bot.channels.diagnoseResult': '诊断结果',
  'bot.channels.diagnoseOk': '检查通过',
  'bot.channels.manualCredentials': '手动填写凭据',
  'bot.channels.scanToBind': '扫码绑定',
  'bot.channels.scanToCreate': '扫码创建',
  'bot.channels.scanToSignIn': '扫码登录',
  'bot.channels.qrHint': '用手机扫描二维码完成操作',
  'bot.channels.qrExpiresIn': '{seconds} 秒后过期',
  'bot.channels.qrExpired': '二维码已过期，请重新生成',
  'bot.channels.qrSuccess': '已完成',
  'bot.channels.userCode': '用户码',
  'bot.channels.phase.wait': '等待扫码',
  'bot.channels.phase.scaned': '已扫码，请在手机上确认',
  'bot.channels.phase.confirmed': '已确认',
  'bot.channels.phase.expired': '已过期',
  'bot.channels.phase.error': '出错',
  'bot.channels.phase.cancelled': '已取消',
  'bot.channels.phase.denied': '已拒绝',
  'bot.channels.openConsole': '打开开放平台',
  'bot.channels.eventGuide': '事件订阅指南',
  'bot.channels.openPlatform': '打开 QQ 开放平台',
  'bot.channels.openBotFather': '打开 @BotFather',
  'bot.channels.openLoginLink': '打开登录链接',
  'bot.channels.signOut': '退出登录',
  'bot.channels.verifyToken': '验证令牌',
  'bot.channels.verifiedAs': '已验证：{username}',
  'bot.tab.credentials': "凭据",
  'bot.delete.impact.credentials': "密钥凭据",
  'bot.credentials.section.logins': "网站登录",
  'bot.credentials.section.apiKeys': "API 密钥",
  'bot.credentials.addLogin': "添加登录",
  'bot.credentials.addApiKey': "添加 API 密钥",
  'bot.credentials.empty.logins': "还没有网站登录",
  'bot.credentials.empty.apiKeys': "还没有 API 密钥",
  'bot.credentials.label': "名称",
  'bot.credentials.kind': "类型",
  'bot.credentials.kind.login': "网站登录",
  'bot.credentials.kind.apiKey': "API 密钥",
  'bot.credentials.domains': "域名",
  'bot.credentials.allowedDomains': "允许的域名",
  'bot.credentials.domainsHint': "用逗号或换行分隔多个域名。",
  'bot.credentials.domainsPlaceholder': "example.com, app.example.com",
  'bot.credentials.username': "用户名",
  'bot.credentials.password': "密码",
  'bot.credentials.passwordPlaceholder': "输入密码",
  'bot.credentials.passwordKeepHint': "留空则保留现有密码。",
  'bot.credentials.apiKey': "API 密钥",
  'bot.credentials.apiKeyPlaceholder': "输入 API 密钥",
  'bot.credentials.apiKeyKeepHint': "留空则保留现有密钥。",
  'bot.credentials.authScheme': "认证方式",
  'bot.credentials.authScheme.bearer': "Bearer",
  'bot.credentials.authScheme.header': "自定义请求头",
  'bot.credentials.authScheme.basic': "Basic",
  'bot.credentials.headerName': "请求头名称",
  'bot.credentials.envVarName': "环境变量名",
  'bot.credentials.allowBashEnv': "允许注入 bash 环境变量",
  'bot.credentials.envHint': "使用大写字母、数字和下划线，且以字母或下划线开头。",
  'bot.credentials.bashEnvBadge': "Bash 环境变量",
  'bot.credentials.notes': "备注",
  'bot.credentials.notesPlaceholder': "可选备注",
  'bot.credentials.reveal': "显示",
  'bot.credentials.hide': "隐藏",
  'bot.credentials.copy': "复制",
  'bot.credentials.copied': "已复制到剪贴板",
  'bot.credentials.copyFailed': "复制失败",
  'bot.credentials.edit': "编辑",
  'bot.credentials.delete': "删除",
  'bot.credentials.deleteConfirm': "确定删除此凭据？",
  'bot.credentials.createTitle': "添加凭据",
  'bot.credentials.editTitle': "编辑凭据",
  'bot.credentials.save': "保存",
  'bot.credentials.saved': "已保存",
  'bot.credentials.saveFailed': "保存失败",
  'bot.credentials.deleted': "已删除",
  'bot.credentials.deleteFailed': "删除失败",
  'bot.credentials.loadFailed': "加载凭据失败",
  'bot.credentials.revealFailed': "无法显示密钥",
  'bot.credentials.validation.label': "名称为必填项",
  'bot.credentials.validation.domains': "至少需要一个域名",
  'bot.credentials.validation.username': "用户名为必填项",
  'bot.credentials.validation.password': "密码为必填项",
  'bot.credentials.validation.apiKey': "API 密钥为必填项",
  'bot.credentials.validation.headerName': "自定义请求头需要填写请求头名称",
  'bot.credentials.validation.envVar': "请使用大写字母、数字和下划线，并以字母或下划线开头",
  'vault.prompt.title.create': "添加凭据到保险库",
  'vault.prompt.title.update': "更新保险库凭据",
  'vault.prompt.kind.login': "网站登录",
  'vault.prompt.kind.apiKey': "API 密钥",
  'vault.prompt.reason': "原因",
  'vault.prompt.notice': "密钥会在本地加密保存到此 Bot 的保险库，绝不会发送给模型。",
  'vault.prompt.label': "名称",
  'vault.prompt.domains': "域名",
  'vault.prompt.username': "用户名",
  'vault.prompt.authScheme': "认证方式",
  'vault.prompt.authScheme.bearer': "Bearer",
  'vault.prompt.authScheme.header': "自定义请求头",
  'vault.prompt.authScheme.basic': "Basic",
  'vault.prompt.headerName': "请求头名称",
  'vault.prompt.allowBashEnv': "允许注入 bash 环境变量",
  'vault.prompt.envVarName': "环境变量名",
  'vault.prompt.secret.login': "密码",
  'vault.prompt.secret.apiKey': "API 密钥",
  'vault.prompt.secretPlaceholder': "输入密钥",
  'vault.prompt.secretKeepHint': "留空则保留现有密钥",
  'vault.prompt.notes': "备注",
  'vault.prompt.save': "保存到保险库",
  'vault.prompt.cancel': "取消",
  'vault.prompt.failed': "保存凭据失败",
  'vault.prompt.validation.label': "名称为必填项",
  'vault.prompt.validation.domains': "至少需要一个域名",
  'vault.prompt.validation.username': "用户名为必填项",
  'vault.prompt.validation.headerName': "自定义请求头需要填写请求头名称",
  'vault.prompt.validation.envVar': "请使用大写字母、数字和下划线，并以字母或下划线开头",
  'vault.prompt.validation.secret': "密钥为必填项",
  'mention.title': '提及 Bot',
  'a2a.trace': 'Bot 协作',
  'a2a.status.running': '进行中',
  'a2a.status.ok': '完成',
  'a2a.status.failed': '失败',
  'a2a.status.timeout': '超时',
  'a2a.status.cancelled': '已取消',
  'a2a.status.cycle': '循环拒绝',
  'a2a.status.maxHops': '超出跳数上限',
  'a2a.status.notFound': '未找到',
  'a2a.status.deleting': '删除中',
  'a2a.hops': '{count} 跳',
  'a2a.askTo': '向 {target} 发起协作',
  'a2a.replied': '回复',
  'a2a.working': '正在处理协作请求…',
  'nav.newSession': '新建会话',
  'task.defaultTitle': '新任务',
  'composer.placeholder': '一句话描述你想做的事…（上传附件）',
  'composer.needTask': '请先新建或选择任务',
  'composer.upload': '上传文件',
  'composer.removeAttachment': '移除附件',
  'attachment.label': '附件',
  'attachment.openPreview': '在右侧预览',
  'composer.running': '执行中…',
  'composer.send': '发送',
  'composer.sendBusy': '上一条仍在发送中，请稍候',
  'composer.attachLimit': '附件最多 10 个',
  'composer.attachTruncated': '已达 10 个上限，本次只添加了 {n} 个',
  'composer.sendRejected': '发送失败，内容已保留（详见会话提示）',
  'composer.tooLong': '消息过长（上限 100,000 字符），请拆分后发送。',
  'composer.model': '模型',
  'composer.model.default': '默认',
  'composer.model.custom': '{name}',
  'composer.model.required': '请选择模型',
  'composer.model.noneConfigured': '请先在设置中添加模型',
  'composer.model.placeholder': '选择模型',
  // 模型下拉顶部的搜索框（模型多到需要过滤时）：占位符 + 无匹配提示。
  'composer.model.searchPlaceholder': '搜索模型…',
  'composer.model.noMatch': '没有匹配的模型',
  'composer.model.providerFilterLabel': '按提供商筛选',
  'composer.model.allProviders': '全部提供商',
  'composer.model.addCustom': '添加自定义模型',
  'composer.model.deleted': '已删除',
  'composer.model.badge.free': '免费',
  'composer.model.badge.discount': '省{pct}%',
  'composer.thinking.label': '思考强度',
  'composer.thinking.level.minimal': '极低',
  'composer.thinking.level.low': '低',
  'composer.thinking.level.medium': '中',
  'composer.thinking.level.high': '高',
  'composer.thinking.level.xhigh': '极高',
  'composer.thinking.level.max': '最大',
  'composer.thinking.level.ultra': '极致',
  'composer.context.usage': '上下文 {used} / {window}（{percent}%）',
  'composer.context.unknown': '上下文用量未知（发送后显示）',
  'composer.context.over': '会话已满，将会自动压缩',
  'composer.seatMenu.title': '插件',
  'composer.seatMenu.empty': '没有插件',
  'composer.seatMenu.close': '关闭',
  'composer.context.percent': '{percent}%',
  'hero.noSelection.title': 'Fatiao',
  'hero.noSelection.sub': '一句话描述你的目标，Fatiao直接动手——生成文档、表格、演示文稿等成果，或读写本地文件',
  'hero.heatmap.day': '{date} · {n} 个任务',
  'hero.heatmap.dayOne': '{date} · 1 个任务',
  'hero.heatmap.none': '当天没有任务',
  'hero.heatmap.summary': '过去 {weeks} 周共 {total} 个任务 · {active} 天有记录 · 最长连续 {longest} 天',
  'hero.heatmap.summaryOne': '过去 {weeks} 周共 1 个任务 · 1 天有记录 · 最长连续 {longest} 天',
  'hero.heatmap.empty': '还没有使用记录',
  'hero.heatmap.less': '少',
  'hero.heatmap.more': '多',
  'hero.heatmap.stat.total': '任务总数',
  'hero.heatmap.stat.active': '活跃天数',
  'hero.heatmap.stat.streak': '当前连续',
  'hero.heatmap.stat.longest': '最长连续',
  // 活动页：热力图 + 统计从首页搬到这里，再加一条「动态」时间线。
  'activity.timeline': '动态',
  'activity.empty': '还没有记录',
  'ideas.empty': '还没有灵感',
  // QA-1028 #186-5：生成中不是空白矩形，一行字告诉用户「在干活」。
  'ideas.generating': '正在生成灵感…',
  'activity.kind.usage': '事件',
  'activity.kind.approval': '审批',
  'activity.approved': '已允许',
  'activity.denied': '已拒绝',
  'activity.usageTitle': '热力图',
  'activity.loadError': '读取活动失败',
  'activity.eventsPending': '正在整理这段记录…',
  'activity.all': '全部',
  'activity.usage.artifacts': '做了 {n} 份产物',
  'activity.usage.browsed': '浏览过这个会话',
  // lane D：记录 = 事件（一个事件一行）、产物单独一类；两行行体的元信息文案。
  'activity.kind.event': '事件',
  'activity.kind.artifact': '产物',
  'activity.event.requests': '{n} 次请求',
  'activity.event.requestOne': '1 次请求',
  'activity.event.artifacts': '产出 {n} 份产物',
  'activity.artifact.missing': '已失效',
  // 产物格式：网页 / 图片 / PDF / 文档 / 表格 / 演示文稿 / 应用，其余一律「文件」。
  'activity.artifact.format.file': '文件',
  'activity.artifact.format.html': '网页',
  'activity.artifact.format.image': '图片',
  'activity.artifact.format.pdf': 'PDF',
  'activity.artifact.format.doc': '文档',
  'activity.artifact.format.sheet': '表格',
  'activity.artifact.format.deck': '演示文稿',
  'activity.artifact.format.app': '应用',
  'activity.artifact.status.draft': '草稿',
  // 定稿（不是「完成」）：产物 status 的 final 是「这篇定稿了」。
  'activity.artifact.status.final': '定稿',
  'activity.noTarget': '某个文件',
  'activity.openArtifact': '打开产物',
  // QA-174 §3b：Muse 式信息流的日期分节（今天 / 昨天 / 具体日期由页面出）；
  // 审批行可展开，disclosure 的读屏/悬停文案走这两条。
  'activity.day.today': '今天',
  'activity.day.yesterday': '昨天',
  'activity.approval.expand': '展开这 {n} 条审批',
  'activity.approval.collapse': '收起这 {n} 条审批',
  // 组行的 detail 只有计数：两条各自成句，页面上用「 · 」连起来
  // （「允许 3 项 · 拒绝 1 项」）。主进程 approvalGroups.ts 用同一份措辞。
  'activity.approval.allowed': '允许 {n} 项',
  'activity.approval.denied': '拒绝 {n} 项',
  // 组里出现多种动作形状时的中性标题（不去猜用户到底想干什么）。
  'activity.approval.groupTitle': '批准了 {n} 项操作',
  'activity.approval.groupTitleMixed': '处理了 {n} 项操作',
  'output.empty': '暂无结果，执行任务后显示工具输出',
  'output.expand': '展开',
  'output.collapse': '收起',
  'output.restore': '还原',
  'output.importOffice': '导入 Office',
  'output.importOfficeFail': '导入失败',
  'output.showResults': '工作区',
  'output.pdfPrevPage': '上一页',
  'output.pdfNextPage': '下一页',
  'output.pdfZoomOut': '缩小',
  'output.pdfZoomIn': '放大',
  'output.pdfPageOf': '第 {cur} / {total} 页',
  'output.pdfNoTextLayer': '这份 PDF 没有文本层（扫描件）—— 文字无法选择、复制或导出，页面仍可查看。',
  'output.browserTab': '浏览器',
  'output.browserTabCap': '最多 8 个浏览器标签',
  'output.browserNewTab': '新建浏览器标签',
  'output.browserBack': '后退',
  'output.browserForward': '前进',
  'output.browserReload': '刷新',
  'output.browserReopen': '打开浏览器',
  'output.browserAddressPlaceholder': '输入网址或搜索内容，回车访问',
  'output.browserClose': '关闭浏览器',
  'output.browserHome': '主页',
  'output.computerTab': '电脑',
  'output.computerNewTab': '打开电脑',
  'output.computerUnavailable': '未检测到 Docker 或虚拟化环境，无法打开电脑',
  'desktopView.title': '桌面视图',
  'desktopView.status.disconnected': '已断开',
  'desktopView.status.connecting': '连接中',
  'desktopView.status.observing': '观察中',
  'desktopView.status.takeover': '你在操作',
  'desktopView.owner': '控制权',
  'desktopView.ownerOf.none': '无人',
  'desktopView.ownerOf.agent': '助手',
  'desktopView.ownerOf.user': '你',
  'desktopView.takeOver': '接管',
  'desktopView.handBack': '交还',
  'desktopView.reconnect': '重新连接',
  'desktopView.address': '输入网址，回车访问',
  'desktopView.frameAlt': '桌面画面',
  'desktopView.takeoverBanner': '你正在操作桌面 —— 助手的鼠标键盘已暂停',
  'desktopView.empty.title': '桌面视图已断开',
  'desktopView.empty.detail': '没有画面，也没有断开的说明。',
  'desktopView.hint.observe': '正在观察助手操作，点「接管」自己上手',
  'desktopView.hint.takeover': '输入直接送到桌面，点「交还」让助手继续',
  'desktopView.virtual.mode': '桌面',
  'desktopView.virtual.backToBrowser': '浏览器',
  'desktopView.virtual.start': '重试进入桌面',
  'desktopView.virtual.starting': '正在进入桌面…',
  'desktopView.virtual.building': '正在准备桌面环境（首次构建镜像约 1–2 分钟）…',
  'desktopView.virtual.needDocker': '桌面需要本机运行 Docker，可返回内置浏览器使用。',
  'desktopView.virtual.reason.exited': '虚拟桌面容器已退出，可重新启动。',
  'desktopView.virtual.reason.waitingPort': '正在等待虚拟桌面就绪…',
  'desktopView.virtual.reason.portNotLoopback': '出于安全原因，已拒绝非本机回环地址的桌面端口。',
  'desktopView.virtual.reason.buildFailed': '虚拟桌面镜像构建失败，请检查 Docker 状态与网络后重试。',
  'desktopView.virtual.reason.runFailed': '虚拟桌面启动失败，请检查 Docker 状态后重试。',
  'desktopView.virtual.reason.stopFailed': '停止虚拟桌面失败，请重试。',
  'desktopView.virtual.reason.unsupported': '当前版本未启用容器虚拟桌面。',

  'output.tabArtifactClose': '关闭工件',
  'output.artifactEmpty': '工件内容为空',
  'output.artifactLoading': '加载中…',
  'output.dirty': '未保存',
  'output.saved': '已保存',
  'output.saving': '保存中…',
  'output.download': '导出',
  'output.exporting': '导出中…',
  'output.exportCancel': '取消导出',
  'output.exportDone': '已导出',
  'output.exportHtml': '导出 HTML',
  'output.exportPdf': '导出 PDF',
  'output.exportPptx': '导出 PPTX',
  'output.editingDisabled': '只读',
  'output.undo': '撤销',
  'output.redo': '重做',
  'output.showCode': '查看代码',
  'output.showPreview': '查看预览',
  'output.dropImportHint': '可拖入 docx/xlsx/pptx 文件导入',
  'output.dropImportBad': '仅支持 docx/xlsx/pptx 文件',
  'settings.title': '设置',
  'settings.theme': '外观',
  'settings.themeDark': '深色',
  'settings.themeLight': '浅色',
  'settings.themeSystem': '跟随系统',
  'settings.language': '语言',
  'settings.langZh': '中文',
  'settings.langEn': 'English',
  'titlebar.minimize': '最小化',
  'titlebar.maximize': '最大化',
  'titlebar.restore': '还原',
  'titlebar.close': '关闭',
  'chat.thinking.label': '思考过程',
  'chat.thinking.expand': '展开思考',
  'chat.thinking.collapse': '收起思考',
  'chat.thinking.active': '思考中… {duration}',
  'chat.thinking.done': '已思考 {duration}',
  'chat.toolRunning': '执行中',
  'chat.toolArgs': '参数',
  'chat.toolNameless': '未命名的工具调用',
  'chat.toolResult': '结果',
  'chat.askTrace': '已回答用户提问',
  'chat.askQuestion': '问题',
  'chat.running': '运行中',
  'chat.stop': '停止',
  'chat.cancelled': '已取消',
  'chat.failed': '执行失败',
  'chat.unknownError': '未知错误',
  // 会话首行的时间戳（侧栏行不再显示时间）。{date} 是本地化的短日期，{time} 是 24/12
  // 小时制的本地化时间；中文里两者直接相邻，英文用 `at` 连起来（Oct 16 at 20:04）。
  'chat.sessionStartedAt': '{date} {time}',
  // F4 分页：最后一批 50 条可能折叠成 1 条过程轨道 + 1 段短总结，容器没有滚动条，
  // 滚到顶的分页监听永远不会触发 —— 所以要有这个始终可见的按钮。
  'chat.loadOlder': '加载更早消息',
  'chat.loadingOlder': '正在加载…',
  'chat.jumpToBottom': '↓ 回到底部',
  'chat.jumpToLatest': '↓ 回到最新',
  // 消息之间的时间分隔线（间隔 ≥ 15 分钟才出现）。今天只显示时间，昨天加「昨天」，
  // 更早的日期显示短日期（跨年时带年份）。{date} / {time} 与上面的会话首行同一套本地化。
  'chat.gapDivider.today': '{time}',
  'chat.gapDivider.yesterday': '昨天 {time}',
  'chat.gapDivider.older': '{date} {time}',
  'chat.fatiao.topupAction': '前往 Steam 钱包充值',
  'chat.fatiao.balanceBannerTitle': 'Fatiao AI 余额不足',
  'chat.fatiao.balanceBannerDismiss': '关闭',
  // One neutral line after a silent model fallback (the user's model could not
  // hold even the smallest request). No model name, no window, no jargon —
  // `MODEL_SWITCHED_NOTICE_KEY` in main emits the KEY, the renderer resolves it.
  'chat.notice.modelSwitched': '本轮内容较多，已自动改用另一个模型完成。',
  // 回复被模型的输出长度上限截断（不是用户停止、也不是失败）。只陈述结果：
  // 不提模型名、不提 token 数、不出现任何技术术语。`OUTPUT_TRUNCATED_NOTICE_KEY`
  // 在 main 侧只发 KEY，由渲染进程解析。
  'chat.notice.outputTruncated': '回复被模型的输出长度上限截断，可以让我接着写。',
  'chat.err.E_NO_CREDENTIALS':
    '未配置模型密钥。请到「设置 → 模型」登录，或为自定义模型填写密钥后重试。',
  'chat.err.E_MODEL_NOT_FOUND': '找不到所选模型。请在设置中检查模型配置，或换一个模型。',
  'chat.err.E_NO_RESPONSE': '模型无响应。请检查网络与模型配置后重试。',
  'chat.err.E_MODEL_AUTH': '模型鉴权失败。请检查 API Key 是否有效，或重新登录提供商。',
  'chat.err.E_MODEL_RATE': '模型请求过于频繁。请稍后再试。',
  // 上游额度耗尽（insufficient credits / 402 / 余额不足）：不是限流，也不是超时。
  'chat.err.E_MODEL_BALANCE': '模型额度不足（上游返回余额不足）。请充值或更换模型。',
  'chat.err.E_MODEL_DAILY_LIMIT': '当前模型今日用量已达上限（次日重置）。请切换其他模型后重试。',
  // 上游暂时没有可用供给（503）：不是额度用尽、也不是网络/超时。
  'chat.err.E_MODEL_UNAVAILABLE': '当前模型暂无可用供给。请切换到其他模型，或稍后重试。',
  'chat.err.E_CHATGPT_DOWNGRADED': '当前 ChatGPT 账号处于降智状态，已暂停共享与本地使用。请切换其他模型，或前往「设置 → 模型」重新检测。',
  'chat.err.E_MODEL_NETWORK': '无法连接模型服务。请检查网络后重试。',
  'chat.err.E_MODEL_ERROR': '模型响应超时或调用失败。请稍后重试；若持续失败，可在「设置 → 模型」更换模型。',
  'chat.err.E_SANDBOX_UNAVAILABLE':
    '沙箱模式已开启，但本轮无法在沙箱内运行，已停止（不会退回非沙箱执行）。可在「设置 → 通用 → 沙箱模式」关闭后重试。',
  'chat.err.E_SANDBOX_WRITE_DENIED':
    '沙箱无法写入会话目录，本轮已停止。可在「设置 → 通用 → 沙箱模式」关闭后重试。',
  'chat.err.E_FREEAI_TRANSPORT':
    '本机模型运行时没能启动，聊天请求发不出去（不是限流，重试也不会好转）。这通常是安装包缺少内置运行时；重装或更新到最新版后再试。',
  'chat.err.E_CONTEXT_OVERFLOW':
    '本轮内容较多，已自动精简后重试，仍未成功。',
  'chat.err.E_SESSION_RUNNING': '会话仍在运行。请先停止当前任务，再编辑上一条消息。',
  'chat.err.E_SANDBOX_DENIED_RO': '只读沙箱禁止写入操作。',
  'chat.err.E_SANDBOX_DENIED': '此操作超出当前沙箱权限，已拒绝。',
  'chat.err.E_COMPOSER_DISABLED': '输入框当前不可用，请等待当前任务完成。',
  'chat.err.E_BAD_ARG': '参数无效，请调整后重试。',
  'chat.err.E_ACCESS_DENIED': '没有执行该操作的权限。',
  'chat.err.E_DENIED': '该操作已被拒绝。',
  'chat.err.SESSION_BUSY': '会话忙碌，请稍后再试。',
  'chat.err.E_SESSION_IDLE': '会话当前空闲，无法执行该操作。',
  // 队列上限通知（main 的 queue-full 三站点都带 `E_QUEUE_FULL` 码）：
  // 渲染层按码取本表，绝不再把 main 的中文原文当作用户可见文案贴出来。
  'chat.err.E_QUEUE_FULL': '队列已满（最多 8 条）',
  'chat.err.E_IPC_SENDER': '拒绝：IPC 发送方不是主窗口',
  'chat.err.E_MOUNT_UNKNOWN': '未知的挂载类型',
  'chat.err.E_UPLOAD_OVERSIZE': '文件「{name}」超过 {limit} 大小限制，无法上传。',
  'chat.err.E_UPLOAD_RESERVED_NAME': '文件「{name}」是 Windows 保留名称，无法上传。',
  'chat.err.E_UPLOAD_FAILED': '文件上传失败：{reason}',
  'chat.err.E_UPLOAD_NAME_UNUSABLE': '文件「{name}」的文件名不可用：{reason}。请改名后重试。',
  'chat.err.E_UIPI': '目标窗口权限更高，无法控制。可启动提权助手或关闭目标程序的管理员运行。',
  'chat.err.E_NEED_HELPER': '此操作需要管理员权限。',
  'chat.err.E_HELPER_DENIED': '已取消管理员授权，操作未执行。',
  'chat.err.E_HELPER_UNAVAILABLE': '提权助手不可用。',
  'chat.err.E_BIND_DX': '不支持 dx 绑窗模式。',
  'chat.err.E_FETCH_NETWORK': '网络请求失败。',
  'chat.err.E_FETCH_SSRF': '禁止访问内网地址。',
  'chat.err.E_FETCH_TIMEOUT': '请求超时。',
  'chat.err.E_FETCH_TOO_LARGE': '响应内容过大。',
  'chat.err.E_FETCH_BAD_URL': 'URL 格式错误或不允许。',
  'chat.err.E_FETCH_EMPTY': '抓取成功但正文为空（反爬 / 登录墙 / 纯 JS 页面）。',
  'chat.err.E_SEARCH_PROVIDER': '搜索服务暂时不可用。',
  'chat.err.E_SEARCH_RATE_LIMIT': '搜索请求过于频繁，请稍后再试。',
  'chat.err.E_ARTIFACT_NOT_FOUND': '产物不存在或已被删除。',
  'chat.err.E_ARTIFACT_EXPORT_FAILED': '导出失败。',
  'chat.err.E_ARTIFACT_INVALID_CONTENT': '产物内容无效。',
  'chat.err.E_ARTIFACT_UNSUPPORTED_FORMAT': '不支持该导出格式。',
  'chat.err.E_ARTIFACT_OUTPUT_TOO_LARGE': '内容过大，无法完成。',
  'chat.err.E_ARTIFACT_TIMEOUT': '导出超时，请重试或改用其他格式。',
  'chat.err.E_ARTIFACT_UNAVAILABLE': '产物功能暂不可用。',
  'chat.err.E_ARTIFACT_SHEET_SELECTION_REQUIRED': '该表格含多张工作表，请先选择要导出的一张。',
  'chat.err.E_ARTIFACT_EXPORT_BUSY': '该窗口已有导出对话框，请先完成或关闭它。',
  'chat.err.E_OFFICE_ENGINE': 'Office 引擎执行失败。',
  'chat.err.E_OFFICE_BINARY_MISSING': 'Office 引擎未安装。',
  'chat.err.E_OFFICE_UNSUPPORTED': '不支持的 Office 文件。',
  'chat.err.E_AGENT_WORKER_NOT_READY': '后台执行器未在硬上限内就绪，本次运行已中止。',
  'chat.err.E_KB_SIDECAR_UNREACHABLE': '知识库服务不可用',
  'chat.err.E_KB_TIMEOUT': '知识库服务响应超时',
  'chat.err.E_KB_BOOTSTRAP_FAILED': '知识库服务启动失败',
  'chat.err.E_KB_PYTHON_NOT_FOUND': '未找到 Python 3.12，无法启动知识库服务',
  'chat.err.E_KB_PARSE_FAILED': '文件解析失败',
  'chat.err.E_KB_UNSUPPORTED_FORMAT': '不支持的文件格式',
  'chat.err.E_KB_TESSERACT_FAILED': 'OCR 组件不可用',
  'chat.err.E_KB_AUDIO_UNAVAILABLE': '音频转写不可用',
  'chat.err.E_KB_EMBED_NOT_READY': '向量模型未就绪',
  'chat.err.E_KB_NOT_FOUND': '知识库不存在',
  'chat.err.E_KB_DUPLICATE_NAME': '知识库名称已存在',
  'chat.err.E_KB_NOT_INGESTED': '知识库尚未入库文档',
  'chat.err.E_PLUGIN_NEEDS_MANIFEST': '插件缺少 plugin.json（api:2）。旧版仅 PLUGIN.md 的包无法加载，请补清单后重新上传。',
  'chat.err.E_PLUGIN_DISABLED': '该能力所属出厂插件已关闭。',
  'chat.err.E_PLUGIN_PANE_TAKEN': '该面板已被其他插件占用。',
  'chat.err.E_PLUGIN_RESERVED_SLUG': '出厂插件 id 不可被市场/导入覆盖。',
  'chat.err.E_PLUGIN_ASSET_NOT_FOUND': '资源不存在',
  'chat.err.E_PLUGIN_ASSET_DENIED': '插件未启用或禁止访问该资源',
  'chat.err.E_PLUGIN_ASSET_BAD_NAME': '缓存文件名非法',
  'chat.err.E_PLUGIN_ASSET_TOO_LARGE': '资源/缓存超出大小限制',
  'chat.err.E_SCHEDULE_DENIED': '计划能力未启用或插件未授权',
  'chat.err.E_STEAM_HELPER_MISSING': 'Steam 辅助进程缺失（helper 二进制或脚本未找到）',
  'chat.err.E_STEAM_HELPER_CRASHED': 'Steam 辅助进程崩溃或超时',
  'chat.err.E_STEAM_HELPER_TIMEOUT': 'Steam 辅助进程响应超时',
  'chat.err.E_STEAM_X64_DOWNLOAD_FAILED': 'x64 Electron 下载失败',
  // 上传「警告」通道（非致命）：main 发 {码 + vars} 信封，渲染层按码取本表。
  // zh 文案与 uploadWarning() 里的 message 逐字节一致，作为兜底必须保持同步。
  'chat.warn.E_UPLOAD_WARN_DUPLICATE': '“{name}” 已添加，已跳过重复文件',
  'chat.warn.E_UPLOAD_WARN_EMPTY': '“{name}” 是空文件（0 字节），无法生成预览卡片',
  'chat.warn.E_UPLOAD_WARN_RENAMED': '“{from}” 的文件名已规范化为“{to}”上传',
  'chat.warn.E_UPLOAD_WARN_SKIPPED_NAMES': '{count} 个文件名不可用，已跳过',
  'chat.warn.E_UPLOAD_WARN_CSV_ROWS': '“{name}” 有 {rows} 行（含表头），超过上限 {limit} 行，已按原文件保留',
  'toolRow.command': '命令',
  'toolRow.preview': '预览',
  'toolRow.promptType': '提示词类型',
  'toolRow.status': '状态',
  'toolRow.completed': '已完成',
  'toolRow.truncated': '预览已截断，仅显示开头部分',
  'toolRow.withheld': '无预览内容',
  'toolRow.duration': '耗时',
  'toolRow.copy': '复制',
  'toolRow.copied': '已复制',
  'toolRow.rawName': '原始工具名',
  'toolRow.action.readFile': '读取文件',
  'toolRow.action.writeFile': '写入文件',
  'toolRow.action.editFile': '编辑文件',
  'toolRow.action.runCommand': '运行命令',
  'toolRow.action.searchCode': '搜索代码',
  'toolRow.action.webSearch': '网页搜索',
  'toolRow.action.fetchWeb': '抓取网页',
  'toolRow.action.delegateBot': '委派 Bot',
  'toolRow.action.memory': '查询记忆',
  'toolRow.action.factStore': '写入事实',
  'toolRow.action.factFeedback': '反馈事实',
  'toolRow.approvalNeeded': '需要你的确认',
  'toolRow.approvalDenied': '自动审批已拒绝',
  'chat.toolFail': '失败',
  'chat.permissionMode': '审批模式',
  'chat.permissionAuto': '自动',
  'chat.permissionSkip': '跳过',
  'chat.permissionAutoDesc': '有风险或无法判断的操作会先询问你',
  'chat.permissionSkipDesc': '有风险或未知的命令将直接执行',
  'chat.permissionSkipDangerNote': '已切换到跳过：有风险或未知的命令将直接执行',
  'chat.openDangerousFile': '该文件可能在你的电脑上运行程序，确定打开？',
  'chat.name.assistant': 'Fatiao',
  'chat.name.user': '你',
  'chat.pending': '正在回复…',
  // #293: turn process rail
  'chat.rail.summary': '已思考并执行 {count} 步 · {duration}',
  'chat.rail.summaryNoDuration': '已思考并执行 {count} 步',
  'chat.rail.summaryWithFailure': '已思考并执行 {count} 步 · {failed} 项失败{duration}',
  'chat.rail.failedBadge': '{count} 项失败',
  'chat.rail.thinkingStep': '思考过程',
  'chat.phase.preparing': '正在连接模型…',
  'chat.phase.synthesizing': '正在基于工具结果整理回答…',
  'chat.project': '项目文件夹',
  'chat.projectNone': '无',
  'chat.projectPick': '选择项目',
  'chat.projectNoneHint': '不绑定项目',
  'chat.projectPickHint': '选择一个项目作为当前会话的根目录',
  'chat.projectLocked': '当前不可更改项目文件夹',
  'storage.saveQuotaExceeded': '本地存储已满，最新会话已保存到磁盘但列表未持久化。重启后可从磁盘恢复。',
  'storage.saveFailed': '会话列表保存失败，详情见控制台。',
  'chat.followUps.label': '追问建议',
  'chat.copy': '复制',
  'chat.edit': '编辑',
  'chat.editAndRerun': '发送',
  'chat.editEmpty': '内容不能为空',
  'chat.reaction.add': '添加表情回应',
  'chat.reaction.remove': '点击撤回表情 {emoji}',
  'chat.reaction.agentReacted': '助手回应了 {emoji}',
  'chat.reaction.userReacted': '你回应了 {emoji}',
  'chat.reaction.pickerLabel': '选择回应表情',
  'chat.copied': '已复制',
  'queue.label': '消息队列',
  'queue.edit': '编辑',
  'queue.save': '保存',
  'queue.cancel': '取消编辑',
  'queue.delete': '移出队列',
  'queue.full': '队列已满（最多 8 条）',
  'queue.emptyReject': '不能保存空消息',
  'queue.sendNow': '立即发送',
  'queue.editHint': '编辑队列中的这条',
  'queue.held': '已暂停，下次发送时执行',
  'common.deleteConfirm': '删除后不可恢复',
  'common.cancel': '取消',
  'common.save': '保存',
  'common.confirm': '确认',
  'common.delete': '删除',
  'common.search': '搜索…',
  'common.noResults': '没有匹配结果',
  'common.remove': '移除',
  'common.close': '关闭',
  'common.edit': '编辑',
  'automation.historyEmpty': '暂无运行历史',
  'automation.deleteFail': '删除失败',
  'skills.title': '技能',
  'skills.empty': '暂无已安装技能',
  'skills.uninstall': '卸载',
  'skills.uninstallConfirm': '确定卸载该技能？',
  'skills.loadError': '加载失败',
  'skills.uninstallSuccess': '已卸载',
  'skills.uninstallError': '卸载失败',
  'skills.toggle': '启用/禁用',
  'skills.toggleError': '切换失败',
  'skills.enabled': '已启用',
  'skills.disabled': '已禁用',
  'skills.create': '制作技能',
  'skills.createTemplate': '帮我创建一个技能：',
  'nav.plugins': '插件',
  'nav.marketplace': '连接器',
  'marketplace.section.manage': '管理',
  'marketplace.section.market': '市场',
  'marketplace.tab.skills': '技能',
  'marketplace.tab.plugins': '插件',
  'bot.tab.plugins': '插件',
  'plugins.title': '插件',
  'plugins.empty': '还没有插件',
  'plugins.emptyHint': '在任务里告诉Fatiao要做什么、放在哪',
  'plugins.authorHint': '在任务里让Fatiao帮你制作插件',
  'plugins.uninstall': '卸载',
  'plugins.uninstallConfirm': '确定卸载此插件？',
  'plugins.uninstallSuccess': '已卸载',
  'plugins.uninstallError': '卸载失败',
  'plugins.toggle': '启用/禁用',
  'plugins.toggleError': '切换失败',
  'plugins.loadError': '加载插件失败',
  'plugins.manifestInvalid': '清单无效',
  'plugins.uiError': '界面错误',
  'plugins.enabled': '已启用',
  'plugins.disabled': '已禁用',
  'plugins.create': '制作插件',
  'plugins.factoryGroup': '出厂',
  'common.ok': '确定',
  'plugins.createTemplate': '帮我做一个插件：',
  'plugins.configTitle': '插件配置',
  'plugins.configEmpty': '这个插件没有需要填写的配置',
  'plugins.configSave': '保存',
  'plugins.configSaved': '已保存',
  'plugins.configSaveError': '保存失败',
  'plugins.configLoadError': '加载配置失败',
  'plugins.configBack': '返回',
  'plugins.configRequired': '这项是必填的',
  'plugins.pin.section': '显示位置',
  'plugins.pin.nav': '左侧栏',
  'plugins.pin.settingsTab': '设置页签',
  'plugins.pin.at': '输入框左侧',
  'plugins.pin.saveError': '保存失败',
  'workshop.tab': '市场',
  'workshop.installedTab': '已安装',
  'workshop.steamOffline': 'Steam 未运行，无法浏览市场',
  'workshop.openSteamStore': '前往 Steam 商店',
  'workshop.steamStoreOpenFailed': '无法打开 Steam 商店页面，请手动访问 store.steampowered.com/app/1416190',
  'workshop.archUnsupported':
    '创意工坊组件不可用。请重启应用；若持续出现请重新安装Fatiao。',
  'workshop.uploadArchUnsupported': '创意工坊组件不可用，无法上传。请重启应用后重试。',
  'workshop.helperMissing': '创意工坊组件缺失，请重新安装Fatiao。',
  'workshop.helperMissingDev': '创意工坊需要安装版应用才能使用。',
  'workshop.helperCrashed': '创意工坊组件启动失败，请重启应用后重试。',
  'workshop.empty': '暂无市场内容',
  'workshop.subscribe': '订阅',
  'workshop.subscribing': '订阅中…',
  'workshop.subscribed': '已订阅',
  'workshop.unsubscribe': '退订',
  'workshop.unsubscribing': '退订中…',
  'workshop.unsubscribed': '已退订',
  'workshop.unsubscribeError': '退订失败',
  'workshop.install': '安装',
  'workshop.installing': '安装中…',
  'workshop.installed': '已安装',
  'workshop.downloading':
    '已在后台下载，完成后会自动导入（如未生效请重新打开工坊面板）',
  'workshop.reinstall': '重新安装',
  'workshop.error': '安装失败',
  'workshop.loadError': '加载市场失败',
  'workshop.upload': '上传到市场',
  'workshop.uploadTitle': '上传到 Steam 工坊',
  'workshop.uploadTag': '市场标签',
  'workshop.tagSkill': '技能',
  'workshop.tagPlugin': '插件',
  'workshop.uploading': '上传中…',
  'workshop.uploadSuccess': '已上传到市场',
  'workshop.uploadUpdated': '已更新',
  'workshop.updateTitle': '更新到市场',
  'workshop.notOwner': '只能更新自己发布的市场内容',
  'workshop.legalAgreement': '请先在 Steam 接受工坊法律协议',
  'workshop.uploadError': '上传失败',
  'workshop.uploadOffline': 'Steam 未运行，无法上传',
  'workshop.pickItem': '选择要上传的项目',
  'workshop.noItems': '没有可上传的项目',
  'workshop.titleField': '标题',
  'workshop.descField': '简介',
  'workshop.changeNote': '更新说明',
  'workshop.changeNoteHint': '可选，默认自动填写',
  'workshop.visibility': '可见性',
  'workshop.visPublic': '公开',
  'workshop.visFriends': '仅好友',
  'workshop.visPrivate': '私密',
  'workshop.extraTags': '标签',
  'workshop.extraTagsHint': '逗号分隔，可选',
  'workshop.preview': '预览图',
  'workshop.previewPick': '选择图片',
  'workshop.previewInvalid': '预览图须为 jpg / png / gif',
  'workshop.agreementBanner': '需先同意 Steam 工坊法律协议才能上传',
  'workshop.agreementAction': '去同意协议',
  'workshop.agreementHint': '已在内置浏览器打开协议页，请点击 Agree 后返回重试',
  'workshop.agreementRestartHint': '如刚接受协议仍提示未同意，请重启 Fatiao 后重试（Steam 客户端缓存了状态）',
  'workshop.botSubscribed': '已订阅并创建本地 Bot',
  'workshop.agreementOpenFailed': '打开协议页失败，请手动访问',
  'settings.sandbox': '沙箱模式',
  'settings.sandboxDesc': '让 Fatiao 运行在隔离的沙箱环境中，避免触碰真实的操作系统、重要文件。',
  'settings.proactive': '主动消息',
  'settings.proactiveDesc':
    'Fatiao 在后台判断有没有真正值得告诉你的进展，每条之间至少隔一小时；没有就完全安静。',
  'ideas.try': '试试',
  'ideas.why': '为什么给你',
  'ideas.refresh': '换一批',
  'ideas.loadFailed': '灵感读取失败，稍后再试。',
  'ideas.dismiss': '忽略',
  'proactive.cardLabel': '主动提醒',
  'proactive.notifTitle': 'Fatiao',
  'settings.sandboxUnavailable': '当前系统不支持',
  'settings.model': '模型',
  'settings.model.title': '模型',
  'settings.model.subtitle': '用你自己的 API 密钥管理自定义模型。',
  'settings.model.addTitle': '添加模型',
  'settings.model.editTitle': '编辑模型',
  'settings.model.enabled': '启用',
  'settings.model.addModel': '添加模型',
  'settings.model.empty': '还没有自定义模型。',
  'settings.model.name': '名称',
  'settings.model.nameRequired': '请填写模型名称',
  'settings.model.baseUrl': '接口地址',
  'settings.model.modelId': '模型 ID',
  'settings.model.apiKey': 'API 密钥',
  'settings.model.apiKeyHint': '密钥只发到本机主进程，保存后不会回显',
  'settings.model.contextWindow': '上下文长度',
  'settings.model.maxTokens': '最大输出 Tokens',
  'settings.model.limitsDefault': '默认（{value}）',
  'settings.model.limitsCustom': '自定义',
  'settings.model.hasKey': '已配置密钥',
  'settings.model.noKey': '未配置密钥',
  'settings.model.edit': '编辑',
  'settings.model.remove': '删除',
  'settings.model.removeConfirm': '确定删除该自定义模型？',
  'settings.model.saveOk': '已保存',
  'settings.model.removeOk': '已删除',
  'settings.model.invalidUrl': '请输入有效的 HTTP(S) 地址',
  'settings.model.duplicateName': '自定义模型名称已存在',
  'settings.model.detecting': '正在探测模型参数…',
  'settings.model.detected': '已探测：{value}',
  'settings.model.detectedApply': '填入已探测值',
  'settings.model.detectFailed': '探测失败：{message}（可手动填写，不影响保存）',
  'settings.model.detectEmpty': '接口未返回上下文/输出长度',
  'settings.model.probeFailedSaved': '已保存。探测失败，额度先用默认值（{ctx} / {max}），可手动改。',
  'settings.model.limitsSummary': '{ctx} ctx · {max} max',
  'settings.tabGeneral': '通用',
  'settings.tabModel': '模型',
  'settings.tabAbout': '关于',
  'settings.about.title': '关于Fatiao',
  'settings.about.copyright': '© {year} haoyiyin · AGPL-3.0',
  'settings.about.version': '版本 {version}',
  'settings.about.ossTitle': '开源软件声明',
  'settings.about.ossIntro': '本产品使用了下列开源软件。相关版权归其各自作者所有。',
  'settings.about.apacheNote': 'Apache-2.0 组件须保留其版权与 NOTICE；完整许可文本见各项目主页。',
  'settings.about.ossMore': '此外还包含其他开源组件及其依赖，均按其各自开源许可使用。',
  'askUser.title': '需要你的选择',
  'askUser.ok': '确定',
  'askUser.cancel': '取消',
  'askUser.typeSomething': '或自行输入…',
  'askUser.confirmHint': '确定 = 是，取消 = 否',
  'askUser.other': '其他 / 自定义',
  'askUser.otherPlaceholder': '输入自定义回答…',
  'askUser.yes': '是',
  'askUser.no': '否',
  'todo.title': '待办',
  'todo.deleteHint': '删除任务',
  'todo.statusPending': '待处理',
  'todo.statusInProgress': '进行中',
  'todo.statusCompleted': '已完成',
  'todo.statusDeleted': '已删除',
  'todo.blockedBy': '被 {ids} 阻塞',
  'todo.toggleHint': '切换状态',
  'subagent.title': '子代理',
  'subagent.status.running': '运行中',
  'subagent.status.queued': '排队中',
  'subagent.status.completed': '已完成',
  'subagent.status.failed': '失败',
  'subagent.status.cancelled': '已取消',
  'subagent.activeTool': '正在使用 {tool}',
  'artifact.format.doc': '文档',
  'artifact.format.sheet': '表格',
  'artifact.format.app': '应用',
  'artifact.draft': '草稿',
  'artifact.err.notFound': '产物不存在',
  'artifact.action.open': '打开',
  'artifact.action.saveAs': '另存为',
  'artifact.sheet.emptyWorkbook': '空工作簿',
  'artifact.sheet.previewLimited': '仅预览前 {rows} 行 / {cols} 列（完整数据在文件里，导出不截断）',
  'artifact.file.noPreview': '此文件不支持预览，请用“打开/另存为”查看。',
  'artifact.format.unsupportedPreview': '此产物格式暂不支持预览',
  'artifact.fidelity.note': '含原件保真预览（引擎渲染，不可编辑、仅用于比对排版）',
  'artifact.fidelity.view': '查看原件保真预览',
  'artifact.fidelity.back': '返回当前内容',
  'artifact.fidelity.originalKept': '已保留原件（用于导出原件 PDF，导出时按原件排版渲染）',
  'artifact.html.loadFailed': '无法加载网页内容',
  'artifact.html.sourceLabel': '网页源码',
  'artifact.html.sourcePlaceholder': '在此输入 HTML…',
  'artifact.html.previewTitle': '预览',
  'global.errorTitle': '出错了',
  'global.errorReload': '重新加载',
  'global.errorResetSettings': '清除设置并重新加载',
  'browser.history': '历史',
  'output.workspace.missingToolchain': '需要 Node.js',
  'output.workspace.missingToolchainBody': '幻灯片工作台需要 Node.js（20.19 以上或 22.12 以上）。直接对 fatiao 说一声，它会自己装好 —— 技能里有完整的安装指引。装好后点「重试」。',
  'output.workspace.docsLink': '查看文档',
  'output.workspace.copyInstallCmd': '复制安装命令',
  'output.workspace.title': '幻灯片工作台',
  'output.workspace.statusProbing': '检测环境…',
  'output.workspace.statusStarting': '正在启动…',
  'output.workspace.statusReady': '就绪',
  'output.workspace.statusCrashed': '启动失败',
  'output.workspace.statusStopped': '已停止',
  'output.workspace.statusUnavailable': '不可用',
  'output.workspace.restart': '重启',
  'output.workspace.retry': '重试',
  'output.workspace.openInBrowser': '在系统浏览器打开',
  'output.workspace.notAProject': '该路径不是发条幻灯片工程',
  'output.workspace.unsupportedArtifact': '旧的幻灯片产物（单文件 HTML/deck）在新编辑器下不再支持，请用工作台重新生成',
  'output.workspace.exportPdf': '导出 PDF',
  'output.workspace.exportPptx': '导出 PPTX',
  'output.workspace.restarts': '已自动重启 {n} 次',
  'output.workspace.details': '失败原因',
  'editor.imageTooLarge': '单张图片不能超过 {max}MB',
  'editor.imageTotalTooLarge': '图片总量已超过 {max}MB',
  "shell.automationDisabled": "自动化插件未启用",
  "shell.pluginPageDisabled": "插件页面未启用",
  "editor.md.cannotLoad": "无法加载文档内容",
  "editor.md.placeholder": "输入文本…",
  "editor.md.formattingToolbar": "格式工具栏",
  "editor.md.undo": "撤销",
  "editor.md.redo": "重做",
  "editor.md.bold": "加粗",
  "editor.md.italic": "斜体",
  "editor.md.strikethrough": "删除线",
  "editor.md.inlineCode": "行内代码",
  "editor.md.bulletList": "无序列表",
  "editor.md.numberedList": "有序列表",
  "editor.md.taskList": "任务列表",
  "editor.md.quote": "引用",
  "editor.md.codeBlock": "代码块",
  "editor.md.table": "表格",
  "editor.md.link": "链接",
  "editor.md.image": "图片",
  "editor.md.horizontalRule": "分割线",
  "editor.md.documentPlaceholder": "在此输入文档内容…",
  "editor.md.insertLink": "插入链接",
  "editor.md.ok": "确定",
  "editor.md.cancel": "取消",
  "editor.md.linkUrl": "链接地址",
  "editor.csv.rowsOverLimit": "{rows} 行（含表头），超过上限 {limit} 行",
  "editor.csv.overLimit": "超过上限 {limit} 行",
  "editor.csv.keptOriginal": "已按原文件保留",
  "editor.csv.cannotLoad": "无法加载表格",
  "editor.csv.insertRow": "插入行",
  "editor.csv.deleteRow": "删除行",
  "editor.csv.insertColumn": "插入列",
  "editor.csv.deleteColumn": "删除列",
  "editor.exportSaveFailed": "保存失败，已取消导出",
  "editor.imageOnlyNoText": "（仅图片，无文字层）",
  "editor.imageOnlyCovered": "（每页含整页图片，可能遮挡文字）",
  "editor.degradation.fonts": "字体未内嵌",
  "editor.degradation.media": "图片缺失",
  "editor.degradation.raster": "光栅回退为矢量",
  "editor.degradation.engine": "渲染降级",
  "editor.degraded": "（部分内容降级：{items}）",
  "editor.listSeparator": "、",
  "editor.exportMarkdown": "导出 Markdown",
  "editor.exportCurrentSheet": "导出当前表（{name}）",
  "editor.exportCsv": "导出 CSV",
  "editor.exportExcel": "导出 Excel",
  "editor.exportDocs": "导出 Docs",
  "editor.fidelityPreview": "含原件保真预览（不可编辑）",
  "editor.originalKept": "已保留原件（用于导出原件 PDF）",
  "chat.topReached": "已到顶部",
  "stream.category.tool": "工具",
  "stream.category.skill": "技能",
  "stream.category.plugin": "插件",
  "stream.category.terminal": "终端",
  "stream.category.prompt": "提示词",
  'nav.library': "资源库",
  'library.search': "搜索",
  'library.back': "返回",
  'library.group.artifacts': "产物",
  'library.group.media': "媒体",
  'library.filter.all': "所有",
  'library.filter.documents': "文档",
  'library.filter.web': "网页",
  'library.filter.images': "图片",
  'library.filter.videos': "视频",
  'library.filter.podcasts': "播客",
  'library.empty': "这里还没有产物",
  'library.select': "选择",
  'library.cancel': "取消",
  'library.delete': "删除",
  'library.download': "下载",
  'library.rename': "重命名",
  'library.renameTitle': "重命名产物",
  'library.modified': "修改于 {date}",
  'library.deleteConfirm': "将删除「{name}」，它在资源库里拥有的文件也会一起删掉。此操作不可撤销。",
  'library.deleteConfirmKept': "将从资源库注销「{name}」，但文件保留在原位置（它不在资源库目录里）。",
  'library.batchDeleteConfirm': "将删除 {n} 个条目，它们在资源库目录里的文件会一起删掉。此操作不可撤销。",
  'library.createTemplate': "帮我创建一个文件：",
  'library.savedCount': "已保存 {n} 个文件",
  'library.fileKept': "资源库外的文件已保留，只注销了条目",
  'library.openFailed': "打开失败",
  'library.view.grid': "网格",
  'library.view.list': "列表",
  'library.actionFailed': "操作失败：{message}",
  'search.open': "搜索",
  'search.placeholder': "搜索会话...",
  'search.clear': "清除搜索",
  'search.close': "关闭搜索",
  'search.loading': "搜索中…",
  'search.empty': "没有匹配结果",
  'search.error': "搜索失败：{message}",
  'search.truncated': "结果过多，仅显示前 100 条",
  'search.more': "继续搜索更早内容…",
  'search.group.sessions': "会话",
  'search.group.messages': "消息",
  'search.group.artifacts': "产物",
  'approval.card.title': '需要你的确认',
  'approval.card.expiresIn': '剩余 {seconds} 秒',
  'approval.card.guardianDenied': '安全守护判定此操作存在风险',
  'approval.card.oneShotNote': '此操作只能允许本次执行',
  'approval.card.denyReasonPlaceholder': '拒绝原因（可选）',
  'approval.card.allowOnce': '仅允许本次',
  'approval.card.allowSession': '本会话内允许',
  'approval.card.allowAlways': '始终允许',
  'approval.card.deny': '拒绝',
  'settings.approval.title': '审批管理',
  'settings.approval.allowTitle': '永久允许列表',
  'settings.approval.denyTitle': '永久拒绝列表',
  'settings.approval.patternEmpty': '暂无规则',
  'settings.approval.patternPlaceholder': '输入匹配模式',
  'settings.approval.add': '添加',
  'settings.approval.remove': '移除',
  'settings.approval.policyTitle': '智能审批策略与确认超时',
  'settings.approval.smartPolicyLabel': '智能守护指令',
  'settings.approval.smartPolicyPlaceholder': '描述哪些操作可以自动放行、哪些需要询问…',
  'settings.approval.timeoutLabel': '确认超时（秒）',
  'settings.approval.save': '保存',
  'settings.approval.saved': '已保存',
  'settings.approval.saveFailed': '保存失败',
  'settings.approval.memoryTitle': '已记住的审批',
  'settings.approval.memoryEmpty': '暂无已记住的审批',
  'settings.approval.scopeSession': '会话',
  'settings.approval.scopeProject': '项目',
  'settings.approval.revoke': '撤销',
  'settings.approval.clearAll': '全部清除',
  'settings.completionChime': '完成提示音',
  'settings.completionChimeDesc': '任务完成时播放提示音。',
  'settings.apiKeys.title': 'API 密钥',
  'settings.apiKeys.subtitle': '使用内置服务商的 API 密钥调用模型。',
  'settings.apiKeys.configured': '已配置',
  'settings.apiKeys.notConfigured': '未配置',
  'settings.apiKeys.needsEndpoint': '需要端点',
  'settings.apiKeys.modelCount': '{count} 个模型',
  'settings.apiKeys.configure': '配置',
  'settings.apiKeys.collapse': '收起',
  'settings.apiKeys.apiKeyLabel': 'API 密钥',
  'settings.apiKeys.apiKeyPlaceholder': '输入 API 密钥',
  'settings.apiKeys.apiKeyReplacePlaceholder': '已保存，留空保持不变',
  'settings.apiKeys.endpointLabel': '端点地址',
  'settings.apiKeys.endpointPlaceholder': 'https://<resource>.openai.azure.com',
  'settings.apiKeys.hostLabel': '服务域名',
  'settings.apiKeys.save': '保存',
  'settings.apiKeys.clear': '清除',
  'settings.apiKeys.clearConfirm': '确定清除已保存的密钥？',
  'settings.apiKeys.saved': '已保存',
  'settings.apiKeys.cleared': '已清除',
  'settings.apiKeys.saveFailed': '保存失败：{message}',
  'settings.apiKeys.clearFailed': '清除失败：{message}',
  'settings.apiKeys.loadFailed': '加载服务商失败：{message}',
  'settings.apiKeys.emptyKeyError': '请输入 API 密钥',
  'settings.apiKeys.securityNote': '密钥仅保存在本机主进程的加密存储中，不会回显到界面。',
  'common.more': "更多",
}

// Complete union of chrome message keys, built from the zh dict (the source of
// truth). Used at runtime to whitelist unprefixed host-locale overrides from
// i18n bricks — unknown keys are dropped, never registered.
export const MESSAGE_KEYS: ReadonlySet<string> = new Set(Object.keys(zh))

const en: Record<MessageKey, string> = {
  'nav.newTask': 'New Task',
  'nav.emptyTasks': 'No chats',
  'nav.session.rename': 'Rename',
  'nav.skills': 'Skills',
  'nav.settings': 'Settings',
  'nav.tavern': 'Tavern',
  'nav.sider.collapse': 'Collapse sidebar',
  'nav.sider.expand': 'Expand sidebar',
  'nav.err.running': 'The session is running. Stop it before deleting.',
  // The main chat is the first sidebar entry and is always spelled `Fatiao`.
  'nav.mainChat': 'Fatiao',
  'nav.activity': 'Activity',
  'nav.ideas': 'Ideas',
  'oauth.section.title': 'Third-party subscriptions',
  'oauth.section.subtitle': 'Live quota for third-party subscriptions',
  'oauth.fatiao.sectionTitle': 'FatiaoAI',
  'oauth.fatiao.sectionSubtitle': 'FatiaoAI account and balance',
  'oauth.fatiao.signInButton': 'Sign in to FatiaoAI',
  'oauth.fatiao.steamDirectButton': 'Continue with Steam',
  'oauth.fatiao.steamDirectHint': 'Use FatiaoAI models directly with your Steam account — no email required.',
  'oauth.fatiao.bindEmailSubmit': 'Bind email & claim $5',
  'oauth.fatiao.redeemGiftCardButton': 'Redeem gift card',
  'oauth.addLogin': 'Sign in',
  'oauth.mode.used': 'Used %',
  'oauth.mode.left': 'Left %',
  'oauth.refresh': 'Refresh quota',
  'oauth.status.connected': 'Connected',
  'oauth.status.not_connected': 'Signed out',
  'oauth.status.expired': 'Expired',
  'oauth.status.actionRequired': 'Action required',
  'oauth.error.antigravityCliMissing': 'Automatic detection/installation of Antigravity CLI (agy >= {version}) failed: not found in PATH or common locations and the automatic download did not succeed. Check your network and try again, or install agy manually and add it to PATH.',
  'oauth.stale': 'Stale',
  'oauth.quota.unavailable': 'Quota API unavailable',
  'oauth.quota.external': 'View usage',
  'oauth.quota.afterFirstRequest': 'Updates after first request',
  'oauth.actions.signin': 'Start sign in',
  'oauth.actions.reauth': 'Re-authorize',
  'oauth.actions.signout': 'Sign out',
  'oauth.actions.refresh': 'Refresh',
  'oauth.actions.cancel': 'Cancel',
  'oauth.actions.collapse': 'Collapse',
  'oauth.actions.submit': 'Submit',
  'oauth.actions.openUrl': 'Open link',
  'oauth.actions.copyCode': 'Copy code',
  'oauth.actions.manageModels': 'Models',
  'oauth.actions.subscribe': 'Subscribe ↗',
  'oauth.actions.subscribeHint': 'Open official subscription page',
  'oauth.models.title': 'Manage Models',
  'oauth.models.refresh': 'Refresh list',
  'oauth.models.refreshing': 'Refreshing…',
  'oauth.models.add': 'Add model',
  'oauth.models.idPlaceholder': 'Model ID (e.g. grok-4.7)',
  'oauth.models.invalidId': 'Invalid model ID: it must not be empty, contain "::" or control characters',
  'oauth.models.namePlaceholder': 'Display name (optional)',
  'oauth.models.searchPlaceholder': 'Search models for this provider…',
  'oauth.models.filterAll': 'All',
  'oauth.models.filterActive': 'Active',
  'oauth.models.filterHidden': 'Hidden',
  'oauth.models.restoreAll': 'Restore all',
  'oauth.models.sourceCustom': 'Custom',
  'oauth.models.sourceDiscovered': 'Discovered',
  'oauth.models.delete': 'Delete',
  'oauth.models.hide': 'Remove',
  'oauth.models.restore': 'Restore',
  'oauth.models.empty': 'No matching models',
  'oauth.models.summary': '{active} active · {hidden} hidden',
  'oauth.models.clickHint': 'Click to manage models',
  'oauth.form.provider': 'Provider',
  'oauth.form.region': 'Region',
  'oauth.form.githubHost': 'GitHub Host',
  'oauth.form.enterpriseDomain': 'Enterprise Domain',
  'oauth.form.enterpriseDomainRequired': 'Please enter your GitHub Enterprise domain',
  'oauth.region.kimiCn': 'Mainland China (CN)',
  'oauth.region.kimiGlobal': 'Global',
  'oauth.region.minimaxCn': 'Mainland China (CN)',
  'oauth.region.minimaxGlobal': 'Global',
  'oauth.region.githubCom': 'GitHub.com',
  'oauth.region.githubGhe': 'GitHub Enterprise',
  'oauth.authKind.pkce': 'Browser OAuth (PKCE)',
  'oauth.authKind.deviceCode': 'Device code',
  'oauth.authKind.cliBridge': 'Local CLI',
  'oauth.authKind.emailPassword': 'Email & password',
  'oauth.fatiao.mode.bind': 'Bind Steam account',
  'oauth.fatiao.mode.login': 'Email sign-in',
  'oauth.fatiao.email': 'Email',
  'oauth.fatiao.confirmEmail': 'Confirm email',
  'oauth.fatiao.password': 'Password',
  'oauth.fatiao.confirmPassword': 'Confirm password',
  'oauth.fatiao.emailCode': 'Email verification code',
  'oauth.fatiao.sendCode': 'Send code',
  'oauth.fatiao.resendCodeIn': 'Resend in {seconds}s',
  'oauth.fatiao.codeSent': 'Verification code sent to your email (valid for 10 minutes).',
  'oauth.fatiao.codeSentExisting': 'This email is already registered on Fatiao AI. Verification code sent — enter it to link without a password.',
  'oauth.fatiao.bindNewEmailHint': 'This email is not registered yet. Enter the verification code and set a password.',
  'oauth.fatiao.linkExistingCodeHint': 'This email is already registered on Fatiao AI. Enter the verification code to link this Steam account without a password (empty Steam-only accounts merge automatically).',
  'oauth.fatiao.bindEmailButton': 'Bind email',
  'oauth.fatiao.linkSteamButton': 'Link Steam',
  'oauth.fatiao.linkSteamBusy': 'Linking Steam…',
  'oauth.fatiao.linkSteamSuccess': 'Current Steam account linked',
  'oauth.fatiao.linkExistingSubmit': 'Verify & link',
  'oauth.fatiao.bindHint': 'Enter your email and request a verification code: new emails set a password, existing Fatiao AI emails link directly with the code, and permanent Fatiao Agent Steam owners can also claim the $5 bonus.',
  'oauth.fatiao.loginHint': 'Sign in with your FatiaoAI email and password.',
  'oauth.fatiao.bindSubmit': 'Bind and sign in',
  'oauth.fatiao.loginSubmit': 'Sign in',
  'oauth.fatiao.balance': 'Balance',
  'oauth.fatiao.balanceLoading': 'Reading balance…',
  'oauth.fatiao.balance.held': 'Reserved {amount}',
  'oauth.fatiao.balance.menuAria': 'FatiaoAI balance and billing menu',
  'oauth.fatiao.menu.pricing': 'Pricing',
  'oauth.fatiao.menu.usageDetails': 'Usage Details',
  'oauth.fatiao.bonus.claimable': 'Balance ready to claim',
  'oauth.fatiao.bonus.stage1_granted': '+{pending} pending · {days}d left or first top-up',
  'oauth.fatiao.bonus.unlocked': 'Balance fully unlocked',
  'oauth.fatiao.bonus.frozen': '{amount} frozen (Steam refund)',
  'oauth.fatiao.bonus.ineligible': 'No claimable balance on this account',
  'oauth.fatiao.error.emailInvalid': 'Enter a valid email address',
  'oauth.fatiao.error.emailMismatch': 'The two email addresses do not match',
  'oauth.fatiao.error.passwordTooShort': 'Password must be at least 8 characters',
  'oauth.fatiao.error.passwordMismatch': 'The two passwords do not match',
  'oauth.fatiao.error.codeRequired': 'Please enter the verification code sent to your email.',
  'oauth.fatiao.error.passwordRequired': 'Enter your password',
  'oauth.fatiao.error.sendCodeFirst': 'Please send a verification code first',
  'oauth.fatiao.error.E_EMAIL_TAKEN': 'That email is already registered',
  'oauth.fatiao.error.E_EMAIL_ALREADY_BOUND': 'That email is already bound to another Steam account',
  'oauth.fatiao.error.E_STEAM_OWNERSHIP_REQUIRED': 'Steam ownership is required to bind',
  'oauth.fatiao.error.E_STEAM_TICKET_UNAVAILABLE': 'Could not read your Steam ticket. Try again later.',
  'oauth.fatiao.error.E_INVALID_CREDENTIALS': 'Wrong email or password',
  'oauth.fatiao.error.E_REGISTRATION_CLOSED': 'Registration is closed right now',
  'oauth.fatiao.error.E_TOO_MANY_ATTEMPTS': 'Too many attempts. Try again later.',
  'oauth.fatiao.error.E_INVALID_CODE': 'That verification code is invalid. Check it and try again.',
  'oauth.fatiao.error.E_CODE_EXPIRED': 'That verification code has expired. Please request a new one.',
  'oauth.fatiao.error.E_MAIL_DELIVERY_FAILED': 'Failed to send the verification email. Please try again shortly.',
  'oauth.fatiao.error.E_MAIL_NOT_CONFIGURED': 'Email delivery is not configured on the server right now.',
  'oauth.fatiao.error.E_STEAM_ALREADY_LINKED': 'This account is already linked to another Steam account',
  'oauth.fatiao.error.E_IDENTITY_TAKEN': 'This Steam account is already linked to another Fatiao AI account with existing data',
  'oauth.fatiao.error.E_NO_STEAM': 'No linked Steam account found',
  'oauth.fatiao.error.E_STATE_INVALID': 'Sign-in session expired, please try again',
  'oauth.fatiao.topup.button': 'Top Up',
  'oauth.fatiao.topup.title': 'Top up FatiaoAI balance',
  'oauth.fatiao.topup.balance': 'Current calling balance',
  'oauth.fatiao.topup.stage1Hint': 'Complete your first top-up to unlock the remaining {amount} balance immediately!',
  'oauth.fatiao.topup.sandbox': 'Sandbox',
  'oauth.fatiao.topup.disabled': 'Steam in-app top-up is not enabled on the server yet.',
  'oauth.fatiao.topup.feeNote': 'Includes Steam platform fee',
  'oauth.fatiao.topup.payAmount': 'Pay {amount}',
  'oauth.fatiao.topup.creditAmount': 'Credit {amount}',
  'oauth.fatiao.topup.promoPayAmount': 'Pay {amount}',
  'oauth.fatiao.topup.promoBreakdown': 'Base {credit} + Bonus {bonus}',
  'oauth.fatiao.topup.promoTotalCredit': 'Total credit {total}',
  'oauth.fatiao.topup.loading': 'Loading top-up packs…',
  'oauth.fatiao.topup.loadError': 'Could not load top-up packs. Try again later.',
  'oauth.fatiao.topup.initiating': 'Creating Steam order...',
  'oauth.fatiao.topup.awaitingOverlay': 'Complete the purchase in the Steam Overlay...',
  'oauth.fatiao.topup.finalizing': 'Confirming payment with Steam...',
  'oauth.fatiao.topup.succeeded': '+{amount} credited!',
  'oauth.fatiao.topup.cancelled': 'Purchase cancelled',
  'oauth.fatiao.topup.cancel': 'Cancel',
  'oauth.fatiao.topup.finalize': 'Already paid? Verify and credit',
  'oauth.fatiao.topup.close': 'Close',
  'oauth.fatiao.topup.error.generic': 'Top-up failed. Try again later.',
  'oauth.fatiao.topup.error.E_STEAM_MICROTXN_DISABLED': 'Steam in-app top-up is not available yet.',
  'oauth.fatiao.topup.error.E_NO_STEAM': 'Steam was not detected. Start the Steam client first.',
  'oauth.fatiao.topup.error.E_STEAM_UNAVAILABLE': 'Steam is temporarily unavailable. Try again later.',
  'oauth.fatiao.topup.error.E_DAILY_CAP_EXCEEDED': 'You have reached the daily top-up limit.',
  'oauth.fatiao.topup.error.E_MONTHLY_CAP_EXCEEDED': 'You have reached the monthly top-up limit.',
  'oauth.fatiao.topup.error.E_ACCOUNT_SUSPENDED': 'This account is suspended and cannot top up right now.',
  'oauth.fatiao.topup.error.E_OAUTH_EXPIRED': 'Your session expired. Sign in to FatiaoAI again.',
  'oauth.fatiao.topup.error.E_TOPUP_TIMEOUT': 'The top-up timed out. Please try again.',
  'oauth.fatiao.topup.error.E_TOPUP_IN_PROGRESS': 'Another top-up is already in progress.',
  'oauth.fatiao.topup.error.E_ORDER_NOT_FINALIZABLE': 'This order cannot be credited right now.',
  'oauth.fatiao.topup.giftCard.title': 'Redeem Gift Card',
  'oauth.fatiao.topup.giftCard.description': 'Redeem a FatiaoAI gift card code. The value is credited 1:1 to your FatiaoAI calling balance and can only be used for usage.',
  'oauth.fatiao.topup.giftCard.codeLabel': 'Gift card code',
  'oauth.fatiao.topup.giftCard.submit': 'Redeem',
  'oauth.fatiao.topup.giftCard.redeeming': 'Redeeming…',
  'oauth.fatiao.topup.giftCard.succeeded': 'Credited {amount}. Current balance: {balance}.',
  'oauth.fatiao.topup.giftCard.error.generic': 'Could not redeem this gift card. Please try again.',
  'oauth.fatiao.topup.giftCard.error.E_INVALID_GIFT_CARD_CODE': 'Enter a valid gift card code.',
  'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_NOT_FOUND': 'Gift card not found.',
  'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_VOIDED': 'This gift card has been voided.',
  'oauth.fatiao.topup.giftCard.error.E_GIFT_CARD_ALREADY_REDEEMED': 'This gift card has already been redeemed.',
  'oauth.fatiao.topup.giftCard.error.E_ACCOUNT_SUSPENDED': 'This account is suspended and cannot redeem gift cards right now.',
  'oauth.fatiao.topup.giftCard.error.E_RATE_LIMITED': 'Too many attempts. Please try again later.',
  'oauth.fatiao.links.pricing': 'Model Pricing',
  'oauth.fatiao.links.docs': 'Docs',
  'oauth.fatiao.links.viewPricing': 'View Model Pricing',
  'oauth.fatiao.links.billingGuide': 'Billing & Top-Up Guide',
  'oauth.fatiao.links.livePricing': 'Live Pricing',
  'oauth.sharing.masterLabel': 'Model Sharing',
  'oauth.sharing.helpAriaLabel': 'What is Model Sharing?',
  'oauth.sharing.helpTitle': 'What is Model Sharing?',
  'oauth.sharing.helpDesc': 'Share idle quota from your signed-in AI subscriptions with other community users and earn automatically based on actual usage (withdraw to BSC USDT or transfer to FatiaoAI balance).',
  'oauth.sharing.helpBulletKeys': 'Credentials stay on your device and are never uploaded',
  'oauth.sharing.helpBulletControl': 'Toggle per provider, set concurrency/RPM limits, or pause anytime',
  'oauth.sharing.helpBulletEarnings': 'Every shared call and earning record is transparent and auditable',
  'oauth.sharing.helpLearnMore': 'Read full sharing guide ↗',
  'oauth.sharing.openEarnings': 'Withdraw',
  'oauth.sharing.viewDetails': 'Sharing Details',
  'oauth.sharing.statusOn': 'On',
  'oauth.sharing.statusPaused': 'Paused',
  'oauth.sharing.statusCoolingDown': 'Quota cooling down',
  'oauth.sharing.statusDowngraded': 'Downgraded',
  'oauth.sharing.earningsSummary': 'Sharing earnings {amount}',
  'oauth.sharing.providerToggleAria': 'Toggle model sharing for {name}',
  'oauth.sharing.errorGeneric': 'Could not update sharing status. Please try again.',
  'oauth.sharing.autoPause.quotaExhaustedResume': 'Quota is cooling down. Requests are skipped in the background and will resume automatically at {time}.',
  'oauth.sharing.autoPause.quotaExhausted': 'Quota is cooling down. Requests are skipped in the background and will resume automatically after reset.',
  'oauth.sharing.autoPause.insufficientBalance': 'Account balance is insufficient. Sharing was paused automatically.',
  'oauth.sharing.autoPause.planExpired': 'Your subscription has expired. Sharing was paused automatically.',
  'oauth.sharing.autoPause.accountBanned': 'This account is banned. Sharing was paused automatically.',
  'oauth.sharing.autoPause.quotaUnavailable': 'Account quota is temporarily unavailable. Sharing was paused automatically.',
  'oauth.sharing.autoPause.rateLimited': 'Temporarily rate-limited. Requests are skipped in the background and will resume automatically shortly.',
  'oauth.sharing.autoPause.upstreamRejected': 'The upstream service rejected sharing requests. Sharing was paused automatically.',
  'oauth.sharing.error.quotaExhaustedResume': 'Cannot enable sharing: sharing quota is exhausted and resets at {time}.',
  'oauth.sharing.error.quotaExhausted': 'Cannot enable sharing: sharing quota is exhausted.',
  'oauth.sharing.error.insufficientBalance': 'Cannot enable sharing: account balance is insufficient.',
  'oauth.sharing.error.planExpired': 'Cannot enable sharing: your subscription has expired.',
  'oauth.sharing.error.accountBanned': 'Cannot enable sharing: this account is banned.',
  'oauth.sharing.error.quotaUnavailable': 'Cannot enable sharing: account quota is temporarily unavailable.',
  'oauth.sharing.error.noEligibleQuota': 'Cannot enable sharing: no eligible quota is available.',
  'oauth.sharing.modalTitle': 'Model Sharing Earnings',
  'oauth.sharing.available': 'Available earnings',
  'oauth.sharing.pending': 'Total settled',
  'oauth.sharing.committed': 'In progress',
  'oauth.sharing.netEarnings': 'Net earnings',
  'oauth.sharing.shareSplit': 'Share split {pct}',
  'oauth.sharing.tabWithdraw': 'Withdraw',
  'oauth.sharing.tabTransfer': 'Transfer to Balance',
  'oauth.sharing.minPayout': 'Minimum payout {amount}',
  'oauth.sharing.bscEnabledHint': 'Payouts are sent over the BSC chain to a 0x wallet address (42 characters).',
  'oauth.sharing.bscDisabledHint': 'BSC payouts are not available right now. Use Transfer to Balance instead.',
  'oauth.sharing.addressLabel': 'BSC wallet address',
  'oauth.sharing.addressPlaceholder': '0x…',
  'oauth.sharing.addressInvalid': 'Enter a valid BSC address (0x followed by 40 hex characters).',
  'oauth.sharing.bindAddressHint': 'Bind a BSC (BEP-20) payout address before your first withdrawal. Future withdrawals will use it automatically.',
  'oauth.sharing.bindAddressSubmit': 'Verify & bind address',
  'oauth.sharing.boundAddressLabel': 'Bound payout address (BSC / BEP-20)',
  'oauth.sharing.editAddress': 'Change',
  'oauth.sharing.editAddressHint': 'The updated address will be used for all future withdrawals.',
  'oauth.sharing.saveAddress': 'Verify & save address',
  'oauth.sharing.cancelAddressEdit': 'Cancel',
  'oauth.sharing.addressBindSuccess': 'Payout address bound.',
  'oauth.sharing.addressUpdateSuccess': 'Payout address updated.',
  'oauth.sharing.boundEmailNote': 'Verification code will be sent to your bound email: {email}',
  'oauth.sharing.emailBindHint': 'No email is bound to this account yet. Verify an email code to bind both your email account and payout address at once.',
  'oauth.sharing.emailLabel': 'Email',
  'oauth.sharing.emailPlaceholder': 'you@example.com',
  'oauth.sharing.emailInvalid': 'Enter a valid email address.',
  'oauth.sharing.codeLabel': 'Verification code',
  'oauth.sharing.codePlaceholder': '6-digit code',
  'oauth.sharing.sendCode': 'Send code',
  'oauth.sharing.sendingCode': 'Sending…',
  'oauth.sharing.resendCodeIn': 'Resend in {seconds}s',
  'oauth.sharing.codeSentNotice': 'Verification code sent to {email}',
  'oauth.sharing.addressAndEmailBindSubmit': 'Verify & bind email + address',
  'oauth.sharing.addressAndEmailBindSuccess': 'Email and BSC payout address bound. Future withdrawals will use this address automatically.',
  'oauth.sharing.amountLabel': 'Amount (USD)',
  'oauth.sharing.amountPlaceholder': '0.00',
  'oauth.sharing.maxAmount': 'Max',
  'oauth.sharing.withdrawSubmit': 'Request Payout',
  'oauth.sharing.withdrawSuccess': 'Payout request submitted.',
  'oauth.sharing.payoutHistory': 'Payout History',
  'oauth.sharing.payoutHistoryEmpty': 'No payouts yet.',
  'oauth.sharing.payoutStatusWithdrawing': 'Withdrawing',
  'oauth.sharing.payoutStatusCompleted': 'Completed',
  'oauth.sharing.payoutStatusFailed': 'Failed',
  'oauth.sharing.payoutCopy': 'Copy',
  'oauth.sharing.payoutCopied': 'Copied',
  'oauth.sharing.payoutViewExplorer': 'View on BscScan',
  'oauth.sharing.payoutFailureNotice': 'Withdrawal failed — funds have been returned to withdrawable earnings.',
  'oauth.sharing.payoutFailureTxReverted': 'On-chain transaction did not confirm — funds have been returned to withdrawable earnings.',
  'oauth.sharing.payoutFailureBroadcast': 'Network broadcast failed — funds have been returned to withdrawable earnings.',
  'oauth.sharing.payoutFailureInvalidAddress': 'Invalid destination address — funds have been returned to withdrawable earnings.',
  'oauth.sharing.payoutFailureTimeout': 'Withdrawal timed out — funds have been returned to withdrawable earnings.',
  'oauth.sharing.transferWarning': 'Transfer to balance is irreversible: the amount is immediately credited to your FatiaoAI balance and cannot be returned to sharing earnings.',
  'oauth.sharing.transferConfirm': 'I confirm this transfer is irreversible',
  'oauth.sharing.transferSubmit': 'Transfer to Balance',
  'oauth.sharing.transferSuccess': 'Successfully transferred to your balance.',
  'oauth.sharing.transferHistory': 'Transfer History',
  'oauth.sharing.transferHistoryEmpty': 'No transfers yet.',
  'oauth.sharing.amountInvalid': 'Enter an amount greater than 0.',
  'oauth.sharing.amountExceeds': 'Amount cannot exceed available earnings {amount}.',
  'oauth.sharing.amountBelowMin': 'Amount is below the minimum payout {amount}.',
  'oauth.sharing.insufficient': 'Insufficient available earnings.',
  'oauth.sharing.actionFailed': 'Action failed. Please try again.',
  'oauth.sharing.close': 'Close',
  'oauth.sharing.processing': 'Processing…',
  'oauth.sharing.limitsSummary': '{concurrency} conc · {rpm}/min',
  'oauth.sharing.limitsTriggerAria': 'Set sharing concurrency and rate limits for {name}',
  'oauth.sharing.limitsTitle': 'Concurrency & Rate Limits',
  'oauth.sharing.limitsConcurrencyLabel': 'Max Concurrency',
  'oauth.sharing.limitsRpmLabel': 'Max Requests / Min (RPM)',
  'oauth.sharing.limitsRiskNote': 'Concurrency and requests/min scale proportionally with both reward and risk: higher values increase potential sharing earnings, but also raise the risk of upstream rate limits or account downgrade. Defaults: {concurrency} concurrency, {rpm} RPM.',
  'oauth.sharing.limitsSave': 'Save',
  'oauth.sharing.limitsSaving': 'Saving…',
  'oauth.sharing.limitsErrorRange': 'Concurrency must be an integer from 1 to {maxConcurrency}; requests/min must be an integer from 1 to {maxRpm}.',
  'oauth.sharing.limitsRangeHint': 'Allowed range: {minConcurrency}–{maxConcurrency} concurrency, {minRpm}–{maxRpm} RPM.',
  'oauth.sharing.limitsSaveFailed': 'Could not save limits. Please try again.',
  'oauth.sharing.modelsSummary': 'Shared {enabled}/{total}',
  'oauth.sharing.modelsSummaryEmpty': 'Shared models',
  'oauth.sharing.modelsTriggerAria': 'Select shared models for {name}',
  'oauth.sharing.modelsTitle': 'Shared Models',
  'oauth.sharing.modelsNote': 'Only affects which models are shared; local chat is unaffected. Newly added sharable models are shared by default.',
  'oauth.sharing.modelsSelectAll': 'Share all',
  'oauth.sharing.modelsEmpty': 'No matched sharable models yet.',
  'oauth.sharing.modelsCoolingDown': 'Cooling down',
  'oauth.sharing.modelsSaveFailed': 'Could not update shared models. Please try again.',
  'oauth.sharing.tabGiftCards': 'Gift Cards',
  'oauth.sharing.giftCardsHint': 'Creating a gift card deducts from your available sharing earnings immediately. Unredeemed cards can be deleted anytime for a full refund; redeemed cards credit the recipient\'s usage balance 1:1 (non-withdrawable).',
  'oauth.sharing.giftCardsActiveCount': '{count} / {max} active',
  'oauth.sharing.giftCardAmountLabel': 'Gift card amount (USD)',
  'oauth.sharing.giftCardMinAmount': 'Minimum gift card amount {amount}',
  'oauth.sharing.giftCardNoteLabel': 'Note (optional)',
  'oauth.sharing.giftCardNotePlaceholder': 'Add a note',
  'oauth.sharing.giftCardSubmit': 'Create Gift Card',
  'oauth.sharing.giftCardCreating': 'Creating…',
  'oauth.sharing.giftCardAmountTooSmall': 'Amount must be at least {amount}.',
  'oauth.sharing.giftCardAmountExceeds': 'Amount cannot exceed available earnings {amount}.',
  'oauth.sharing.giftCardCreatedTitle': 'Gift card created',
  'oauth.sharing.giftCardCreatedHint': 'Send this code to the recipient. The full code is shown only while the card is active.',
  'oauth.sharing.giftCardCopy': 'Copy',
  'oauth.sharing.giftCardCopied': 'Copied',
  'oauth.sharing.giftCardListTitle': 'Gift Cards',
  'oauth.sharing.giftCardListEmpty': 'No gift cards yet.',
  'oauth.sharing.giftCardStatusActive': 'Active',
  'oauth.sharing.giftCardStatusRedeemed': 'Redeemed',
  'oauth.sharing.giftCardStatusVoided': 'Voided',
  'oauth.sharing.giftCardDelete': 'Delete',
  'oauth.sharing.giftCardDeleting': 'Deleting…',
  'oauth.sharing.giftCardDeleteConfirmPrompt': 'Delete this gift card and refund {amount} to available earnings?',
  'oauth.sharing.giftCardDeleteConfirm': 'Confirm Delete & Refund',
  'oauth.sharing.giftCardDeleteCancel': 'Cancel',
  'oauth.sharing.giftCardDeleteSuccess': 'Gift card deleted and refunded to sharing earnings.',
  'oauth.sharing.giftCardDeleteFailed': 'Could not delete the gift card. Please try again.',
  'oauth.sharing.giftCardCreateSuccess': 'Gift card created.',
  'oauth.sharing.giftCardLimitReached': 'You have reached the maximum of {max} active gift cards.',
  'oauth.sharing.giftCardFacePickerLabel': 'Card face',
  'oauth.sharing.giftCardDraftPreviewLabel': 'Preview',
  'oauth.sharing.giftCardFaceCrimson': 'Crimson',
  'oauth.sharing.giftCardFaceObsidian': 'Obsidian',
  'oauth.sharing.giftCardFaceStarlight': 'Starlight',
  'oauth.sharing.giftCardFaceEmerald': 'Emerald',
  'oauth.sharing.giftCardFaceChampagne': 'Champagne',
  'oauth.sharing.giftCardFaceLantern': 'Lantern',
  'oauth.sharing.giftCardCanvasBadge': 'Gift Card',
  'oauth.sharing.giftCardCanvasAmount': 'Amount',
  'oauth.sharing.giftCardCanvasCode': 'Gift card code',
  'oauth.sharing.giftCardCanvasRedeemUrl': 'Redeem URL',
  'oauth.sharing.giftCardCanvasScanCaption': 'Scan to auto-fill & redeem',
  'oauth.sharing.giftCardDownloadPng': 'Download PNG',
  'oauth.sharing.giftCardShareImage': 'Share / Copy Image',
  'oauth.sharing.giftCardCopyRedeemLink': 'Copy Redeem Link',
  'oauth.sharing.giftCardCopyShareText': 'Copy Share Text',
  'oauth.sharing.giftCardLargePreview': 'Large Preview',
  'oauth.sharing.giftCardCardImage': 'Card Image',
  'oauth.sharing.giftCardHideAmount': 'Hide amount',
  'oauth.sharing.giftCardMaskCode': 'Mask code',
  'oauth.sharing.giftCardPreviewTitle': 'Gift Card Preview',
  'oauth.sharing.giftCardImageSaved': 'Image saved.',
  'oauth.sharing.giftCardImageSaveCanceled': 'Save canceled.',
  'oauth.sharing.giftCardImageCopied': 'Image copied.',
  'oauth.sharing.giftCardRedeemLinkCopied': 'Redeem link copied.',
  'oauth.sharing.giftCardShareTextCopied': 'Share text copied.',
  'oauth.sharing.giftCardImageFailed': 'Could not complete the image action. Please try again.',
  'oauth.sharing.giftCardShareText': 'FatiaoAI Gift Card {amount}\nCode: {code}\nRedeem: {url}',
  'oauth.sharing.giftCardShareTextNoAmount': 'FatiaoAI Gift Card\nCode: {code}\nRedeem: {url}',
  'oauth.chatgpt.downgradeNotice': 'ChatGPT downgrade detected ({requested} -> {actual}). Sharing requests are skipped in the background and local use is paused until recovered.',
  'oauth.chatgpt.downgradeNoticeActual': 'ChatGPT downgrade detected (actual model: {actual}). Sharing requests are skipped in the background and local use is paused until recovered.',
  'oauth.chatgpt.downgradeNoticeProbe': 'ChatGPT downgrade detected (active probe failed on {requested}). Sharing requests are skipped in the background and local use is paused until recovered.',
  'oauth.chatgpt.recheck': 'Re-check',
  'oauth.chatgpt.rechecking': 'Checking…',
  'oauth.chatgpt.recheckCooldown': 'Re-check ({time})',
  'oauth.chatgpt.recheckError': 'Re-check failed. Please try again.',
  'oauth.empty': 'No connected third-party subscriptions yet. Click "Sign in" above to add one.',
  'oauth.pending.deviceCodeHint': 'Enter this code on the verification page to finish signing in',
  'oauth.pending.authUrlHint': 'Complete authorization in your browser',
  'oauth.pending.promptPlaceholder': 'Enter response',
  'oauth.pending.inFlight': 'Authorizing…',
  'oauth.source.active': 'Live',
  'oauth.source.passive': 'Passive',
  'oauth.legend.normal': 'Normal',
  'oauth.legend.warn': 'Warning',
  'oauth.legend.exhausted': 'Exhausted',
  'oauth.legend.unlimited': 'Unlimited',
  'oauth.quota.resetDone': 'Reset',
  'oauth.quota.resetInHm': 'in {h}h {m}m',
  'oauth.quota.resetInDm': 'in {d}d {h}h',
  'oauth.quota.resetOnDate': 'resets {date}',
  'oauth.quota.ariaLabel': '{name} quota: {value}',
  'oauth.quota.tooltipUsed': 'Used {pct}',
  'oauth.quota.tooltipLeft': 'Left {pct}',
  'oauth.quota.tooltipUnlimited': 'Unlimited',
  'oauth.quota.tooltipUnavailable': 'Quota unavailable',
  'oauth.quota.tooltipPool': 'Pool: {pool}',
  'oauth.quota.tooltipModels': 'Models: {models}',
  'steamBonus.banner.title': 'Claim $5 free balance',
  'steamBonus.banner.subtitle': 'We found your Steam ownership. Bind a FatiaoAI account to claim it.',
  'steamBonus.banner.claim': 'Claim now',
  'steamBonus.banner.dismiss': 'Not now',
  'nav.sessions': 'History sessions',
  'nav.projectDefault': 'Default',
  'nav.projectEdit': 'Edit folder name',
  'nav.projectRemove': 'Remove project',
  'nav.projectRenameTitle': 'Edit project folder name',
  'nav.projectRenamePlaceholder': 'Folder name',
  'nav.projectRemoveConfirm': 'Remove this project grouping? The local folder and session history will be kept.',
  'nav.projectRunning': 'A session in this project is running or queued. Stop it before changing the project.',
  'nav.projectOperationFailed': 'Project operation failed',
  'rail.bots': 'Bots',
  'rail.newBot': 'New bot',
  'rail.workbench': 'Workbench',
  'nav.botNoChannel': 'No channel',
  'bot.config': 'Bot settings',
  'bot.notFound': 'Bot not found',
  'bot.tab.general': 'General',
  'bot.tab.memory': 'Memory',
  'bot.tab.skills': 'Skills',
  'bot.tab.cron': 'Schedule',
  'bot.tab.channels': 'Channels',
  'bot.general.name': 'Name',
  'bot.general.avatar': 'Avatar',
  'bot.general.soul': 'Persona',
  'bot.general.model': 'Default model',
  'bot.general.save': 'Save',
  'bot.general.saved': 'Saved',
  'bot.general.saveFailed': 'Could not save',
  'bot.create.title': 'New bot',
  'bot.create.name': 'Name',
  'bot.create.avatar': 'Avatar',
  'bot.create.soul': 'Persona',
  'bot.create.model': 'Default model',
  'bot.create.submit': 'Create',
  'bot.create.failed': 'Could not create',
  'bot.avatar.clickToGenerate': 'Click to generate bot avatar',
  'bot.avatar.generateTemplate': 'Give "{name}" a new avatar. Style: ',
  'bot.avatar.choose': 'Choose avatar',
  'bot.avatar.collapse': 'Hide avatars',
  'bot.avatar.generate': 'Generate avatar',
  'bot.delete.zone': 'Danger zone',
  'bot.delete.warn': 'This cannot be undone: the bot’s chats, memory, skills, scheduled jobs and channel bindings go with it.',
  'bot.delete.confirm': 'Delete bot',
  'bot.delete.action': 'Delete',
  'bot.delete.lastLocked': 'Cannot delete the only remaining bot',
  'bot.delete.failed': 'Could not delete',
  'nav.market': 'Market',
  'marketplace.tab.bots': 'Bots',
  'bot.menu.publish': 'Publish to Market',
  'workshop.botPublishNotice': "Packages this bot's basic config, enabled skills, and enabled third-party plugins. Chats, memory, channel credentials, scheduled jobs, and secrets are automatically excluded or redacted.",
  'workshop.botUnsubscribed': 'Unsubscribed; local bot and its data were kept',
  'workshop.uploadBot': 'Publish Bot',
  'bot.delete.impact.sessions': 'All chats',
  'bot.delete.impact.memory': 'All memory',
  'bot.delete.impact.skills': 'Bot skills',
  'bot.delete.impact.cron': 'Scheduled jobs',
  'bot.delete.impact.channels': 'Channel bindings',
  'bot.menu': 'Bot actions',
  'bot.memory.add': 'Add',
  'bot.memory.addPlaceholder': 'Something about this bot',
  'bot.memory.addFailed': 'Could not add',
  'bot.memory.remove': 'Delete',
  'bot.memory.removeFailed': 'Could not delete',
  'bot.memory.empty': 'No memory yet',
  'bot.memory.scheduleAt': 'Auto-organize daily at {time}',
  'bot.memory.lastRun': 'Last organized',
  'bot.memory.neverRun': 'Not organized yet',
  'bot.memory.organize': 'Organize now',
  'bot.memory.organizeDone': 'Organized: {extracted} extracted · {merged} merged · {suggestions} pending',
  'bot.memory.organizeFailed': 'Could not organize',
  'bot.memory.loadFailed': 'Could not load memory',
  'bot.memory.pendingTitle': 'Pending suggestions',
  'bot.memory.accept': 'Accept',
  'bot.memory.dismiss': 'Dismiss',
  'bot.memory.resolvedAccepted': 'Suggestion accepted',
  'bot.memory.resolvedDismissed': 'Suggestion dismissed',
  'bot.memory.resolveFailed': 'Could not resolve suggestion',
  'bot.memory.tab.core': 'Core memory',
  'bot.memory.tab.facts': 'Fact store',
  'bot.memory.tab.log': 'Consolidation log',
  'bot.memory.target.user': 'User profile',
  'bot.memory.target.memory': 'Long-term memory',
  'bot.memory.target.failure': 'Failure lessons',
  'bot.memory.budget': '{used} / {limit} chars',
  'bot.memory.addTarget': 'Add target',
  'bot.memory.filterTarget': 'Filter target',
  'bot.memory.filter.all': 'All',
  'bot.memory.edit': 'Edit',
  'bot.memory.deleteConfirm': 'Delete this memory entry?',
  'bot.memory.save': 'Save',
  'bot.memory.saveFailed': 'Could not save',
  'bot.memory.updated': 'Updated',
  'bot.memory.facts.searchPlaceholder': 'Search facts…',
  'bot.memory.facts.status.active': 'Active',
  'bot.memory.facts.status.ended': 'Ended',
  'bot.memory.facts.status.all': 'All statuses',
  'bot.memory.facts.status.merged': 'Merged',
  'bot.memory.facts.category.all': 'All categories',
  'bot.memory.facts.category.user_pref': 'User preference',
  'bot.memory.facts.category.project': 'Project',
  'bot.memory.facts.category.tool': 'Tool',
  'bot.memory.facts.category.general': 'General',
  'bot.memory.facts.origin.said': 'Said in chat',
  'bot.memory.facts.origin.confirmed': 'Confirmed',
  'bot.memory.facts.origin.inferred': 'Inferred',
  'bot.memory.facts.origin.unknown': 'Unknown origin',
  'bot.memory.facts.trust': 'Trust {value}%',
  'bot.memory.facts.version': 'v{version}',
  'bot.memory.facts.addPlaceholder': 'Add a fact…',
  'bot.memory.facts.add': 'Add fact',
  'bot.memory.facts.addFailed': 'Could not add fact',
  'bot.memory.facts.added': 'Fact added',
  'bot.memory.facts.empty': 'No facts yet',
  'bot.memory.facts.loadFailed': 'Could not load facts',
  'bot.memory.facts.entitiesPlaceholder': 'Entities, comma-separated',
  'bot.memory.facts.entitiesLabel': 'Entities',
  'bot.memory.facts.edit': 'Edit',
  'bot.memory.facts.editTitle': 'Edit fact',
  'bot.memory.facts.modeLabel': 'Update mode',
  'bot.memory.facts.mode.correct': 'Correct content',
  'bot.memory.facts.mode.change': 'Change info',
  'bot.memory.facts.save': 'Save',
  'bot.memory.facts.saveFailed': 'Could not save fact',
  'bot.memory.facts.saved': 'Fact updated',
  'bot.memory.facts.end': 'End',
  'bot.memory.facts.endConfirm': 'End this fact? It will stay in history.',
  'bot.memory.facts.endFailed': 'Could not end fact',
  'bot.memory.facts.ended': 'Fact ended',
  'bot.memory.facts.history': 'History',
  'bot.memory.facts.historyTitle': 'Fact history',
  'bot.memory.facts.historyEmpty': 'No history versions',
  'bot.memory.facts.historyFailed': 'Could not load history',
  'bot.memory.facts.forget': 'Forget forever',
  'bot.memory.facts.forgetConfirm': 'Forget this fact forever? This cannot be undone.',
  'bot.memory.facts.forgetFailed': 'Could not forget fact',
  'bot.memory.facts.forgotten': 'Fact forgotten forever',
  'bot.memory.facts.contentLabel': 'Content',
  'bot.memory.facts.categoryLabel': 'Category',
  'bot.memory.facts.originLabel': 'Origin',
  'bot.memory.log.trigger.manual': 'Manual',
  'bot.memory.log.trigger.scheduled': 'Scheduled',
  'bot.memory.log.trigger.catchup': 'Catch-up',
  'bot.memory.log.status.ok': 'OK',
  'bot.memory.log.status.noop': 'No changes',
  'bot.memory.log.status.error': 'Error',
  'bot.memory.log.empty': 'No consolidation runs yet',
  'bot.memory.log.fileTitle': 'CONSOLIDATION.md log',
  'bot.memory.log.fileEmpty': 'No log content yet',
  'bot.memory.log.runStats': '{scanned} new · {extracted} extracted · {promoted} promoted · {merged} merged · {suggestions} pending',
  'bot.memory.suggestion.kind.confirm_inferred': 'Confirm inference',
  'bot.memory.suggestion.kind.resolve_conflict': 'Resolve conflict',
  'bot.memory.suggestion.kind.merge_duplicate': 'Merge duplicates',
  'bot.memory.suggestion.kind.prune_stale': 'Prune stale',
  'bot.memory.suggestion.kind.memory_pressure': 'Memory pressure',
  'bot.cron.add': 'Add job',
  'bot.cron.addFailed': 'Could not add',
  'bot.cron.at': 'Time',
  'bot.cron.edit': 'Edit',
  'bot.cron.goal': 'Goal',
  'bot.cron.remove': 'Delete',
  'bot.cron.removeFailed': 'Could not delete',
  'bot.cron.save': 'Save',
  'bot.cron.saveFailed': 'Could not save',
  'bot.cron.target': 'Runs in',
  'bot.cron.target.main': 'Main conversation',
  'bot.cron.target.new': 'New chat',
  'bot.cron.empty': 'No scheduled jobs',
  'bot.channels.empty': 'No channels available',
  'bot.channels.bind': 'Bind',
  'bot.channels.bound': 'Bound',
  'bot.channels.bindFailed': 'Could not bind',
  'bot.channels.unbind': 'Unbind',
  'bot.channels.unbound': 'Unbound',
  'bot.channels.status.connected': 'Connected',
  'bot.channels.status.waiting_qr': 'Waiting for scan',
  'bot.channels.status.connecting': 'Connecting',
  'bot.channels.status.error': 'Error',
  'bot.channels.status.paused': 'Paused',
  'bot.channels.status.setup_required': 'Setup required',
  'bot.channels.refresh': 'Refresh',
  'bot.channels.reconnect': 'Reconnect',
  'bot.channels.enable': 'Enable',
  'bot.channels.unbindFirstHint': 'Unbind the current channel first',
  'bot.channels.otherChannels': 'Other channels',
  'bot.channels.configureHint': 'Finish the setup below to start sending and receiving messages',
  'bot.channels.saved': 'Saved',
  'bot.channels.saveFailed': 'Could not save',
  'bot.channels.actionFailed': 'Action failed',
  'bot.channels.deniedTitle': 'Blocked an unauthorized sender',
  'bot.channels.deniedDesc': 'Sender {id} is not in the allowlist',
  'bot.channels.allowSender': 'Allow sender',
  'bot.channels.expandConfig': 'Configure',
  'bot.channels.collapseConfig': 'Collapse',
  'bot.channels.paired': 'Connected',
  'bot.channels.setup.qq': 'Scan to bind or enter App ID / App Secret',
  'bot.channels.setup.wechat': 'Sign in with WeChat QR',
  'bot.channels.setup.telegram': 'Get a Bot Token from @BotFather',
  'bot.channels.brand': 'Brand',
  'bot.channels.appId': 'App ID',
  'bot.channels.appSecret': 'App Secret',
  'bot.channels.botToken': 'Bot Token',
  'bot.channels.botTokenPlaceholder': '123456789:AA...',
  'bot.channels.dmPolicy': 'DM policy',
  'bot.channels.dmPolicy.allowlist': 'Allowlist only',
  'bot.channels.dmPolicy.open': 'Everyone',
  'bot.channels.allowedUserIds': 'Allowed user IDs (one per line)',
  'bot.channels.allowedUserIdsPlaceholder': 'One user ID per line',
  'bot.channels.savePolicy': 'Save policy',
  'bot.channels.saveAndConnect': 'Save & connect',
  'bot.channels.testConnection': 'Test connection',
  'bot.channels.testSuccess': 'Connection test succeeded',
  'bot.channels.diagnose': 'Diagnose',
  'bot.channels.diagnoseResult': 'Diagnostic result',
  'bot.channels.diagnoseOk': 'All checks passed',
  'bot.channels.manualCredentials': 'Manual credentials',
  'bot.channels.scanToBind': 'Scan QR to bind',
  'bot.channels.scanToCreate': 'Scan QR to create',
  'bot.channels.scanToSignIn': 'Scan QR to sign in',
  'bot.channels.qrHint': 'Scan the QR code with your phone',
  'bot.channels.qrExpiresIn': 'Expires in {seconds}s',
  'bot.channels.qrExpired': 'QR code expired, please try again',
  'bot.channels.qrSuccess': 'Completed',
  'bot.channels.userCode': 'User code',
  'bot.channels.phase.wait': 'Waiting for scan',
  'bot.channels.phase.scaned': 'Scanned, confirm on your phone',
  'bot.channels.phase.confirmed': 'Confirmed',
  'bot.channels.phase.expired': 'Expired',
  'bot.channels.phase.error': 'Error',
  'bot.channels.phase.cancelled': 'Cancelled',
  'bot.channels.phase.denied': 'Denied',
  'bot.channels.openConsole': 'Open console',
  'bot.channels.eventGuide': 'Event subscription guide',
  'bot.channels.openPlatform': 'Open QQ Open Platform',
  'bot.channels.openBotFather': 'Open @BotFather',
  'bot.channels.openLoginLink': 'Open login link',
  'bot.channels.signOut': 'Sign out',
  'bot.channels.verifyToken': 'Verify token',
  'bot.channels.verifiedAs': 'Verified: {username}',
  'bot.tab.credentials': "Credentials",
  'bot.delete.impact.credentials': "Vault credentials",
  'bot.credentials.section.logins': "Website Logins",
  'bot.credentials.section.apiKeys': "API Keys",
  'bot.credentials.addLogin': "Add login",
  'bot.credentials.addApiKey': "Add API key",
  'bot.credentials.empty.logins': "No website logins yet",
  'bot.credentials.empty.apiKeys': "No API keys yet",
  'bot.credentials.label': "Label",
  'bot.credentials.kind': "Type",
  'bot.credentials.kind.login': "Website login",
  'bot.credentials.kind.apiKey': "API key",
  'bot.credentials.domains': "Domains",
  'bot.credentials.allowedDomains': "Allowed domains",
  'bot.credentials.domainsHint': "Separate domains with commas or new lines.",
  'bot.credentials.domainsPlaceholder': "example.com, app.example.com",
  'bot.credentials.username': "Username",
  'bot.credentials.password': "Password",
  'bot.credentials.passwordPlaceholder': "Enter password",
  'bot.credentials.passwordKeepHint': "Leave blank to keep the existing password.",
  'bot.credentials.apiKey': "API key",
  'bot.credentials.apiKeyPlaceholder': "Enter API key",
  'bot.credentials.apiKeyKeepHint': "Leave blank to keep the existing key.",
  'bot.credentials.authScheme': "Auth scheme",
  'bot.credentials.authScheme.bearer': "Bearer",
  'bot.credentials.authScheme.header': "Custom header",
  'bot.credentials.authScheme.basic': "Basic",
  'bot.credentials.headerName': "Header name",
  'bot.credentials.envVarName': "Environment variable",
  'bot.credentials.allowBashEnv': "Allow bash environment injection",
  'bot.credentials.envHint': "Uppercase letters, digits and underscores; must start with a letter or underscore.",
  'bot.credentials.bashEnvBadge': "Bash env",
  'bot.credentials.notes': "Notes",
  'bot.credentials.notesPlaceholder': "Optional notes",
  'bot.credentials.reveal': "Reveal",
  'bot.credentials.hide': "Hide",
  'bot.credentials.copy': "Copy",
  'bot.credentials.copied': "Copied to clipboard",
  'bot.credentials.copyFailed': "Could not copy",
  'bot.credentials.edit': "Edit",
  'bot.credentials.delete': "Delete",
  'bot.credentials.deleteConfirm': "Delete this credential?",
  'bot.credentials.createTitle': "Add credential",
  'bot.credentials.editTitle': "Edit credential",
  'bot.credentials.save': "Save",
  'bot.credentials.saved': "Saved",
  'bot.credentials.saveFailed': "Could not save",
  'bot.credentials.deleted': "Deleted",
  'bot.credentials.deleteFailed': "Could not delete",
  'bot.credentials.loadFailed': "Could not load credentials",
  'bot.credentials.revealFailed': "Could not reveal secret",
  'bot.credentials.validation.label': "Label is required",
  'bot.credentials.validation.domains': "At least one domain is required",
  'bot.credentials.validation.username': "Username is required",
  'bot.credentials.validation.password': "Password is required",
  'bot.credentials.validation.apiKey': "API key is required",
  'bot.credentials.validation.headerName': "Header name is required for a custom header",
  'bot.credentials.validation.envVar': "Use uppercase letters, digits and underscores; start with a letter or underscore",
  'vault.prompt.title.create': "Add Credential to Vault",
  'vault.prompt.title.update': "Update Vault Credential",
  'vault.prompt.kind.login': "Website login",
  'vault.prompt.kind.apiKey': "API key",
  'vault.prompt.reason': "Reason",
  'vault.prompt.notice': "Encrypted locally into this bot’s vault. The secret is never sent to the model.",
  'vault.prompt.label': "Label",
  'vault.prompt.domains': "Domains",
  'vault.prompt.username': "Username",
  'vault.prompt.authScheme': "Auth scheme",
  'vault.prompt.authScheme.bearer': "Bearer",
  'vault.prompt.authScheme.header': "Custom header",
  'vault.prompt.authScheme.basic': "Basic",
  'vault.prompt.headerName': "Header name",
  'vault.prompt.allowBashEnv': "Allow bash environment injection",
  'vault.prompt.envVarName': "Environment variable",
  'vault.prompt.secret.login': "Password",
  'vault.prompt.secret.apiKey': "API key",
  'vault.prompt.secretPlaceholder': "Enter secret",
  'vault.prompt.secretKeepHint': "Leave blank to keep the existing secret",
  'vault.prompt.notes': "Notes",
  'vault.prompt.save': "Save to Vault",
  'vault.prompt.cancel': "Cancel",
  'vault.prompt.failed': "Could not save the credential",
  'vault.prompt.validation.label': "Label is required",
  'vault.prompt.validation.domains': "At least one domain is required",
  'vault.prompt.validation.username': "Username is required",
  'vault.prompt.validation.headerName': "Header name is required for a custom header",
  'vault.prompt.validation.envVar': "Use uppercase letters, digits and underscores; start with a letter or underscore",
  'vault.prompt.validation.secret': "Secret is required",
  'mention.title': 'Mention a bot',
  'a2a.trace': 'Bot handoff',
  'a2a.status.running': 'Running',
  'a2a.status.ok': 'Done',
  'a2a.status.failed': 'Failed',
  'a2a.status.timeout': 'Timed out',
  'a2a.status.cancelled': 'Cancelled',
  'a2a.status.cycle': 'Cycle blocked',
  'a2a.status.maxHops': 'Hop limit reached',
  'a2a.status.notFound': 'Bot not found',
  'a2a.status.deleting': 'Deleting',
  'a2a.hops': '{count} hops',
  'a2a.askTo': 'asked {target}',
  'a2a.replied': 'replied',
  'a2a.working': 'Working on handoff…',
  'nav.newSession': 'New chat',
  'task.defaultTitle': 'New Task',
  'composer.placeholder': 'Describe what you want done… (attach files)',
  'composer.needTask': 'Create or select a task first',
  'composer.upload': 'Upload files',
  'composer.removeAttachment': 'Remove attachment',
  'attachment.label': 'Attachment',
  'attachment.openPreview': 'Open in preview',
  'composer.running': 'Running…',
  'composer.send': 'Send',
  'composer.sendBusy': 'Previous message is still sending',
  'composer.attachLimit': 'Attachments are limited to 10',
  'composer.attachTruncated': 'Limit of 10 reached — only {n} added this time',
  'composer.sendRejected': 'Send failed — your message was kept (see the session notice)',
  'composer.tooLong': 'Message too long (limit 100,000 characters) — please split it.',
  'composer.model': 'Model',
  'composer.model.default': 'Default',
  'composer.model.custom': '{name}',
  'composer.model.required': 'Select a model',
  'composer.model.noneConfigured': 'Add a model in Settings first',
  'composer.model.placeholder': 'Select model',
  'composer.model.searchPlaceholder': 'Search models…',
  'composer.model.noMatch': 'No matching models',
  'composer.model.providerFilterLabel': 'Filter by provider',
  'composer.model.allProviders': 'All providers',
  'composer.model.addCustom': 'Add custom model',
  'composer.model.deleted': 'deleted',
  'composer.model.badge.free': 'Free',
  'composer.model.badge.discount': '{pct}% OFF',
  'composer.thinking.label': 'Thinking',
  'composer.thinking.level.minimal': 'Minimal',
  'composer.thinking.level.low': 'Low',
  'composer.thinking.level.medium': 'Medium',
  'composer.thinking.level.high': 'High',
  'composer.thinking.level.xhigh': 'Extra High',
  'composer.thinking.level.max': 'Max',
  'composer.thinking.level.ultra': 'Ultra',
  'composer.context.usage': 'Context {used} / {window} ({percent}%)',
  'composer.context.unknown': 'Context usage unknown (shown after you send)',
  'composer.context.over': "This session is full — it will be compressed automatically",
  'composer.seatMenu.title': 'Plugins',
  'composer.seatMenu.empty': 'No plugins',
  'composer.seatMenu.close': 'Close',
  'composer.context.percent': '{percent}%',
  'hero.noSelection.title': 'Fatiao',
  'hero.noSelection.sub': 'Describe your goal — Fatiao gets it done: create documents, spreadsheets, presentations and other deliverables, or work with local files',
  'hero.heatmap.day': '{date} · {n} tasks',
  'hero.heatmap.dayOne': '{date} · 1 task',
  'hero.heatmap.none': 'No tasks on this day',
  'hero.heatmap.summary': 'Last {weeks} weeks: {total} tasks · {active} active days · longest streak {longest} days',
  'hero.heatmap.summaryOne': 'Last {weeks} weeks: 1 task · 1 active day · longest streak {longest} day',
  'hero.heatmap.empty': 'No activity yet',
  'hero.heatmap.less': 'Less',
  'hero.heatmap.more': 'More',
  'hero.heatmap.stat.total': 'Total tasks',
  'hero.heatmap.stat.active': 'Active days',
  'hero.heatmap.stat.streak': 'Current streak',
  'hero.heatmap.stat.longest': 'Longest streak',
  // Activity page: the heatmap moved here, plus a new "Timeline" feed below it.
  'activity.timeline': 'Timeline',
  'activity.empty': 'Nothing here yet',
  'ideas.empty': 'No ideas yet',
  'ideas.generating': 'Generating ideas…',
  'activity.kind.usage': 'Events',
  'activity.kind.approval': 'Approvals',
  'activity.approved': 'Allowed',
  'activity.denied': 'Denied',
  'activity.usageTitle': 'Heatmap',
  'activity.loadError': 'Failed to load activity',
  'activity.eventsPending': 'Putting this record together…',
  'activity.all': 'All',
  'activity.usage.artifacts': '{n} deliverables',
  'activity.usage.browsed': 'Browsed this chat',
  'activity.kind.event': 'Event',
  'activity.kind.artifact': 'Deliverables',
  'activity.event.requests': '{n} requests',
  'activity.event.requestOne': '1 request',
  'activity.event.artifacts': '{n} deliverables',
  'activity.artifact.missing': 'Unavailable',
  'activity.artifact.format.file': 'File',
  'activity.artifact.format.html': 'Web page',
  'activity.artifact.format.image': 'Image',
  'activity.artifact.format.pdf': 'PDF',
  'activity.artifact.format.doc': 'Document',
  'activity.artifact.format.sheet': 'Spreadsheet',
  'activity.artifact.format.deck': 'Presentation',
  'activity.artifact.format.app': 'App',
  'activity.artifact.status.draft': 'Draft',
  'activity.artifact.status.final': 'Final',
  'activity.noTarget': 'a file',
  'activity.openArtifact': 'Open deliverable',
  // QA-174 §3b: day section headers + the approval row's disclosure affordance.
  'activity.day.today': 'Today',
  'activity.day.yesterday': 'Yesterday',
  'activity.approval.expand': 'Show these {n} decisions',
  'activity.approval.collapse': 'Hide these {n} decisions',
  // The group row's detail is counts only, joined with ' · '.
  'activity.approval.allowed': 'Allowed {n}',
  'activity.approval.denied': 'Denied {n}',
  // Neutral title when the group mixes more than one action shape.
  'activity.approval.groupTitle': 'Approved {n} actions',
  'activity.approval.groupTitleMixed': 'Handled {n} actions',
  'output.empty': 'No output yet. Run a task to see tool results.',
  'output.expand': 'Expand',
  'output.collapse': 'Collapse',
  'output.restore': 'Restore',
  'output.importOffice': 'Import Office',
  'output.importOfficeFail': 'Import failed',
  'output.showResults': 'Workspace',
  'output.pdfPrevPage': 'Prev page',
  'output.pdfNextPage': 'Next page',
  'output.pdfZoomOut': 'Zoom out',
  'output.pdfZoomIn': 'Zoom in',
  'output.pdfPageOf': 'Page {cur} / {total}',
  'output.pdfNoTextLayer': 'This PDF has no text layer (a scan) — the text cannot be selected, copied or exported; the pages are still viewable.',
  'output.browserTab': 'Browser',
  'output.browserTabCap': 'Maximum 8 browser tabs',
  'output.browserNewTab': 'New browser tab',
  'output.browserBack': 'Back',
  'output.browserForward': 'Forward',
  'output.browserReload': 'Reload',
  'output.browserReopen': 'Open browser',
  'output.browserAddressPlaceholder': 'Search or enter URL, press Enter',
  'output.browserClose': 'Close browser',
  'output.browserHome': 'Home',
  'output.computerTab': 'Computer',
  'output.computerNewTab': 'Open computer',
  'output.computerUnavailable': 'Docker or virtualization unavailable',
  'desktopView.title': 'Desktop view',
  'desktopView.status.disconnected': 'Disconnected',
  'desktopView.status.connecting': 'Connecting',
  'desktopView.status.observing': 'Observing',
  'desktopView.status.takeover': 'You are in control',
  'desktopView.owner': 'Control',
  'desktopView.ownerOf.none': 'Nobody',
  'desktopView.ownerOf.agent': 'Agent',
  'desktopView.ownerOf.user': 'You',
  'desktopView.takeOver': 'Take over',
  'desktopView.handBack': 'Hand back',
  'desktopView.reconnect': 'Reconnect',
  'desktopView.address': 'Enter a URL, then press Enter',
  'desktopView.frameAlt': 'Live desktop',
  'desktopView.takeoverBanner': 'You are in control \u2014 the agent\'s mouse and keyboard are paused',
  'desktopView.empty.title': 'Desktop view disconnected',
  'desktopView.empty.detail': 'No picture and no reason given.',
  'desktopView.hint.observe': 'Watching the agent work — press Take over to drive yourself',
  'desktopView.hint.takeover': 'Input goes straight to the desktop — press Hand back to resume the agent',
  'desktopView.virtual.mode': 'Desktop',
  'desktopView.virtual.backToBrowser': 'Browser',
  'desktopView.virtual.start': 'Retry desktop',
  'desktopView.virtual.starting': 'Opening desktop…',
  'desktopView.virtual.building': 'Preparing desktop (first-time image build may take 1–2 min)...',
  'desktopView.virtual.needDocker':
    'Desktop needs Docker running locally — switch back to the built-in browser.',
  'desktopView.virtual.reason.exited':
    'The virtual desktop container exited. You can start it again.',
  'desktopView.virtual.reason.waitingPort': 'Waiting for the virtual desktop to become ready…',
  'desktopView.virtual.reason.portNotLoopback': 'Refused a non-loopback desktop port for security.',
  'desktopView.virtual.reason.buildFailed':
    'Failed to build the virtual desktop image. Check Docker and network, then retry.',
  'desktopView.virtual.reason.runFailed':
    'Failed to start the virtual desktop. Check Docker and retry.',
  'desktopView.virtual.reason.stopFailed': 'Failed to stop the virtual desktop. Please try again.',
  'desktopView.virtual.reason.unsupported':
    'Containerized virtual desktop is not available in this build.',

  'output.tabArtifactClose': 'Close artifact',
  'output.artifactEmpty': 'Artifact is empty',
  'output.artifactLoading': 'Loading…',
  'output.dirty': 'Unsaved',
  'output.saved': 'Saved',
  'output.saving': 'Saving…',
  'output.download': 'Export',
  'output.exporting': 'Exporting…',
  'output.exportCancel': 'Cancel export',
  'output.exportDone': 'Exported',
  'output.exportHtml': 'Export HTML',
  'output.exportPdf': 'Export PDF',
  'output.exportPptx': 'Export PPTX',
  'output.editingDisabled': 'Read-only',
  'output.undo': 'Undo',
  'output.redo': 'Redo',
  'output.showCode': 'View code',
  'output.showPreview': 'View preview',
  'output.dropImportHint': 'Drop a .docx/.xlsx/.pptx file to import',
  'output.dropImportBad': 'Only .docx/.xlsx/.pptx files are supported',
  'settings.title': 'Settings',
  'settings.theme': 'Appearance',
  'settings.themeDark': 'Dark',
  'settings.themeLight': 'Light',
  'settings.themeSystem': 'System',
  'settings.language': 'Language',
  'settings.langZh': '中文',
  'settings.langEn': 'English',
  'titlebar.minimize': 'Minimize',
  'titlebar.maximize': 'Maximize',
  'titlebar.restore': 'Restore',
  'titlebar.close': 'Close',
  'chat.thinking.label': 'Thinking',
  'chat.thinking.expand': 'Expand thinking',
  'chat.thinking.collapse': 'Collapse thinking',
  'chat.thinking.active': 'Thinking… {duration}',
  'chat.thinking.done': 'Thought for {duration}',
  'chat.toolRunning': 'Running',
  'chat.toolArgs': 'Arguments',
  'chat.toolNameless': 'Unnamed tool call',
  'chat.toolResult': 'Result',
  'chat.askTrace': 'Answered user question',
  'chat.askQuestion': 'Question',
  'chat.running': 'Running',
  'chat.stop': 'Stop',
  'chat.cancelled': 'Cancelled',
  'chat.failed': 'Failed',
  'chat.unknownError': 'Unknown error',
  'chat.sessionStartedAt': '{date} at {time}',
  // F4 pagination: the last page of 50 raw entries can fold into one process rail
  // plus one short summary — no scrollbar, so the scroll-top listener never fires.
  // This button is the trigger that does not depend on overflow.
  'chat.loadOlder': 'Load older messages',
  'chat.loadingOlder': 'Loading…',
  'chat.jumpToBottom': '↓ Back to bottom',
  'chat.jumpToLatest': '↓ Latest',
  // Divider between messages when a significant gap passed (≥ 15 min). Today
  // shows the time only, yesterday is labelled, older messages show the short
  // date (with the year only when it differs).
  'chat.gapDivider.today': '{time}',
  'chat.gapDivider.yesterday': 'Yesterday {time}',
  'chat.gapDivider.older': '{date} at {time}',
  'chat.fatiao.topupAction': 'Top up via Steam Wallet',
  'chat.fatiao.balanceBannerTitle': 'Fatiao AI balance exhausted',
  'chat.fatiao.balanceBannerDismiss': 'Dismiss',
  // One neutral line after a silent model fallback. No model name, no window,
  // no jargon (see MODEL_SWITCHED_NOTICE_KEY in main).
  'chat.notice.modelSwitched': 'This turn had a lot of content, so it was completed with a different model.',
  // The reply was cut off by the model's output budget (not a user stop, not a
  // failure). States the OUTCOME only — no model name, no token count, no jargon.
  'chat.notice.outputTruncated': "The reply hit the model's output limit and was cut off — ask me to continue.",
  'chat.err.E_NO_CREDENTIALS':
    'Model credentials not configured. Sign in under Settings → Model, or set the key on a custom model.',
  'chat.err.E_MODEL_NOT_FOUND': 'Selected model not found. Check model settings or pick another model.',
  'chat.err.E_NO_RESPONSE': 'No response from the model. Check network and model settings, then retry.',
  'chat.err.E_MODEL_AUTH': 'Model authentication failed. Check your API key or sign in again.',
  'chat.err.E_MODEL_RATE': 'Rate limited by the model provider. Try again later.',
  'chat.err.E_MODEL_BALANCE': 'The model account is out of credits. Top up or switch to a different model in Settings → Model.',
  'chat.err.E_MODEL_DAILY_LIMIT': 'Daily usage limit reached for this model (resets tomorrow). Switch to another model and try again.',
  'chat.err.E_MODEL_UNAVAILABLE': 'The selected model has no available capacity right now. Switch to another model, or retry later.',
  'chat.err.E_CHATGPT_DOWNGRADED': 'Your ChatGPT account is currently downgraded. Sharing and local use are paused. Switch to another model or re-check in Settings → Model.',
  'chat.err.E_MODEL_NETWORK': 'Cannot reach the model service. Check your network and retry.',
  'chat.err.E_MODEL_ERROR': 'Model response timed out or the call failed. Retry shortly; if it keeps failing, try a different model in Settings → Model.',
  'chat.err.E_SANDBOX_UNAVAILABLE':
    'Sandbox mode is on but this run could not execute inside the sandbox, so it was stopped — it will not fall back to running unsandboxed. Turn off Sandbox mode in Settings → General to retry.',
  'chat.err.E_SANDBOX_WRITE_DENIED':
    'The sandbox could not write to the session folder, so this run was stopped. Turn off Sandbox mode in Settings → General and retry.',
  'chat.err.E_FREEAI_TRANSPORT':
    'The local model runtime did not start, so chat requests cannot be sent. This is not rate limiting — retrying will not help. It usually means the install is missing its bundled runtime; reinstall or update to the latest build.',
  'chat.err.E_CONTEXT_OVERFLOW':
    'This turn had a lot of content. It was automatically trimmed and retried, but still did not succeed.',
  'chat.err.E_SESSION_RUNNING': 'The session is still running. Stop the current task before editing the last message.',
  'chat.err.E_SANDBOX_DENIED_RO': 'Read-only sandbox: write operations are not allowed.',
  'chat.err.E_SANDBOX_DENIED': 'This operation exceeds the current sandbox permissions and was rejected.',
  'chat.err.E_COMPOSER_DISABLED': 'The composer is currently unavailable. Wait for the running task to finish.',
  'chat.err.E_BAD_ARG': 'Invalid arguments. Adjust them and try again.',
  'chat.err.E_ACCESS_DENIED': 'You do not have permission to perform this action.',
  'chat.err.E_DENIED': 'This action was denied.',
  'chat.err.SESSION_BUSY': 'The session is busy. Try again shortly.',
  'chat.err.E_SESSION_IDLE': 'The session is idle; this action cannot run right now.',
  'chat.err.E_QUEUE_FULL': 'Queue full (max 8)',
  'chat.err.E_IPC_SENDER': 'Rejected: IPC sender is not the main window',
  'chat.err.E_MOUNT_UNKNOWN': 'Unknown mount type',
  'chat.err.E_UPLOAD_OVERSIZE': 'File "{name}" exceeds the {limit} size limit and cannot be uploaded.',
  'chat.err.E_UPLOAD_RESERVED_NAME': 'File "{name}" is a reserved name on Windows and cannot be uploaded.',
  'chat.err.E_UPLOAD_FAILED': 'File upload failed: {reason}',
  'chat.err.E_UPLOAD_NAME_UNUSABLE': 'File "{name}" cannot be stored: {reason}. Rename it and try again.',
  'chat.err.E_UIPI': 'The target window runs with higher privileges and cannot be controlled. Start the elevation helper or stop running the target app as administrator.',
  'chat.err.E_NEED_HELPER': 'This action requires administrator privileges.',
  'chat.err.E_HELPER_DENIED': 'Administrator authorization was cancelled; the action was not performed.',
  'chat.err.E_HELPER_UNAVAILABLE': 'The elevation helper is unavailable.',
  'chat.err.E_BIND_DX': 'The dx window-binding mode is not supported.',
  'chat.err.E_FETCH_NETWORK': 'Network request failed.',
  'chat.err.E_FETCH_SSRF': 'Access to internal network addresses is blocked.',
  'chat.err.E_FETCH_TIMEOUT': 'Request timed out.',
  'chat.err.E_FETCH_TOO_LARGE': 'The response is too large.',
  'chat.err.E_FETCH_BAD_URL': 'The URL is malformed or not allowed.',
  'chat.err.E_FETCH_EMPTY': 'The fetch succeeded but the page body is empty (bot protection, login wall, or JavaScript-only page).',
  'chat.err.E_SEARCH_PROVIDER': 'The search service is temporarily unavailable.',
  'chat.err.E_SEARCH_RATE_LIMIT': 'Too many search requests. Please try again later.',
  'chat.err.E_ARTIFACT_NOT_FOUND': 'The artifact does not exist or has been deleted.',
  'chat.err.E_ARTIFACT_EXPORT_FAILED': 'Export failed.',
  'chat.err.E_ARTIFACT_INVALID_CONTENT': 'The artifact content is invalid.',
  'chat.err.E_ARTIFACT_UNSUPPORTED_FORMAT': 'This export format is not supported.',
  'chat.err.E_ARTIFACT_OUTPUT_TOO_LARGE': 'The content is too large to complete this operation.',
  'chat.err.E_ARTIFACT_TIMEOUT': 'The export timed out. Retry or choose another format.',
  'chat.err.E_ARTIFACT_UNAVAILABLE': 'The artifact feature is temporarily unavailable.',
  'chat.err.E_ARTIFACT_SHEET_SELECTION_REQUIRED': 'This spreadsheet has multiple sheets. Choose the one to export first.',
  'chat.err.E_ARTIFACT_EXPORT_BUSY': 'An export dialog is already open in this window. Finish or close it first.',
  'chat.err.E_OFFICE_ENGINE': 'The Office engine failed.',
  'chat.err.E_OFFICE_BINARY_MISSING': 'The Office engine is not installed.',
  'chat.err.E_OFFICE_UNSUPPORTED': 'Unsupported Office file.',
  'chat.err.E_AGENT_WORKER_NOT_READY': 'The background worker did not become ready within the hard limit; this run was aborted.',
  'chat.err.E_KB_SIDECAR_UNREACHABLE': 'The knowledge base service is unavailable.',
  'chat.err.E_KB_TIMEOUT': 'The knowledge base service timed out.',
  'chat.err.E_KB_BOOTSTRAP_FAILED': 'Failed to start the knowledge base service.',
  'chat.err.E_KB_PYTHON_NOT_FOUND': 'Python 3.12 was not found, so the knowledge base service cannot start.',
  'chat.err.E_KB_PARSE_FAILED': 'Failed to parse the file.',
  'chat.err.E_KB_UNSUPPORTED_FORMAT': 'Unsupported file format.',
  'chat.err.E_KB_TESSERACT_FAILED': 'The OCR component is unavailable.',
  'chat.err.E_KB_AUDIO_UNAVAILABLE': 'Audio transcription is unavailable.',
  'chat.err.E_KB_EMBED_NOT_READY': 'The embedding model is not ready yet.',
  'chat.err.E_KB_NOT_FOUND': 'The knowledge base does not exist.',
  'chat.err.E_KB_DUPLICATE_NAME': 'A knowledge base with this name already exists.',
  'chat.err.E_KB_NOT_INGESTED': 'No documents have been ingested into the knowledge base yet.',
  'chat.err.E_PLUGIN_NEEDS_MANIFEST': 'The plugin is missing plugin.json (api:2). Legacy PLUGIN.md-only packs cannot be loaded; add the manifest and upload it again.',
  'chat.err.E_PLUGIN_DISABLED': 'The bundled plugin that provides this capability is disabled.',
  'chat.err.E_PLUGIN_PANE_TAKEN': 'This pane is already used by another plugin.',
  'chat.err.E_PLUGIN_RESERVED_SLUG': 'Bundled plugin IDs cannot be overwritten by the marketplace or import.',
  'chat.err.E_PLUGIN_ASSET_NOT_FOUND': 'The asset does not exist.',
  'chat.err.E_PLUGIN_ASSET_DENIED': 'The plugin is disabled or access to this asset is denied.',
  'chat.err.E_PLUGIN_ASSET_BAD_NAME': 'Invalid cache file name.',
  'chat.err.E_PLUGIN_ASSET_TOO_LARGE': 'The asset or cache exceeds the size limit.',
  'chat.err.E_SCHEDULE_DENIED': 'Scheduling is disabled or the plugin is not authorized.',
  'chat.err.E_STEAM_HELPER_MISSING': 'The Steam helper is missing (helper binary or script not found).',
  'chat.err.E_STEAM_HELPER_CRASHED': 'The Steam helper crashed or timed out.',
  'chat.err.E_STEAM_HELPER_TIMEOUT': 'The Steam helper timed out.',
  'chat.err.E_STEAM_X64_DOWNLOAD_FAILED': 'Failed to download x64 Electron.',
  'chat.warn.E_UPLOAD_WARN_DUPLICATE': 'File "{name}" was already added — duplicate skipped',
  'chat.warn.E_UPLOAD_WARN_EMPTY': 'File "{name}" is empty (0 bytes) so it has no preview card',
  'chat.warn.E_UPLOAD_WARN_RENAMED': 'Filename “{from}” was normalized to “{to}” on upload',
  'chat.warn.E_UPLOAD_WARN_SKIPPED_NAMES': '{count} file name(s) were unusable and were skipped',
  'chat.warn.E_UPLOAD_WARN_CSV_ROWS': '"{name}" has {rows} rows including the header, over the {limit}-row limit — kept as the original file',
  'toolRow.command': 'Command',
  'toolRow.preview': 'Preview',
  'toolRow.promptType': 'Prompt type',
  'toolRow.status': 'Status',
  'toolRow.completed': 'Completed',
  'toolRow.truncated': 'Preview truncated — showing the beginning only',
  'toolRow.withheld': 'No preview content',
  'toolRow.duration': 'Duration',
  'toolRow.copy': 'Copy',
  'toolRow.copied': 'Copied',
  'toolRow.rawName': 'Raw tool name',
  'toolRow.action.readFile': 'Read file',
  'toolRow.action.writeFile': 'Write file',
  'toolRow.action.editFile': 'Edit file',
  'toolRow.action.runCommand': 'Run command',
  'toolRow.action.searchCode': 'Search code',
  'toolRow.action.webSearch': 'Web search',
  'toolRow.action.fetchWeb': 'Fetch web',
  'toolRow.action.delegateBot': 'Delegate bot',
  'toolRow.action.memory': 'Query memory',
  'toolRow.action.factStore': 'Store fact',
  'toolRow.action.factFeedback': 'Fact feedback',
  'toolRow.approvalNeeded': 'Needs your confirmation',
  'toolRow.approvalDenied': 'Auto-approval denied',
  'chat.toolFail': 'Failed',
  'chat.permissionMode': 'Approval mode',
  'chat.permissionAuto': 'Auto',
  'chat.permissionSkip': 'Skip',
  'chat.permissionAutoDesc': 'Risky or unknown operations will ask you first',
  'chat.permissionSkipDesc': 'Risky or unknown commands will run directly',
  'chat.permissionSkipDangerNote': 'Switched to Skip: risky or unknown commands will run directly',
  'chat.openDangerousFile': 'This file may run a program on your computer. Open anyway?',
  'chat.name.assistant': 'Fatiao',
  'chat.name.user': 'You',
  'chat.pending': 'Responding…',
  // #293: turn process rail
  'chat.rail.summary': 'Thought and ran {count} {count, plural, one {step} other {steps}} · {duration}',
  'chat.rail.summaryNoDuration': 'Thought and ran {count} {count, plural, one {step} other {steps}}',
  'chat.rail.summaryWithFailure': 'Thought and ran {count} {count, plural, one {step} other {steps}} · {failed} failed{duration}',
  'chat.rail.failedBadge': '{count} failed',
  'chat.rail.thinkingStep': 'Thinking',
  'chat.phase.preparing': 'Preparing response…',
  'chat.phase.synthesizing': 'Synthesizing response from tool output…',
  'chat.project': 'Project folder',
  'chat.projectNone': 'None',
  'chat.projectPick': 'Choose project',
  'chat.projectNoneHint': 'Not bound to a project',
  'chat.projectPickHint': 'Choose a project as this chat\'s root folder',
  'chat.projectLocked': 'Project folder cannot be changed now',
  'storage.saveQuotaExceeded': 'Local storage is full. The latest sessions were saved to disk, but the list could not be persisted. Restart to recover from disk.',
  'storage.saveFailed': 'Failed to save the session list. See the console for details.',
  'chat.followUps.label': 'Follow-ups',
  'chat.copy': 'Copy',
  'chat.edit': 'Edit',
  'chat.editAndRerun': 'Send',
  'chat.editEmpty': 'Content cannot be empty',
  'chat.reaction.add': 'Add reaction',
  'chat.reaction.remove': 'Click to remove {emoji} reaction',
  'chat.reaction.agentReacted': 'Assistant reacted with {emoji}',
  'chat.reaction.userReacted': 'You reacted with {emoji}',
  'chat.reaction.pickerLabel': 'Choose a reaction',
  'chat.copied': 'Copied',
  'queue.label': 'Message Queue',
  'queue.edit': 'Edit',
  'queue.save': 'Save',
  'queue.cancel': 'Cancel edit',
  'queue.delete': 'Remove from queue',
  'queue.full': 'Queue full (max 8)',
  'queue.emptyReject': 'Cannot save empty message',
  'queue.sendNow': 'Send now',
  'queue.editHint': 'Edit this queued message',
  'queue.held': 'Held until your next send',
  'common.deleteConfirm': 'Cannot be recovered after deletion',
  'common.cancel': 'Cancel',
  'common.save': 'Save',
  'common.confirm': 'Confirm',
  'common.delete': 'Delete',
  'common.search': 'Search…',
  'common.noResults': 'No matching results',
  'common.remove': 'Remove',
  'common.close': 'Close',
  'common.edit': 'Edit',
  'automation.historyEmpty': 'No run history yet',
  'automation.deleteFail': 'Delete failed',
  'skills.title': 'Skills',
  'skills.empty': 'No installed skills',
  'skills.uninstall': 'Uninstall',
  'skills.uninstallConfirm': 'Uninstall this skill?',
  'skills.loadError': 'Failed to load',
  'skills.uninstallSuccess': 'Uninstalled',
  'skills.uninstallError': 'Uninstall failed',
  'skills.toggle': 'Enable/disable',
  'skills.toggleError': 'Failed to toggle',
  'skills.enabled': 'Enabled',
  'skills.disabled': 'Disabled',
  'skills.create': 'Create skill',
  'skills.createTemplate': 'Help me create a skill: ',
  'nav.plugins': 'Plugins',
  'nav.marketplace': 'Connectors',
  'marketplace.section.manage': 'Manage',
  'marketplace.section.market': 'Market',
  'marketplace.tab.skills': 'Skills',
  'marketplace.tab.plugins': 'Plugins',
  'bot.tab.plugins': 'Plugins',
  'plugins.title': 'Plugins',
  'plugins.empty': 'No plugins yet',
  'plugins.emptyHint': 'In a task, tell Fatiao what to build and where it should sit',
  'plugins.authorHint': 'Ask Fatiao in a task to make a plugin',
  'plugins.uninstall': 'Uninstall',
  'plugins.uninstallConfirm': 'Uninstall this plugin?',
  'plugins.uninstallSuccess': 'Uninstalled',
  'plugins.uninstallError': 'Uninstall failed',
  'plugins.toggle': 'Enable/disable',
  'plugins.toggleError': 'Toggle failed',
  'plugins.loadError': 'Failed to load plugins',
  'plugins.manifestInvalid': 'Bad manifest',
  'plugins.uiError': 'UI error',
  'plugins.enabled': 'Enabled',
  'plugins.disabled': 'Disabled',
  'plugins.create': 'Create plugin',
  'plugins.factoryGroup': 'Built-in',
  'common.ok': 'OK',
  'plugins.createTemplate': 'Help me make a plugin: ',
  'plugins.configTitle': 'Plugin settings',
  'plugins.configEmpty': 'This plugin has no settings to fill in',
  'plugins.configSave': 'Save',
  'plugins.configSaved': 'Saved',
  'plugins.configSaveError': 'Save failed',
  'plugins.configLoadError': 'Failed to load settings',
  'plugins.configBack': 'Back',
  'plugins.configRequired': 'This field is required',
  'plugins.pin.section': 'Show in',
  'plugins.pin.nav': 'Sidebar',
  'plugins.pin.settingsTab': 'Settings tab',
  'plugins.pin.at': 'Composer left',
  'plugins.pin.saveError': 'Save failed',
  'workshop.tab': 'Market',
  'workshop.installedTab': 'Installed',
  'workshop.steamOffline': 'Steam is not running',
  'workshop.openSteamStore': 'Open Fatiao on Steam',
  'workshop.steamStoreOpenFailed':
    'Could not open the Steam Store page. Please visit store.steampowered.com/app/1416190 manually.',
  'workshop.archUnsupported':
    'Workshop support component is unavailable. Restart the app; reinstall Fatiao if it persists.',
  'workshop.uploadArchUnsupported':
    'Workshop support component is unavailable — upload failed. Restart the app and try again.',
  'workshop.helperMissing': 'Workshop support component is missing — please reinstall Fatiao.',
  'workshop.helperMissingDev': 'The Workshop requires an installed build of the app.',
  'workshop.helperCrashed':
    'Workshop support component failed to start — restart the app and try again.',
  'workshop.empty': 'No Market items',
  'workshop.subscribe': 'Subscribe',
  'workshop.subscribing': 'Subscribing…',
  'workshop.subscribed': 'Subscribed',
  'workshop.unsubscribe': 'Unsubscribe',
  'workshop.unsubscribing': 'Unsubscribing…',
  'workshop.unsubscribed': 'Unsubscribed',
  'workshop.unsubscribeError': 'Unsubscribe failed',
  'workshop.install': 'Install',
  'workshop.installing': 'Installing…',
  'workshop.installed': 'Installed',
  'workshop.downloading':
    'Downloading in the background — it will be imported when ready (reopen the Workshop panel if it does not appear)',
  'workshop.reinstall': 'Reinstall',
  'workshop.error': 'Install failed',
  'workshop.loadError': 'Failed to load the Market',
  'workshop.upload': 'Upload to Market',
  'workshop.uploadTitle': 'Upload to Steam Workshop',
  'workshop.uploadTag': 'Market tag',
  'workshop.tagSkill': 'Skill',
  'workshop.tagPlugin': 'Plugin',
  'workshop.uploading': 'Uploading…',
  'workshop.uploadSuccess': 'Uploaded to Market',
  'workshop.uploadUpdated': 'Updated in Market',
  'workshop.updateTitle': 'Update in Market',
  'workshop.notOwner': 'You can only update your own Market items',
  'workshop.legalAgreement': 'Accept the Steam Workshop legal agreement first',
  'workshop.uploadError': 'Upload failed',
  'workshop.uploadOffline': 'Steam is not running',
  'workshop.pickItem': 'Choose an item to upload',
  'workshop.noItems': 'Nothing to upload',
  'workshop.titleField': 'Title',
  'workshop.descField': 'Description',
  'workshop.changeNote': 'Change note',
  'workshop.changeNoteHint': 'Optional — default is filled automatically',
  'workshop.visibility': 'Visibility',
  'workshop.visPublic': 'Public',
  'workshop.visFriends': 'Friends only',
  'workshop.visPrivate': 'Private',
  'workshop.extraTags': 'Tags',
  'workshop.extraTagsHint': 'Comma-separated, optional',
  'workshop.preview': 'Preview image',
  'workshop.previewPick': 'Choose image',
  'workshop.previewInvalid': 'Preview must be jpg / png / gif',
  'workshop.agreementBanner': 'Accept the Steam Workshop Legal Agreement before uploading',
  'workshop.agreementAction': 'Open Agreement',
  'workshop.agreementHint': 'Opened in the embedded browser — click Agree, then retry',
  'workshop.agreementRestartHint': 'If you just accepted the agreement but it still says not accepted, restart Fatiao and retry (the Steam client caches the state).',
  'workshop.botSubscribed': 'Subscribed and created local bot',
  'workshop.agreementOpenFailed': 'Failed to open the agreement page',
  'settings.sandbox': 'Sandbox mode',
  'settings.sandboxDesc': 'Run Fatiao in an isolated sandbox so it stays away from the real OS and important files.',
  'settings.proactive': 'Proactive messages',
  'settings.proactiveDesc':
    'Fatiao decides in the background whether something is genuinely worth telling you — at most one message a day, silence otherwise.',
  'ideas.try': 'Try it',
  'ideas.why': 'Why this one',
  'ideas.refresh': 'Shuffle',
  'ideas.loadFailed': 'Could not load ideas. Try again later.',
  'ideas.dismiss': 'Dismiss',
  'proactive.cardLabel': 'Heads-up',
  'proactive.notifTitle': 'Fatiao',
  'settings.sandboxUnavailable': 'Not available on this OS',
  'settings.model': 'Model',
  'settings.model.title': 'Models',
  'settings.model.subtitle': 'Manage custom AI models with your own API keys.',
  'settings.model.addTitle': 'Add model',
  'settings.model.editTitle': 'Edit model',
  'settings.model.enabled': 'Enabled',
  'settings.model.addModel': 'Add model',
  'settings.model.empty': 'No custom models yet.',
  'settings.model.name': 'Name',
  'settings.model.nameRequired': 'Enter a model name',
  'settings.model.baseUrl': 'Base URL',
  'settings.model.modelId': 'Model ID',
  'settings.model.apiKey': 'API key',
  'settings.model.apiKeyHint': 'The key goes to the local main process only and is never shown again',
  'settings.model.contextWindow': 'Context length',
  'settings.model.maxTokens': 'Max output tokens',
  'settings.model.limitsDefault': 'Default ({value})',
  'settings.model.limitsCustom': 'Custom',
  'settings.model.hasKey': 'Key configured',
  'settings.model.noKey': 'No key',
  'settings.model.edit': 'Edit',
  'settings.model.remove': 'Delete',
  'settings.model.removeConfirm': 'Delete this custom model?',
  'settings.model.saveOk': 'Saved',
  'settings.model.removeOk': 'Deleted',
  'settings.model.invalidUrl': 'Enter a valid HTTP(S) address',
  'settings.model.duplicateName': 'A custom model with this name already exists',
  'settings.model.detecting': 'Detecting model limits…',
  'settings.model.detected': 'Detected: {value}',
  'settings.model.detectedApply': 'Use detected values',
  'settings.model.detectFailed': 'Probe failed: {message} (fill it in manually; saving still works)',
  'settings.model.detectEmpty': 'The endpoint returned no context/output limits',
  'settings.model.probeFailedSaved':
    'Saved. Probing failed, so the defaults ({ctx} / {max}) are used — you can override them.',
  'settings.model.limitsSummary': '{ctx} ctx · {max} max',
  'settings.tabGeneral': 'General',
  'settings.tabModel': 'Model',
  'settings.tabAbout': 'About',
  'settings.about.title': 'About Fatiao',
  'settings.about.copyright': '© {year} haoyiyin · AGPL-3.0',
  'settings.about.version': 'Version {version}',
  'settings.about.ossTitle': 'Open-source notices',
  'settings.about.ossIntro': 'This product uses the following open-source software. Copyright remains with the respective authors.',
  'settings.about.apacheNote': 'Apache-2.0 components require retention of copyright and NOTICE files; full license text is on each project homepage.',
  'settings.about.ossMore': 'Other open-source components and transitive dependencies are used under their respective licenses.',
  'askUser.title': 'Your choice needed',
  'askUser.ok': 'OK',
  'askUser.cancel': 'Cancel',
  'askUser.typeSomething': 'Or type something…',
  'askUser.confirmHint': 'OK = yes, Cancel = no',
  'askUser.other': 'Other / custom',
  'askUser.otherPlaceholder': 'Type your own answer…',
  'askUser.yes': 'Yes',
  'askUser.no': 'No',
  'todo.title': 'Todos',
  'todo.deleteHint': 'Remove task',
  'todo.statusPending': 'Pending',
  'todo.statusInProgress': 'In progress',
  'todo.statusCompleted': 'Completed',
  'todo.statusDeleted': 'Deleted',
  'todo.blockedBy': 'Blocked by {ids}',
  'todo.toggleHint': 'Toggle status',
  'subagent.title': 'Subagents',
  'subagent.status.running': 'Running',
  'subagent.status.queued': 'Queued',
  'subagent.status.completed': 'Completed',
  'subagent.status.failed': 'Failed',
  'subagent.status.cancelled': 'Cancelled',
  'subagent.activeTool': 'Using {tool}',
  'artifact.format.doc': 'Doc',
  'artifact.format.sheet': 'Sheet',
  'artifact.format.app': 'App',
  'artifact.draft': 'Draft',
  'artifact.err.notFound': 'Artifact not found',
  'artifact.action.open': 'Open',
  'artifact.action.saveAs': 'Save as',
  'artifact.sheet.emptyWorkbook': 'Empty workbook',
  'artifact.sheet.previewLimited': 'Preview limited to {rows} rows / {cols} cols (full data is intact; export is not truncated)',
  'artifact.file.noPreview': 'No preview available. Use Open / Save as.',
  'artifact.format.unsupportedPreview': 'This artifact format is not supported for preview',
  'artifact.fidelity.note': 'Includes a fidelity preview of the original (engine-rendered, read-only)',
  'artifact.fidelity.view': 'View fidelity preview',
  'artifact.fidelity.back': 'Back to current content',
  'artifact.fidelity.originalKept': 'Original kept for fidelity PDF export (export re-renders the original layout)',
  'artifact.html.loadFailed': 'Cannot load page content',
  'artifact.html.sourceLabel': 'Page source',
  'artifact.html.sourcePlaceholder': 'Type HTML here…',
  'artifact.html.previewTitle': 'Preview',
  'global.errorTitle': 'Something went wrong',
  'global.errorReload': 'Reload',
  'global.errorResetSettings': 'Reset settings and reload',
  'browser.history': 'History',
  'output.workspace.missingToolchain': 'Node.js needed',
  'output.workspace.missingToolchainBody': 'The slides workspace needs Node.js (20.19+ or 22.12+). Just ask fatiao to install it — the skill has full guidance. Click Retry when it\'s done.',
  'output.workspace.docsLink': 'Documentation',
  'output.workspace.copyInstallCmd': 'Copy install command',
  'output.workspace.title': 'Slides workspace',
  'output.workspace.statusProbing': 'Checking environment…',
  'output.workspace.statusStarting': 'Starting…',
  'output.workspace.statusReady': 'Ready',
  'output.workspace.statusCrashed': 'Failed to start',
  'output.workspace.statusStopped': 'Stopped',
  'output.workspace.statusUnavailable': 'Unavailable',
  'output.workspace.restart': 'Restart',
  'output.workspace.retry': 'Retry',
  'output.workspace.openInBrowser': 'Open in system browser',
  'output.workspace.notAProject': 'This path is not a Fatiao slides project',
  'output.workspace.unsupportedArtifact': 'Legacy slide artifacts (single-file HTML/deck) are no longer supported by the new editor. Regenerate with the workspace.',
  'output.workspace.exportPdf': 'Export PDF',
  'output.workspace.exportPptx': 'Export PPTX',
  'output.workspace.restarts': 'Auto-restarted {n} time(s)',
  'output.workspace.details': 'Failure details',
  'editor.imageTooLarge': 'Single image must be <= {max}MB',
  'editor.imageTotalTooLarge': 'Total images exceed {max}MB',
  "shell.automationDisabled": "Automation plugin is not enabled",
  "shell.pluginPageDisabled": "Plugin page is not enabled",
  "editor.md.cannotLoad": "Cannot load document content",
  "editor.md.placeholder": "Type text…",
  "editor.md.formattingToolbar": "Formatting toolbar",
  "editor.md.undo": "Undo",
  "editor.md.redo": "Redo",
  "editor.md.bold": "Bold",
  "editor.md.italic": "Italic",
  "editor.md.strikethrough": "Strikethrough",
  "editor.md.inlineCode": "Inline code",
  "editor.md.bulletList": "Bullet list",
  "editor.md.numberedList": "Numbered list",
  "editor.md.taskList": "Task list",
  "editor.md.quote": "Quote",
  "editor.md.codeBlock": "Code block",
  "editor.md.table": "Table",
  "editor.md.link": "Link",
  "editor.md.image": "Image",
  "editor.md.horizontalRule": "Horizontal rule",
  "editor.md.documentPlaceholder": "Type document content here…",
  "editor.md.insertLink": "Insert link",
  "editor.md.ok": "OK",
  "editor.md.cancel": "Cancel",
  "editor.md.linkUrl": "Link URL",
  "editor.csv.rowsOverLimit": "{rows} rows including the header, over the {limit}-row limit",
  "editor.csv.overLimit": "Over the {limit}-row limit",
  "editor.csv.keptOriginal": "Kept as the original file",
  "editor.csv.cannotLoad": "Cannot load sheet",
  "editor.csv.insertRow": "Insert row",
  "editor.csv.deleteRow": "Delete row",
  "editor.csv.insertColumn": "Insert column",
  "editor.csv.deleteColumn": "Delete column",
  "editor.exportSaveFailed": "Save failed — export cancelled",
  "editor.imageOnlyNoText": "(image-only, no text layer)",
  "editor.imageOnlyCovered": "(full-page image on every slide, may cover text)",
  "editor.degradation.fonts": "fonts not embedded",
  "editor.degradation.media": "images missing",
  "editor.degradation.raster": "raster fell back to vector",
  "editor.degradation.engine": "render degraded",
  "editor.degraded": "(degraded: {items})",
  "editor.listSeparator": ", ",
  "editor.exportMarkdown": "Export Markdown",
  "editor.exportCurrentSheet": "Export current sheet ({name})",
  "editor.exportCsv": "Export CSV",
  "editor.exportExcel": "Export Excel",
  "editor.exportDocs": "Export Docs",
  "editor.fidelityPreview": "Fidelity preview (read-only)",
  "editor.originalKept": "Original kept (for fidelity PDF export)",
  "chat.topReached": "Top reached",
  "stream.category.tool": "Tool",
  "stream.category.skill": "Skill",
  "stream.category.plugin": "Plugin",
  "stream.category.terminal": "Terminal",
  "stream.category.prompt": "Prompt",
  'nav.library': "Library",
  'library.search': "Search",
  'library.back': "Back",
  'library.group.artifacts': "Artifacts",
  'library.group.media': "Media",
  'library.filter.all': "All",
  'library.filter.documents': "Documents",
  'library.filter.web': "Web",
  'library.filter.images': "Images",
  'library.filter.videos': "Videos",
  'library.filter.podcasts': "Podcasts",
  'library.empty': "No artifacts yet",
  'library.select': "Select",
  'library.cancel': "Cancel",
  'library.delete': "Delete",
  'library.download': "Download",
  'library.rename': "Rename",
  'library.renameTitle': "Rename artifact",
  'library.modified': "Modified {date}",
  'library.deleteConfirm': "Deletes \"{name}\" and the file it owns inside the Library folder. This cannot be undone.",
  'library.deleteConfirmKept': "Unregisters \"{name}\" but keeps the file where it is (it lives outside the Library folder).",
  'library.batchDeleteConfirm': "Deletes {n} items and the files they own inside the Library folder. This cannot be undone.",
  'library.createTemplate': "Help me create a file: ",
  'library.savedCount': "Saved {n} file(s)",
  'library.fileKept': "Files outside the Library were kept; only the rows were unregistered",
  'library.openFailed': "Failed to open",
  'library.view.grid': "Grid",
  'library.view.list': "List",
  'library.actionFailed': "Action failed: {message}",
  'search.open': "Search",
  'search.placeholder': "Search chats...",
  'search.clear': "Clear search",
  'search.close': "Close search",
  'search.loading': "Searching…",
  'search.empty': "No matches",
  'search.error': "Search failed: {message}",
  'search.truncated': "Too many results — showing the first 100",
  'search.more': "Search older content…",
  'search.group.sessions': "Chats",
  'search.group.messages': "Messages",
  'search.group.artifacts': "Artifacts",
  'approval.card.title': 'Confirmation required',
  'approval.card.expiresIn': '{seconds}s left',
  'approval.card.guardianDenied': 'The safety guardian flagged this action as risky',
  'approval.card.oneShotNote': 'This action can only be allowed once',
  'approval.card.denyReasonPlaceholder': 'Reason for denying (optional)',
  'approval.card.allowOnce': 'Allow once',
  'approval.card.allowSession': 'Allow for session',
  'approval.card.allowAlways': 'Always allow',
  'approval.card.deny': 'Deny',
  'settings.approval.title': 'Approval Management',
  'settings.approval.allowTitle': 'Permanent allowlist',
  'settings.approval.denyTitle': 'Permanent denylist',
  'settings.approval.patternEmpty': 'No rules configured',
  'settings.approval.patternPlaceholder': 'Enter a pattern',
  'settings.approval.add': 'Add',
  'settings.approval.remove': 'Remove',
  'settings.approval.policyTitle': 'Smart approval policy and confirmation timeout',
  'settings.approval.smartPolicyLabel': 'Smart Guardian instructions',
  'settings.approval.smartPolicyPlaceholder': 'Describe which actions may be auto-allowed and which need confirmation…',
  'settings.approval.timeoutLabel': 'Confirmation timeout (seconds)',
  'settings.approval.save': 'Save',
  'settings.approval.saved': 'Saved',
  'settings.approval.saveFailed': 'Save failed',
  'settings.approval.memoryTitle': 'Remembered approvals',
  'settings.approval.memoryEmpty': 'No remembered approvals',
  'settings.approval.scopeSession': 'Session',
  'settings.approval.scopeProject': 'Project',
  'settings.approval.revoke': 'Revoke',
  'settings.approval.clearAll': 'Clear all',
  'settings.completionChime': 'Completion chime',
  'settings.completionChimeDesc': 'Play a chime when a task completes.',
  'settings.apiKeys.title': 'API keys',
  'settings.apiKeys.subtitle': 'Use API keys for built-in providers.',
  'settings.apiKeys.configured': 'Configured',
  'settings.apiKeys.notConfigured': 'Not configured',
  'settings.apiKeys.needsEndpoint': 'Needs endpoint',
  'settings.apiKeys.modelCount': '{count} models',
  'settings.apiKeys.configure': 'Configure',
  'settings.apiKeys.collapse': 'Collapse',
  'settings.apiKeys.apiKeyLabel': 'API key',
  'settings.apiKeys.apiKeyPlaceholder': 'Enter API key',
  'settings.apiKeys.apiKeyReplacePlaceholder': 'Saved — leave blank to keep',
  'settings.apiKeys.endpointLabel': 'Endpoint URL',
  'settings.apiKeys.endpointPlaceholder': 'https://<resource>.openai.azure.com',
  'settings.apiKeys.hostLabel': 'Service host',
  'settings.apiKeys.save': 'Save',
  'settings.apiKeys.clear': 'Clear',
  'settings.apiKeys.clearConfirm': 'Clear the saved key?',
  'settings.apiKeys.saved': 'Saved',
  'settings.apiKeys.cleared': 'Cleared',
  'settings.apiKeys.saveFailed': 'Save failed: {message}',
  'settings.apiKeys.clearFailed': 'Clear failed: {message}',
  'settings.apiKeys.loadFailed': 'Failed to load providers: {message}',
  'settings.apiKeys.emptyKeyError': 'Enter an API key',
  'settings.apiKeys.securityNote': 'Keys are stored only in the local encrypted store in the main process and are never shown again.',
  'common.more': "More",
}

const BUILTIN_DICTS: Record<string, Record<string, string>> = {
  zh,
  en,
  'zh-hant': zhHantDict,
  ja: jaDict,
  ko: koDict,
  ru: ruDict,
  vi: viDict,
  ar: arDict,
  es: esDict,
}

export const BUILTIN_LOCALE_IDS = [
  'zh',
  'en',
  'zh-hant',
  'ja',
  'ko',
  'ru',
  'vi',
  'ar',
  'es',
] as const

const overlay = new Map<string, Map<string, string>>()
let localeVersion = 0

// Tavern's nav label is owned by the HOST shell (the pack renders the label
// through shell.nav.item), so every supported UI locale needs a value even
// when the Tavern pack itself only ships zh/en or a locale pack's
// hostLocales.json predates this key. These are the nine `nav.tavern` base
// values; an overlay value from a locale pack still wins in t().
const TAVERN_NAV_LABELS: Record<string, string> = {
  zh: '酒馆',
  en: 'Tavern',
  ja: 'タバーン',
  ko: '선술집',
  ru: 'Таверна',
  vi: 'Quán rượu',
  ar: 'الحانة',
  es: 'Taberna',
  'zh-hant': '酒館',
}

const localeListeners = new Set<() => void>()

function bumpLocales(): void {
  localeVersion++
  for (const cb of localeListeners) cb()
}

export function registerLocaleStrings(locale: string, entries: Record<string, string>): void {
  let m = overlay.get(locale)
  if (!m) {
    m = new Map<string, string>()
    overlay.set(locale, m)
  }
  for (const [k, v] of Object.entries(entries)) m.set(k, v)
  bumpLocales()
}

// Display name of every shipped UI language, keyed by the language being NAMED,
// with one name per UI locale. The old table held only a `zh` and an `en` cell and
// `localeDisplayName()` picked `zh` for a zh UI and `en` for EVERYTHING else, so a
// ja/ko/ru/vi/es/ar/zh-hant UI listed every language in English (MAC-A8-02
// measured "Chinese (Simplified) / English / Japanese" on the ar UI).
//
// The `zh` column deliberately keeps SELF-names (中文, 日本語, Русский, العربية …)
// rather than translated ones: a language picker is how users find their own
// language, and the zh column is what a zh UI has always shown — keeping it also
// keeps `localeDisplayName('ja') === '日本語'` under the default zh locale, which
// i18n.selfcheck pins. Every other column is a real translation of the name.
const LOCALE_DISPLAY_NAMES: Record<string, Record<string, string>> = {
  zh: {
    zh: '中文',
    'zh-hant': '中文（繁體）',
    en: 'English',
    ja: '日本語',
    ko: '한국어',
    ru: 'Русский',
    vi: 'Tiếng Việt',
    ar: 'العربية',
    es: 'Español',
  },
  'zh-hant': {
    zh: '中文（簡體）',
    'zh-hant': '中文（繁體）',
    en: 'English',
    ja: '日文',
    ko: '韓文',
    ru: '俄文',
    vi: '越南文',
    ar: '阿拉伯文',
    es: '西班牙文',
  },
  en: {
    zh: 'Chinese (Simplified)',
    'zh-hant': 'Chinese (Traditional)',
    en: 'English',
    ja: 'Japanese',
    ko: 'Korean',
    ru: 'Russian',
    vi: 'Vietnamese',
    ar: 'Arabic',
    es: 'Spanish',
  },
  ja: {
    zh: '中国語（簡体字）',
    'zh-hant': '中国語（繁体字）',
    en: '英語',
    ja: '日本語',
    ko: '韓国語',
    ru: 'ロシア語',
    vi: 'ベトナム語',
    ar: 'アラビア語',
    es: 'スペイン語',
  },
  ko: {
    zh: '중국어(간체)',
    'zh-hant': '중국어(번체)',
    en: '영어',
    ja: '일본어',
    ko: '한국어',
    ru: '러시아어',
    vi: '베트남어',
    ar: '아랍어',
    es: '스페인어',
  },
  ru: {
    zh: 'Китайский (упрощённый)',
    'zh-hant': 'Китайский (традиционный)',
    en: 'Английский',
    ja: 'Японский',
    ko: 'Корейский',
    ru: 'Русский',
    vi: 'Вьетнамский',
    ar: 'Арабский',
    es: 'Испанский',
  },
  vi: {
    zh: 'Tiếng Trung (Giản thể)',
    'zh-hant': 'Tiếng Trung (Phồn thể)',
    en: 'Tiếng Anh',
    ja: 'Tiếng Nhật',
    ko: 'Tiếng Hàn',
    ru: 'Tiếng Nga',
    vi: 'Tiếng Việt',
    ar: 'Tiếng Ả Rập',
    es: 'Tiếng Tây Ban Nha',
  },
  ar: {
    zh: 'الصينية (المبسطة)',
    'zh-hant': 'الصينية (التقليدية)',
    en: 'الإنجليزية',
    ja: 'اليابانية',
    ko: 'الكورية',
    ru: 'الروسية',
    vi: 'الفيتنامية',
    ar: 'العربية',
    es: 'الإسبانية',
  },
  es: {
    zh: 'Chino (simplificado)',
    'zh-hant': 'Chino (tradicional)',
    en: 'Inglés',
    ja: 'Japonés',
    ko: 'Coreano',
    ru: 'Ruso',
    vi: 'Vietnamita',
    ar: 'Árabe',
    es: 'Español',
  },
}

/**
 * Name column for a live UI locale: exact code first, then the tag family. The
 * family step matters because the setting stores tags like `zh-TW` / `ja-JP`, and
 * a bare `startsWith('zh')` test would show a Traditional UI the Simplified names.
 */
function displayNamesFor(current: string): Record<string, string> | undefined {
  const c = normalizeLocale(current)
  return LOCALE_DISPLAY_NAMES[c] ?? LOCALE_DISPLAY_NAMES[c.split('-')[0]]
}

export function localeDisplayName(code: string): string {
  const raw = String(code || '')
  const lower = raw.trim().toLowerCase().replace(/_/g, '-')
  const base = lower.split('-')[0]
  const knownBase = SUPPORTED_BASE_LOCALES.has(base)
  if (!knownBase && !LOCALE_DISPLAY_NAMES[lower] && !overlay.has(lower)) {
    const o = overlay.get(raw)?.get('settings.langZh') ?? overlay.get(lower)?.get('settings.langZh')
    return typeof o === 'string' && o ? o : raw
  }
  const normalized = normalizeLocale(raw)
  const names = LOCALE_DISPLAY_NAMES[lower] ?? LOCALE_DISPLAY_NAMES[normalized] ?? LOCALE_DISPLAY_NAMES[base]
  if (!names) {
    const o = overlay.get(raw)?.get('settings.langZh') ?? overlay.get(lower)?.get('settings.langZh')
    return typeof o === 'string' && o ? o : raw
  }
  // Column key must be a key present in the display-name table; use the exact
  // table key when we matched one, else the normalized shipped id.
  const columnKey = LOCALE_DISPLAY_NAMES[lower] ? lower : normalized
  return displayNamesFor(getCurrentLocale())?.[columnKey] ?? names.en ?? raw
}

export function resetLocaleOverlays(locales?: string[]): void {
  if (locales && locales.length) {
    for (const l of locales) overlay.delete(l)
  } else {
    overlay.clear()
  }
  bumpLocales()
}

export function listLocales(): string[] {
  const set = new Set<string>(BUILTIN_LOCALE_IDS)
  for (const l of overlay.keys()) set.add(l)
  return Array.from(set)
}

export function subscribeLocales(cb: () => void): () => void {
  localeListeners.add(cb)
  return () => {
    localeListeners.delete(cb)
  }
}

// ── QA-1026 §5: singular/plural copy, without a plural engine ────────────────
//
// `activity.event.requests` ('{n} requests') rendered `1 requests`, and
// `hero.heatmap.summary` rendered `1 tasks · 1 active days`. The plan's rule is
// deliberately ONE line per call site — n === 1 picks the singular key — and
// explicitly forbids an ICU/plural framework. These two selectors ARE that rule,
// exported from here so both call sites (ActivityPage / TaskHeatmap, owned by
// other lanes) resolve to the same key names instead of re-inventing them.
//
// `hero.heatmap.summaryOne` is selected only for the fully-singular sentence
// (one task, one active day, one-day longest streak — a single task forces all
// three), because that is the case the defect was measured on and the case where
// a singular template is grammatical. Mixed counts (e.g. 5 tasks on 1 active day)
// stay on the plural template: fixing every combination would need a plural
// engine, which the plan rules out. Recorded as an open item in the lane report.
export type RequestCountKey = 'activity.event.requestOne' | 'activity.event.requests'
export function requestCountKey(n: number): RequestCountKey {
  return n === 1 ? 'activity.event.requestOne' : 'activity.event.requests'
}

export type HeatmapSummaryKey = 'hero.heatmap.summaryOne' | 'hero.heatmap.summary'
export function heatmapSummaryKey(counts: {
  total: number
  active: number
  longest: number
}): HeatmapSummaryKey {
  const singular = counts.total === 1 && counts.active === 1 && counts.longest === 1
  return singular ? 'hero.heatmap.summaryOne' : 'hero.heatmap.summary'
}

export function t(
  locale: string,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const normalizedLocale = normalizeLocale(locale)
  // Overlay ids are registered lowercase (a pack ships `zh-hant`), but callers
  // legitimately pass BCP-47 casing (`zh-Hant`). An exact-only lookup silently
  // fell through to the en base dict, so a Traditional UI rendered English.
  let str: string | undefined =
    overlay.get(normalizedLocale)?.get(key) ??
    overlay.get(locale)?.get(key) ??
    (typeof locale === 'string' ? overlay.get(locale.toLowerCase())?.get(key) : undefined)
  // Built-in locale dictionaries (all nine shipped locales). A runtime overlay
  // for the requested locale already won above, so Workshop locale packs can
  // still override host keys or supply `plugin.<slug>.*` keys. The built-in `en`
  // dict is the final fallback; there is deliberately NO overlay('zh') fallback
  // step, so non-zh locales never show Chinese plugin labels from a zh-only pack.
  if (str === undefined) str = BUILTIN_DICTS[normalizedLocale]?.[key]
  if (str === undefined) str = (en as Record<string, string>)[key]
  if (str === undefined) str = overlay.get('en')?.get(key)
  // The en base dict is the fallback for every non-zh locale, so resolve the
  // Tavern label from its per-locale map unless a pack overlay supplied it.
  const tavernOverlayHasKey =
    overlay.get(normalizedLocale)?.has(key) ??
    overlay.get(locale)?.has(key) ??
    (typeof locale === 'string' ? overlay.get(locale.toLowerCase())?.has(key) : undefined)
  if (key === 'nav.tavern' && !tavernOverlayHasKey) {
    const code = normalizedLocale
    const localized = TAVERN_NAV_LABELS[code] ?? TAVERN_NAV_LABELS[code.split('-')[0]]
    if (localized) str = localized
  }
  if (str === undefined) return key
  if (vars) {
    // Singular/plural without a new key: `{count, plural, one {X} other {Y}}`
    // picks X for 1 and Y otherwise, then normal `{name}` fills run.
    str = str.replace(
      /\{([A-Za-z0-9_]+),\s*plural,\s*one\s*\{([^{}]*)\}\s*other\s*\{([^{}]*)\}\}/g,
      (_m, name: string, one: string, other: string) => (Number(vars[name]) === 1 ? one : other),
    )
    // Bare step-count copy (older overlays without the plural segment).
    if (
      (key === 'chat.rail.summary' || key === 'chat.rail.summaryNoDuration' || key === 'chat.rail.summaryWithFailure') &&
      Number(vars.count) === 1
    ) {
      str = str.replace(/\bstep\b/g, 'step').replace(/\bsteps\b/g, 'step')
    }
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{${k}}`, String(v))
    }
  }
  return str
}
