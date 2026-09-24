"""Selfcheck for jobs.py (stdlib only).

Runs three cases against the isolated in-memory ingest job store:
  1. enqueue -> worker -> done (success path)
  2. cancel before start -> failed with Chinese error and tmp unlinked
  3. cancel mid-run -> run_fn stops between fake batches and unlinks tmp

Prints PASS/FAIL lines and exits 1 on any failure.
"""

from __future__ import annotations

import os
import sys
import tempfile
import threading
import time

from jobs import IngestJobStore


def _make_tmp(marker: str) -> str:
    fd, path = tempfile.mkstemp(prefix="kb-jobs-selfcheck-")
    os.write(fd, marker.encode("utf-8"))
    os.close(fd)
    return path


def _check(name: str, cond: bool) -> None:
    print(("PASS" if cond else "FAIL") + " - " + name)
    if not cond:
        raise AssertionError(name)


def case1_enqueue_worker_done(store: IngestJobStore) -> None:
    print("Case 1: enqueue -> worker -> done")
    tmp = _make_tmp("case1")
    job = store.enqueue(
        tmp_path=tmp,
        file_name="a.txt",
        kb_id="kb1",
        chunk_texts=["chunk 1", "chunk 2"],
    )

    def run_fn(job) -> None:
        _check("case1: run_fn sees running status", job.status == "running")
        time.sleep(0.05)
        # Unlink BEFORE publishing the terminal status: the poll loop below stops
        # on `done` and then asserts the tmp is gone, so the reverse order is a
        # deterministic flake (was ~1/30 runs). Mirrors main.py.
        os.unlink(job.tmp_path)
        job.status = "done"
        job.error = None
        job.code = None

    store.start_worker(run_fn)
    deadline = time.time() + 2.0
    while time.time() < deadline:
        with store._lock:
            status = job.status
        if status == "done":
            break
        time.sleep(0.02)

    _check("case1: job status is done", job.status == "done")
    _check("case1: tmp unlinked", not os.path.exists(tmp))
    _check("case1: chunks recorded", job.chunks == 2)
    _check("case1: queued_count 0", store.queued_count() == 0)
    _check("case1: running_count 0", store.running_count() == 0)


def case2_cancel_before_start(store: IngestJobStore) -> None:
    print("Case 2: cancel before start -> failed and tmp unlinked")
    tmp = _make_tmp("case2")

    # Block the worker so the new job sits in the queue untouched.
    blocker_started = threading.Event()
    release = threading.Event()

    def blocker(job) -> None:
        blocker_started.set()
        release.wait(2.0)
        job.status = "done"
        os.unlink(job.tmp_path)

    blocker_job = store.enqueue(
        tmp_path=_make_tmp("case2-blocker"),
        file_name="blocker.txt",
        kb_id="kb1",
        chunk_texts=["blocker"],
    )

    cancelled_job = store.enqueue(
        tmp_path=tmp,
        file_name="a.txt",
        kb_id="kb1",
        chunk_texts=["chunk 1", "chunk 2"],
    )

    store.start_worker(blocker)
    _check("case2: blocker started", blocker_started.wait(2.0))

    store.cancel_file(kb_id="kb1", file_name="a.txt")
    _check("case2: cancelled flag set", cancelled_job.cancelled is True)
    # Queued jobs flip to failed immediately so GET /job does not stay queued.
    _check("case2: queued job failed immediately", cancelled_job.status == "failed")
    _check("case2: error is Chinese 已取消", cancelled_job.error == "已取消")

    release.set()

    deadline = time.time() + 2.0
    while time.time() < deadline:
        if not os.path.exists(tmp):
            break
        time.sleep(0.02)

    _check("case2: tmp unlinked", not os.path.exists(tmp))
    _check("case2: blocker done", blocker_job.status == "done")


def case3_cancel_mid_run(store: IngestJobStore) -> None:
    print("Case 3: cancel mid-run -> run_fn stops and unlinks tmp")
    tmp = _make_tmp("case3")
    job = store.enqueue(
        tmp_path=tmp,
        file_name="b.txt",
        kb_id="kb2",
        chunk_texts=["batch 1", "batch 2", "batch 3"],
    )

    started = threading.Event()
    stopped_by_cancel = threading.Event()
    state = {"ran_batches": 0}

    def run_fn(job) -> None:
        started.set()
        for batch in job.chunk_texts:
            if job.cancelled:
                stopped_by_cancel.set()
                os.unlink(job.tmp_path)
                job.status = "failed"
                job.error = "已取消"
                job.code = "cancelled"
                return
            state["ran_batches"] += 1
            time.sleep(0.05)
        os.unlink(job.tmp_path)
        job.status = "done"

    store.start_worker(run_fn)
    _check("case3: run_fn started", started.wait(2.0))
    time.sleep(0.06)  # let the first batch complete

    store.cancel_file(kb_id="kb2", file_name="b.txt")

    deadline = time.time() + 2.0
    while time.time() < deadline:
        with store._lock:
            status = job.status
        if status in ("done", "failed"):
            break
        time.sleep(0.02)

    _check("case3: run_fn observed cancel", stopped_by_cancel.is_set())
    _check("case3: job status is failed", job.status == "failed")
    _check("case3: tmp unlinked", not os.path.exists(tmp))
    _check("case3: did not finish all batches", state["ran_batches"] < 3)


def case4_cancel_queued_immediate(store: IngestJobStore) -> None:
    print("Case 4: cancel queued job flips status immediately")
    tmp = _make_tmp("case4")
    job = store.enqueue(
        tmp_path=tmp,
        file_name="q.txt",
        kb_id="kb4",
        chunk_texts=["x"],
    )
    store.cancel_file("kb4", "q.txt")
    _check("case4: status failed immediately", job.status == "failed")
    _check("case4: chunks cleared", job.chunk_texts == [])
    # No worker started — tmp still on disk (worker owns unlink).
    _check("case4: tmp still present without worker", os.path.exists(tmp))
    os.unlink(tmp)


def main() -> int:
    tests = [
        case1_enqueue_worker_done,
        case2_cancel_before_start,
        case3_cancel_mid_run,
        case4_cancel_queued_immediate,
    ]

    failures = 0
    for test in tests:
        try:
            test(IngestJobStore())
        except AssertionError as exc:
            failures += 1
            print("  assertion failed: " + str(exc))
        except Exception:
            failures += 1
            import traceback

            traceback.print_exc()

    print()
    if failures == 0:
        print("ALL PASS")
        return 0
    print(f"{failures} test case(s) FAILED")
    return 1


if __name__ == "__main__":
    sys.exit(main())
