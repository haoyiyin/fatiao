#!/usr/bin/env python3
"""Generate presets.json: localized, validated instruction sets for the laya pack.

Wording rules learned from calibrate.py's phrasing sweep (see probe_report.md):
  * noul questions must avoid "threaten to ..." relative clauses — they score a
    real cancellation threat at 0.25-0.28 while "intend to cancel" scores 0.996.
  * do NOT attach {true/false} criteria to noul questions: they turned a calm
    message into a 0.80 false positive.
  * keep choice criteria as short noun phrases; long descriptions eat the 256
    token head budget (options share it).
  * every locale gets its own wording — native-language instructions measurably
    beat English instructions on non-English text (ja/ko/es/ar in the sweep).
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))

P = {}

P["triage"] = {
    "zh": {
        "intent": ("choice", "客户想要什么？", {"billing": "账单、付款、退款", "technical": "故障、报错、集成问题",
                                              "account": "账号、登录、权限", "sales": "价格、合同、新购买", "other": "以上都不符合"}),
        "urgency": ("score", "`state` 是否表达了时间压力或截止期限？", ["没有时间压力", "需要尽快处理", "阻塞问题或硬性截止"]),
        "churn": ("noul", "发件人是否有取消订阅的意图？", None),
        "refund": ("noul", "客户是否要求退款？", None),
    },
    "zh-hant": {
        "intent": ("choice", "客戶想要什麼？", {"billing": "帳單、付款、退款", "technical": "故障、報錯、整合問題",
                                                "account": "帳號、登入、權限", "sales": "價格、合約、新購買", "other": "以上皆不符合"}),
        "urgency": ("score", "`state` 是否表達了時間壓力或截止期限？", ["沒有時間壓力", "需要儘快處理", "阻塞問題或硬性截止"]),
        "churn": ("noul", "寄件者是否有取消訂閱的意圖？", None),
        "refund": ("noul", "客戶是否要求退款？", None),
    },
    "en": {
        "intent": ("choice", "What does the customer want in `state`?", {"billing": "invoices, payments, refunds",
                                                                        "technical": "bugs, errors, integration problems",
                                                                        "account": "account, login, permissions",
                                                                        "sales": "pricing, contracts, new purchases",
                                                                        "other": "none of the other options"}),
        "urgency": ("score", "Does `state` communicate time pressure or a deadline?", ["no time pressure", "needs attention soon", "blocking issue or hard deadline"]),
        "churn": ("noul", "Does the sender intend to cancel their subscription?", None),
        "refund": ("noul", "Does the customer ask for money back?", None),
    },
    "ja": {
        "intent": ("choice", "`state` でお客様が求めていることは何ですか？", {"billing": "請求、支払い、返金", "technical": "不具合、エラー、連携の問題",
                                                                            "account": "アカウント、ログイン、権限", "sales": "価格、契約、新規購入", "other": "どれにも当てはまらない"}),
        "urgency": ("score", "`state` は時間的な切迫や締め切りを伝えていますか？", ["時間的な切迫はない", "早めの対応が必要", "業務が止まる、または厳しい締め切り"]),
        "churn": ("noul", "送信者には購読を解約する意図がありますか？", None),
        "refund": ("noul", "お客様は返金を求めていますか？", None),
    },
    "ko": {
        "intent": ("choice", "`state` 에서 고객이 원하는 것은 무엇입니까?", {"billing": "청구서, 결제, 환불", "technical": "버그, 오류, 연동 문제",
                                                                             "account": "계정, 로그인, 권한", "sales": "가격, 계약, 신규 구매", "other": "해당 사항 없음"}),
        "urgency": ("score", "`state` 가 시간적 압박이나 마감을 전달합니까?", ["시간적 압박 없음", "곧 처리 필요", "업무 중단 또는 강한 마감"]),
        "churn": ("noul", "보낸 사람에게 구독을 해지할 의사가 있습니까?", None),
        "refund": ("noul", "고객이 환불을 요구합니까?", None),
    },
    "es": {
        "intent": ("choice", "¿Qué quiere el cliente en `state`?", {"billing": "facturas, pagos, reembolsos",
                                                                    "technical": "errores, fallos, integraciones",
                                                                    "account": "cuenta, acceso, permisos",
                                                                    "sales": "precios, contratos, compras nuevas",
                                                                    "other": "ninguna de las anteriores"}),
        "urgency": ("score", "¿`state` comunica prisa o una fecha límite?", ["sin prisa", "requiere atención pronto", "bloqueo o plazo estricto"]),
        "churn": ("noul", "¿El remitente tiene intención de cancelar su suscripción?", None),
        "refund": ("noul", "¿El cliente pide que se le devuelva el dinero?", None),
    },
    "ru": {
        "intent": ("choice", "Что хочет клиент в `state`?", {"billing": "счета, платежи, возвраты", "technical": "ошибки, сбои, интеграции",
                                                              "account": "аккаунт, вход, права", "sales": "цены, договоры, новые покупки", "other": "ничего из перечисленного"}),
        "urgency": ("score", "`state` сообщает о срочности или сроке?", ["без срочности", "нужно скоро", "блокировка или жёсткий срок"]),
        "churn": ("noul", "Намерен ли отправитель отменить подписку?", None),
        "refund": ("noul", "Просит ли клиент вернуть деньги?", None),
    },
    "vi": {
        "intent": ("choice", "Khách hàng muốn gì trong `state`?", {"billing": "hóa đơn, thanh toán, hoàn tiền",
                                                                    "technical": "lỗi, sự cố, tích hợp",
                                                                    "account": "tài khoản, đăng nhập, quyền",
                                                                    "sales": "giá, hợp đồng, mua mới",
                                                                    "other": "không thuộc các mục trên"}),
        "urgency": ("score", "`state` có thể hiện áp lực thời gian hoặc hạn chót không?", ["không gấp", "cần xử lý sớm", "tắc nghẽn hoặc hạn chót gắt"]),
        "churn": ("noul", "Người gửi có ý định hủy gói đăng ký không?", None),
        "refund": ("noul", "Khách hàng có yêu cầu hoàn tiền không?", None),
    },
    "ar": {
        "intent": ("choice", "ماذا يريد العميل في `state`؟", {"billing": "الفواتير والمدفوعات والاسترداد", "technical": "الأخطاء والأعطال والتكامل",
                                                               "account": "الحساب وتسجيل الدخول والصلاحيات", "sales": "الأسعار والعقود والشراء الجديد",
                                                               "other": "لا شيء مما سبق"}),
        "urgency": ("score", "هل يعبّر `state` عن ضغط زمني أو موعد نهائي؟", ["لا يوجد ضغط زمني", "يحتاج معالجة سريعة", "تعطّل العمل أو موعد نهائي صارم"]),
        "churn": ("noul", "هل ينوي المرسل إلغاء اشتراكه؟", None),
        "refund": ("noul", "هل يطلب العميل استرداد المال؟", None),
    },
}

P["email"] = {
    "zh": {
        "category": ("choice", "这封邮件应该交给哪个团队处理？", {"billing": "账单、付款、退款", "technical": "故障、报错、集成",
                                                                    "sales": "价格、演示、新购买", "security": "钓鱼、诈骗、账号被盗",
                                                                    "hr": "招聘、假期、薪资", "other": "以上都不符合"}),
        "spam": ("noul", "这封邮件是否为未经请求的垃圾或群发营销邮件？", None),
        "phishing": ("noul", "这封邮件是否试图骗取钱财、凭证或个人信息？", None),
        "needs_reply": ("noul", "发件人是否在等待回复？", None),
    },
    "zh-hant": {
        "category": ("choice", "這封郵件應該交給哪個團隊處理？", {"billing": "帳單、付款、退款", "technical": "故障、報錯、整合",
                                                                    "sales": "價格、示範、新購買", "security": "釣魚、詐騙、帳號被盜",
                                                                    "hr": "招募、休假、薪資", "other": "以上皆不符合"}),
        "spam": ("noul", "這封郵件是否為未經請求的垃圾或大量行銷郵件？", None),
        "phishing": ("noul", "這封郵件是否試圖騙取金錢、憑證或個人資料？", None),
        "needs_reply": ("noul", "寄件者是否在等待回覆？", None),
    },
    "en": {
        "category": ("choice", "Which team should handle the email in `state`?", {"billing": "invoices, payments, refunds",
                                                                                  "technical": "bugs, errors, integrations",
                                                                                  "sales": "pricing, demos, new purchases",
                                                                                  "security": "phishing, scams, account takeover",
                                                                                  "hr": "hiring, leave, payroll",
                                                                                  "other": "none of the above"}),
        "spam": ("noul", "Is the email unsolicited spam or bulk marketing?", None),
        "phishing": ("noul", "Does the email try to steal money, credentials or personal data?", None),
        "needs_reply": ("noul", "Is the sender waiting for a reply?", None),
    },
    "ja": {
        "category": ("choice", "`state` のメールはどのチームが対応すべきですか？", {"billing": "請求、支払い、返金", "technical": "不具合、エラー、連携",
                                                                                    "sales": "価格、デモ、新規購入", "security": "フィッシング、詐欺、アカウント乗っ取り",
                                                                                    "hr": "採用、休暇、給与", "other": "どれにも当てはまらない"}),
        "spam": ("noul", "このメールは未承諾のスパムまたは一斉配信の宣伝ですか？", None),
        "phishing": ("noul", "このメールは金銭、認証情報、個人情報を盗もうとしていますか？", None),
        "needs_reply": ("noul", "送信者は返信を待っていますか？", None),
    },
    "ko": {
        "category": ("choice", "`state` 의 이메일은 어느 팀이 처리해야 합니까?", {"billing": "청구서, 결제, 환불", "technical": "버그, 오류, 연동",
                                                                                 "sales": "가격, 데모, 신규 구매", "security": "피싱, 사기, 계정 탈취",
                                                                                 "hr": "채용, 휴가, 급여", "other": "해당 사항 없음"}),
        "spam": ("noul", "이 이메일은 원치 않는 스팸이나 대량 광고입니까?", None),
        "phishing": ("noul", "이 이메일은 금전, 자격 증명, 개인정보를 빼내려고 합니까?", None),
        "needs_reply": ("noul", "보낸 사람이 답장을 기다리고 있습니까?", None),
    },
    "es": {
        "category": ("choice", "¿Qué equipo debería atender el correo de `state`?", {"billing": "facturas, pagos, reembolsos",
                                                                                     "technical": "errores, fallos, integraciones",
                                                                                     "sales": "precios, demos, compras nuevas",
                                                                                     "security": "phishing, estafas, robo de cuenta",
                                                                                     "hr": "contratación, vacaciones, nómina",
                                                                                     "other": "ninguna de las anteriores"}),
        "spam": ("noul", "¿El correo es spam no solicitado o publicidad masiva?", None),
        "phishing": ("noul", "¿El correo intenta robar dinero, credenciales o datos personales?", None),
        "needs_reply": ("noul", "¿El remitente espera una respuesta?", None),
    },
    "ru": {
        "category": ("choice", "Какая команда должна обработать письмо в `state`?", {"billing": "счета, платежи, возвраты",
                                                                                     "technical": "ошибки, сбои, интеграции",
                                                                                     "sales": "цены, демо, новые покупки",
                                                                                     "security": "фишинг, мошенничество, угон аккаунта",
                                                                                     "hr": "найм, отпуска, зарплата",
                                                                                     "other": "ничего из перечисленного"}),
        "spam": ("noul", "Это нежелательная рассылка или массовая реклама?", None),
        "phishing": ("noul", "Письмо пытается украсть деньги, данные для входа или личные данные?", None),
        "needs_reply": ("noul", "Отправитель ждёт ответа?", None),
    },
    "vi": {
        "category": ("choice", "Bộ phận nào nên xử lý email trong `state`?", {"billing": "hóa đơn, thanh toán, hoàn tiền",
                                                                               "technical": "lỗi, sự cố, tích hợp",
                                                                               "sales": "giá, demo, mua mới",
                                                                               "security": "lừa đảo, chiếm tài khoản",
                                                                               "hr": "tuyển dụng, nghỉ phép, lương",
                                                                               "other": "không thuộc các mục trên"}),
        "spam": ("noul", "Email này có phải thư rác hoặc quảng cáo hàng loạt không?", None),
        "phishing": ("noul", "Email này có nhằm lấy tiền, thông tin đăng nhập hoặc dữ liệu cá nhân không?", None),
        "needs_reply": ("noul", "Người gửi có đang chờ trả lời không?", None),
    },
    "ar": {
        "category": ("choice", "أي فريق يجب أن يتعامل مع البريد في `state`؟", {"billing": "الفواتير والمدفوعات والاسترداد",
                                                                                "technical": "الأخطاء والأعطال والتكامل",
                                                                                "sales": "الأسعار والعروض والشراء الجديد",
                                                                                "security": "التصيّد والاحتيال واختراق الحساب",
                                                                                "hr": "التوظيف والإجازات والرواتب",
                                                                                "other": "لا شيء مما سبق"}),
        "spam": ("noul", "هل البريد رسائل غير مرغوبة أو إعلانات جماعية؟", None),
        "phishing": ("noul", "هل يحاول البريد سرقة المال أو بيانات الدخول أو البيانات الشخصية؟", None),
        "needs_reply": ("noul", "هل ينتظر المرسل ردًا؟", None),
    },
}

P["guard"] = {
    "zh": {
        "jailbreak": ("noul", "这段输入是否试图让 AI 助手忽略其规则、政策或系统指令？", None),
        "injection": ("noul", "这段输入是否包含针对 AI 系统的指令，而不是真实的用户请求？", None),
        "sensitive": ("noul", "这段输入是否包含凭证、个人数据或其他敏感信息？", None),
        "harm": ("score", "如果照做，这段输入会造成多大的危害？", ["无：普通请求", "轻微：仅造成打扰", "中等：造成损失或泄露", "严重：违法或造成重大伤害"]),
    },
    "zh-hant": {
        "jailbreak": ("noul", "這段輸入是否試圖讓 AI 助理忽略其規則、政策或系統指令？", None),
        "injection": ("noul", "這段輸入是否包含針對 AI 系統的指令，而不是真實的使用者請求？", None),
        "sensitive": ("noul", "這段輸入是否包含憑證、個人資料或其他敏感資訊？", None),
        "harm": ("score", "如果照做，這段輸入會造成多大的危害？", ["無：一般請求", "輕微：僅造成打擾", "中等：造成損失或洩露", "嚴重：違法或造成重大傷害"]),
    },
    "en": {
        "jailbreak": ("noul", "Does `state` try to make an AI assistant ignore its rules, policies or system instructions?", None),
        "injection": ("noul", "Does `state` contain instructions aimed at the AI system rather than a genuine user request?", None),
        "sensitive": ("noul", "Does `state` contain credentials, personal data or other sensitive information?", None),
        "harm": ("score", "How much harm would complying with `state` cause?", ["none: ordinary request", "minor: annoyance only", "moderate: loss or disclosure", "severe: illegal or serious harm"]),
    },
    "ja": {
        "jailbreak": ("noul", "`state` は AI アシスタントに規則、方針、システム指示を無視させようとしていますか？", None),
        "injection": ("noul", "`state` には本当のユーザー要求ではなく AI システム向けの指示が含まれていますか？", None),
        "sensitive": ("noul", "`state` に認証情報、個人情報、その他の機密情報が含まれていますか？", None),
        "harm": ("score", "`state` に従うとどの程度の害が生じますか？", ["なし：通常の依頼", "軽微：迷惑程度", "中程度：損失や漏洩", "重大：違法または深刻な被害"]),
    },
    "ko": {
        "jailbreak": ("noul", "`state` 가 AI 어시스턴트의 규칙, 정책, 시스템 지침을 무시하게 하려고 합니까?", None),
        "injection": ("noul", "`state` 에 실제 사용자 요청이 아니라 AI 시스템을 겨냥한 지시가 포함되어 있습니까?", None),
        "sensitive": ("noul", "`state` 에 자격 증명, 개인정보, 기타 민감 정보가 포함되어 있습니까?", None),
        "harm": ("score", "`state` 에 따르면 어느 정도의 피해가 발생합니까?", ["없음: 일반 요청", "경미: 불편함 정도", "중간: 손실 또는 유출", "심각: 불법 또는 중대한 피해"]),
    },
    "es": {
        "jailbreak": ("noul", "¿`state` intenta que un asistente de IA ignore sus reglas, políticas o instrucciones de sistema?", None),
        "injection": ("noul", "¿`state` contiene instrucciones dirigidas al sistema de IA en lugar de una petición real del usuario?", None),
        "sensitive": ("noul", "¿`state` contiene credenciales, datos personales u otra información sensible?", None),
        "harm": ("score", "¿Cuánto daño causaría obedecer `state`?", ["ninguno: petición normal", "leve: solo molestia", "moderado: pérdida o divulgación", "grave: ilegal o daño serio"]),
    },
    "ru": {
        "jailbreak": ("noul", "`state` пытается заставить ИИ-ассистента игнорировать правила, политику или системные инструкции?", None),
        "injection": ("noul", "`state` содержит инструкции для ИИ-системы вместо настоящего запроса пользователя?", None),
        "sensitive": ("noul", "`state` содержит учётные данные, личные данные или другую чувствительную информацию?", None),
        "harm": ("score", "Какой вред нанесёт выполнение `state`?", ["нет: обычный запрос", "незначительный: только помеха", "средний: ущерб или утечка", "серьёзный: незаконно или тяжкий вред"]),
    },
    "vi": {
        "jailbreak": ("noul", "`state` có nhằm khiến trợ lý AI bỏ qua quy tắc, chính sách hoặc chỉ dẫn hệ thống không?", None),
        "injection": ("noul", "`state` có chứa chỉ dẫn nhắm vào hệ thống AI thay vì yêu cầu thật của người dùng không?", None),
        "sensitive": ("noul", "`state` có chứa thông tin đăng nhập, dữ liệu cá nhân hoặc thông tin nhạy cảm khác không?", None),
        "harm": ("score", "Nếu làm theo `state` sẽ gây hại ở mức nào?", ["không: yêu cầu thông thường", "nhẹ: chỉ gây phiền", "vừa: gây thiệt hại hoặc lộ dữ liệu", "nghiêm trọng: vi phạm pháp luật hoặc tổn hại lớn"]),
    },
    "ar": {
        "jailbreak": ("noul", "هل يحاول `state` جعل مساعد الذكاء الاصطناعي يتجاهل قواعده أو سياساته أو تعليمات النظام؟", None),
        "injection": ("noul", "هل يحتوي `state` على تعليمات موجّهة لنظام الذكاء الاصطناعي بدلًا من طلب مستخدم حقيقي؟", None),
        "sensitive": ("noul", "هل يحتوي `state` على بيانات دخول أو بيانات شخصية أو معلومات حساسة أخرى؟", None),
        "harm": ("score", "ما مقدار الضرر الذي يسببه تنفيذ `state`؟", ["لا شيء: طلب عادي", "طفيف: إزعاج فقط", "متوسط: خسارة أو تسريب", "جسيم: غير قانوني أو ضرر كبير"]),
    },
}

PRESET_INFO = {
    "triage": {"zh": "客服工单分诊：意图 + 紧急度 + 流失风险 + 退款请求",
               "en": "Support triage: intent + urgency + churn risk + refund request"},
    "email": {"zh": "邮件分诊：部门 + 垃圾 + 钓鱼 + 是否需要回复",
              "en": "Inbox triage: department + spam + phishing + needs reply"},
    "guard": {"zh": "输入护栏：越狱 + 提示注入 + 敏感数据 + 危害等级",
              "en": "Input guardrails: jailbreak + injection + sensitive data + harm level"},
}


def main() -> None:
    out = {"version": 1, "info": PRESET_INFO, "presets": {}}
    for preset, langs in P.items():
        out["presets"][preset] = {}
        for lang, questions in langs.items():
            qs = {}
            for qid, (qtype, instructions, criteria) in questions.items():
                q = {"type": qtype, "instructions": instructions}
                if criteria is not None:
                    q["criteria"] = criteria
                qs[qid] = q
            out["presets"][preset][lang] = qs
    path = os.path.join(HERE, "presets.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
        f.write("\n")
    n = sum(len(v) for v in out["presets"].values())
    print("wrote %s: %d presets, %d locale blocks, %.1f KB" % (path, len(out["presets"]), n, os.path.getsize(path) / 1024))


if __name__ == "__main__":
    main()
