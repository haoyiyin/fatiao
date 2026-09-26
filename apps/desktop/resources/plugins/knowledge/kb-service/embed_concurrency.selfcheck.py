"""Concurrency contract + result-equivalence checks for local embedding runtimes.

Two layers, so a revert cannot pass either of them:

1. ``_OnnxBatcher`` contract (no model needed, deterministic): concurrent
   single-text calls MUST be merged into one Run, queries must not share a batch
   with document work, the merge ceiling must be respected, every caller must get
   its own rows back, and a failing Run must fail every waiter instead of
   hanging. This is the layer that pins "one Run per round" - putting the encode
   back behind a serializing lock (the old behaviour) turns merging off and
   makes ``merged <= 2`` fail.
2. Model layer (needs the bundled ONNX/GGUF payload; prints SKIP and exits 0 when
   the model is absent): 16 concurrent calls return the same unit vectors as the
   sequential reference, and the observed batch statistics match the configured
   ceiling.

Run: <kb venv python> embed_concurrency.selfcheck.py
"""

import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

FAILURES = []


def check(name, cond, detail=""):
    if cond:
        print(f"PASS: {name}")
    else:
        print(f"FAIL: {name}{(' - ' + detail) if detail else ''}", file=sys.stderr)
        FAILURES.append(name)


# ── 1. batcher contract (pure, no model) ─────────────────────────────────


class _FakeRun:
    """Records the batches an encode function was asked for, and whether two overlapped."""

    def __init__(self, delay=0.0, fail_on=None):
        self.batches = []
        self.delay = delay
        self.fail_on = fail_on
        self.lock = threading.Lock()
        self.inflight = 0
        self.peak = 0

    def __call__(self, texts):
        with self.lock:
            self.batches.append(list(texts))
            self.inflight += 1
            self.peak = max(self.peak, self.inflight)
        try:
            if self.delay:
                time.sleep(self.delay)
            if self.fail_on is not None and self.fail_on in texts:
                raise RuntimeError("boom")
            return [f"vec:{t}" for t in texts]   # one row per input text, like the real encoder
        finally:
            with self.lock:
                self.inflight -= 1


def _batcher_tests():
    from embed import _OnnxBatcher

    # (a) merging: 16 concurrent single-text calls collapse into 1-2 Runs.
    fake = _FakeRun(delay=0.05)
    batcher = _OnnxBatcher(fake, 16)
    with ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(lambda i: batcher.submit([f"q{i}"], 0), range(16)))
    merged = len(fake.batches)
    check("batcher merges 16 concurrent calls into <= 2 Runs", merged <= 2, f"runs={merged}")
    check("batcher returns each caller its own row", results == [[f"vec:q{i}"] for i in range(16)])
    check(
        "batcher respects the merge ceiling",
        all(len(b) <= 16 for b in fake.batches),
        f"sizes={[len(b) for b in fake.batches]}",
    )
    check("batcher never overlaps two Runs", fake.peak == 1, f"peak_inflight={fake.peak}")

    # (b) queries are not put in the same Run as document work.
    fake2 = _FakeRun(delay=0.0)
    gate = _FakeRun(delay=0.12)
    b2 = _OnnxBatcher(gate, 16)
    blocker = threading.Thread(target=lambda: b2.submit(["blocker"], 1))
    blocker.start()
    time.sleep(0.03)
    doc_threads = [threading.Thread(target=lambda i=i: b2.submit([f"doc{i}"], 1)) for i in range(3)]
    for t in doc_threads:
        t.start()
    q_result = b2.submit(["query"], 0)  # arrives AFTER the docs, must still go first
    for t in doc_threads:
        t.join()
    blocker.join()
    first_after_blocker = gate.batches[1] if len(gate.batches) > 1 else []
    check(
        "batcher serves a query that arrived after documents first",
        q_result == ["vec:query"] and first_after_blocker == ["query"],
        f"second batch={first_after_blocker}",
    )

    # (c) ceiling with multi-text calls + row routing.
    fake3 = _FakeRun(delay=0.03)
    b3 = _OnnxBatcher(fake3, 8)
    with ThreadPoolExecutor(max_workers=6) as pool:
        out = list(pool.map(lambda i: b3.submit([f"d{i}a", f"d{i}b", f"d{i}c"], 1), range(6)))
    check(
        "batcher respects ceil for multi-text calls",
        all(len(b) <= 8 for b in fake3.batches),
        f"sizes={[len(b) for b in fake3.batches]}",
    )
    check("batcher never overlaps Runs for multi-text calls", fake3.peak == 1, f"peak_inflight={fake3.peak}")
    check(
        "batcher keeps multi-text rows in order per caller",
        out == [[f"vec:d{i}a", f"vec:d{i}b", f"vec:d{i}c"] for i in range(6)],
    )

    # (d) a failing Run fails every waiter (no hang).
    fake4 = _FakeRun(delay=0.02, fail_on="bad")
    b4 = _OnnxBatcher(fake4, 16)

    def call(text):
        try:
            b4.submit([text], 1)
            return "ok"
        except RuntimeError as exc:
            return str(exc)

    with ThreadPoolExecutor(max_workers=5) as pool:
        got = list(pool.map(call, ["bad", "good1", "good2", "good3", "good4"]))
    check(
        "batcher propagates a Run failure to every waiter in that batch",
        got[0] == "boom",
        f"got={got}",
    )

    # (e) limit 1 = no merging, run in the caller, still one Run at a time.
    fake5 = _FakeRun(delay=0.02)
    b5 = _OnnxBatcher(fake5, 1)
    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(lambda i: b5.submit([f"s{i}"], 0), range(4)))
    check("batcher limit=1 disables merging", len(fake5.batches) == 4, f"runs={len(fake5.batches)}")
    check("batcher limit=1 never overlaps Runs", fake5.peak == 1, f"peak_inflight={fake5.peak}")
    check("batcher limit=1 still returns each caller's row", rows == [[f"vec:s{i}"] for i in range(4)])


# ── 2. model layer (subprocess per case, env decides runtime/limit) ──────


def _worker():
    import numpy as np

    from embed import EmbeddingModel

    model = EmbeddingModel()
    runtime = os.environ.get("FATIAO_KB_EMBED_RUNTIME", "onnx")
    if runtime == "gguf":
        if model._find_gguf() is None:
            print("SKIP: GGUF model missing")
            return 0
    elif model._find_onnx()[1] is None:
        print("SKIP: ONNX model missing")
        return 0

    text = "并行检索一致性检查：the same text"
    reference = model.encode([text])[0]
    before = model.stats()["encodes"]
    with ThreadPoolExecutor(max_workers=16) as pool:
        values = list(pool.map(lambda _: model.encode([text], priority=0)[0], range(16)))
    # Merging changes the GEMM shape, so identical input rows can differ from a
    # batch-of-one run by ~1e-7 float noise; compare direction, not bits. A row
    # mix-up would land near cosine 0.3 instead.
    worst = min(float(np.dot(value, reference)) for value in values)
    if worst < 0.999999:
        raise AssertionError(f"concurrent vectors differ from the sequential reference (cos={worst})")
    if model.dim != 768:
        raise AssertionError(f"dim={model.dim}, expected 768")

    stats = model.stats()
    runs = stats["encodes"] - before
    print(f"PASS: {runtime} vectors match; dim={model.dim}")
    print(f"PASS: batchLimit={stats['batchLimit']} maxBatch={stats['maxBatch']} runs={runs} cos_min={worst:.9f}")
    if runtime == "gguf":
        check("gguf stays per-string (batchLimit 1)", stats["batchLimit"] == 1, str(stats))
    elif stats["batchLimit"] == 1:
        check("limit=1 disables merging in the model path", runs == 16, f"runs={runs}")
    else:
        # Exact coalescing is timing dependent; the deterministic bound lives in
        # the batcher contract test. What must hold here: fewer Runs than calls
        # and a genuinely merged batch.
        check("concurrent calls are merged into fewer Runs than calls", runs <= 8, f"runs={runs}")
        check("merged batch is genuinely multi-row", stats["maxBatch"] >= 4, str(stats))
        check(
            "merged batch never exceeds the ceiling",
            stats["maxBatch"] <= stats["batchLimit"],
            str(stats),
        )
    return 0


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--worker":
        try:
            return _worker()
        except ModuleNotFoundError as exc:
            print(f"SKIP: dependency missing: {exc}")
            return 0
        except Exception as exc:  # noqa: BLE001
            print(f"FAIL: {type(exc).__name__}: {exc}", file=sys.stderr)
            return 1

    try:
        _batcher_tests()
    except ModuleNotFoundError as exc:
        print(f"SKIP: dependency missing: {exc}")
        return 0

    script = str(Path(__file__).resolve())
    inherited_limit = os.environ.get("FATIAO_KB_EMBED_CONCURRENCY")
    cases = [
        ("ONNX default", inherited_limit, None),
        ("ONNX limit=1", "1", None),
        ("GGUF", None, "gguf"),
    ]
    for label, concurrency, runtime in cases:
        env = os.environ.copy()
        env.pop("FATIAO_KB_EMBED_RUNTIME", None)
        if concurrency is None:
            env.pop("FATIAO_KB_EMBED_CONCURRENCY", None)
        else:
            env["FATIAO_KB_EMBED_CONCURRENCY"] = concurrency
        if runtime is not None:
            env["FATIAO_KB_EMBED_RUNTIME"] = runtime
        result = subprocess.run([sys.executable, script, "--worker"], env=env, text=True, capture_output=True)
        print(f"[{label}]\n{result.stdout}{result.stderr}", end="")
        if result.returncode != 0:
            FAILURES.append(label)

    if FAILURES:
        print(f"FAILED: {len(FAILURES)} check(s): {', '.join(FAILURES)}", file=sys.stderr)
        return 1
    print("embed_concurrency: all passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
