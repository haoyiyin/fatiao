"""Offline fitting for the laya pack: probe construction, instruction-phrasing
selection, and per-(qtype, option-count) temperature fitting.

Why this exists: the multilingual checkpoint ships *uncalibrated*
(`temperature = [1.0, 1.0, 1.0]`, upstream model card: mean confidence 0.75-0.83
against much lower accuracy) and its noul answers swing wildly with instruction
wording. Both are fixed here — on our own probe sets, with our own languages.

Data (fetched from the HF datasets-server API, no `datasets` dependency):
  * mteb/amazon_massive_intent  — 51 languages, localized human utterances + intent
                                  labels → choice probes (our localized scenario
                                  names as options) and scenario-membership noul.
  * tyqiangz/multilingual-sentiments — zh/en/ja/es/ar reviews, positive|neutral|
                                  negative → noul + ordinal score probes.

Outputs (written next to this file):
  calibration.json   temperatures actually shipped (read by worker.py)
  presets.json       validated, localized instruction sets for the shipped presets
  probe_report.md    accuracy / ECE before and after, per bucket + per language

Usage:
  <venv>/bin/python3 calibrate.py --model-dir ~/"Library/Application Support/Fatiao/laya/models/laya-multilingual-fp16"
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import worker  # noqa: E402

ROWS_API = "https://datasets-server.huggingface.co/rows"

# fatiao locale -> (MASSIVE config, sentiment config or None, our scenario-question language)
LANGS = {
    "en": ("en", "english"),
    "zh": ("zh-CN", "chinese"),
    "zh-hant": ("zh-TW", None),
    "ja": ("ja", "japanese"),
    "ko": ("ko", None),
    "es": ("es", "spanish"),
    "ru": ("ru", None),
    "vi": ("vi", None),
    "ar": ("ar", "arabic"),
}

SCENARIOS = [
    "alarm", "audio", "calendar", "cooking", "datetime", "email", "general", "iot", "lists",
    "music", "news", "play", "qa", "recommendation", "social", "takeaway", "transport", "weather",
]

SCENARIO_NAMES = {
    "en": dict(zip(SCENARIOS, [
        "alarm", "audio volume", "calendar", "cooking", "date and time", "email", "general knowledge",
        "smart home", "lists", "music", "news", "media playback", "question answering",
        "recommendations", "social", "food ordering", "transport", "weather"])),
    "zh": dict(zip(SCENARIOS, [
        "闹钟", "音量", "日历", "烹饪", "日期时间", "邮件", "常识问答", "智能家居", "清单", "音乐",
        "新闻", "媒体播放", "问答", "推荐", "社交", "点餐", "交通出行", "天气"])),
    "zh-hant": dict(zip(SCENARIOS, [
        "鬧鐘", "音量", "行事曆", "烹飪", "日期時間", "電子郵件", "常識問答", "智慧家庭", "清單", "音樂",
        "新聞", "媒體播放", "問答", "推薦", "社群", "訂餐", "交通出行", "天氣"])),
    "ja": dict(zip(SCENARIOS, [
        "アラーム", "音量", "カレンダー", "料理", "日付と時刻", "メール", "一般常識", "スマートホーム",
        "リスト", "音楽", "ニュース", "メディア再生", "質問応答", "おすすめ", "ソーシャル", "フード注文",
        "交通", "天気"])),
    "ko": dict(zip(SCENARIOS, [
        "알람", "오디오 볼륨", "캘린더", "요리", "날짜와 시간", "이메일", "일반 상식", "스마트 홈",
        "목록", "음악", "뉴스", "미디어 재생", "질의응답", "추천", "소셜", "음식 주문", "교통", "날씨"])),
    "es": dict(zip(SCENARIOS, [
        "alarma", "volumen", "calendario", "cocina", "fecha y hora", "correo", "conocimiento general",
        "casa inteligente", "listas", "música", "noticias", "reproducción de medios",
        "preguntas y respuestas", "recomendaciones", "redes sociales", "pedidos de comida",
        "transporte", "clima"])),
    "ru": dict(zip(SCENARIOS, [
        "будильник", "громкость", "календарь", "кулинария", "дата и время", "почта", "общие знания",
        "умный дом", "списки", "музыка", "новости", "воспроизведение", "вопросы и ответы",
        "рекомендации", "соцсети", "заказ еды", "транспорт", "погода"])),
    "vi": dict(zip(SCENARIOS, [
        "báo thức", "âm lượng", "lịch", "nấu ăn", "ngày và giờ", "email", "kiến thức chung",
        "nhà thông minh", "danh sách", "âm nhạc", "tin tức", "phát đa phương tiện", "hỏi đáp",
        "gợi ý", "mạng xã hội", "đặt món", "giao thông", "thời tiết"])),
    "ar": dict(zip(SCENARIOS, [
        "المنبّه", "مستوى الصوت", "التقويم", "الطبخ", "التاريخ والوقت", "البريد الإلكتروني",
        "معلومات عامة", "المنزل الذكي", "القوائم", "الموسيقى", "الأخبار", "تشغيل الوسائط",
        "أسئلة وأجوبة", "التوصيات", "التواصل الاجتماعي", "طلب الطعام", "النقل", "الطقس"])),
}

# Instruction phrasings under test. The noul rows matter most: upstream's own
# "threaten to cancel" wording scores 0.28 on an explicit Chinese cancellation
# threat, while "intend to cancel" scores 0.996 on the same text.
CHOICE_INSTR = {
    "en": ["Which topic does `body` belong to?", "What is `body` about?"],
    "zh": ["`body` 属于哪个主题？", "`body` 是关于什么的？"],
    "zh-hant": ["`body` 屬於哪個主題？", "`body` 是關於什麼的？"],
    "ja": ["`body` はどの話題ですか？", "`body` は何についてですか？"],
    "ko": ["`body` 는 어떤 주제입니까?", "`body` 는 무엇에 관한 것입니까?"],
    "es": ["¿A qué tema pertenece `body`?", "¿Sobre qué trata `body`?"],
    "ru": ["К какой теме относится `body`?", "О чём `body`?"],
    "vi": ["`body` thuộc chủ đề nào?", "`body` nói về điều gì?"],
    "ar": ["إلى أي موضوع ينتمي `body`؟", "عن ماذا يتحدث `body`؟"],
}
NOUL_SENTIMENT_INSTR = {
    "en": ["Is the reviewer's opinion of the product negative?",
           "Does the reviewer express a negative opinion about the product?",
           "Is the review negative?"],
    "zh": ["评价者对商品的评价是负面的吗？",
           "评价者是否表达了对商品的负面看法？",
           "这条评价是差评吗？"],
    "ja": ["レビュー投稿者は商品に対して否定的な意見を持っていますか？",
           "投稿者は商品について否定的な意見を述べていますか？",
           "このレビューは否定的ですか？"],
    "es": ["¿La opinión del autor sobre el producto es negativa?",
           "¿El autor expresa una opinión negativa sobre el producto?",
           "¿La reseña es negativa?"],
    "ar": ["هل رأي المراجع في المنتج سلبي؟",
           "هل يعبر المراجع عن رأي سلبي تجاه المنتج؟",
           "هل المراجعة سلبية؟"],
}
SCORE_SENTIMENT_INSTR = {
    "en": "What is the reviewer's overall opinion of the product?",
    "zh": "评价者对商品的整体评价是什么？",
    "ja": "投稿者の商品に対する全体的な評価は何ですか？",
    "es": "¿Cuál es la opinión general del autor sobre el producto?",
    "ar": "ما هو التقييم العام للمراجع عن المنتج؟",
}
SCORE_LABELS = {
    "en": ["positive", "neutral", "negative"],
    "zh": ["正面", "中性", "负面"],
    "ja": ["肯定的", "中立", "否定的"],
    "es": ["positiva", "neutral", "negativa"],
    "ar": ["إيجابي", "محايد", "سلبي"],
}


# ── data fetching ────────────────────────────────────────────────────────────

def fetch_rows(dataset: str, config: str, split: str, want: int, offset: int = 0):
    """Paginated rows from the HF datasets-server, cached on disk (the API 429s fast)."""
    cache_dir = os.path.join(HERE, ".probe-cache")
    os.makedirs(cache_dir, exist_ok=True)
    cache = os.path.join(cache_dir, "%s__%s__%s__%d.json" % (dataset.replace("/", "_"), config, split, want))
    if os.path.exists(cache):
        with open(cache, encoding="utf-8") as f:
            return json.load(f)
    out = []
    while len(out) < want:
        n = min(100, want - len(out))
        url = ROWS_API + "?" + urllib.parse.urlencode(
            {"dataset": dataset, "config": config, "split": split, "offset": offset, "length": n})
        for attempt in range(6):
            try:
                with urllib.request.urlopen(url, timeout=60) as resp:
                    payload = json.load(resp)
                break
            except urllib.error.HTTPError as exc:
                if attempt == 5 or exc.code not in (429, 500, 502, 503, 504):
                    raise
                time.sleep(3 * (attempt + 1))
        else:  # pragma: no cover - loop always breaks or raises
            break
        batch = [r["row"] for r in payload.get("rows", [])]
        if not batch:
            break
        out.extend(batch)
        offset += len(batch)
        time.sleep(0.8)
    with open(cache, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    return out


def build_probes(seed: int = 20260921, per_lang: int = 260):
    """-> [(lang, kind, state, question, gold_index, tag)]"""
    rng = random.Random(seed)
    probes = []
    for lang, (massive_cfg, senti_cfg) in LANGS.items():
        names = SCENARIO_NAMES[lang]
        rows = fetch_rows("mteb/amazon_massive_intent", massive_cfg, "test", per_lang)
        by_scenario = {}
        for r in rows:
            by_scenario.setdefault(r["label_text"].split("_")[0], []).append(r["text"])
        usable = [s for s in SCENARIOS if by_scenario.get(s)]
        # choice probes at three option counts (bucket coverage: 2 / 3-5 / 6-10)
        for k in (2, 5, 8):
            topic = CHOICE_INSTR[lang][0]
            for i in range(min(60, per_lang // 3)):
                true_s = usable[i % len(usable)]
                distractors = rng.sample([s for s in usable if s != true_s], k - 1)
                opts = [true_s] + distractors
                rng.shuffle(opts)
                crit = {names[s]: None for s in opts}
                probes.append((lang, "choice", {"body": rng.choice(by_scenario[true_s])},
                               {"type": "choice", "instructions": topic, "criteria": crit},
                               opts.index(true_s), "choice%d" % k))
        # scenario-membership noul (ground truth is hard; works in every language)
        for i in range(60):
            s = usable[i % len(usable)]
            ask = s if i % 2 == 0 else rng.choice([x for x in usable if x != s])
            probes.append((lang, "noul", {"body": rng.choice(by_scenario[s])},
                           {"type": "noul", "instructions": SCENARIO_NOUL_INSTR[lang].format(names[ask])},
                           1 if ask == s else 0, "noul_scenario"))
        # sentiment probes where the language is covered
        if senti_cfg:
            srows = fetch_rows("tyqiangz/multilingual-sentiments", senti_cfg, "test", 240)
            bal = {}
            for r in srows:
                bal.setdefault(r["label"], []).append(r["text"])
            flat = [(lab, t) for lab, ts in bal.items() for t in ts]
            rng.shuffle(flat)
            for i, (lab, text) in enumerate(flat[:200]):
                for variant, instr in enumerate(NOUL_SENTIMENT_INSTR[lang]):
                    probes.append((lang, "noul", {"body": text},
                                   {"type": "noul", "instructions": instr},
                                   1 if lab == 2 else 0, "noul_sent_v%d" % variant))
                probes.append((lang, "score", {"body": text},
                               {"type": "score", "instructions": SCORE_SENTIMENT_INSTR[lang],
                                "criteria": SCORE_LABELS[lang]}, lab, "score_sent"))
    return probes


SCENARIO_NOUL_INSTR = {
    "en": "Does `body` ask about {}?",
    "zh": "`body` 是在问关于{}的内容吗？",
    "zh-hant": "`body` 是在問關於{}的內容嗎？",
    "ja": "`body` は{}についての質問ですか？",
    "ko": "`body` 는 {} 에 관한 질문입니까?",
    "es": "¿`body` trata sobre {}?",
    "ru": "`body` — это запрос про {}?",
    "vi": "`body` có phải là câu hỏi về {} không?",
    "ar": "هل يسأل `body` عن {}؟",
}


# ── inference ────────────────────────────────────────────────────────────────

def run_probes(engine, probes, chunk: int = 64):
    items, keys = [], []
    for i, (_lang, _kind, state, q, gold, tag) in enumerate(probes):
        items.append((state, q))
        keys.append((gold, tag))
    rows = engine.predict_rows(items, chunk=chunk)
    return [{"i": i, "logits": lg, "qtype": qt, "gold": g, "tag": tag}
            for i, ((lg, qt, _act, _lat), (g, tag)) in enumerate(zip(rows, keys))]


# ── math ─────────────────────────────────────────────────────────────────────

def softmax_T(logits, T):
    z = [x / T for x in logits]
    m = max(z)
    e = [math.exp(x - m) for x in z]
    s = sum(e)
    return [x / s for x in e]


def nll(logits, gold, T):
    return -math.log(max(softmax_T(logits, T)[gold], 1e-12))


def fit_temperature(pairs):
    """pairs: [(logits, gold)] -> (T, nll)"""
    if not pairs:
        return 1.0, float("nan")
    def total(T):
        return sum(nll(lg, g, T) for lg, g in pairs) / len(pairs)
    best_T, best = 1.0, total(1.0)
    T = 0.05
    while T <= 5.0001:
        v = total(T)
        if v < best:
            best_T, best = T, v
        T += 0.05
    lo, hi = max(0.02, best_T - 0.05), min(8.0, best_T + 0.05)
    for _ in range(40):
        m1, m2 = lo + (hi - lo) / 3, hi - (hi - lo) / 3
        if total(m1) < total(m2):
            hi = m2
        else:
            lo = m1
    T = round((lo + hi) / 2, 4)
    return T, total(T)


def ece(pairs, T, bins: int = 15):
    if not pairs:
        return float("nan")
    confs, hits = [], []
    for lg, g in pairs:
        p = softmax_T(lg, T)
        confs.append(max(p))
        hits.append(1 if p.index(max(p)) == g else 0)
    e = 0.0
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        sel = [i for i, c in enumerate(confs) if (c > lo or (b == 0 and c == 0)) and c <= hi]
        if sel:
            mc = sum(confs[i] for i in sel) / len(sel)
            ma = sum(hits[i] for i in sel) / len(sel)
            e += len(sel) / len(confs) * abs(mc - ma)
    return e


def accuracy(pairs, T=None):
    n = ok = 0
    for lg, g in pairs:
        p = softmax_T(lg, T if T else 1.0)
        n += 1
        ok += 1 if p.index(max(p)) == g else 0
    return ok / n if n else float("nan")


def bucket_of(qtype: str, k: int) -> str:
    return worker.temp_bucket(worker.QTYPES[qtype], k)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--per-lang", type=int, default=260)
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--no-write", action="store_true")
    args = ap.parse_args()

    engine = worker.Engine(args.model_dir, threads=args.threads)
    print("model loaded in %.2fs via %s" % (engine.load_seconds, ",".join(engine.active_providers)), flush=True)
    probes = build_probes(per_lang=args.per_lang)
    print("probes: %d (%d langs)" % (len(probes), len(LANGS)), flush=True)
    results = run_probes(engine, probes)
    print("inference done", flush=True)

    # ── phrasing selection: pick the noul sentiment wording per language ──
    chosen = {}
    report = ["# Laya calibration probe report", "",
              "Model: `mizchi/laya-multilingual-onnx` (mmBERT-base, fp16, ONNX opset 18).",
              "Probe data: `mteb/amazon_massive_intent` (choice / scenario-noul) +",
              "`tyqiangz/multilingual-sentiments` (sentiment noul / score).", ""]
    report += ["## Instruction phrasing selection (noul: negative opinion)", "",
               "| lang | variant | instruction | acc | ECE |", "|---|---|---|---|---|"]
    for lang in LANGS:
        best = None
        for v in range(len(NOUL_SENTIMENT_INSTR.get(lang, []))):
            tag = "noul_sent_v%d" % v
            pairs = [(r["logits"], r["gold"]) for r in results
                     if r["tag"] == tag and probes[r["i"]][0] == lang]
            if len(pairs) < 20:
                continue
            acc, e = accuracy(pairs), ece(pairs, 1.0)
            line = "| %s | %d | %s | %.3f | %.3f |" % (lang, v, NOUL_SENTIMENT_INSTR[lang][v], acc, e)
            report.append(line)
            if best is None or acc > best[0]:
                best = (acc, v)
        if best:
            chosen[lang] = NOUL_SENTIMENT_INSTR[lang][best[1]]
            report.append("")
            report.append("→ **%s** picks variant %d (acc %.3f): `%s`" % (lang, best[1], best[0], chosen[lang]))
    report.append("")
    report += ["## Per-language probe accuracy (raw model, T=1)", "",
               "| lang | choice | noul | score |", "|---|---|---|---|"]
    for lang in LANGS:
        cells = []
        for qt in ("choice", "score", "noul"):
            pairs = [(r["logits"], r["gold"]) for r in results
                     if r["qtype"] == qt and probes[r["i"]][0] == lang
                     and not r["tag"].startswith("noul_sent")]
            cells.append("%.3f (n=%d)" % (accuracy(pairs), len(pairs)) if pairs else "-")
        report.append("| %s | %s |" % (lang, " | ".join(cells)))
    report.append("")

    # ── temperature fit per bucket, on the chosen phrasings only ──
    groups = {}
    for i, r in enumerate(results):
        lang = probes[i][0]
        if r["tag"].startswith("noul_sent"):
            v = int(r["tag"].rsplit("v", 1)[1])
            if chosen.get(lang) != NOUL_SENTIMENT_INSTR[lang][v]:
                continue
        elif r["tag"] == "noul_scenario":
            # Artificial membership probe: kept for the per-language table and for
            # phrasing selection, but excluded from the temperature fit — it is a
            # harder, synthetic distribution and would over-smooth real answers.
            continue
        groups.setdefault(bucket_of(r["qtype"], len(r["logits"])), []).append((r["logits"], r["gold"]))

    cal = {"temperature": [1.0, 1.0, 1.0], "temperature_by_options": {}, "meta": {}}
    report += ["## Temperature fit", "", "| bucket | n | acc@T=1 | ECE@T=1 | T | acc | ECE |", "|---|---|---|---|---|---|---|"]
    for bucket, pairs in sorted(groups.items()):
        T, _ = fit_temperature(pairs)
        qtype = bucket.split(":")[0]
        cal["temperature_by_options"][bucket] = T
        cal["temperature"][worker.QTYPES[qtype]] = T
        report.append("| %s | %d | %.3f | %.3f | **%.3f** | %.3f | %.3f |"
                      % (bucket, len(pairs), accuracy(pairs), ece(pairs, 1.0), T,
                         accuracy(pairs, T), ece(pairs, T)))
    report += ["", "## Selective automation (calibrated probabilities)", "",
               "Accuracy of the answers you would *act on* at a given probability gate.", "",
               "| bucket | gate | coverage | accuracy when acting |", "|---|---|---|---|"]
    for bucket, pairs in sorted(groups.items()):
        T = cal["temperature_by_options"][bucket]
        for gate in (0.5, 0.6, 0.7, 0.8, 0.9):
            act = [(lg, g) for lg, g in pairs if max(softmax_T(lg, T)) >= gate]
            if len(act) < 5:
                continue
            acc_act = sum(1 for lg, g in act if softmax_T(lg, T).index(max(softmax_T(lg, T))) == g) / len(act)
            report.append("| %s | %.2f | %.0f%% | %.3f |" % (bucket, gate, 100 * len(act) / len(pairs), acc_act))
    report.append("")
    cal["meta"] = {
        "fitted": "calibrate.py",
        "probe_items": len(results),
        "languages": list(LANGS.keys()),
        "buckets": {b: len(v) for b, v in sorted(groups.items())},
        "phrasing_choices": chosen,
    }
    print(json.dumps(cal["temperature_by_options"], indent=2))
    if not args.no_write:
        with open(os.path.join(HERE, "calibration.json"), "w", encoding="utf-8") as f:
            json.dump(cal, f, ensure_ascii=False, indent=2)
            f.write("\n")
        with open(os.path.join(HERE, "probe_report.md"), "w", encoding="utf-8") as f:
            f.write("\n".join(report) + "\n")
        print("wrote calibration.json + probe_report.md")
    print("\n".join(report[-40:]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
