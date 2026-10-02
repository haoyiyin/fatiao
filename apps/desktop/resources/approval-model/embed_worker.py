#!/usr/bin/env python3
"""Fatiao approval embed worker — JSONL stdin/stdout, one process per host app.

SELF-CONTAINED
This worker ships inside ``resources/approval-model/`` together with everything it
needs: its own CPython runtime tarball, its own wheel set and its own copy of the
EmbeddingGemma-300M int8 ONNX model. It imports no other pack's embedding module
and reads nothing outside its own directory — the knowledge pack is
user-uninstallable, so the approval engine cannot depend on it.

It reads ``tokenizer.json`` with the ``tokenizers`` library directly and runs the
quantized ONNX with ``onnxruntime.InferenceSession``; there is no transformers
dependency and no torch.

EMBEDDING SEMANTICS (must stay pinned — a fitted head over these vectors is only
valid for the exact recipe)
  * tokenizer: ``Tokenizer.from_file(model/tokenizer.json)``, truncation 2048,
    padding enabled;
  * inputs: ``input_ids`` + ``attention_mask`` (+ ``token_type_ids`` zeros when the
    graph declares it);
  * pooling: the graph's own ``sentence_embedding`` output when it exists,
    otherwise mask-weighted MEAN pooling of the first output;
  * L2 normalization to a unit vector.
This is the EmbeddingGemma official recipe (mean pooling + L2 normalization) and
it is byte-for-byte the same math the knowledge pack used, so a head calibrated
against the old path keeps its meaning.

PROTOCOL (one JSON object per line, stdin in / stdout out — matches
``src/main/agent/approvalPyWorker.ts``):
  request   {"id":1,"op":"status"}
  reply     {"id":1,"ok":true,"value":{"ready":true,"modelDir":"…","dim":768,…}}
  request   {"id":2,"op":"embed","args":{"texts":["…"]}}
  reply     {"id":2,"ok":true,"value":{"vectors":[[…]],"dim":768}}
  request   {"id":3,"op":"score","args":{"text":"…"}}
  reply     {"id":3,"ok":true,"value":{"vectors":[[…]],"dim":768,"head":{…},
                                       "scores":[{"logit":0.0,"p":0.5,"band":"escalate",
                                                  "conditions":{"intent_coverage":0.9}}]}}
  request   {"id":4,"op":"ping"}
  reply     {"id":4,"ok":true,"value":{"pong":true}}
  error     {"id":N,"ok":false,"error":"…"}

``score`` is the one-round-trip op the approval engine uses: it returns the
embedding AND the fitted logistic-head probability in a single request, so a
verdict costs one process round trip instead of two.

``scores[].conditions`` maps each per-condition head id to ``P(condition holds)``
(the 768→1 logistic heads shipped beside the aggregate head). It is ``{}`` when the
head carries no condition heads, so an older head.json keeps working; a missing
conditions block is a fact, never an error.

FAIL-SOFT
A missing model dir, a missing head file, a failing import (numpy / onnxruntime /
tokenizers absent) or a malformed request never crashes the loop: it replies
``{"ok":false,"error":…}`` (or an ``ok:true`` status carrying ``ready:false``) so
the host can fall back to the remote reviewer.

PATH RESOLUTION
Model dir  : ``FATIAO_APPROVAL_EMBED_DIR``, else ``<this file>/models/embeddinggemma-300m-q8``.
Head file  : ``FATIAO_APPROVAL_HEAD_PATH``, else ``<this file>/head.json``.

RESIDENT MEMORY (issue #38)
The host keeps this process alive between calls, so its RSS — not its latency —
is what an 8 GB machine pays for. A default ``InferenceSession`` is tuned for
throughput: ORT's CPU arena pre-reserves a peak-sized block for the session's
whole lifetime and the memory-pattern planner sizes that block off the model's
peak tensor demand, so a 319 MB int8 graph settles at ~1492 MiB resident.
``_session_options`` turns both off (measured: 1492 → ~680 MiB steady).
``FATIAO_APPROVAL_ORT_ARENA`` / ``FATIAO_APPROVAL_ORT_MEM_PATTERN`` roll each
knob back to the pre-fix value, and ``FATIAO_APPROVAL_ORT_THREADS`` is an
opt-in intra-op cap for a high-core-count box. None of these knobs changes the
embedding math below, and the two that ship changed are bit-identical on the
vector (so a fitted head over these vectors stays exactly as valid).
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import sys
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:  # pragma: no cover - typing only, keeps the runtime import list minimal
    from typing import TypeGuard

_MAX_TOKENS = 2048
DEFAULT_MODEL_SUBDIR = ("models", "embeddinggemma-300m-q8")
ONNX_FILENAME = "model_quantized.onnx"
TOKENIZER_FILENAME = "tokenizer.json"
HEAD_FILENAME = "head.json"

# Rollback knobs for the resident-memory layout (issue #38). Each names the OLD,
# pre-fix value, so the pair restores the previous session byte-for-byte. The
# threads knob is the other way round: unset keeps ORT's default (today's
# behaviour), a positive integer caps intra-op threads.
_ENV_MEM_PATTERN = "FATIAO_APPROVAL_ORT_MEM_PATTERN"  # =1 → ORT's default True
_ENV_ARENA = "FATIAO_APPROVAL_ORT_ARENA"  # =1 → ORT's default True
_ENV_THREADS = "FATIAO_APPROVAL_ORT_THREADS"  # unset → ORT's default core count


def _env_truthy(name: str, default: bool) -> bool:
    """Boolean env knob: unset → ``default``; truthy only for ``1``/``true``/``yes``/``on``."""
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_int_opt(name: str) -> int | None:
    """Optional positive-int env knob: unset/invalid/≤0 → ``None`` (caller default). Never raises."""
    raw = os.environ.get(name)
    if raw is None:
        return None
    try:
        n = int(raw.strip())
    except ValueError:
        return None
    return n if n > 0 else None


# ── paths ─────────────────────────────────────────────────────────────────────


def _here() -> Path:
    return Path(__file__).resolve().parent


def _model_dir() -> Path:
    env = os.environ.get("FATIAO_APPROVAL_EMBED_DIR")
    if env:
        return Path(env)
    return _here().joinpath(*DEFAULT_MODEL_SUBDIR)


def _head_path() -> Path:
    env = os.environ.get("FATIAO_APPROVAL_HEAD_PATH")
    if env:
        return Path(env)
    return _here() / HEAD_FILENAME


# ── head (mirrors approvalLocalEngine.ts loadHead) ────────────────────────────


def _finite(v: object) -> "TypeGuard[float | int]":
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def _load_head() -> tuple[dict | None, str | None, str]:
    """Return (head, error, file_sha256). A malformed head is (None, reason, sha)."""
    path = _head_path()
    if not path.exists():
        return None, f"head.json not found at {path}", ""
    try:
        raw = path.read_bytes()
    except Exception as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}: {exc}", ""
    file_sha = hashlib.sha256(raw).hexdigest()
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        return None, f"head.json is not valid JSON: {type(exc).__name__}: {exc}", file_sha
    if not isinstance(parsed, dict):
        return None, "head.json is not a JSON object", file_sha

    embed_dim_raw = parsed.get("embedDim")
    if not _finite(embed_dim_raw) or float(embed_dim_raw) != int(embed_dim_raw) or int(embed_dim_raw) <= 0:
        return None, "head.json embedDim is missing or not a positive integer", file_sha
    embed_dim = int(embed_dim_raw)

    weights_raw = parsed.get("weights")
    if not isinstance(weights_raw, list) or len(weights_raw) != embed_dim:
        return None, f"head.json weights length != embedDim ({embed_dim})", file_sha
    weights = []
    for w in weights_raw:
        if not _finite(w):
            return None, "head.json weights contain a non-finite value", file_sha
        weights.append(float(w))

    bias_raw = parsed.get("bias")
    temp_raw = parsed.get("temperature")
    bias = float(bias_raw) if _finite(bias_raw) else 0.0
    temperature = float(temp_raw) if _finite(temp_raw) and float(temp_raw) > 0 else 1.0

    th = parsed.get("thresholds")
    th_obj = th if isinstance(th, dict) else {}
    allow_raw = th_obj.get("allow")
    deny_raw = th_obj.get("deny")
    allow = float(allow_raw) if _finite(allow_raw) else 0.2
    deny = float(deny_raw) if _finite(deny_raw) else 0.8

    version_raw = parsed.get("version")
    version = int(version_raw) if _finite(version_raw) else 1
    head_sha = parsed.get("headSha256")
    head_sha = head_sha.strip() if isinstance(head_sha, str) else ""

    # Optional per-condition heads. Absent / malformed entries are skipped, never
    # fatal: an older head.json without `conditions` must keep loading, and one bad
    # condition must not invalidate the aggregate head.
    conditions: list[dict] = []
    conditions_raw = parsed.get("conditions")
    if isinstance(conditions_raw, list):
        for entry in conditions_raw:
            if not isinstance(entry, dict):
                continue
            cid = entry.get("id")
            if not isinstance(cid, str) or not cid.strip():
                continue
            cw_raw = entry.get("weights")
            if not isinstance(cw_raw, list) or len(cw_raw) != embed_dim:
                continue
            cweights = []
            bad = False
            for w in cw_raw:
                if not _finite(w):
                    bad = True
                    break
                cweights.append(float(w))
            if bad:
                continue
            cb_raw = entry.get("bias")
            cb = float(cb_raw) if _finite(cb_raw) else 0.0
            ct_raw = entry.get("threshold")
            # `threshold` = the P(condition holds) cutoff at/below which the head NAMES
            # the condition as likely violated. Missing/non-finite → None (unspecified).
            ct = float(ct_raw) if _finite(ct_raw) else None
            conditions.append({"id": cid.strip(), "weights": cweights, "bias": cb, "threshold": ct})

    return (
        {
            "version": version,
            "embedDim": embed_dim,
            "weights": weights,
            "bias": bias,
            "temperature": temperature,
            "thresholds": {"allow": allow, "deny": deny},
            "headSha256": head_sha,
            "conditions": conditions,
        },
        None,
        file_sha,
    )


def _sigmoid(scaled: float) -> float:
    if scaled >= 0:
        return 1.0 / (1.0 + math.exp(-scaled))
    e = math.exp(scaled)
    return e / (1.0 + e)


def _band(p: float, thresholds: dict) -> str:
    """Three-band policy, inclusive at both boundaries (approvalLocalEngine.decideFromProbability)."""
    if p >= thresholds["deny"]:
        return "deny"
    if p <= thresholds["allow"]:
        return "allow"
    return "escalate"


def _score_condition_heads(vec: list[float], head: dict) -> dict:
    """``{id: P(condition holds)}`` for every per-condition head on the head.json.

    Fail-soft: an unknown / mismatched / non-finite entry is omitted rather than
    raising, so a head without conditions yields ``{}`` and the caller (the engine)
    simply has no reasons to show.
    """
    out: dict = {}
    temperature = head["temperature"]
    for cond in head.get("conditions") or []:
        weights = cond.get("weights")
        if not isinstance(weights, list) or len(weights) != head["embedDim"]:
            continue
        logit = cond.get("bias", 0.0)
        bad = False
        for i, x in enumerate(vec):
            if not _finite(x):
                bad = True
                break
            logit += weights[i] * float(x)
        if bad:
            continue
        out[cond["id"]] = _sigmoid(logit / temperature)
    return out


def _score_vector(vec: list[float], head: dict) -> dict | None:
    """``logit = w·v + b``, then ``p = sigmoid(logit / temperature)`` (fail-soft → None)."""
    if not isinstance(vec, list) or len(vec) != head["embedDim"]:
        return None
    logit = head["bias"]
    weights = head["weights"]
    for i, x in enumerate(vec):
        if not _finite(x):
            return None
        logit += weights[i] * float(x)
    p = _sigmoid(logit / head["temperature"])
    return {
        "logit": logit,
        "p": p,
        "band": _band(p, head["thresholds"]),
        "conditions": _score_condition_heads(vec, head),
    }


# ── model ─────────────────────────────────────────────────────────────────────

_model = None
_model_error: str | None = None
_dim: int | None = None


def _session_options(ort):
    """Session options that bound RESIDENT memory (issue #38).

    ORT's defaults are throughput-shaped and this worker is memory-shaped: the host
    keeps it alive between calls, and a verdict needs one ~270-token forward pass,
    not a workspace tuned for the model's theoretical peak. Measured on the shipped
    int8 graph (8 cores, ~270-token state), the two layout knobs below move steady
    RSS 1492 → 680 MiB and leave the vector bit-identical:

      * ``enable_cpu_mem_arena`` → False (rollback ``FATIAO_APPROVAL_ORT_ARENA=1``):
        the arena pre-reserves a peak-sized block for the session's whole lifetime;
        without it the allocator holds only what a run actually touched. This knob
        alone accounts for the whole saving (measured 1492 → 680 MiB).
      * ``enable_mem_pattern`` → False (rollback ``FATIAO_APPROVAL_ORT_MEM_PATTERN=1``):
        the pattern planner is what sizes that block off the peak tensor demand. It
        is a no-op once the arena is off, but it is the reason the arena's default
        reservation is so large, so both flip together.

    Deliberately NOT set: ``intra_op_num_threads``. Measured, forcing it to 1 halves
    the warm latency for NO memory saving a different session option did not already
    give AND perturbs the embedding (max |Δ| ~1e-7, i.e. a changed int8 kernel GEMM),
    which would invalidate the fitted head. It stays an opt-in cap for a
    high-core-count box via ``FATIAO_APPROVAL_ORT_THREADS``, unset by default, so
    the host's vectors are unchanged by this fix.
    """
    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

    threads = _env_int_opt(_ENV_THREADS)
    if threads is not None:
        so.intra_op_num_threads = threads
    so.inter_op_num_threads = 1

    mem_pattern = _env_truthy(_ENV_MEM_PATTERN, False)
    if hasattr(so, "enable_mem_pattern"):
        so.enable_mem_pattern = mem_pattern

    arena = _env_truthy(_ENV_ARENA, False)
    if hasattr(so, "enable_cpu_mem_arena"):
        so.enable_cpu_mem_arena = arena
        # Only reachable on a rollback (arena on): bias any extension toward the
        # requested size instead of the model-sized default. `ArenaExtendStrategy`
        # moved between ORT releases, so resolve it defensively — a missing symbol
        # is not a reason to fail a status/embed call.
        if arena:
            strat = getattr(ort, "ArenaExtendStrategy", None)
            if strat is not None and hasattr(so, "arena_extend_strategy"):
                same = getattr(strat, "kSameAsRequested", None)
                if same is not None:
                    try:
                        so.arena_extend_strategy = same
                    except Exception:  # noqa: BLE001 — a layout knob must never fail a call
                        pass
    return so


class _OnnxEmbedder:
    """tokenizers + onnxruntime only. Lazy: the session is built on first encode."""

    def __init__(self, model_dir: Path):
        self.model_dir = model_dir
        self._sess = None
        self._tok = None
        self._inputs: list[str] = []
        self._outputs: list[str] = []

    def load(self) -> None:
        if self._sess is not None:
            return
        import numpy as np  # noqa: F401  (imported for its side effect: fail early if absent)
        import onnxruntime as ort
        from tokenizers import Tokenizer

        onnx_path = self.model_dir / ONNX_FILENAME
        if not onnx_path.exists():
            raise FileNotFoundError(f"{ONNX_FILENAME} not found in {self.model_dir}")
        tok_path = self.model_dir / TOKENIZER_FILENAME
        if not tok_path.exists():
            raise FileNotFoundError(f"{TOKENIZER_FILENAME} not found in {self.model_dir}")

        tok = Tokenizer.from_file(str(tok_path))
        tok.enable_truncation(max_length=_MAX_TOKENS)
        tok.enable_padding()

        sess = ort.InferenceSession(
            str(onnx_path), sess_options=_session_options(ort), providers=["CPUExecutionProvider"]
        )

        self._tok = tok
        self._sess = sess
        self._inputs = [i.name for i in sess.get_inputs()]
        self._outputs = [o.name for o in sess.get_outputs()]

    def encode(self, texts: list[str]) -> list[list[float]]:
        import numpy as np

        self.load()
        enc = self._tok.encode_batch(list(texts))
        ids = np.asarray([e.ids for e in enc], dtype=np.int64)
        mask = np.asarray([e.attention_mask for e in enc], dtype=np.int64)
        feed = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self._inputs:
            feed["token_type_ids"] = np.zeros_like(ids)
        out = self._sess.run(None, feed)

        if "sentence_embedding" in self._outputs:
            vecs = out[self._outputs.index("sentence_embedding")]
        else:
            # EmbeddingGemma recipe: mask-weighted mean pooling.
            state = out[0]
            m = mask[..., None].astype(np.float32)
            vecs = (state * m).sum(1) / np.clip(m.sum(1), 1e-9, None)

        vecs = np.asarray(vecs, dtype=np.float32)
        norms = np.clip(np.linalg.norm(vecs, axis=1, keepdims=True), 1e-9, None)
        return (vecs / norms).astype(np.float32).tolist()


def _get_model():
    """Lazy: build the embedder, or record why not. Never raises."""
    global _model, _model_error
    if _model is not None or _model_error is not None:
        return _model
    try:
        _model = _OnnxEmbedder(_model_dir())
        _model_error = None
    except Exception as exc:  # noqa: BLE001 — every failure is reported, never raised
        _model = None
        _model_error = f"{type(exc).__name__}: {exc}"
    return _model


def _deps_status() -> tuple[bool, str | None]:
    try:
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        import tokenizers  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        return False, f"{type(exc).__name__}: {exc}"
    return True, None


def _status() -> dict:
    """Cheap readiness probe: the deps import and the payload is on disk — WITHOUT
    loading the ONNX session (that happens on the first encode)."""
    deps_ok, dep_error = _deps_status()
    model_dir = _model_dir()
    onnx_present = (model_dir / ONNX_FILENAME).exists()
    # External-data sidecar: `.onnx_data` next to the graph. Reported as a fact; ORT names the
    # missing file itself if a graph needs it, so `ready` does not gate on it.
    data_present = (model_dir / (ONNX_FILENAME + "_data")).exists()
    tok_present = (model_dir / TOKENIZER_FILENAME).exists()
    head, head_error, head_file_sha = _load_head()
    return {
        # `ready` = "I can embed": deps import, the ONNX + tokenizer are on disk, the session has not
        # already failed. The head is reported separately: a payload with the committed placeholder
        # head is a working embedder whose scores are null (the host escalates), not a broken payload.
        "ready": deps_ok and onnx_present and tok_present and _model_error is None,
        "headReady": head is not None,
        "modelDir": str(model_dir),
        "depsOk": deps_ok,
        "modelPresent": onnx_present,
        "externalDataPresent": data_present,
        "tokenizerPresent": tok_present,
        "headPath": str(_head_path()),
        "headLoaded": head is not None,
        "headError": head_error,
        "headFileSha256": head_file_sha,
        "conditionHeads": len(head.get("conditions") or []) if head else 0,
        "dim": _dim,
        "error": _model_error or dep_error or (None if onnx_present else f"{ONNX_FILENAME} not found"),
    }


# ── ops ───────────────────────────────────────────────────────────────────────


def _texts_from(args) -> list[str]:
    if not isinstance(args, dict):
        raise ValueError("args must be an object")
    texts = None
    if "text" in args:
        texts = [args["text"]]
    elif "texts" in args:
        texts = args["texts"]
    if not isinstance(texts, list):
        raise ValueError("args.text or args.texts must be provided (texts: list of strings)")
    for t in texts:
        if not isinstance(t, str):
            raise ValueError("every text must be a string")
    return texts


def _embed(args) -> dict:
    global _dim
    texts = _texts_from(args)
    model = _get_model()
    if model is None:
        raise RuntimeError(_model_error or "embedding model unavailable")
    if not texts:
        return {"vectors": [], "dim": int(_dim) if _dim else 0}
    vecs = model.encode(texts)
    _dim = int(len(vecs[0]))
    return {"vectors": vecs, "dim": _dim}


def _score(args) -> dict:
    """One round trip: embeddings + the fitted head's per-text logit/p/band."""
    global _dim
    texts = _texts_from(args)
    model = _get_model()
    if model is None:
        raise RuntimeError(_model_error or "embedding model unavailable")
    head, head_error, head_file_sha = _load_head()
    head_meta = {
        "loaded": head is not None,
        "error": head_error,
        "fileSha256": head_file_sha,
        "embedDim": head["embedDim"] if head else None,
        "temperature": head["temperature"] if head else None,
        "thresholds": head["thresholds"] if head else None,
        "headSha256": head["headSha256"] if head else "",
        "conditions": [c["id"] for c in (head.get("conditions") or [])] if head else [],
    }
    if not texts:
        return {"vectors": [], "dim": int(_dim) if _dim else 0, "head": head_meta, "scores": []}
    vecs = model.encode(texts)
    _dim = int(len(vecs[0]))
    scores = [_score_vector(v, head) if head else None for v in vecs]
    return {"vectors": vecs, "dim": _dim, "head": head_meta, "scores": scores}


_OPS = {
    "embed": _embed,
    "score": _score,
    "status": lambda _args: _status(),
    "ping": lambda _args: {"pong": True},
}


# ── loop ──────────────────────────────────────────────────────────────────────


def _handle(msg: dict) -> dict:
    rid = msg.get("id")
    op = msg.get("op")
    args = msg.get("args") or {}
    if not isinstance(op, str):
        return {"id": rid, "ok": False, "error": "missing op"}
    fn = _OPS.get(op)
    if fn is None:
        return {"id": rid, "ok": False, "error": f"unknown op: {op}"}
    return {"id": rid, "ok": True, "value": fn(args)}


def main() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"id": None, "ok": False, "error": f"bad json: {exc}"}), flush=True)
            continue
        try:
            resp = _handle(msg if isinstance(msg, dict) else {})
        except Exception as exc:  # noqa: BLE001 — a bad request must not kill the worker
            rid = msg.get("id") if isinstance(msg, dict) else None
            resp = {"id": rid, "ok": False, "error": f"{type(exc).__name__}: {exc}"}
        print(json.dumps(resp), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
