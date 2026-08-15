"""FastAPI sidecar skeleton for the fatiao knowledge base.

Endpoints are stubs (501). Chroma helpers are lazy so importing this module does
not require chromadb unless a collection is actually requested.
"""

import asyncio
import os
import re
import shutil
import tempfile
import threading
from pathlib import Path
from uuid import uuid4

import parsers
from chunker import split_text
from embed import get_model
from ensure_models import ensure_embedding_models
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel

DATA_ROOT = os.environ.get("FATIAO_KB_DATA_ROOT")
TOKEN = os.environ.get("FATIAO_KB_TOKEN")
PORT = os.environ.get("FATIAO_KB_PORT", "8765")

if not DATA_ROOT:
    raise SystemExit(
        "FATIAO_KB_DATA_ROOT is required: set it to the data directory for the "
        "knowledge base (chroma data lives under <DATA_ROOT>/chroma)."
    )

KB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class SearchRequest(BaseModel):
    kb_ids: list[str]
    query: str
    limit: int = 10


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
    return {"ok": True, "models_ready": MODELS_READY, "models_error": PROVISION_ERROR}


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
        # Fast-fail parse stays on the event loop: empty/bad files shouldn't spin
        # up a worker thread. The tmp file is kept for the success path because
        # _do_ingest re-reads the same path in the worker; fast-fail paths unlink
        # it here so empty/bad uploads don't leak temp files.
        text = parsers._read_file(tmp_path)
        chunks = split_text(text)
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

    try:
        # NOTE: first-request ONNX model load (tens of seconds) happens here in the
        # worker thread, so /health stays responsive during ingest.
        result = await asyncio.to_thread(_do_ingest, str(tmp_path), file_name, kb_id)
    except parsers.UnsupportedFormat as exc:
        return JSONResponse(
            {"ok": False, "code": "E_KB_UNSUPPORTED_FORMAT", "error": str(exc)},
            status_code=400,
        )
    except parsers.ParseError as exc:
        return JSONResponse(
            {"ok": False, "code": exc.code, "error": str(exc)}, status_code=422
        )
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            {"ok": False, "code": "E_KB_EMBED_NOT_READY", "error": str(exc)},
            status_code=503,
        )
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    return {"ok": True, "status": "done", **result}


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
    limit = min(20, max(1, body.limit))

    try:
        vec = get_model().encode([body.query], task="search_query")
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            {"ok": False, "code": "E_KB_EMBED_NOT_READY", "error": str(exc)},
            status_code=503,
        )

    from chromadb.errors import NotFoundError

    found = []
    for kb_id in body.kb_ids:
        try:
            collection = _get_collection(kb_id)
        except NotFoundError:
            return JSONResponse(
                {"ok": False, "code": "E_KB_NOT_FOUND", "error": "知识库不存在"},
                status_code=404,
            )
        except Exception:  # noqa: BLE001
            continue
        if collection.count() == 0:
            continue
        res = collection.query(
            query_embeddings=vec.tolist(),
            n_results=limit,
            include=["documents", "metadatas", "distances"],
        )
        docs = (res.get("documents") or [[]])[0]
        metas = (res.get("metadatas") or [[]])[0]
        dists = (res.get("distances") or [[]])[0]
        for i, doc in enumerate(docs):
            meta = metas[i] if i < len(metas) else {}
            found.append({
                "text": doc,
                "source": meta.get("source"),
                "ext": meta.get("ext"),
                "chunk_i": meta.get("chunk_i"),
                "distance": dists[i] if i < len(dists) else None,
            })

    if not found:
        return JSONResponse(
            {"ok": False, "code": "E_KB_NOT_INGESTED", "error": "知识库尚未入库文档"},
            status_code=404,
        )

    found.sort(key=lambda c: c["distance"] if c["distance"] is not None else float("inf"))
    return {"ok": True, "chunks": found[:limit]}

@app.post("/delete_kb")
def delete_kb(body: DeleteKbRequest):
    if not KB_ID_RE.fullmatch(body.kb_id):
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": f"invalid kb_id: {body.kb_id!r}"},
            status_code=400,
        )
    name = f"kb_{body.kb_id}"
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

    from chromadb.errors import NotFoundError

    try:
        collection = _get_collection(body.kb_id)
    except NotFoundError:
        return {"ok": True, "deleted": 0}
    res = collection.delete(where={"source": file_name})
    return {"ok": True, "deleted": len(res) if isinstance(res, list) else 0}

_chroma_client = None

def _do_ingest(tmp_path: str, file_name: str, kb_id: str) -> dict:
    """Sync ingest core, run in a worker thread via asyncio.to_thread."""
    text = parsers._read_file(tmp_path)
    chunks = split_text(text)
    vecs = get_model().encode(chunks, task="search_document")
    ext = Path(file_name).suffix
    file_id = f"{Path(file_name).stem}-{uuid4().hex[:8]}"
    collection = _collection(kb_id)
    collection.add(
        ids=[f"{file_id}:{i}" for i in range(len(chunks))],
        documents=chunks,
        embeddings=vecs.tolist(),
        metadatas=[{"source": file_name, "ext": ext, "chunk_i": i} for i in range(len(chunks))],
    )
    return {"chunks": len(chunks)}


def _client():
    global _chroma_client
    if _chroma_client is None:
        import chromadb

        _chroma_client = chromadb.PersistentClient(
            path=str(Path(DATA_ROOT) / "chroma")
        )
    return _chroma_client


def _collection(kb_id: str):
    if not KB_ID_RE.fullmatch(kb_id):
        raise ValueError(f"invalid kb_id: {kb_id!r}")
    return _client().get_or_create_collection(
        f"kb_{kb_id}", metadata={"hnsw:space": "cosine"}
    )

def _get_collection(kb_id: str):
    """Get an existing collection; never creates one (search must not ghost-create)."""
    if not KB_ID_RE.fullmatch(kb_id):
        raise ValueError(f"invalid kb_id: {kb_id!r}")
    return _client().get_collection(f"kb_{kb_id}")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=int(PORT))
