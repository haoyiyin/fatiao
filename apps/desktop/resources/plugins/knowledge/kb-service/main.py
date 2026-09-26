"""FastAPI sidecar skeleton for the fatiao knowledge base.

Endpoints are stubs (501). Chroma helpers are lazy so importing this module does
not require chromadb unless a collection is actually requested.
"""

import os
import re
import shutil
import tempfile
import threading
import asyncio
from pathlib import Path
from uuid import uuid4

import jobs
import parsers
from chunker import split_text
from embed import get_embedding_function, get_model
from ensure_models import ensure_embedding_models
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel

DATA_ROOT = os.environ.get("FATIAO_KB_DATA_ROOT")
TOKEN = os.environ.get("FATIAO_KB_TOKEN")
PORT = os.environ.get("FATIAO_KB_PORT", "8765")
EMBED_MODE = os.environ.get("FATIAO_KB_EMBED_MODE", "local")

if not DATA_ROOT:
    raise SystemExit(
        "FATIAO_KB_DATA_ROOT is required: set it to the data directory for the "
        "knowledge base (chroma data lives under <DATA_ROOT>/chroma)."
    )

KB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class SearchRequest(BaseModel):
    kb_ids: list[str]
    query: str
    limit: int = 5


class DeleteKbRequest(BaseModel):
    kb_id: str

class DeleteFileRequest(BaseModel):
    kb_id: str
    file_name: str


app = FastAPI()

# Embedding model provisioning runs off the request path so /health stays
# responsive while the ONNX graph downloads. Encodes still return a clear 503
# (E_KB_EMBED_NOT_READY) until the download completes; on failure the sidecar
# keeps serving non-embedding endpoints and /health reports models_ready:false.
MODELS_READY = False
PROVISION_ERROR = None


def _provision_models() -> None:
    global MODELS_READY, PROVISION_ERROR
    if EMBED_MODE == "cloud":
        MODELS_READY = True
        return
    try:
        ensure_embedding_models(DATA_ROOT)
        MODELS_READY = True
    except Exception as exc:  # noqa: BLE001 - degrade, do not crash the sidecar
        PROVISION_ERROR = str(exc)


threading.Thread(target=_provision_models, name="kb-embed-provision", daemon=True).start()


@app.middleware("http")
async def token_middleware(request: Request, call_next):
    if request.url.path == "/health":
        return await call_next(request)
    if not TOKEN or request.headers.get("X-Fatiao-Token") != TOKEN:
        return JSONResponse({"ok": False, "code": "UNAUTHORIZED"}, status_code=401)
    return await call_next(request)


@app.get("/health")
def health():
    return {"ok": True, "models_ready": MODELS_READY, "models_error": PROVISION_ERROR,
            "embed": get_model().stats()}


@app.post("/ingest")
async def ingest(file: UploadFile = File(...), kb_id: str = Form(...)):
    if not KB_ID_RE.fullmatch(kb_id):
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": f"invalid kb_id: {kb_id!r}"},
            status_code=400,
        )

    if not MODELS_READY:
        return JSONResponse(
            {"ok": False, "code": "E_KB_EMBED_NOT_READY",
             "error": PROVISION_ERROR or "嵌入模型未就绪"},
            status_code=503,
        )

    tmp_dir = Path(DATA_ROOT) / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    suffix = Path(file.filename or "").suffix or ".txt"
    fd, tmp_path = tempfile.mkstemp(suffix=suffix, dir=str(tmp_dir))
    file_name = Path(file.filename or "upload").name
    proceed = False
    try:
        with os.fdopen(fd, "wb") as out:
            shutil.copyfileobj(file.file, out)
        # Parse + split are CPU/disk-bound; run them in a thread so /search
        # and other endpoints are not blocked on the event loop. Fast-fail
        # error mapping stays the same: UnsupportedFormat/ParseError/empty are
        # handled after the thread returns. The tmp file is kept for the
        # success path because the worker unlinks it after embedding; fast-fail
        # paths unlink it here so empty/bad uploads don't leak temp files.
        text = await asyncio.to_thread(parsers._read_file, tmp_path)
        chunks = await asyncio.to_thread(split_text, text)
        if not chunks:
            return JSONResponse(
                {"ok": False, "code": "E_KB_PARSE_FAILED", "error": "文件内容为空"},
                status_code=422,
            )
        proceed = True
    except parsers.UnsupportedFormat as exc:
        return JSONResponse(
            {"ok": False, "code": "E_KB_UNSUPPORTED_FORMAT", "error": str(exc)},
            status_code=400,
        )
    except parsers.ParseError as exc:
        return JSONResponse(
            {"ok": False, "code": exc.code, "error": str(exc)}, status_code=422
        )
    finally:
        if not proceed:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    # Fast-fail parse succeeded: hand the already-computed chunks to the
    # single worker thread and return immediately. The worker owns tmp_path
    # from here on (including cleanup), so do not unlink on this success path.
    job = jobs.enqueue(
        tmp_path=tmp_path,
        file_name=file_name,
        kb_id=kb_id,
        chunk_texts=chunks,
    )
    return {"ok": True, "status": "queued", "job_id": job.job_id, "chunks": len(chunks)}


@app.post("/search")
def search(body: SearchRequest):
    if not body.kb_ids or len(body.kb_ids) > 8:
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": "kb_ids must be 1..8 items"},
            status_code=400,
        )
    for kb_id in body.kb_ids:
        if not KB_ID_RE.fullmatch(kb_id):
            return JSONResponse(
                {"ok": False, "code": "E_KB_INVALID_ID", "error": f"invalid kb_id: {kb_id!r}"},
                status_code=400,
            )
    if not body.query.strip():
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_QUERY", "error": "query is required"},
            status_code=400,
        )
    if not MODELS_READY:
        return JSONResponse(
            {"ok": False, "code": "E_KB_EMBED_NOT_READY",
             "error": PROVISION_ERROR or "嵌入模型未就绪"},
            status_code=503,
        )
    limit = min(20, max(1, body.limit))

    from chromadb.errors import NotFoundError

    found = []
    query_embedding = None
    try:
        query_embedding = get_embedding_function().embed_query([body.query])[0]
    except Exception:  # noqa: BLE001 - retain legacy query_texts fallback
        pass
    for kb_id in body.kb_ids:
        try:
            collection = _get_collection(kb_id)
            if collection.count() == 0:
                continue
            query_args = {
                "n_results": limit,
                "include": ["documents", "metadatas", "distances"],
            }
            if query_embedding is None:
                res = collection.query(query_texts=[body.query], **query_args)
            else:
                try:
                    res = collection.query(query_embeddings=[query_embedding], **query_args)
                except Exception:  # noqa: BLE001 - preserve fallback on incompatible collections
                    res = collection.query(query_texts=[body.query], **query_args)
        except NotFoundError:
            return JSONResponse(
                {"ok": False, "code": "E_KB_NOT_FOUND", "error": "知识库不存在"},
                status_code=404,
            )
        except Exception as exc:  # noqa: BLE001
            print(f"[search] kb={kb_id} {type(exc).__name__}: {exc}", flush=True)
            continue
        docs = (res.get("documents") or [[]])[0]
        metas = (res.get("metadatas") or [[]])[0]
        dists = (res.get("distances") or [[]])[0]
        for i, doc in enumerate(docs):
            meta = metas[i] if i < len(metas) else {}
            found.append({
                "source": meta.get("source"),
                "tag": "",
                "chunk": doc,
                "score": dists[i] if i < len(dists) else None,
            })

    if not found:
        return JSONResponse(
            {"ok": False, "code": "E_KB_NOT_INGESTED", "error": "知识库尚未入库文档"},
            status_code=404,
        )

    found.sort(key=lambda c: c["score"] if c["score"] is not None else float("inf"))
    return {"ok": True, "chunks": found[:limit]}

@app.get("/job/{job_id}")
def job_status(job_id: str):
    job = jobs.get(job_id)
    if job is None:
        return JSONResponse(
            {"ok": False, "code": "E_KB_NOT_FOUND", "error": "任务不存在"},
            status_code=404,
        )
    return {
        "ok": True,
        "job_id": job.job_id,
        "status": job.status,
        "chunks": job.chunks,
        "done_chunks": job.done_chunks,
        "error": job.error,
        "code": job.code,
    }

@app.post("/delete_kb")
def delete_kb(body: DeleteKbRequest):
    if not KB_ID_RE.fullmatch(body.kb_id):
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": f"invalid kb_id: {body.kb_id!r}"},
            status_code=400,
        )
    jobs.cancel_kb(body.kb_id)
    for name in (f"kb_{body.kb_id}", f"kb_{body.kb_id}-cloud"):
        try:
            _client().delete_collection(name)
        except Exception:  # noqa: BLE001 - not found / never created -> still ok
            pass
    return {"ok": True}

@app.post("/delete_file")
def delete_file(body: DeleteFileRequest):
    if not KB_ID_RE.fullmatch(body.kb_id):
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": f"invalid kb_id: {body.kb_id!r}"},
            status_code=400,
        )
    file_name = body.file_name.strip()
    if not file_name:
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": "file_name is required"},
            status_code=400,
        )

    jobs.cancel_file(body.kb_id, file_name)

    from chromadb.errors import NotFoundError

    try:
        collection = _get_collection(body.kb_id)
    except NotFoundError:
        return {"ok": True, "deleted": 0}
    res = collection.delete(where={"source": file_name})
    return {"ok": True, "deleted": len(res) if isinstance(res, list) else 0}

_chroma_client = None
_chroma_lock = threading.Lock()

def _cleanup_cancelled_collection(collection, job) -> None:
    """Drop this file's rows; drop an empty ghost collection (delete_kb race)."""
    try:
        collection.delete(where={"source": job.file_name})
    except Exception:  # noqa: BLE001 - best effort
        pass
    try:
        if collection.count() == 0:
            _client().delete_collection(_collection_name(job.kb_id))
    except Exception:  # noqa: BLE001 - best effort
        pass

def _run_ingest_job(job) -> None:
    """Worker-thread ingest core for a single queued Job."""
    try:
        if job.cancelled:
            jobs.mark_failed(job, "已取消", "cancelled")
            return
        file_id = f"{Path(job.file_name).stem}-{uuid4().hex[:8]}"
        collection = _collection(job.kb_id)
        if job.cancelled:
            _cleanup_cancelled_collection(collection, job)
            jobs.mark_failed(job, "已取消", "cancelled")
            return
        texts = job.chunk_texts
        BATCH = 8
        for i in range(0, len(texts), BATCH):
            if job.cancelled:
                _cleanup_cancelled_collection(collection, job)
                jobs.mark_failed(job, "已取消", "cancelled")
                return
            batch = texts[i:i + BATCH]
            collection.add(
                ids=[f"{file_id}:{i + j}" for j in range(len(batch))],
                documents=batch,
                metadatas=[
                    {"source": job.file_name, "ext": Path(job.file_name).suffix, "chunk_i": i + j}
                    for j in range(len(batch))
                ],
            )
            job.done_chunks = i + len(batch)
        job.chunks = len(texts)
        # Publish `done` only after the staged upload is gone: the status is what
        # the UI polls, so "done while tmp_path still exists" is an observable
        # race (and the jobs selfcheck asserted the opposite order → flaked).
        # The `finally` unlink below stays as the catch-all for every other path.
        try:
            os.unlink(job.tmp_path)
        except OSError:
            pass
        if not jobs.mark_done(job):
            _cleanup_cancelled_collection(collection, job)
    except Exception as exc:  # noqa: BLE001 - report, do not crash the worker
        code = "E_KB_EMBED_CLOUD" if str(exc).startswith("E_KB_EMBED_CLOUD") else "E_KB_EMBED_NOT_READY"
        jobs.mark_failed(job, str(exc), code)
        try:
            collection = _get_collection(job.kb_id)
            collection.delete(where={"source": job.file_name})
        except Exception:  # noqa: BLE001 - best effort partial-vector cleanup
            pass
    finally:
        try:
            os.unlink(job.tmp_path)
        except OSError:
            pass


def _client():
    global _chroma_client
    if _chroma_client is None:
        with _chroma_lock:
            if _chroma_client is None:
                import chromadb

                _chroma_client = chromadb.PersistentClient(
                    path=str(Path(DATA_ROOT) / "chroma")
                )
    return _chroma_client


def _collection_name(kb_id: str) -> str:
    return f"kb_{kb_id}" if EMBED_MODE != "cloud" else f"kb_{kb_id}-cloud"

def _collection(kb_id: str):
    if not KB_ID_RE.fullmatch(kb_id):
        raise ValueError(f"invalid kb_id: {kb_id!r}")
    return _client().get_or_create_collection(
        _collection_name(kb_id),
        embedding_function=get_embedding_function(),
        metadata={"hnsw:space": "cosine"},
    )

def _get_collection(kb_id: str):
    """Get an existing collection; never creates one (search must not ghost-create)."""
    if not KB_ID_RE.fullmatch(kb_id):
        raise ValueError(f"invalid kb_id: {kb_id!r}")
    return _client().get_collection(
        _collection_name(kb_id),
        embedding_function=get_embedding_function(),
    )

# Start the single ingest worker at import time, after all helpers exist.
jobs.start_worker(_run_ingest_job)

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=int(PORT))
