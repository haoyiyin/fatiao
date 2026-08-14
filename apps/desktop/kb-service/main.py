"""FastAPI sidecar skeleton for the fatiao knowledge base.

Endpoints are stubs (501). Chroma helpers are lazy so importing this module does
not require chromadb unless a collection is actually requested.
"""

import os
import re
import shutil
import tempfile
from pathlib import Path
from uuid import uuid4

import parsers
from chunker import split_text
from embed import get_model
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


app = FastAPI()


@app.middleware("http")
async def token_middleware(request: Request, call_next):
    if request.url.path == "/health":
        return await call_next(request)
    if not TOKEN or request.headers.get("X-Fatiao-Token") != TOKEN:
        return JSONResponse({"ok": False, "code": "UNAUTHORIZED"}, status_code=401)
    return await call_next(request)


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/ingest")
async def ingest(file: UploadFile = File(...), kb_id: str = Form(...)):
    if not KB_ID_RE.fullmatch(kb_id):
        return JSONResponse(
            {"ok": False, "code": "E_KB_INVALID_ID", "error": f"invalid kb_id: {kb_id!r}"},
            status_code=400,
        )

    tmp_dir = Path(DATA_ROOT) / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    suffix = Path(file.filename or "").suffix or ".txt"
    fd, tmp_path = tempfile.mkstemp(suffix=suffix, dir=str(tmp_dir))
    try:
        with os.fdopen(fd, "wb") as out:
            shutil.copyfileobj(file.file, out)
        text = parsers._read_file(tmp_path)
        chunks = split_text(text)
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
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    try:
        vecs = get_model().encode(chunks, task="search result")
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            {"ok": False, "code": "E_KB_EMBED_NOT_READY", "error": str(exc)},
            status_code=503,
        )

    file_name = Path(file.filename or "upload").name
    ext = Path(file_name).suffix
    file_id = f"{Path(file_name).stem}-{uuid4().hex[:8]}"
    collection = _collection(kb_id)
    collection.add(
        ids=[f"{file_id}:{i}" for i in range(len(chunks))],
        documents=chunks,
        embeddings=vecs.tolist(),
        metadatas=[{"source": file_name, "ext": ext, "chunk_i": i} for i in range(len(chunks))],
    )
    return {"ok": True, "status": "done", "chunks": len(chunks)}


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
        vec = get_model().encode([body.query], task="search query")
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            {"ok": False, "code": "E_KB_EMBED_NOT_READY", "error": str(exc)},
            status_code=503,
        )

    found = []
    for kb_id in body.kb_ids:
        try:
            collection = _collection(kb_id)
        except Exception:  # noqa: BLE001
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
            {"ok": False, "code": "E_KB_NOT_FOUND", "error": "知识库不存在"},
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


_chroma_client = None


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


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=int(PORT))
