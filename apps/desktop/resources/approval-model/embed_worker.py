#!/usr/bin/env python3
"""Fatiao approval embed worker — JSONL stdin/stdout, one process per host app.

WHY IT EXISTS
The host approval engine (`src/main/agent/approvalLocalEngine.ts`) scores a
rendered tool-call state with a fitted logistic head over a 768-d embedding. The
only local embedder in the repo is the knowledge pack's embeddinggemma ONNX
model, so this worker imports that pack's ``EmbeddingModel`` and answers one
``embed`` request per line.

PROTOCOL (one JSON object per line, stdin in / stdout out — matches
``resources/plugins/decisions/pythonenv.mjs`` PyWorker and
``src/main/agent/approvalPyWorker.ts``):
  request   {"id":1,"op":"embed","args":{"texts":["..."]}}
  reply     {"id":1,"ok":true,"value":{"vectors":[[...]],"dim":768}}
  request   {"id":2,"op":"status"}
  reply     {"id":2,"ok":true,"value":{"ready":true,"modelDir":"...","dim":768,...}}
  error     {"id":N,"ok":false,"error":"..."}

FAIL-SOFT
A missing model dir, a failing import (numpy/onnxruntime/tokenizers absent) or a
bad request never crashes the loop: it replies ``{"ok":false,"error":...}`` so the
host can fall back to the remote reviewer.

MODEL DIR
``FATIAO_APPROVAL_EMBED_DIR`` overrides; the default is the knowledge pack's
``embeddinggemma-300m-onnx`` export, resolved relative to THIS file
(``resources/approval-model/`` -> ``resources/plugins/knowledge/models/...``).
The kb-service directory (which holds ``embed.py``) is resolved the same way and
put on ``sys.path``; ``FATIAO_APPROVAL_KB_SERVICE_DIR`` overrides it.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# ── paths ─────────────────────────────────────────────────────────────────────


def _here() -> Path:
    return Path(__file__).resolve().parent


def _default_embed_dir() -> Path:
    # resources/approval-model -> resources/plugins/knowledge/models/<onnx>
    return _here().parent / "plugins" / "knowledge" / "models" / "embeddinggemma-300m-onnx"


def _embed_dir() -> Path:
    env = os.environ.get("FATIAO_APPROVAL_EMBED_DIR")
    return Path(env) if env else _default_embed_dir()


def _kb_service_dir() -> Path:
    env = os.environ.get("FATIAO_APPROVAL_KB_SERVICE_DIR")
    if env:
        return Path(env)
    return _here().parent / "plugins" / "knowledge" / "kb-service"


# ── model ─────────────────────────────────────────────────────────────────────

_model = None
_model_error: str | None = None
_dim: int | None = None


def _get_model():
    """Lazy: construct the knowledge pack's EmbeddingModel, or record why not."""
    global _model, _model_error
    if _model is not None or _model_error is not None:
        return _model
    try:
        kb_dir = _kb_service_dir()
        if not (kb_dir / "embed.py").exists():
            raise FileNotFoundError(f"embed.py not found under {kb_dir}")
        if str(kb_dir) not in sys.path:
            sys.path.insert(0, str(kb_dir))
        model_dir = _embed_dir()
        # embed.py's _find_onnx() checks FATIAO_KB_ONNX_DIR first; set it so a
        # model_dir that is itself the ONNX export resolves cleanly.
        os.environ.setdefault("FATIAO_KB_ONNX_DIR", str(model_dir))
        from embed import EmbeddingModel  # noqa: E402

        _model = EmbeddingModel(model_dir=str(model_dir))
        _model_error = None
    except Exception as exc:  # noqa: BLE001 — every failure is reported, never raised
        _model = None
        _model_error = f"{type(exc).__name__}: {exc}"
    return _model


def _status() -> dict:
    """Cheap readiness probe: the embed module imported, the deps import, and the
    ONNX payload is present — WITHOUT loading the model (that happens on encode)."""
    model = _get_model()
    deps_ok = True
    dep_error = None
    try:
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        import tokenizers  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        deps_ok = False
        dep_error = f"{type(exc).__name__}: {exc}"
    model_present = (_embed_dir() / "model_quantized.onnx").exists()
    return {
        "ready": model is not None and deps_ok and model_present,
        "modelDir": str(_embed_dir()),
        "kbServiceDir": str(_kb_service_dir()),
        "depsOk": deps_ok,
        "modelPresent": model_present,
        "dim": _dim,
        "error": _model_error
        or dep_error
        or (None if model_present else "model_quantized.onnx not found"),
    }


def _embed(args) -> dict:
    global _dim
    texts = args.get("texts") if isinstance(args, dict) else None
    if not isinstance(texts, list):
        raise ValueError("args.texts must be a list of strings")
    texts = [str(t) for t in texts]
    model = _get_model()
    if model is None:
        raise RuntimeError(_model_error or "embedding model unavailable")
    if not texts:
        return {"vectors": [], "dim": int(_dim) if _dim else 0}
    vecs = model.encode(texts)
    _dim = int(vecs.shape[1])
    return {"vectors": [[float(x) for x in row] for row in vecs], "dim": _dim}


# ── loop ──────────────────────────────────────────────────────────────────────

_OPS = {"embed": _embed, "status": lambda _args: _status(), "ping": lambda _args: {"pong": True}}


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
            resp = _handle(msg)
        except Exception as exc:  # noqa: BLE001 — a bad request must not kill the worker
            resp = {"id": msg.get("id") if isinstance(msg, dict) else None, "ok": False, "error": f"{type(exc).__name__}: {exc}"}
        print(json.dumps(resp), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
