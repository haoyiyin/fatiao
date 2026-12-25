// channelCopy.js — localized user-facing copy for external IM channel runtime
// receipts (failure/cancel notices, slash-command replies, status labels).
//
// Pure ESM JavaScript: no Electron and no TypeScript imports so the sandboxed
// worker and every channel adapter can share the same copy table. The live
// desktop locale is mirrored to `<FATIAO_DATA_ROOT>/ui-locale` by tray.ts, so a
// mid-session language switch reaches a resident worker without a restart.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const SUPPORTED_CHANNEL_LOCALES = [
  'zh',
  'zh-hant',
  'en',
  'ja',
  'ko',
  'ru',
  'vi',
  'ar',
  'es',
]

const PRIMARY_LOCALES = new Set(['en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es'])

export function readChannelUiLocale() {
  const dr = process.env.FATIAO_DATA_ROOT
  if (dr) {
    try {
      const fromFile = readFileSync(join(dr, 'ui-locale'), 'utf8').trim()
      if (fromFile) return fromFile
    } catch {
      /* file missing / unreadable → env / default */
    }
  }
  return process.env.FATIAO_UI_LOCALE || 'zh'
}

export function normalizeChannelLocale(raw) {
  const normalized = String(raw ?? '')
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
  if (normalized === 'zh' || normalized.startsWith('zh-')) return 'zh'
  const primary = normalized.split('-')[0]
  if (PRIMARY_LOCALES.has(primary)) return primary
  return 'zh'
}

const CANCELLED_REASONS = new Set([
  'cancelled',
  'canceled',
  'aborted',
  'request was aborted',
  'operation aborted',
  'e_cancelled',
])

export function isCancelledReason(reason) {
  const normalized = String(reason ?? '')
    .trim()
    .toLowerCase()
    .replace(/[.。!！]+$/u, '')
    .trim()
  return CANCELLED_REASONS.has(normalized)
}

const COPY = {
  zh: {
    cancelled: '任务已取消。',
    failureWith: '处理失败，请稍后重试（{reason}）',
    failurePlain: '处理失败，请稍后重试。',
    sharedMainSession: '当前渠道与桌面端共用主会话，不会新建独立会话。',
    help: [
      '可用命令：',
      '/new — 开启新会话',
      '/status — 查看渠道状态',
      '/stop — 停止当前任务',
      '/help — 本说明',
    ],
    progress: { chat: '只发进度', verbose: '详细（每步）', off: '只发最终回复' },
    states: {
      online: '在线',
      connecting: '连接中',
      retrying: '重连中',
      idle: '未启动',
      error: '连接异常',
      stopped: '已停止',
      'channel-off': '渠道已关闭',
      'no-token': '未填写 Bot 令牌',
      disabled: '已停用',
      connected: '已连接',
      'logged-out': '未登录',
      paused: '已暂停',
      'waiting-qr': '等待扫码',
      scaned: '已扫码',
      expired: '二维码已过期',
    },
    unknownState: '未知',
    newSession: '已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。',
    unboundNewSession: '这个 Bot 还没绑定智能体，先在发条里完成绑定，再开新会话。',
    stopTrue: '已停止当前任务。',
    stopFalse: '当前没有在跑的任务。',
    unboundStop: '这个 Bot 还没绑定智能体，当前没有在跑的任务。',
    botLabel: 'Bot：',
    agentLabel: '智能体：',
    connectionLabel: '连接：',
    statusLabel: '状态：',
    progressLineLabel: '过程消息：',
    queueTemplate: '待发送：{count} 条（对方发消息或稍后会自动补发）',
    noMessages: '本会话还没有消息记录',
    userIdLabel: '你的用户 id：',
    accountLabel: '账号：',
    lastErrorLabel: '最近错误：',
    unboundAgent: '未绑定',
    wechatDefault: '微信（单聊）',
    channelDisabledSuffix: '（渠道当前已关闭）',
  },
  'zh-hant': {
    cancelled: '任務已取消。',
    failureWith: '處理失敗，請稍後重試（{reason}）',
    failurePlain: '處理失敗，請稍後重試。',
    sharedMainSession: '目前渠道與桌面端共用主會話，不會新建獨立會話。',
    help: [
      '可用指令：',
      '/new — 開啟新會話',
      '/status — 檢視渠道狀態',
      '/stop — 停止目前任務',
      '/help — 本說明',
    ],
    progress: { chat: '只傳進度', verbose: '詳細（每步）', off: '只傳最終回覆' },
    states: {
      online: '線上',
      connecting: '連線中',
      retrying: '重新連線中',
      idle: '未啟動',
      error: '連線異常',
      stopped: '已停止',
      'channel-off': '渠道已關閉',
      'no-token': '未填寫 Bot 權杖',
      disabled: '已停用',
      connected: '已連線',
      'logged-out': '未登入',
      paused: '已暫停',
      'waiting-qr': '等待掃碼',
      scaned: '已掃碼',
      expired: '二維碼已過期',
    },
    unknownState: '未知',
    newSession: '已開啟新會話，之前的內容還在左側任務列表中。直接說你要做什麼就好。',
    unboundNewSession: '這個 Bot 還沒綁定智慧體，先在發條裡完成綁定，再開新會話。',
    stopTrue: '已停止目前任務。',
    stopFalse: '目前沒有正在執行的任務。',
    unboundStop: '這個 Bot 還沒綁定智慧體，目前沒有正在執行的任務。',
    botLabel: 'Bot：',
    agentLabel: '智慧體：',
    connectionLabel: '連線：',
    statusLabel: '狀態：',
    progressLineLabel: '過程訊息：',
    queueTemplate: '待傳送：{count} 則（對方傳訊息或稍後會自動補發）',
    noMessages: '本會話還沒有訊息記錄',
    userIdLabel: '你的使用者 id：',
    accountLabel: '帳號：',
    lastErrorLabel: '最近錯誤：',
    unboundAgent: '未綁定',
    wechatDefault: '微信（單聊）',
    channelDisabledSuffix: '（渠道目前已關閉）',
  },
  en: {
    cancelled: 'Task cancelled.',
    failureWith: 'Processing failed. Please try again later ({reason}).',
    failurePlain: 'Processing failed. Please try again later.',
    sharedMainSession:
      'This channel shares the main session with the desktop app and does not create a separate session.',
    help: [
      'Available commands:',
      '/new — Start a new session',
      '/status — Show channel status',
      '/stop — Stop the current task',
      '/help — Show this help',
    ],
    progress: { chat: 'Progress only', verbose: 'Detailed (every step)', off: 'Final reply only' },
    states: {
      online: 'Online',
      connecting: 'Connecting',
      retrying: 'Reconnecting',
      idle: 'Not started',
      error: 'Connection error',
      stopped: 'Stopped',
      'channel-off': 'Channel disabled',
      'no-token': 'Bot token missing',
      disabled: 'Disabled',
      connected: 'Connected',
      'logged-out': 'Logged out',
      paused: 'Paused',
      'waiting-qr': 'Waiting for QR scan',
      scaned: 'QR scanned',
      expired: 'QR code expired',
    },
    unknownState: 'Unknown',
    newSession:
      'Started a new session. Previous messages are still in the task list on the left. Just tell me what you want to do.',
    unboundNewSession:
      'This bot is not bound to an agent yet. Bind it in Fatiao first, then start a new session.',
    stopTrue: 'Stopped the current task.',
    stopFalse: 'There is no task currently running.',
    unboundStop: 'This bot is not bound to an agent, so there is no task currently running.',
    botLabel: 'Bot: ',
    agentLabel: 'Agent: ',
    connectionLabel: 'Connection: ',
    statusLabel: 'Status: ',
    progressLineLabel: 'Progress mode: ',
    queueTemplate: 'Pending delivery: {count} message(s) (sent automatically when the peer messages or later)',
    noMessages: 'No messages in this session yet.',
    userIdLabel: 'Your user id: ',
    accountLabel: 'Account: ',
    lastErrorLabel: 'Last error: ',
    unboundAgent: 'Unbound',
    wechatDefault: 'WeChat (DM)',
    channelDisabledSuffix: ' (channel disabled)',
  },
  ja: {
    cancelled: 'タスクをキャンセルしました。',
    failureWith: '処理に失敗しました。しばらくしてからもう一度お試しください（{reason}）。',
    failurePlain: '処理に失敗しました。しばらくしてからもう一度お試しください。',
    sharedMainSession:
      'このチャネルはデスクトップアプリとメインセッションを共有しており、個別のセッションは作成しません。',
    help: [
      '利用可能なコマンド：',
      '/new — 新しいセッションを開始',
      '/status — チャネルの状態を表示',
      '/stop — 現在のタスクを停止',
      '/help — このヘルプを表示',
    ],
    progress: { chat: '進捗のみ', verbose: '詳細（各ステップ）', off: '最終返信のみ' },
    states: {
      online: 'オンライン',
      connecting: '接続中',
      retrying: '再接続中',
      idle: '未起動',
      error: '接続エラー',
      stopped: '停止済み',
      'channel-off': 'チャネル無効',
      'no-token': 'Bot トークン未入力',
      disabled: '無効',
      connected: '接続済み',
      'logged-out': '未ログイン',
      paused: '一時停止中',
      'waiting-qr': 'QR スキャン待ち',
      scaned: 'スキャン済み',
      expired: 'QR コードの有効期限切れ',
    },
    unknownState: '不明',
    newSession:
      '新しいセッションを開始しました。以前の内容は左側のタスクリストに残っています。やりたいことをそのまま伝えてください。',
    unboundNewSession:
      'この Bot はまだエージェントにバインドされていません。Fatiao でバインドしてから、新しいセッションを開始してください。',
    stopTrue: '現在のタスクを停止しました。',
    stopFalse: '現在実行中のタスクはありません。',
    unboundStop:
      'この Bot はまだエージェントにバインドされていないため、実行中のタスクはありません。',
    botLabel: 'Bot：',
    agentLabel: 'エージェント：',
    connectionLabel: '接続：',
    statusLabel: 'ステータス：',
    progressLineLabel: '進捗メッセージ：',
    queueTemplate: '送信待ち：{count} 件（相手からのメッセージまたは後ほど自動で再送されます）',
    noMessages: 'このセッションにはまだメッセージがありません。',
    userIdLabel: 'あなたのユーザー ID：',
    accountLabel: 'アカウント：',
    lastErrorLabel: '最近のエラー：',
    unboundAgent: '未バインド',
    wechatDefault: 'WeChat（個別チャット）',
    channelDisabledSuffix: '（チャネルは現在無効です）',
  },
  ko: {
    cancelled: '작업이 취소되었습니다.',
    failureWith: '처리에 실패했습니다. 잠시 후 다시 시도해 주세요 ({reason}).',
    failurePlain: '처리에 실패했습니다. 잠시 후 다시 시도해 주세요.',
    sharedMainSession:
      '이 채널은 데스크톱 앱과 기본 세션을 공유하며 별도의 세션을 만들지 않습니다.',
    help: [
      '사용 가능한 명령:',
      '/new — 새 세션 시작',
      '/status — 채널 상태 보기',
      '/stop — 현재 작업 중지',
      '/help — 이 도움말 보기',
    ],
    progress: { chat: '진행 상황만', verbose: '상세(각 단계)', off: '최종 응답만' },
    states: {
      online: '온라인',
      connecting: '연결 중',
      retrying: '재연결 중',
      idle: '시작 안 됨',
      error: '연결 오류',
      stopped: '중지됨',
      'channel-off': '채널 사용 중지됨',
      'no-token': 'Bot 토큰 없음',
      disabled: '사용 중지됨',
      connected: '연결됨',
      'logged-out': '로그아웃됨',
      paused: '일시 중지됨',
      'waiting-qr': 'QR 스캔 대기 중',
      scaned: '스캔됨',
      expired: 'QR 코드 만료됨',
    },
    unknownState: '알 수 없음',
    newSession:
      '새 세션을 시작했습니다. 이전 내용은 왼쪽 작업 목록에 남아 있습니다. 하고 싶은 일을 말씀해 주세요.',
    unboundNewSession:
      '이 Bot은 아직 에이전트에 바인딩되지 않았습니다. Fatiao에서 먼저 바인딩한 후 새 세션을 시작하세요.',
    stopTrue: '현재 작업을 중지했습니다.',
    stopFalse: '현재 실행 중인 작업이 없습니다.',
    unboundStop: '이 Bot은 아직 에이전트에 바인딩되지 않았으므로 실행 중인 작업이 없습니다.',
    botLabel: 'Bot: ',
    agentLabel: '에이전트: ',
    connectionLabel: '연결: ',
    statusLabel: '상태: ',
    progressLineLabel: '진행 메시지: ',
    queueTemplate: '전송 대기: {count}건 (상대방의 메시지 또는 나중에 자동으로 재전송됩니다)',
    noMessages: '이 세션에는 아직 메시지가 없습니다.',
    userIdLabel: '내 사용자 ID: ',
    accountLabel: '계정: ',
    lastErrorLabel: '최근 오류: ',
    unboundAgent: '바인딩 안 됨',
    wechatDefault: 'WeChat (개인 채팅)',
    channelDisabledSuffix: ' (채널이 현재 비활성화됨)',
  },
  ru: {
    cancelled: 'Задача отменена.',
    failureWith: 'Не удалось обработать запрос. Повторите попытку позже ({reason}).',
    failurePlain: 'Не удалось обработать запрос. Повторите попытку позже.',
    sharedMainSession:
      'Этот канал использует основную сессию вместе с настольным приложением и не создаёт отдельную сессию.',
    help: [
      'Доступные команды:',
      '/new — начать новую сессию',
      '/status — показать состояние канала',
      '/stop — остановить текущую задачу',
      '/help — показать эту справку',
    ],
    progress: { chat: 'Только прогресс', verbose: 'Подробно (каждый шаг)', off: 'Только итоговый ответ' },
    states: {
      online: 'В сети',
      connecting: 'Подключение',
      retrying: 'Переподключение',
      idle: 'Не запущено',
      error: 'Ошибка подключения',
      stopped: 'Остановлено',
      'channel-off': 'Канал отключён',
      'no-token': 'Не указан токен бота',
      disabled: 'Отключено',
      connected: 'Подключено',
      'logged-out': 'Выход выполнен',
      paused: 'Приостановлено',
      'waiting-qr': 'Ожидание сканирования QR',
      scaned: 'QR отсканирован',
      expired: 'Срок действия QR-кода истёк',
    },
    unknownState: 'Неизвестно',
    newSession:
      'Начата новая сессия. Предыдущие сообщения остались в списке задач слева. Просто напишите, что нужно сделать.',
    unboundNewSession:
      'Этот бот ещё не привязан к агенту. Сначала привяжите его в Fatiao, затем начните новую сессию.',
    stopTrue: 'Текущая задача остановлена.',
    stopFalse: 'Сейчас нет выполняющейся задачи.',
    unboundStop: 'Этот бот ещё не привязан к агенту, поэтому сейчас нет выполняющейся задачи.',
    botLabel: 'Бот: ',
    agentLabel: 'Агент: ',
    connectionLabel: 'Подключение: ',
    statusLabel: 'Статус: ',
    progressLineLabel: 'Режим прогресса: ',
    queueTemplate:
      'Ожидает отправки: {count} сообщ. (будут отправлены при сообщении собеседника или позже автоматически)',
    noMessages: 'В этой сессии ещё нет сообщений.',
    userIdLabel: 'Ваш ID пользователя: ',
    accountLabel: 'Аккаунт: ',
    lastErrorLabel: 'Последняя ошибка: ',
    unboundAgent: 'Не привязан',
    wechatDefault: 'WeChat (личный чат)',
    channelDisabledSuffix: ' (канал отключён)',
  },
  vi: {
    cancelled: 'Đã hủy tác vụ.',
    failureWith: 'Xử lý thất bại. Vui lòng thử lại sau ({reason}).',
    failurePlain: 'Xử lý thất bại. Vui lòng thử lại sau.',
    sharedMainSession:
      'Kênh này dùng chung phiên chính với ứng dụng máy tính và không tạo phiên riêng.',
    help: [
      'Lệnh khả dụng:',
      '/new — Bắt đầu phiên mới',
      '/status — Xem trạng thái kênh',
      '/stop — Dừng tác vụ hiện tại',
      '/help — Hiển thị trợ giúp này',
    ],
    progress: { chat: 'Chỉ tiến độ', verbose: 'Chi tiết (từng bước)', off: 'Chỉ phản hồi cuối' },
    states: {
      online: 'Trực tuyến',
      connecting: 'Đang kết nối',
      retrying: 'Đang kết nối lại',
      idle: 'Chưa khởi động',
      error: 'Lỗi kết nối',
      stopped: 'Đã dừng',
      'channel-off': 'Kênh đã tắt',
      'no-token': 'Chưa có mã thông báo Bot',
      disabled: 'Đã tắt',
      connected: 'Đã kết nối',
      'logged-out': 'Đã đăng xuất',
      paused: 'Đã tạm dừng',
      'waiting-qr': 'Đang chờ quét mã QR',
      scaned: 'Đã quét mã QR',
      expired: 'Mã QR đã hết hạn',
    },
    unknownState: 'Không rõ',
    newSession:
      'Đã bắt đầu phiên mới. Nội dung trước đó vẫn còn trong danh sách tác vụ bên trái. Hãy cho biết bạn muốn làm gì.',
    unboundNewSession:
      'Bot này chưa được liên kết với agent. Hãy liên kết trong Fatiao trước, rồi bắt đầu phiên mới.',
    stopTrue: 'Đã dừng tác vụ hiện tại.',
    stopFalse: 'Hiện không có tác vụ nào đang chạy.',
    unboundStop: 'Bot này chưa được liên kết với agent nên hiện không có tác vụ nào đang chạy.',
    botLabel: 'Bot: ',
    agentLabel: 'Agent: ',
    connectionLabel: 'Kết nối: ',
    statusLabel: 'Trạng thái: ',
    progressLineLabel: 'Chế độ tiến độ: ',
    queueTemplate: 'Chờ gửi: {count} tin nhắn (sẽ tự động gửi khi đối phương nhắn tin hoặc sau đó)',
    noMessages: 'Phiên này chưa có tin nhắn nào.',
    userIdLabel: 'ID người dùng của bạn: ',
    accountLabel: 'Tài khoản: ',
    lastErrorLabel: 'Lỗi gần nhất: ',
    unboundAgent: 'Chưa liên kết',
    wechatDefault: 'WeChat (trò chuyện riêng)',
    channelDisabledSuffix: ' (kênh hiện đang tắt)',
  },
  ar: {
    cancelled: 'تم إلغاء المهمة.',
    failureWith: 'فشلت المعالجة. يرجى المحاولة مرة أخرى لاحقاً ({reason}).',
    failurePlain: 'فشلت المعالجة. يرجى المحاولة مرة أخرى لاحقاً.',
    sharedMainSession:
      'تشارك هذه القناة الجلسة الرئيسية مع تطبيق سطح المكتب ولا تنشئ جلسة منفصلة.',
    help: [
      'الأوامر المتاحة:',
      '/new — بدء جلسة جديدة',
      '/status — عرض حالة القناة',
      '/stop — إيقاف المهمة الحالية',
      '/help — عرض هذه التعليمات',
    ],
    progress: { chat: 'التقدم فقط', verbose: 'مفصل (كل خطوة)', off: 'الرد النهائي فقط' },
    states: {
      online: 'متصل',
      connecting: 'جاري الاتصال',
      retrying: 'إعادة الاتصال',
      idle: 'لم يبدأ',
      error: 'خطأ في الاتصال',
      stopped: 'متوقف',
      'channel-off': 'القناة معطلة',
      'no-token': 'رمز Bot غير محدد',
      disabled: 'معطل',
      connected: 'متصل',
      'logged-out': 'تم تسجيل الخروج',
      paused: 'متوقف مؤقتاً',
      'waiting-qr': 'بانتظار مسح رمز QR',
      scaned: 'تم مسح رمز QR',
      expired: 'انتهت صلاحية رمز QR',
    },
    unknownState: 'غير معروف',
    newSession:
      'تم بدء جلسة جديدة. المحتوى السابق لا يزال في قائمة المهام على اليسار. أخبرني بما تريد القيام به.',
    unboundNewSession:
      'لم يتم ربط هذا البوت بوكيل بعد. اربطه في Fatiao أولاً ثم ابدأ جلسة جديدة.',
    stopTrue: 'تم إيقاف المهمة الحالية.',
    stopFalse: 'لا توجد مهمة قيد التشغيل حالياً.',
    unboundStop: 'لم يتم ربط هذا البوت بوكيل، لذا لا توجد مهمة قيد التشغيل حالياً.',
    botLabel: 'البوت: ',
    agentLabel: 'الوكيل: ',
    connectionLabel: 'الاتصال: ',
    statusLabel: 'الحالة: ',
    progressLineLabel: 'وضع التقدم: ',
    queueTemplate:
      'بانتظار الإرسال: {count} رسالة (سيتم الإرسال تلقائياً عند وصول رسالة من الطرف الآخر أو لاحقاً)',
    noMessages: 'لا توجد رسائل في هذه الجلسة بعد.',
    userIdLabel: 'معرّف المستخدم الخاص بك: ',
    accountLabel: 'الحساب: ',
    lastErrorLabel: 'آخر خطأ: ',
    unboundAgent: 'غير مرتبط',
    wechatDefault: 'WeChat (محادثة خاصة)',
    channelDisabledSuffix: ' (القناة معطلة حالياً)',
  },
  es: {
    cancelled: 'Tarea cancelada.',
    failureWith: 'Error al procesar. Inténtalo de nuevo más tarde ({reason}).',
    failurePlain: 'Error al procesar. Inténtalo de nuevo más tarde.',
    sharedMainSession:
      'Este canal comparte la sesión principal con la aplicación de escritorio y no crea una sesión separada.',
    help: [
      'Comandos disponibles:',
      '/new — Iniciar una nueva sesión',
      '/status — Ver el estado del canal',
      '/stop — Detener la tarea actual',
      '/help — Mostrar esta ayuda',
    ],
    progress: { chat: 'Solo progreso', verbose: 'Detallado (cada paso)', off: 'Solo respuesta final' },
    states: {
      online: 'En línea',
      connecting: 'Conectando',
      retrying: 'Reconectando',
      idle: 'No iniciado',
      error: 'Error de conexión',
      stopped: 'Detenido',
      'channel-off': 'Canal desactivado',
      'no-token': 'Falta el token del bot',
      disabled: 'Desactivado',
      connected: 'Conectado',
      'logged-out': 'Sesión cerrada',
      paused: 'En pausa',
      'waiting-qr': 'Esperando escaneo de QR',
      scaned: 'QR escaneado',
      expired: 'Código QR caducado',
    },
    unknownState: 'Desconocido',
    newSession:
      'Se ha iniciado una nueva sesión. El contenido anterior sigue en la lista de tareas de la izquierda. Dime qué quieres hacer.',
    unboundNewSession:
      'Este bot aún no está vinculado a un agente. Vincúlalo en Fatiao primero y luego inicia una nueva sesión.',
    stopTrue: 'Se ha detenido la tarea actual.',
    stopFalse: 'No hay ninguna tarea en ejecución.',
    unboundStop:
      'Este bot aún no está vinculado a un agente, por lo que no hay ninguna tarea en ejecución.',
    botLabel: 'Bot: ',
    agentLabel: 'Agente: ',
    connectionLabel: 'Conexión: ',
    statusLabel: 'Estado: ',
    progressLineLabel: 'Modo de progreso: ',
    queueTemplate:
      'Pendientes de envío: {count} mensaje(s) (se reenviarán automáticamente cuando la otra parte escriba o más tarde)',
    noMessages: 'Aún no hay mensajes en esta sesión.',
    userIdLabel: 'Tu id de usuario: ',
    accountLabel: 'Cuenta: ',
    lastErrorLabel: 'Último error: ',
    unboundAgent: 'Sin vincular',
    wechatDefault: 'WeChat (mensaje directo)',
    channelDisabledSuffix: ' (canal desactivado)',
  },
}

function resolveLocale(locale) {
  return normalizeChannelLocale(locale ?? readChannelUiLocale())
}

function copyFor(locale) {
  return COPY[resolveLocale(locale)]
}

export function formatChannelFailureNotice(reason, locale) {
  const copy = copyFor(locale)
  const text = String(reason ?? '').trim()
  if (isCancelledReason(text)) return copy.cancelled
  if (!text) return copy.failurePlain
  return copy.failureWith.replace('{reason}', text)
}

export function formatSharedMainSessionNotice(locale) {
  return copyFor(locale).sharedMainSession
}

export function formatHelpText(locale) {
  return copyFor(locale).help.join('\n')
}

export function formatProgressLabel(level, locale) {
  const copy = copyFor(locale)
  const key = level === 'chat' ? 'chat' : level === 'verbose' ? 'verbose' : 'off'
  return copy.progress[key]
}

export function formatStateLabel(state, locale) {
  const copy = copyFor(locale)
  const key = String(state ?? '')
  if (Object.prototype.hasOwnProperty.call(copy.states, key)) return copy.states[key]
  return String(state || copy.unknownState)
}

export function formatNewSessionReply(locale) {
  return copyFor(locale).newSession
}

export function formatUnboundNewSessionReply(locale) {
  return copyFor(locale).unboundNewSession
}

export function formatStopReply(stopped, locale) {
  const copy = copyFor(locale)
  return stopped ? copy.stopTrue : copy.stopFalse
}

export function formatUnboundStopReply(locale) {
  return copyFor(locale).unboundStop
}

export function formatStatusReply(params, locale) {
  const p = params || {}
  const resolved = resolveLocale(locale)
  const copy = COPY[resolved]
  const lines = []

  let botName = String(p.botDisplay ?? '').trim()
  if (!botName) botName = p.channel === 'wechat' ? copy.wechatDefault : 'Bot'
  lines.push(`${copy.botLabel}${botName}`)

  const agentName = String(p.agentName ?? '').trim() || copy.unboundAgent
  lines.push(`${copy.agentLabel}${agentName}`)

  const fieldLabel = p.statusField === 'connection' ? copy.connectionLabel : copy.statusLabel
  const suffix = p.channelDisabled ? copy.channelDisabledSuffix : ''
  lines.push(`${fieldLabel}${formatStateLabel(p.state, resolved)}${suffix}`)

  lines.push(`${copy.progressLineLabel}${formatProgressLabel(p.progressLevel, resolved)}`)

  const queue = Number(p.queueCount)
  if (Number.isFinite(queue) && queue > 0) {
    lines.push(copy.queueTemplate.replace('{count}', String(Math.trunc(queue))))
  }
  if (p.noMessages) lines.push(copy.noMessages)

  const userId = p.userId === undefined || p.userId === null ? '' : String(p.userId).trim()
  if (userId) {
    const username = String(p.username ?? '')
      .trim()
      .replace(/^@/, '')
    lines.push(`${copy.userIdLabel}${userId}${username ? ` (@${username})` : ''}`)
  }

  const accountId = String(p.accountId ?? '').trim()
  if (accountId) lines.push(`${copy.accountLabel}${accountId}`)

  const lastError = String(p.lastError ?? '').trim()
  if (lastError) lines.push(`${copy.lastErrorLabel}${lastError}`)

  return lines.join('\n')
}
