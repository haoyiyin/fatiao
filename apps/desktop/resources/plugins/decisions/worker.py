"""Laya decision worker — JSONL stdin/stdout, one process per pack.

Faithful port of upstream Laya inference (convaiinnovations/laya, Apache-2.0):
  * prompt construction: rl_common.build_sequence / render_options (verbatim logic)
  * answer formatting:   rl_agent_api.RLAgent.system_one
  * calibration:         logits / temperature_by_options[<qtype>:<k>] -> softmax
Everything torch is replaced by onnxruntime + tokenizers, so the runtime is
~35 MB of wheels instead of torch + transformers.

Protocol (one JSON object per line, stdin in / stdout out, matches pythonenv.mjs PyWorker):
  {"id":1,"op":"decide","args":{"state":{...},"questions":{...}}}
  {"id":2,"op":"raw","args":{...}}                # uncalibrated logits (fitting)
  {"id":3,"op":"batch","args":{"items":[...]}}  # one row per (state, question)
  {"id":4,"op":"status"} / {"id":5,"op":"warmup"}
Replies: {"id":N,"ok":true,"value":...} | {"id":N,"ok":false,"error":"..."}
"""
from __future__ import annotations

import json
import math
import os
import sys
import time

# ── upstream constants ────────────────────────────────────────────────────────

QTYPES = {"choice": 0, "score": 1, "noul": 2}
QTYPE_NAMES = {v: k for k, v in QTYPES.items()}


def temp_bucket(qtype: int, k: int) -> str:
    size = "2" if k <= 2 else "3-5" if k <= 5 else "6-10" if k <= 10 else "11+"
    return "%s:%s" % (QTYPE_NAMES[int(qtype)], size)


def serialize_state(state) -> str:
    if isinstance(state, str):
        return state
    return json.dumps(state, ensure_ascii=False)


def render_options(q: dict) -> list:
    """Option texts in label-index order (upstream rl_common.render_options)."""
    t, crit = q["t"], q.get("crit")
    if t == "choice":
        return [k if not v else "%s: %s" % (k, v) for k, v in crit.items()]
    if t == "score":
        return ["level %d: %s" % (i, c) for i, c in enumerate(crit)]
    crit = crit or {}
    return [
        "false: " + (crit.get("false") or "no, the statement does not hold"),
        "true: " + (crit.get("true") or "yes, the statement holds"),
    ]


def build_sequence(tok, state, q: dict, max_len: int, head_max_len: int,
                   option_order=None, truncate_left: bool = False):
    """[CLS] <type> question: <ins> [SEP] [MASK] opt0 [MASK] opt1 ... [SEP] <state> [SEP]."""
    mask_tok = tok.mask_token
    opts = render_options(q)
    order = option_order if option_order is not None else list(range(len(opts)))
    ins = str(q["ins"]).replace(mask_tok, " ")
    head_ids = tok("%s question: %s" % (q["t"], ins), add_special_tokens=False)["input_ids"]
    opt_ids = []
    for i in order:
        opt_ids.append([tok.mask_token_id] + tok(" " + opts[i].replace(mask_tok, " "), add_special_tokens=False)["input_ids"][:48])
    opt_budget = head_max_len - sum(len(o) for o in opt_ids)
    if opt_budget < 16:  # too many / too long options: shrink every option text evenly
        per = max(4, (head_max_len - 16) // max(1, len(opt_ids)))
        opt_ids = [o[:per] for o in opt_ids]
        opt_budget = head_max_len - sum(len(o) for o in opt_ids)
    head_ids = head_ids[:max(8, opt_budget)]
    ids = [tok.cls_token_id] + head_ids + [tok.sep_token_id]
    markers = []
    for o in opt_ids:
        markers.append(len(ids))
        ids.extend(o)
    ids.append(tok.sep_token_id)
    room = max(0, max_len - len(ids) - 1)
    st = tok(serialize_state(state).replace(mask_tok, " "), add_special_tokens=False)["input_ids"]
    st = st[-room:] if truncate_left else st[:room]
    ids = ids + st + [tok.sep_token_id]
    return ids[:max_len], [m for m in markers if m < max_len]


def confidence_from_probs(p, k: int) -> float:
    """Jev-style confidence: 1 - normalized entropy of the answer distribution."""
    if k < 2:
        return 1.0
    ent = 0.0
    for x in p[:k]:
        ent -= x * math.log(max(x, 1e-12))
    return 1.0 - ent / math.log(k)


def normalize_question(qdef: dict) -> dict:
    """Jev-shaped question -> internal {t, ins, crit} (upstream RLAgent._to_internal)."""
    t = str(qdef.get("type") or "").strip()
    if t not in QTYPES:
        raise ValueError("question type must be choice | score | noul, got %r" % (t,))
    ins = qdef.get("instructions")
    if ins is None:
        raise ValueError("question instructions are required")
    if not isinstance(ins, str):
        ins = json.dumps(ins, ensure_ascii=False)
    crit = qdef.get("criteria")
    if t == "choice":
        if isinstance(crit, list):
            crit = {c: None for c in crit}
        if not isinstance(crit, dict) or len(crit) < 2:
            raise ValueError("choice questions need criteria: >=2 options (object of key->description, or list)")
        if len(crit) > 20:
            raise ValueError("choice questions accept at most 20 options (head budget is fixed)")
    elif t == "score":
        if not isinstance(crit, list) or len(crit) < 2:
            raise ValueError("score questions need criteria: an ordered list of >=2 levels")
        if len(crit) > 20:
            raise ValueError("score questions accept at most 20 levels")
    else:  # noul
        if isinstance(crit, list):
            crit = {k: v for k, v in zip(("false", "true"), crit) if v is not None}
        if crit is not None and not isinstance(crit, dict):
            raise ValueError("noul criteria must be {false, true} or omitted")
    return {"t": t, "ins": ins, "crit": crit}


# ── tokenizer adapter (tokenizers lib, no transformers) ──────────────────────

class Tok:
    """Minimal stand-in for the transformers tokenizer surface used above."""

    def __init__(self, tokenizer_json: str, tokenizer_config: str | None = None):
        from tokenizers import Tokenizer

        self.t = Tokenizer.from_file(tokenizer_json)
        cfg = {}
        if tokenizer_config and os.path.exists(tokenizer_config):
            with open(tokenizer_config, encoding="utf-8") as f:
                cfg = json.load(f)
        self.mask_token = cfg.get("mask_token") or "<mask>"
        self.mask_token_id = self._id(self.mask_token, "mask")
        self.cls_token_id = self._id(cfg.get("cls_token") or "<bos>", "cls")
        self.sep_token_id = self._id(cfg.get("sep_token") or "<eos>", "sep")
        self.pad_token_id = self._id(cfg.get("pad_token") or "<pad>", "pad")

    def _id(self, token: str, what: str) -> int:
        tid = self.t.token_to_id(token)
        if tid is None:
            raise ValueError("tokenizer is missing the %s token %r" % (what, token))
        return tid

    def __call__(self, text: str, add_special_tokens: bool = False) -> dict:
        return {"input_ids": self.t.encode(text, add_special_tokens=add_special_tokens).ids}


# ── engine ───────────────────────────────────────────────────────────────────

class Engine:
    def __init__(self, model_dir: str, threads: int = 0, provider: str = "cpu"):
        import numpy as np
        import onnxruntime as ort

        self.np = np
        self.model_dir = model_dir
        with open(os.path.join(model_dir, "rl_agent_config.json"), encoding="utf-8") as f:
            self.cfg = json.load(f)
        cal_path = os.environ.get("FATIAO_DECISIONS_CALIBRATION") or os.path.join(model_dir, "calibration.json")
        if os.path.exists(cal_path):
            with open(cal_path, encoding="utf-8") as f:
                cal = json.load(f)
            self.temperature = cal.get("temperature") or self.cfg.get("temperature") or [1.0, 1.0, 1.0]
            self.temperature_by_options = cal.get("temperature_by_options") or self.cfg.get("temperature_by_options") or {}
        else:
            # shipped uncalibrated by the authors (see model card "Ships uncalibrated")
            self.temperature = self.cfg.get("temperature") or [1.0, 1.0, 1.0]
            self.temperature_by_options = self.cfg.get("temperature_by_options") or {}
        self.max_len = int(self.cfg["max_len"])
        self.head_max_len = int(self.cfg["head_max_len"])
        self.tok = Tok(os.path.join(model_dir, "tokenizer", "tokenizer.json"),
                       os.path.join(model_dir, "tokenizer", "tokenizer_config.json"))
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if threads > 0:
            so.intra_op_num_threads = threads
            so.inter_op_num_threads = 1
        want = ["CoreMLExecutionProvider", "CPUExecutionProvider"] if provider == "coreml" else ["CPUExecutionProvider"]
        avail = ort.get_available_providers()
        providers = [p for p in want if p in avail] or ["CPUExecutionProvider"]
        t0 = time.time()
        self.session = ort.InferenceSession(os.path.join(model_dir, "model.onnx"), so, providers=providers)
        self.load_seconds = round(time.time() - t0, 2)
        self.active_providers = self.session.get_providers()

    def _encode(self, state, q: dict):
        seq, mk = build_sequence(self.tok, state, q, self.max_len, self.head_max_len)
        if len(mk) != len(render_options(q)):
            raise ValueError("options do not fit in head_max_len=%d tokens" % self.head_max_len)
        return seq, mk

    def _forward(self, rows, markers, qtypes):
        """rows/markers/qtypes -> (logits, act_p, attn) ndarrays."""
        np = self.np
        n, L = len(rows), max(len(r) for r in rows)
        kmax = max(len(m) for m in markers)
        input_ids = np.full((n, L), self.tok.pad_token_id, dtype=np.int64)
        attn = np.zeros((n, L), dtype=np.int64)
        mpos = np.zeros((n, kmax), dtype=np.int64)
        mmask = np.zeros((n, kmax), dtype=bool)
        for i, (r, m) in enumerate(zip(rows, markers)):
            input_ids[i, :len(r)] = r
            attn[i, :len(r)] = 1
            mpos[i, :len(m)] = m
            mmask[i, :len(m)] = True
        logits, act = self.session.run(None, {
            "input_ids": input_ids,
            "attention_mask": attn,
            "marker_pos": mpos,
            "marker_mask": mmask,
            "qtype": np.array(qtypes, dtype=np.int64),
        })
        act = np.asarray(act, dtype=np.float64)
        act_p = np.exp(act - act.max(-1, keepdims=True))
        act_p = act_p / act_p.sum(-1, keepdims=True)
        return logits, act_p, attn

    def predict_rows(self, items, chunk: int = 64):
        """items: [(state, question_dict)] -> [(logits, qtype, act_p, latency_ms)]

        Row-level batch API (calibration + any future bulk use): each item is its own
        sequence, chunked so padding never blows up memory."""
        prepped = [(s, normalize_question(q)) for s, q in items]
        out = []
        for start in range(0, len(prepped), chunk):
            part = prepped[start:start + chunk]
            rows, markers, qtypes = [], [], []
            for state, q in part:
                seq, mk = self._encode(state, q)
                rows.append(seq)
                markers.append(mk)
                qtypes.append(QTYPES[q["t"]])
            t0 = time.time()
            logits, act_p, _attn = self._forward(rows, markers, qtypes)
            lat = round((time.time() - t0) * 1000, 1)
            for i, (_state, q) in enumerate(part):
                k = len(markers[i])
                out.append(([float(x) for x in logits[i, :k]], q["t"], float(act_p[i, 0]), lat))
        return out

    def _run(self, state, questions: dict, raw: bool = False) -> dict:
        np = self.np
        qids = list(questions.keys())
        if not qids:
            raise ValueError("questions must not be empty")
        internal = {qid: normalize_question(questions[qid]) for qid in qids}
        rows, markers, qtypes = [], [], []
        for qid in qids:
            q = internal[qid]
            seq, mk = self._encode(state, q)
            rows.append(seq)
            markers.append(mk)
            qtypes.append(QTYPES[q["t"]])
        t0 = time.time()
        logits, act_p, attn = self._forward(rows, markers, qtypes)
        elapsed = round((time.time() - t0) * 1000, 1)
        out = {}
        for r, qid in enumerate(qids):
            q = internal[qid]
            k = len(markers[r])
            z = np.asarray(logits[r, :k], dtype=np.float64)
            qt = QTYPES[q["t"]]
            scaled = z / float(self.temperature_by_options.get(temp_bucket(qt, k), self.temperature[qt]))
            p = np.exp(scaled - scaled.max())
            p = p / p.sum()
            if raw:
                out[qid] = {"logits": [round(float(x), 6) for x in z],
                            "temperature": float(self.temperature_by_options.get(temp_bucket(qt, k), self.temperature[qt])),
                            "qtype": q["t"], "k": k}
                continue
            item = {"act_probability": round(float(act_p[r, 0]), 4)}
            if q["t"] == "choice":
                keys = list(q["crit"].keys())
                prob = {kk: round(float(v), 4) for kk, v in zip(keys, p)}
                item.update({"type": "choice", "choice": keys[int(p.argmax())], "probabilities": prob,
                             "confidence": round(confidence_from_probs(p, k), 4)})
            elif q["t"] == "score":
                item.update({"type": "score", "score": round(float((np.arange(k) * p).sum()), 4),
                             "legend": {str(i): c for i, c in enumerate(q["crit"])},
                             "probabilities": {str(i): round(float(v), 4) for i, v in enumerate(p)},
                             "confidence": round(confidence_from_probs(p, k), 4)})
            else:
                item.update({"type": "noul", "noul": round(float(p[1]), 4)})
            out[qid] = item
        return {"answers": out, "usage": {"input_tokens": int(attn.sum()), "output_tokens": 0,
                                          "latency_ms": elapsed, "batch": len(rows)}}


# ── JSONL loop ───────────────────────────────────────────────────────────────

def main() -> None:
    model_dir = os.environ.get("FATIAO_DECISIONS_MODEL_DIR", "")
    provider = os.environ.get("FATIAO_DECISIONS_PROVIDER", "cpu")
    threads = int(os.environ.get("FATIAO_DECISIONS_THREADS", "0") or 0)
    engine = None
    if os.environ.get("FATIAO_DECISIONS_PRELOAD") == "1" and model_dir:
        engine = Engine(model_dir, threads, provider)
        sys.stderr.write("laya worker: model loaded in %.2fs (%s)\n"
                         % (engine.load_seconds, ",".join(engine.active_providers)))
        sys.stderr.flush()
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = None
        try:
            req = json.loads(line)
            op = req.get("op") or req.get("cmd")
            args = req.get("args") or {}
            if op == "status":
                value = {"loaded": engine is not None, "modelDir": model_dir,
                         "providers": engine.active_providers if engine else [],
                         "loadSeconds": engine.load_seconds if engine else None}
            elif op == "warmup":
                if engine is None:
                    engine = Engine(model_dir, threads, provider)
                value = {"loaded": True, "loadSeconds": engine.load_seconds,
                         "providers": engine.active_providers}
            elif op in ("decide", "raw"):
                if engine is None:
                    engine = Engine(model_dir, threads, provider)
                value = engine._run(args.get("state"), args.get("questions") or {}, raw=(op == "raw"))
            elif op == "batch":
                # items: [{"label":..., "state":..., "questions":{qid:qdef}}] -> one row per (state, qid)
                if engine is None:
                    engine = Engine(model_dir, threads, provider)
                items, labels = [], []
                for entry in args.get("items") or []:
                    for qid, qdef in (entry.get("questions") or {}).items():
                        items.append((entry.get("state"), qdef))
                        labels.append("%s|%s" % (entry.get("label", ""), qid))
                rows = engine.predict_rows(items)
                value = {"rows": [{"label": lb, "logits": lg, "qtype": qt, "act": ac, "latency_ms": lm}
                                  for lb, (lg, qt, ac, lm) in zip(labels, rows)]}
            elif op == "ping":
                value = {"pong": True}
            else:
                raise ValueError("unknown op %r" % (op,))
            out.write(json.dumps({"id": req.get("id"), "ok": True, "value": value}, ensure_ascii=False) + "\n")
        except Exception as exc:  # noqa: BLE001 — one bad request must not kill the worker
            out.write(json.dumps({"id": (req or {}).get("id"), "ok": False,
                                  "error": "%s: %s" % (type(exc).__name__, exc)}, ensure_ascii=False) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
