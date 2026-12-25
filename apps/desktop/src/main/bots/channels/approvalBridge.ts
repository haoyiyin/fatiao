// bots/channels/approvalBridge.ts — bridge host approval cards to IM channels.
//
// A channel-originated run is not "desktop attended" (`attended` stays false so
// desktop-only ask/vault prompts remain unavailable), but it can still reach a
// human through this bridge. `approvalUi.ts` remains the single source of truth:
// the same requestId is emitted to the desktop card and to the channel, and an
// answer from either side resolves the pending tool. This module only tracks the
// channel-side routing facts (channel/bot/peer), localizes the prompt/receipt
// copy across the nine shipped UI locales, builds platform-neutral buttons and
// parses plain-text / callback replies.

import { createHash } from 'node:crypto'

import {
  getPendingApprovalForSession,
  redactApprovalDisplay,
  respondToApproval,
} from '../../agent/approvalUi'
import { readUiLocale } from '../../agent/uiLocale'
import type { ApprovalChoice, ApprovalRequestView, ApprovalResolveOutcome } from '../../agent/types'

export type ApprovalLocale =
  | 'zh'
  | 'zh-hant'
  | 'en'
  | 'ja'
  | 'ko'
  | 'ru'
  | 'vi'
  | 'ar'
  | 'es'

const PRIMARY_LOCALES = new Set<ApprovalLocale>(['en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es'])

export function resolveApprovalLocale(raw?: string | null): ApprovalLocale {
  const source = raw === undefined ? readUiLocale() : raw
  const normalized = String(source ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
  if (!normalized) return 'zh'
  if (
    normalized === 'zh-hant' ||
    normalized === 'zh-tw' ||
    normalized === 'zh-hk' ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-hant-') ||
    normalized.startsWith('zh-tw-') ||
    normalized.startsWith('zh-hk-') ||
    normalized.startsWith('zh-mo-')
  ) {
    return 'zh-hant'
  }
  if (
    normalized === 'zh' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-sg' ||
    normalized === 'zh-hans' ||
    normalized.startsWith('zh-cn-') ||
    normalized.startsWith('zh-sg-') ||
    normalized.startsWith('zh-hans-')
  ) {
    return 'zh'
  }
  const primary = normalized.split('-')[0] as ApprovalLocale
  if (PRIMARY_LOCALES.has(primary)) return primary
  return 'en'
}

interface ApprovalCopy {
  header: string
  toolLabel: string
  actionLabel: string
  reasonLabel: string
  replyPlain: string
  replyButtons: string
  onceOption: string
  sessionOption: string
  alwaysOption: string
  denyOption: string
  footer: string
  defaultTitle: string
  buttonOnce: string
  buttonSession: string
  buttonAlways: string
  buttonDeny: string
  unsupportTips: string
  approvedOnce: string
  approvedSession: string
  approvedAlways: string
  denied: string
  expired: string
  reminder: string
  timeout: string
  desktopApproved: string
  desktopDenied: string
}

const APPROVAL_COPY: Record<ApprovalLocale, ApprovalCopy> = {
  zh: {
    header: '需要审批：{title}',
    toolLabel: '工具：{value}',
    actionLabel: '操作：{value}',
    reasonLabel: '说明：{value}',
    replyPlain: '请回复：',
    replyButtons: '请点击下方按钮，或回复：',
    onceOption: '1 或 允许 — 仅本次允许',
    sessionOption: '2 或 本会话允许 — 本会话内允许',
    alwaysOption: '3 或 始终允许 — 加入永久允许',
    denyOption: '0 或 拒绝 — 拒绝（可附原因，如：拒绝 不要修改）',
    footer: '也可在发条桌面端弹窗中点击处理（超时将自动拒绝）。',
    defaultTitle: '操作',
    buttonOnce: '本次允许',
    buttonSession: '本会话允许',
    buttonAlways: '始终允许',
    buttonDeny: '拒绝',
    unsupportTips: '当前客户端不支持按钮，请直接回复数字 1/2/3/0。',
    approvedOnce: '已允许（本次），继续执行。',
    approvedSession: '已允许（本会话），继续执行。',
    approvedAlways: '已加入始终允许，继续执行。',
    denied: '已拒绝该操作，已通知继续处理。',
    expired: '该审批已失效，请重新发起操作。',
    reminder:
      '当前有待审批操作，请先回复 1（允许）或 0（拒绝），也可在发条桌面端弹窗中处理，或发送 /stop 取消。',
    timeout: '审批已超时，已自动拒绝。',
    desktopApproved: '已在桌面端通过审批，继续执行。',
    desktopDenied: '已在桌面端拒绝审批。',
  },
  'zh-hant': {
    header: '需要審批：{title}',
    toolLabel: '工具：{value}',
    actionLabel: '操作：{value}',
    reasonLabel: '說明：{value}',
    replyPlain: '請回覆：',
    replyButtons: '請點擊下方按鈕，或回覆：',
    onceOption: '1 或 允許 — 僅本次允許',
    sessionOption: '2 或 本工作階段允許 — 本工作階段內允許',
    alwaysOption: '3 或 始終允許 — 加入永久允許',
    denyOption: '0 或 拒絕 — 拒絕（可附原因，如：拒絕 不要修改）',
    footer: '也可在發條桌面端視窗中點擊處理（逾時將自動拒絕）。',
    defaultTitle: '操作',
    buttonOnce: '本次允許',
    buttonSession: '本工作階段',
    buttonAlways: '始終允許',
    buttonDeny: '拒絕',
    unsupportTips: '目前用戶端不支援按鈕，請直接回覆數字 1/2/3/0。',
    approvedOnce: '已允許（本次），繼續執行。',
    approvedSession: '已允許（本工作階段），繼續執行。',
    approvedAlways: '已加入始終允許，繼續執行。',
    denied: '已拒絕該操作，已通知繼續處理。',
    expired: '該審批已失效，請重新發起操作。',
    reminder:
      '目前有待審批操作，請先回覆 1（允許）或 0（拒絕），也可在發條桌面端視窗中處理，或傳送 /stop 取消。',
    timeout: '審批已逾時，已自動拒絕。',
    desktopApproved: '已在桌面端通過審批，繼續執行。',
    desktopDenied: '已在桌面端拒絕審批。',
  },
  en: {
    header: 'Approval required: {title}',
    toolLabel: 'Tool: {value}',
    actionLabel: 'Action: {value}',
    reasonLabel: 'Reason: {value}',
    replyPlain: 'Reply with:',
    replyButtons: 'Tap a button below, or reply:',
    onceOption: '1 or Allow — allow once',
    sessionOption: '2 or Session — allow for this session',
    alwaysOption: '3 or Always — allow permanently',
    denyOption: '0 or Deny — deny (you may add a reason, e.g. Deny do not modify)',
    footer: 'You can also approve in the Fatiao desktop popup (times out to deny).',
    defaultTitle: 'action',
    buttonOnce: 'Allow once',
    buttonSession: 'Session',
    buttonAlways: 'Always',
    buttonDeny: 'Deny',
    unsupportTips: 'Buttons are not supported on this client. Reply with 1/2/3/0 instead.',
    approvedOnce: 'Allowed for this time. Continuing.',
    approvedSession: 'Allowed for this session. Continuing.',
    approvedAlways: 'Added to always-allow. Continuing.',
    denied: 'Denied. The agent has been notified to continue.',
    expired: 'This approval has expired. Please start the action again.',
    reminder:
      'There is a pending approval. Reply 1 (allow) or 0 (deny) first, or use the Fatiao desktop popup, or send /stop to cancel.',
    timeout: 'The approval timed out and was denied automatically.',
    desktopApproved: 'Approved on desktop. Continuing.',
    desktopDenied: 'Denied on desktop.',
  },
  ja: {
    header: '承認が必要です：{title}',
    toolLabel: 'ツール：{value}',
    actionLabel: '操作：{value}',
    reasonLabel: '理由：{value}',
    replyPlain: '返信してください：',
    replyButtons: '下のボタンをタップするか、返信してください：',
    onceOption: '1 または 許可 — 今回のみ許可',
    sessionOption: '2 または セッション — このセッション内で許可',
    alwaysOption: '3 または 常に許可 — 永続的に許可',
    denyOption: '0 または 拒否 — 拒否（理由を添えられます。例：拒否 変更しないで）',
    footer: 'Fatiao デスクトップのポップアップでも処理できます（タイムアウトで自動拒否）。',
    defaultTitle: '操作',
    buttonOnce: '今回のみ許可',
    buttonSession: 'セッション内',
    buttonAlways: '常に許可',
    buttonDeny: '拒否',
    unsupportTips: 'このクライアントはボタンに対応していません。1/2/3/0 を返信してください。',
    approvedOnce: '今回のみ許可しました。続行します。',
    approvedSession: 'このセッション内で許可しました。続行します。',
    approvedAlways: '常に許可に追加しました。続行します。',
    denied: '拒否しました。続行するよう通知済みです。',
    expired: 'この承認は無効になりました。操作をやり直してください。',
    reminder:
      '承認待ちの操作があります。先に 1（許可）または 0（拒否）を返信するか、Fatiao デスクトップのポップアップで処理するか、/stop を送信してキャンセルしてください。',
    timeout: '承認がタイムアウトしたため、自動的に拒否しました。',
    desktopApproved: 'デスクトップで承認されました。続行します。',
    desktopDenied: 'デスクトップで拒否されました。',
  },
  ko: {
    header: '승인이 필요합니다: {title}',
    toolLabel: '도구: {value}',
    actionLabel: '작업: {value}',
    reasonLabel: '사유: {value}',
    replyPlain: '응답해 주세요:',
    replyButtons: '아래 버튼을 누르거나 응답해 주세요:',
    onceOption: '1 또는 허용 — 이번만 허용',
    sessionOption: '2 또는 세션 — 이 세션에서 허용',
    alwaysOption: '3 또는 항상 — 항상 허용',
    denyOption: '0 또는 거부 — 거부 (사유 추가 가능, 예: 거부 수정하지 마)',
    footer: 'Fatiao 데스크톱 팝업에서도 처리할 수 있습니다 (시간 초과 시 자동 거부).',
    defaultTitle: '작업',
    buttonOnce: '이번만 허용',
    buttonSession: '세션 허용',
    buttonAlways: '항상 허용',
    buttonDeny: '거부',
    unsupportTips: '이 클라이언트는 버튼을 지원하지 않습니다. 1/2/3/0을 응답해 주세요.',
    approvedOnce: '이번 한 번 허용했습니다. 계속 진행합니다.',
    approvedSession: '이 세션에서 허용했습니다. 계속 진행합니다.',
    approvedAlways: '항상 허용에 추가했습니다. 계속 진행합니다.',
    denied: '거부했습니다. 계속 진행하도록 알렸습니다.',
    expired: '이 승인이 만료되었습니다. 작업을 다시 시작해 주세요.',
    reminder:
      '승인 대기 중인 작업이 있습니다. 먼저 1(허용) 또는 0(거부)을 응답하거나 Fatiao 데스크톱 팝업에서 처리하거나 /stop을 보내 취소하세요.',
    timeout: '승인 시간이 초과되어 자동으로 거부했습니다.',
    desktopApproved: '데스크톱에서 승인되었습니다. 계속 진행합니다.',
    desktopDenied: '데스크톱에서 거부되었습니다.',
  },
  ru: {
    header: 'Требуется подтверждение: {title}',
    toolLabel: 'Инструмент: {value}',
    actionLabel: 'Действие: {value}',
    reasonLabel: 'Причина: {value}',
    replyPlain: 'Ответьте:',
    replyButtons: 'Нажмите кнопку ниже или ответьте:',
    onceOption: '1 или Разрешить — один раз',
    sessionOption: '2 или Сессия — разрешить в этой сессии',
    alwaysOption: '3 или Всегда — разрешить навсегда',
    denyOption: '0 или Отклонить — отклонить (можно указать причину, напр.: Отклонить не изменять)',
    footer: 'Также можно подтвердить во всплывающем окне Fatiao на компьютере (по истечении времени — автоматический отказ).',
    defaultTitle: 'действие',
    buttonOnce: 'Один раз',
    buttonSession: 'На сессию',
    buttonAlways: 'Всегда',
    buttonDeny: 'Отклонить',
    unsupportTips: 'Этот клиент не поддерживает кнопки. Ответьте 1/2/3/0.',
    approvedOnce: 'Разрешено один раз. Продолжаю.',
    approvedSession: 'Разрешено в этой сессии. Продолжаю.',
    approvedAlways: 'Добавлено в «Всегда разрешать». Продолжаю.',
    denied: 'Отклонено. Агент уведомлён и продолжает.',
    expired: 'Это подтверждение устарело. Запустите действие заново.',
    reminder:
      'Есть ожидающее подтверждение. Сначала ответьте 1 (разрешить) или 0 (отклонить), либо обработайте его в окне Fatiao на компьютере, либо отправьте /stop для отмены.',
    timeout: 'Время подтверждения истекло, автоматически отклонено.',
    desktopApproved: 'Подтверждено на компьютере. Продолжаю.',
    desktopDenied: 'Отклонено на компьютере.',
  },
  vi: {
    header: 'Cần phê duyệt: {title}',
    toolLabel: 'Công cụ: {value}',
    actionLabel: 'Hành động: {value}',
    reasonLabel: 'Lý do: {value}',
    replyPlain: 'Hãy trả lời:',
    replyButtons: 'Nhấn nút bên dưới hoặc trả lời:',
    onceOption: '1 hoặc Cho phép — chỉ lần này',
    sessionOption: '2 hoặc Phiên — cho phép trong phiên này',
    alwaysOption: '3 hoặc Luôn cho — cho phép vĩnh viễn',
    denyOption: '0 hoặc Từ chối — từ chối (có thể nêu lý do, vd: Từ chối đừng sửa)',
    footer: 'Bạn cũng có thể xử lý trong cửa sổ Fatiao trên máy tính (hết thời hạn sẽ tự động từ chối).',
    defaultTitle: 'hành động',
    buttonOnce: 'Lần này',
    buttonSession: 'Phiên này',
    buttonAlways: 'Luôn cho',
    buttonDeny: 'Từ chối',
    unsupportTips: 'Máy khách này không hỗ trợ nút. Hãy trả lời 1/2/3/0.',
    approvedOnce: 'Đã cho phép lần này. Tiếp tục.',
    approvedSession: 'Đã cho phép trong phiên này. Tiếp tục.',
    approvedAlways: 'Đã thêm vào luôn cho phép. Tiếp tục.',
    denied: 'Đã từ chối. Đã thông báo để tiếp tục xử lý.',
    expired: 'Phê duyệt này đã hết hiệu lực. Hãy chạy lại thao tác.',
    reminder:
      'Đang có thao tác chờ phê duyệt. Hãy trả lời 1 (cho phép) hoặc 0 (từ chối) trước, hoặc xử lý trong cửa sổ Fatiao trên máy tính, hoặc gửi /stop để hủy.',
    timeout: 'Phê duyệt đã hết thời hạn và bị tự động từ chối.',
    desktopApproved: 'Đã phê duyệt trên máy tính. Tiếp tục.',
    desktopDenied: 'Đã từ chối trên máy tính.',
  },
  ar: {
    header: 'مطلوب موافقة: {title}',
    toolLabel: 'الأداة: {value}',
    actionLabel: 'الإجراء: {value}',
    reasonLabel: 'السبب: {value}',
    replyPlain: 'يرجى الرد:',
    replyButtons: 'اضغط على زر أدناه أو الرد:',
    onceOption: '1 أو سماح — مرة واحدة',
    sessionOption: '2 أو الجلسة — السماح لهذه الجلسة',
    alwaysOption: '3 أو دائماً — السماح دائماً',
    denyOption: '0 أو رفض — رفض (يمكن إضافة سبب، مثل: رفض لا تعدّل)',
    footer: 'يمكنك أيضاً المعالجة من نافذة Fatiao على سطح المكتب (سيُرفض تلقائياً عند انتهاء الوقت).',
    defaultTitle: 'إجراء',
    buttonOnce: 'مرة واحدة',
    buttonSession: 'للجلسة',
    buttonAlways: 'دائماً',
    buttonDeny: 'رفض',
    unsupportTips: 'هذا العميل لا يدعم الأزرار. يرجى الرد بـ 1/2/3/0.',
    approvedOnce: 'تم السماح مرة واحدة. متابعة.',
    approvedSession: 'تم السماح لهذه الجلسة. متابعة.',
    approvedAlways: 'تمت الإضافة إلى السماح الدائم. متابعة.',
    denied: 'تم الرفض. تم إعلام الوكيل للمتابعة.',
    expired: 'انتهت صلاحية هذه الموافقة. يرجى إعادة بدء الإجراء.',
    reminder:
      'هناك إجراء بانتظار الموافقة. يرجى الرد بـ 1 (سماح) أو 0 (رفض) أولاً، أو المعالجة من نافذة Fatiao على سطح المكتب، أو إرسال /stop للإلغاء.',
    timeout: 'انتهى وقت الموافقة وتم الرفض تلقائياً.',
    desktopApproved: 'تمت الموافقة على سطح المكتب. متابعة.',
    desktopDenied: 'تم الرفض على سطح المكتب.',
  },
  es: {
    header: 'Se requiere aprobación: {title}',
    toolLabel: 'Herramienta: {value}',
    actionLabel: 'Acción: {value}',
    reasonLabel: 'Motivo: {value}',
    replyPlain: 'Responde:',
    replyButtons: 'Toca un botón abajo o responde:',
    onceOption: '1 o Permitir — permitir una vez',
    sessionOption: '2 o Sesión — permitir en esta sesión',
    alwaysOption: '3 o Siempre — permitir siempre',
    denyOption: '0 o Denegar — denegar (puedes añadir un motivo, ej.: Denegar no modificar)',
    footer: 'También puedes resolverlo en la ventana de Fatiao de escritorio (al caducar se deniega automáticamente).',
    defaultTitle: 'acción',
    buttonOnce: 'Una vez',
    buttonSession: 'Sesión',
    buttonAlways: 'Siempre',
    buttonDeny: 'Denegar',
    unsupportTips: 'Este cliente no admite botones. Responde 1/2/3/0.',
    approvedOnce: 'Permitido esta vez. Continuando.',
    approvedSession: 'Permitido en esta sesión. Continuando.',
    approvedAlways: 'Añadido a permitir siempre. Continuando.',
    denied: 'Denegado. Se ha avisado para continuar.',
    expired: 'Esta aprobación ha caducado. Vuelve a iniciar la acción.',
    reminder:
      'Hay una aprobación pendiente. Responde primero 1 (permitir) o 0 (denegar), o resuélvela en la ventana de Fatiao de escritorio, o envía /stop para cancelar.',
    timeout: 'La aprobación caducó y se denegó automáticamente.',
    desktopApproved: 'Aprobado en el escritorio. Continuando.',
    desktopDenied: 'Denegado en el escritorio.',
  },
}

export interface ChannelApprovalRegistration {
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  request: ApprovalRequestView
}

export interface ChannelApprovalEntry {
  requestId: string
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  allowSession: boolean
  allowPermanent: boolean
  title: string
  answeredFromChannel: boolean
  answeredViaAction?: boolean
  meta?: Record<string, unknown>
}

export interface ChannelApprovalReplyArgs {
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  text: string
  locale?: string
}

export interface ChannelApprovalReplyResult {
  handled: boolean
  resolved?: boolean
  replyText?: string
}

export interface ChannelApprovalActionArgs {
  sessionId: string
  channel: string
  botId: string
  peerKey: string
  callbackData?: string
  requestId?: string
  choice?: ApprovalChoice
  reason?: string
  locale?: string
}

export interface ChannelApprovalActionResult extends ChannelApprovalReplyResult {
  requestId?: string
  meta?: Record<string, unknown>
  answeredViaAction?: boolean
  /** Machine-readable outcome for channel callback UI handling. */
  outcome?: 'resolved' | 'expired'
  /** True when no pending approval was newly resolved by this callback. */
  expired?: boolean
}

export interface ChannelApprovalButton {
  choice: ApprovalChoice
  label: string
  visitedLabel: string
  callbackData: string
  replyCommand: '1' | '2' | '3' | '0'
  style: 'primary' | 'secondary' | 'danger'
  unsupportTips: string
}

export type ParsedChannelApprovalReply =
  | { matched: true; choice: ApprovalChoice; reason?: string }
  | { matched: false }

const entries = new Map<string, ChannelApprovalEntry>()
const queues = new Map<string, string[]>()
const requestToToken = new Map<string, string>()
const tokenToRequest = new Map<string, string>()
const MESSAGE_META_MAX = 256
const messageMetaByRequest = new Map<string, Record<string, unknown>>()
let tokenCounter = 0

function isDirectToken(requestId: string): boolean {
  if (!requestId) return false
  // Printable ASCII without whitespace; standard UUIDs are 36 bytes.
  if (!/^[\x21-\x7e]+$/.test(requestId)) return false
  return Buffer.byteLength(requestId, 'utf8') <= 56
}

function ensureTokenForRequest(requestId: string): string {
  const key = String(requestId || '')
  if (!key) return ''
  const mapped = requestToToken.get(key)
  if (mapped) return mapped
  if (isDirectToken(key)) return key
  let token = ''
  do {
    tokenCounter += 1
    token = `t${createHash('sha1').update(`${key}:${tokenCounter}`).digest('hex').slice(0, 16)}`
  } while (tokenToRequest.has(token) && tokenToRequest.get(token) !== key)
  requestToToken.set(key, token)
  tokenToRequest.set(token, key)
  return token
}

function resolveRequestIdFromToken(token: string): string {
  const t = String(token || '')
  return tokenToRequest.get(t) ?? t
}

function forgetRequestToken(requestId: string): void {
  const token = requestToToken.get(requestId)
  if (!token) return
  requestToToken.delete(requestId)
  if (tokenToRequest.get(token) === requestId) tokenToRequest.delete(token)
}

const CHOICE_CODE: Record<ApprovalChoice, string> = {
  once: 'o',
  session: 's',
  always: 'a',
  deny: 'd',
}

const CODE_CHOICE: Record<string, ApprovalChoice> = {
  o: 'once',
  s: 'session',
  a: 'always',
  d: 'deny',
}

const REPLY_COMMAND: Record<ApprovalChoice, '1' | '2' | '3' | '0'> = {
  once: '1',
  session: '2',
  always: '3',
  deny: '0',
}

const BUTTON_STYLE: Record<ApprovalChoice, 'primary' | 'secondary' | 'danger'> = {
  once: 'primary',
  session: 'secondary',
  always: 'secondary',
  deny: 'danger',
}

function localeCopy(locale?: string | null): ApprovalCopy {
  return APPROVAL_COPY[resolveApprovalLocale(locale)]
}

function buttonLabel(copy: ApprovalCopy, choice: ApprovalChoice): string {
  const raw =
    choice === 'once'
      ? copy.buttonOnce
      : choice === 'session'
        ? copy.buttonSession
        : choice === 'always'
          ? copy.buttonAlways
          : copy.buttonDeny
  // QQ render_data.label / visited_label hard limit is 10 characters.
  return Array.from(raw).slice(0, 10).join('').slice(0, 10)
}

function confirmationFor(copy: ApprovalCopy, choice: ApprovalChoice): string {
  if (choice === 'deny') return copy.denied
  if (choice === 'session') return copy.approvedSession
  if (choice === 'always') return copy.approvedAlways
  return copy.approvedOnce
}

function effectiveChoiceFor(entry: ChannelApprovalEntry, choice: ApprovalChoice): ApprovalChoice {
  if (choice === 'session' && !entry.allowSession) return 'once'
  if (choice === 'always' && !entry.allowPermanent) return 'once'
  return choice
}

export function registerChannelApproval(input: ChannelApprovalRegistration): void {
  const request = input?.request
  const requestId = typeof request?.requestId === 'string' ? request.requestId : ''
  const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
  if (!requestId || !sessionId) return
  if (entries.has(requestId)) return
  ensureTokenForRequest(requestId)
  const entry: ChannelApprovalEntry = {
    requestId,
    sessionId,
    channel: String(input.channel || ''),
    botId: String(input.botId || ''),
    peerKey: String(input.peerKey || ''),
    allowSession: request.allowSession === true,
    allowPermanent: request.allowPermanent === true,
    title: String(request.title || request.toolName || ''),
    answeredFromChannel: false,
  }
  entries.set(requestId, entry)
  const queue = queues.get(sessionId) || []
  queue.push(requestId)
  queues.set(sessionId, queue)
}

export function setChannelApprovalMessageMeta(
  requestId: string,
  meta: Record<string, unknown>,
): void {
  const key = String(requestId || '')
  if (!key) return
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return
  const copy = { ...meta }
  if (!messageMetaByRequest.has(key) && messageMetaByRequest.size >= MESSAGE_META_MAX) {
    const oldest = messageMetaByRequest.keys().next().value
    if (oldest !== undefined) messageMetaByRequest.delete(oldest)
  }
  messageMetaByRequest.set(key, copy)
  const entry = entries.get(key)
  if (entry) entry.meta = copy
}

export function takeChannelApprovalMessageMeta(
  requestId: string,
): Record<string, unknown> | undefined {
  const key = String(requestId || '')
  if (!key) return undefined
  const meta = messageMetaByRequest.get(key)
  if (meta === undefined) return undefined
  messageMetaByRequest.delete(key)
  return meta
}

export function clearChannelApproval(
  requestId: string,
): {
  answeredFromChannel: boolean
  answeredViaAction?: boolean
  meta?: Record<string, unknown>
} | null {
  const key = String(requestId || '')
  const entry = entries.get(key)
  if (!entry) return null
  entries.delete(key)
  forgetRequestToken(key)
  const queue = queues.get(entry.sessionId)
  if (queue) {
    const idx = queue.indexOf(key)
    if (idx >= 0) queue.splice(idx, 1)
    if (queue.length === 0) queues.delete(entry.sessionId)
  }
  const result: {
    answeredFromChannel: boolean
    answeredViaAction?: boolean
    meta?: Record<string, unknown>
  } = {
    answeredFromChannel: entry.answeredFromChannel,
  }
  if (entry.answeredViaAction === true) result.answeredViaAction = true
  if (entry.meta !== undefined) result.meta = entry.meta
  return result
}

export function clearSessionChannelApprovals(sessionId: string): void {
  const key = String(sessionId || '')
  const queue = queues.get(key)
  if (!queue) return
  for (const requestId of queue) {
    entries.delete(requestId)
    forgetRequestToken(requestId)
  }
  queues.delete(key)
}

export function __resetChannelApprovalBridgeForTest(): void {
  entries.clear()
  queues.clear()
  requestToToken.clear()
  tokenToRequest.clear()
  messageMetaByRequest.clear()
  tokenCounter = 0
}

function singleLine(text: string, maxChars: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

function escapeMarkdown(text: string): string {
  return String(text ?? '').replace(/([\\`*_{}\[\]()#+\-.!~>|])/g, '\\$1')
}

function requestFields(request: ApprovalRequestView) {
  const toolName = singleLine(redactApprovalDisplay(request?.toolName || ''), 120)
  const title = singleLine(redactApprovalDisplay(request?.title || request?.toolName || ''), 120)
  const operationRaw =
    typeof request?.command === 'string' && request.command.trim()
      ? request.command
      : typeof request?.target === 'string'
        ? request.target
        : ''
  const operation = singleLine(redactApprovalDisplay(operationRaw), 220)
  const reasonRaw =
    typeof request?.oneShotReason === 'string' && request.oneShotReason.trim()
      ? request.oneShotReason
      : typeof request?.guardianReason === 'string'
        ? request.guardianReason
        : ''
  const reason = singleLine(redactApprovalDisplay(reasonRaw), 220)
  return { toolName, title, operation, reason }
}

export function formatChannelApprovalPrompt(
  request: ApprovalRequestView,
  locale?: string,
  opts?: { interactiveButtons?: boolean },
): string {
  const copy = localeCopy(locale)
  const { toolName, title, operation, reason } = requestFields(request)
  const heading = title || toolName || copy.defaultTitle

  const lines: string[] = []
  lines.push(copy.header.replace('{title}', heading))
  if (toolName) lines.push(copy.toolLabel.replace('{value}', toolName))
  if (operation) lines.push(copy.actionLabel.replace('{value}', operation))
  if (reason) lines.push(copy.reasonLabel.replace('{value}', reason))
  lines.push(opts?.interactiveButtons === true ? copy.replyButtons : copy.replyPlain)
  lines.push(copy.onceOption)
  if (request?.allowSession === true) lines.push(copy.sessionOption)
  if (request?.allowPermanent === true) lines.push(copy.alwaysOption)
  lines.push(copy.denyOption)
  lines.push(copy.footer)
  return lines.join('\n')
}

export function formatChannelApprovalMarkdown(
  request: ApprovalRequestView,
  locale?: string,
): string {
  const copy = localeCopy(locale)
  const { toolName, title, operation, reason } = requestFields(request)
  const heading = title || toolName || copy.defaultTitle

  const lines: string[] = []
  lines.push(`**${copy.header.replace('{title}', escapeMarkdown(heading))}**`)
  if (toolName) lines.push(copy.toolLabel.replace('{value}', escapeMarkdown(toolName)))
  if (operation) lines.push(copy.actionLabel.replace('{value}', escapeMarkdown(operation)))
  if (reason) lines.push(copy.reasonLabel.replace('{value}', escapeMarkdown(reason)))
  lines.push(copy.replyButtons)
  lines.push(copy.onceOption)
  if (request?.allowSession === true) lines.push(copy.sessionOption)
  if (request?.allowPermanent === true) lines.push(copy.alwaysOption)
  lines.push(copy.denyOption)
  lines.push(copy.footer)
  return lines.join('\n')
}

export function formatChannelApprovalResolved(
  outcome: ApprovalResolveOutcome,
  locale?: string,
): string {
  const copy = localeCopy(locale)
  if (outcome === 'timeout') return copy.timeout
  if (
    outcome === 'approved_once' ||
    outcome === 'approved_session' ||
    outcome === 'approved_always'
  ) {
    return copy.desktopApproved
  }
  if (outcome === 'denied') return copy.desktopDenied
  return ''
}

export function buildChannelApprovalButtons(
  request: ApprovalRequestView,
  locale?: string,
): ChannelApprovalButton[] {
  const copy = localeCopy(locale)
  const token = ensureTokenForRequest(String(request?.requestId || ''))
  const build = (choice: ApprovalChoice): ChannelApprovalButton => {
    const label = buttonLabel(copy, choice)
    return {
      choice,
      label,
      visitedLabel: label,
      callbackData: `ap:${CHOICE_CODE[choice]}:${token}`,
      replyCommand: REPLY_COMMAND[choice],
      style: BUTTON_STYLE[choice],
      unsupportTips: copy.unsupportTips,
    }
  }
  const buttons: ChannelApprovalButton[] = [build('once')]
  if (request?.allowSession === true) buttons.push(build('session'))
  if (request?.allowPermanent === true) buttons.push(build('always'))
  buttons.push(build('deny'))
  return buttons
}

export function parseApprovalCallbackData(
  data: string,
): { choice: ApprovalChoice; token: string } | null {
  const raw = String(data ?? '').trim()
  const match = /^ap:([osad]):(.+)$/u.exec(raw)
  if (!match) return null
  const choice = CODE_CHOICE[match[1]]
  const token = match[2]
  if (!choice || !token) return null
  return { choice, token }
}

const ONCE_REPLIES = new Set([
  '1',
  '允许',
  '本次允许',
  '本次允許',
  '允許',
  '允许一次',
  '同意',
  '批准',
  '通过',
  '放行',
  '确认',
  '好',
  '好的',
  '可以',
  '行',
  'y',
  'yes',
  'ok',
  'allow',
  'approve',
  '/approve',
  '/allow',
  '/yes',
])

const SESSION_REPLIES = new Set([
  '2',
  '本会话允许',
  '会话允许',
  '本会话',
  '本次会话允许',
  '本工作階段允許',
  '本工作階段',
  'session',
  '/approve session',
  '/session',
  'approve session',
])

const ALWAYS_REPLIES = new Set([
  '3',
  '始终允许',
  '永久允许',
  '总是允许',
  '始終允許',
  'always',
  '/approve always',
  '/always',
  'approve always',
])

const DENY_REPLIES = new Set([
  '0',
  '拒绝',
  '拒絕',
  '不同意',
  '不允许',
  '不允許',
  '不通过',
  '否',
  '不',
  '取消',
  'n',
  'no',
  'deny',
  'reject',
  '/deny',
  '/reject',
  '/no',
])

const DENY_PREFIXES = [
  '不同意',
  '不允许',
  '不允許',
  '不通过',
  '拒绝',
  '拒絕',
  '取消',
  '否',
  '不',
  '/deny',
  '/reject',
  '/no',
  'deny',
  'reject',
  'no',
  'n',
  '0',
].sort((a, b) => b.length - a.length)

export function parseChannelApprovalReply(
  text: string,
  opts: { allowSession: boolean; allowPermanent: boolean },
): ParsedChannelApprovalReply {
  void opts
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!normalized) return { matched: false }
  const lower = normalized.toLowerCase()
  const candidate = lower.replace(/[。.!！?？,，;；]+$/u, '').trim()

  if (SESSION_REPLIES.has(candidate)) return { matched: true, choice: 'session' }
  if (ALWAYS_REPLIES.has(candidate)) return { matched: true, choice: 'always' }
  if (DENY_REPLIES.has(candidate)) return { matched: true, choice: 'deny' }
  if (ONCE_REPLIES.has(candidate)) return { matched: true, choice: 'once' }

  for (const prefix of DENY_PREFIXES) {
    if (!lower.startsWith(prefix)) continue
    const rest = normalized.slice(prefix.length)
    const m = /^[\s：:]+(.*)$/u.exec(rest)
    if (!m) continue
    const reason = m[1].trim()
    return { matched: true, choice: 'deny', ...(reason ? { reason } : {}) }
  }
  return { matched: false }
}

function earliestEntry(sessionId: string): ChannelApprovalEntry | null {
  const queue = queues.get(sessionId)
  if (!queue || queue.length === 0) return null
  for (const requestId of queue) {
    const entry = entries.get(requestId)
    if (entry) return entry
  }
  return null
}

export function tryHandleChannelApprovalReply(
  args: ChannelApprovalReplyArgs,
): ChannelApprovalReplyResult {
  const sessionId = String(args?.sessionId || '')
  if (!sessionId) return { handled: false }
  const copy = localeCopy(args?.locale)
  const entry = earliestEntry(sessionId)
  if (!entry) return { handled: false }

  const pending = getPendingApprovalForSession(sessionId)
  if (!pending || pending.requestId !== entry.requestId) {
    clearChannelApproval(entry.requestId)
    return { handled: false }
  }

  if (
    entry.channel !== String(args.channel || '') ||
    entry.botId !== String(args.botId || '') ||
    entry.peerKey !== String(args.peerKey || '')
  ) {
    return { handled: false }
  }

  const text = String(args.text ?? '')
  const trimmed = text.trim()
  if (!trimmed) return { handled: false }
  const command = trimmed.toLowerCase().split(/\s+/)[0]
  if (['/stop', '/help', '/status', '/new', '/reset'].includes(command)) {
    return { handled: false }
  }

  const parsed = parseChannelApprovalReply(text, {
    allowSession: entry.allowSession,
    allowPermanent: entry.allowPermanent,
  })
  if (parsed.matched) {
    entry.answeredFromChannel = true
    const res = respondToApproval({
      requestId: entry.requestId,
      choice: parsed.choice,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
    })
    if (res.ok) {
      const effectiveChoice = effectiveChoiceFor(entry, parsed.choice)
      return {
        handled: true,
        resolved: true,
        replyText: confirmationFor(copy, effectiveChoice),
      }
    }
    return { handled: true, resolved: false, replyText: copy.expired }
  }

  return {
    handled: true,
    resolved: false,
    replyText: copy.reminder,
  }
}

export function tryHandleChannelApprovalAction(
  args: ChannelApprovalActionArgs,
): ChannelApprovalActionResult {
  const sessionId = String(args?.sessionId || '')
  const channel = String(args?.channel || '')
  const botId = String(args?.botId || '')
  const peerKey = String(args?.peerKey || '')
  const copy = localeCopy(args?.locale)

  let targetRequestId = ''
  let choice: ApprovalChoice | null = null

  const callbackData = typeof args?.callbackData === 'string' ? args.callbackData : ''
  const parsedCallback = callbackData ? parseApprovalCallbackData(callbackData) : null
  if (parsedCallback) {
    targetRequestId = resolveRequestIdFromToken(parsedCallback.token)
    choice = parsedCallback.choice
  } else if (typeof args?.requestId === 'string' && args.requestId) {
    targetRequestId = args.requestId
    const rawChoice = args?.choice
    if (
      rawChoice === 'once' ||
      rawChoice === 'session' ||
      rawChoice === 'always' ||
      rawChoice === 'deny'
    ) {
      choice = rawChoice
    }
  }

  if (!targetRequestId || !choice) return { handled: false }

  const entry = entries.get(targetRequestId)
  if (!entry) {
    return {
      handled: true,
      resolved: false,
      expired: true,
      outcome: 'expired',
      requestId: targetRequestId,
      replyText: copy.expired,
    }
  }

  if (
    entry.sessionId !== sessionId ||
    entry.channel !== channel ||
    entry.botId !== botId ||
    entry.peerKey !== peerKey ||
    entry.requestId !== targetRequestId
  ) {
    return { handled: false }
  }

  const pending = getPendingApprovalForSession(sessionId)
  if (!pending || pending.requestId !== entry.requestId) {
    clearChannelApproval(entry.requestId)
    return {
      handled: true,
      resolved: false,
      expired: true,
      outcome: 'expired',
      requestId: entry.requestId,
      replyText: copy.expired,
    }
  }

  entry.answeredFromChannel = true
  const res = respondToApproval({
    requestId: entry.requestId,
    choice,
    ...(typeof args?.reason === 'string' && args.reason.trim()
      ? { reason: args.reason.trim() }
      : {}),
  })
  if (res.ok) {
    entry.answeredViaAction = true
    messageMetaByRequest.delete(entry.requestId)
    const effectiveChoice = effectiveChoiceFor(entry, choice)
    return {
      handled: true,
      resolved: true,
      outcome: 'resolved',
      requestId: entry.requestId,
      replyText: confirmationFor(copy, effectiveChoice),
      meta: entry.meta,
      answeredViaAction: true,
    }
  }
  return {
    handled: true,
    resolved: false,
    expired: true,
    outcome: 'expired',
    requestId: entry.requestId,
    replyText: copy.expired,
  }
}
