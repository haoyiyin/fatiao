"""Isolated in-memory ingest job store + one daemon worker.

Stdlib only. No HTTP, no FastAPI, no chroma.

Design notes
------------
- Jobs live in a plain `dict[str, Job]` guarded by a `threading.Lock`.
- A single `queue.Queue` feeds one daemon worker thread (`concurrency=1`).
- The worker is deliberately tiny:
    * dequeued job that was cancelled before start  -> mark failed with a
      Chinese error, best-effort unlink tmp, and skip `run_fn`.
    * otherwise mark running and call `run_fn(job)`.

- `run_fn` is responsible for the success path: setting `done` / `failed`
  and unlinking `tmp_path`. The worker still best-effort unlinks tmp when a
  job was cancelled before it started, because `run_fn` will never run for
  those jobs.

- Snapshot-friendly: callers read `Job` fields directly; there is no extra
  dict helper unless one becomes necessary.

- ponytail: crash loses jobs; Electron has a 30-minute stale-pending heal.
  Persist JSON under DATA_ROOT/jobs/ if we need restart resume.
"""

from __future__ import annotations

import os
import queue
import threading
import uuid
from dataclasses import dataclass
from typing import Callable, Optional


@dataclass
class Job:
    job_id: str
    tmp_path: str
    file_name: str
    kb_id: str
    chunk_texts: list[str]
    status: str  # 'queued' | 'running' | 'done' | 'failed'
    chunks: Optional[int] = None
    done_chunks: int = 0
    error: Optional[str] = None
    code: Optional[str] = None
    cancelled: bool = False


class IngestJobStore:
    """Thread-safe in-memory store for ingest jobs."""

    def __init__(self) -> None:
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self._queue: "queue.Queue[Job]" = queue.Queue()
        self._worker: Optional[threading.Thread] = None

    def enqueue(
        self,
        tmp_path: str,
        file_name: str,
        kb_id: str,
        chunk_texts: list[str],
        job_id: Optional[str] = None,
    ) -> Job:
        """Create a queued job and put it on the worker queue."""
        job = Job(
            job_id=job_id or uuid.uuid4().hex,
            tmp_path=tmp_path,
            file_name=file_name,
            kb_id=kb_id,
            chunk_texts=chunk_texts,
            status="queued",
            chunks=len(chunk_texts),
            error=None,
            code=None,
            cancelled=False,
        )
        with self._lock:
            self._jobs[job.job_id] = job
        self._queue.put(job)
        return job

    def get(self, job_id: str) -> Optional[Job]:
        with self._lock:
            return self._jobs.get(job_id)

    def _set_cancelled(self, predicate) -> int:
        count = 0
        with self._lock:
            for job in self._jobs.values():
                if predicate(job):
                    job.cancelled = True
                    # Flip queued jobs now so GET /job does not keep saying
                    # queued while the worker is still busy on an earlier file.
                    if job.status == "queued":
                        job.status = "failed"
                        job.error = "已取消"
                        job.code = "cancelled"
                        job.chunk_texts = []
                    count += 1
        return count

    def cancel_file(self, kb_id: str, file_name: str) -> int:
        """Mark every job for (kb_id, file_name) as cancelled."""
        return self._set_cancelled(
            lambda job: job.kb_id == kb_id and job.file_name == file_name
        )

    def cancel_kb(self, kb_id: str) -> int:
        """Mark every job for kb_id as cancelled."""
        return self._set_cancelled(lambda job: job.kb_id == kb_id)

    def start_worker(self, run_fn: Callable[[Job], None]) -> None:
        """Start one daemon worker thread with concurrency=1.

        Safe to call once; repeated calls are ignored.
        """
        with self._lock:
            if self._worker is not None and self._worker.is_alive():
                return
            worker = threading.Thread(
                target=self._worker_loop,
                args=(run_fn,),
                name="ingest-job-worker",
                daemon=True,
            )
            self._worker = worker
            worker.start()

    def _worker_loop(self, run_fn: Callable[[Job], None]) -> None:
        while True:
            job = self._queue.get()
            try:
                if job.cancelled:
                    with self._lock:
                        job.status = "failed"
                        job.error = "已取消"
                        job.code = "cancelled"
                    _unlink_best_effort(job.tmp_path)
                else:
                    with self._lock:
                        job.status = "running"
                    run_fn(job)
            finally:
                self._queue.task_done()

    def mark_done(self, job: Job) -> bool:
        """Mark a running job as done unless it was cancelled or already failed.

        Returns True when the job was successfully marked done. Callers that
        lost the race with cancel_file/cancel_kb must clean up any partial
        vectors themselves.
        """
        with self._lock:
            if job.cancelled or job.status == "failed":
                if job.status != "failed":
                    job.status = "failed"
                    job.error = "已取消"
                    job.code = "cancelled"
                job.chunk_texts = []
                return False
            job.status = "done"
            job.chunk_texts = []
            return True

    def mark_failed(self, job: Job, error: str, code: Optional[str] = None) -> None:
        """Mark a job as failed unless it already reached a terminal state."""
        with self._lock:
            if job.status in ("done", "failed"):
                return
            job.status = "failed"
            job.error = error
            job.code = code
            job.chunk_texts = []

    def queued_count(self) -> int:
        with self._lock:
            return sum(1 for job in self._jobs.values() if job.status == "queued")

    def running_count(self) -> int:
        with self._lock:
            return sum(1 for job in self._jobs.values() if job.status == "running")


def _unlink_best_effort(path: str) -> None:
    """Best-effort tmp file removal; never raises."""
    try:
        if path and os.path.exists(path):
            os.unlink(path)
    except OSError:
        pass


# Process-wide default store + thin wrappers for main.py.
# jobs.selfcheck.py constructs its own IngestJobStore and is unaffected.
_default_store = IngestJobStore()

def start_worker(run_fn: Callable[[Job], None]) -> None:
    _default_store.start_worker(run_fn)

def enqueue(
    tmp_path: str,
    file_name: str,
    kb_id: str,
    chunk_texts: list[str],
    job_id: Optional[str] = None,
) -> Job:
    return _default_store.enqueue(
        tmp_path=tmp_path,
        file_name=file_name,
        kb_id=kb_id,
        chunk_texts=chunk_texts,
        job_id=job_id,
    )

def get(job_id: str) -> Optional[Job]:
    return _default_store.get(job_id)

def mark_done(job: Job) -> bool:
    return _default_store.mark_done(job)

def mark_failed(job: Job, error: str, code: Optional[str] = None) -> None:
    _default_store.mark_failed(job, error, code)

def cancel_file(kb_id: str, file_name: str) -> int:
    return _default_store.cancel_file(kb_id, file_name)

def cancel_kb(kb_id: str) -> int:
    return _default_store.cancel_kb(kb_id)

def queued_count() -> int:
    return _default_store.queued_count()

def running_count() -> int:
    return _default_store.running_count()
