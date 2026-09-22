"""Text embedding via ONNX Runtime or llama-cpp-python, embeddinggemma-300M.

Two local runtimes, same model, picked in ``_resolve_runtime``. Default is the
ONNX export through onnxruntime on every platform so Steam Cloud collections
stay byte-comparable across machines. ``FATIAO_KB_EMBED_RUNTIME=gguf`` keeps
the llama.cpp path. The llama.cpp Windows wheel is compiled for the build
machine's instruction set with no runtime dispatch - on a CPU without it
(AVX2-less, or Windows-on-ARM running the x64 build under emulation) loading
the model dies with 0xc000001d, which is why the bundled ONNX export exists.

Chroma integration uses a duck-typed embedding function
(``_LlamaCppEmbeddingFunction``) wired into collections as a process
singleton (``get_embedding_function``). Documents and queries are passed as
bare text: ``Llama.embed(text, normalize=True)`` returns a unit vector
directly, so no Gemma task prefixes or manual L2 normalization are needed.
"""

import argparse
import os
import sys
import threading
from pathlib import Path

import numpy as np

MODEL_DIRNAME = "embeddinggemma-300m"
ONNX_DIRNAME = "embeddinggemma-300m-onnx"
_ONNX_FILE = "model_quantized.onnx"
_MODEL_FILE_Q4 = "embeddinggemma-300M-Q4_K_M.gguf"
_MODEL_FILE = "embeddinggemma-300M-Q8_0.gguf"
_MAX_TOKENS = 2048

_singleton = None
_ef_singleton = None
_init_lock = threading.RLock()
_embed_runtime = None

def _resolve_runtime():
    """'onnx' | 'gguf'. FATIAO_KB_EMBED_RUNTIME overrides; default is onnx."""
    global _embed_runtime
    if _embed_runtime is None:
        env = (os.environ.get("FATIAO_KB_EMBED_RUNTIME") or "").strip().lower()
        _embed_runtime = env if env in ("onnx", "gguf") else "onnx"
    return _embed_runtime


def _default_data_root():
    return os.environ.get("FATIAO_KB_DATA_ROOT") or os.path.join(
        os.environ.get("APPDATA", str(Path.home())), "Fatiao"
    )


def default_model_dir():
    env_dir = os.environ.get("FATIAO_KB_MODEL_DIR")
    if env_dir:
        return Path(env_dir)
    return Path(_default_data_root()) / "knowledge" / "models" / MODEL_DIRNAME


def get_model(model_dir=None):
    """Lazy singleton. Model is loaded on first encode(), not here."""
    global _singleton
    if _singleton is None:
        with _init_lock:
            if _singleton is None:
                _singleton = EmbeddingModel(model_dir=model_dir)
    return _singleton


class EmbeddingModel:
    def __init__(self, model_dir=None):
        self.model_dir = Path(model_dir) if model_dir else default_model_dir()
        self._llm = None
        self._onnx = None
        self._onnx_dir = None
        self._onnx_in = None
        self._onnx_out = None
        self._tok = None
        self._dim = None
        # llama.cpp Llama is not thread-safe; concurrent embed calls can
        # segfault (NULL pointer / GGML_ASSERT). Serialize every call.
        self._lock = threading.Lock()

    def _find_gguf(self):
        if not self.model_dir.is_dir():
            return None
        for name in (_MODEL_FILE_Q4, _MODEL_FILE):
            p = self.model_dir / name
            if p.exists():
                return p
            p = self.model_dir / "gguf" / name
            if p.exists():
                return p
        return None

    def _find_onnx(self):
        """(dir, path) of the bundled ONNX export, or (None, None)."""
        cands = []
        env = os.environ.get("FATIAO_KB_ONNX_DIR")
        if env:
            cands.append(Path(env))
        cands += [self.model_dir.parent / ONNX_DIRNAME, self.model_dir / "onnx"]
        for d in cands:
            if (d / _ONNX_FILE).exists():
                return d, d / _ONNX_FILE
        return None, None

    def _load_onnx(self):
        d, path = self._find_onnx()
        if path is None:
            # No ONNX payload next to the model: fall back to the gguf so a
            # hand-placed model directory keeps working.
            self._load_gguf()
            return
        try:
            import onnxruntime as ort
            from tokenizers import Tokenizer

            tok = Tokenizer.from_file(str(d / "tokenizer.json"))
            tok.enable_truncation(max_length=_MAX_TOKENS)
            tok.enable_padding()
            so = ort.SessionOptions()
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            sess = ort.InferenceSession(str(path), sess_options=so, providers=["CPUExecutionProvider"])
            self._tok = tok
            self._onnx = sess
            self._onnx_dir = d
            self._onnx_in = [i.name for i in sess.get_inputs()]
            self._onnx_out = [o.name for o in sess.get_outputs()]
        except RuntimeError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"E_KB_EMBED_NOT_READY: 模型加载失败 ({exc})") from exc

    def _load(self):
        if self._onnx is not None or self._llm is not None:
            return
        if _resolve_runtime() == "onnx":
            self._load_onnx()
            return
        self._load_gguf()

    def _load_gguf(self):
        gguf_path = self._find_gguf()
        if gguf_path is None:
            raise RuntimeError(
                f"E_KB_EMBED_NOT_READY: 模型文件缺失 (missing {_MODEL_FILE_Q4} or {_MODEL_FILE} under {self.model_dir})"
            )

        try:
            from llama_cpp import Llama

            self._llm = Llama(
                model_path=str(gguf_path),
                embedding=True,
                n_ctx=_MAX_TOKENS,
                verbose=False,
            )
        except RuntimeError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(
                f"E_KB_EMBED_NOT_READY: 模型加载失败 ({exc})"
            ) from exc

    @property
    def dim(self):
        with self._lock:
            self._load()
            return self._dim

    def _encode_onnx(self, texts):
        enc = self._tok.encode_batch(list(texts))
        ids = np.asarray([e.ids for e in enc], dtype=np.int64)
        mask = np.asarray([e.attention_mask for e in enc], dtype=np.int64)
        feed = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self._onnx_in:
            feed["token_type_ids"] = np.zeros_like(ids)
        out = self._onnx.run(None, feed)
        if "sentence_embedding" in self._onnx_out:
            vecs = out[self._onnx_out.index("sentence_embedding")]
        else:
            state = out[0]
            m = mask[..., None].astype(np.float32)
            vecs = (state * m).sum(1) / np.clip(m.sum(1), 1e-9, None)
        vecs = np.asarray(vecs, dtype=np.float32)
        norms = np.clip(np.linalg.norm(vecs, axis=1, keepdims=True), 1e-9, None)
        return vecs / norms

    def encode(self, texts):
        """Encode a list of texts -> np.ndarray (N, dim), unit-normalized.

        Bare text in, unit vector out. ``Llama.embed(normalize=True)`` is
        used directly; no Gemma task prefixes and no manual L2 pass.
        """
        if not texts:
            with self._lock:
                self._load()
                dim = int(self._dim) if self._dim is not None else 0
            return np.zeros((0, dim), dtype=np.float32)

        with self._lock:
            self._load()
            if self._onnx is not None:
                emb = self._encode_onnx(texts)
                if self._dim is None:
                    self._dim = int(emb.shape[1])
                return emb

        # One string per embed() call. Batching N texts in one call can trip
        # llama.cpp encoder asserts (n_ubatch / n_tokens) and abort the whole
        # sidecar — curl then reports "Recv failure: Connection was reset".
        #
        # llama.cpp Llama is not thread-safe; hold the lock PER string (not
        # around the whole list) so /search can interleave between chunks
        # instead of waiting for an entire batch to finish.
        out = []
        for t in texts:
            with self._lock:
                self._load()
                vec = self._llm.embed(t, normalize=True)
                emb = np.asarray(vec, dtype=np.float32)
                if self._dim is None:
                    self._dim = int(emb.shape[0])
            out.append(emb)

        return np.stack(out, axis=0)


class _LlamaCppEmbeddingFunction:
    """Duck-typed Chroma EmbeddingFunction over the process-wide model.

    Deliberately does NOT inherit ``chromadb.api.types.EmbeddingFunction``:
    its ``__init_subclass__`` wraps ``__call__`` and would re-wrap the already
    locked encode path. Not registered with Chroma; it is wired manually via
    ``get_embedding_function()``.
    """

    def __init__(self, model_dir=None):
        self._model = get_model(model_dir)

    def __call__(self, input):
        # Chroma 1.5 validates inspect.signature == (self, input).
        return self._model.encode(input).tolist()

    def embed_query(self, input):
        # Chroma 1.5 query path calls this; Protocol default is not on duck types.
        return self.__call__(input)

    def name(self):
        return "embeddinggemma-gguf"

    def get_config(self):
        return {}

    @classmethod
    def build_from_config(cls, config):
        return cls()

    @staticmethod
    def default_space():
        return "cosine"


def _unit(v):
    n = float(np.linalg.norm(v))
    if n == 0.0:
        return v
    if abs(n - 1.0) > 1e-3:
        v = [x / n for x in v]
    return v

class CloudEmbeddingModel:
    """OpenAI-compatible /v1/embeddings client; duck-typed Chroma EmbeddingFunction.

    Same duck-typing rules as _LlamaCppEmbeddingFunction: __call__(self, input)
    only (Chroma 1.5 inspects the signature), embed_query delegates, no
    chromadb base class. apiKey NEVER appears in exception text.
    """
    _MAX_BATCH = 64

    def __init__(self, base_url=None, api_key=None, model=None):
        self.base_url = (base_url or os.environ.get("FATIAO_KB_EMBED_BASE_URL", "https://api.openai.com")).rstrip("/")
        self.api_key = api_key if api_key is not None else os.environ.get("FATIAO_KB_EMBED_API_KEY", "")
        self.model = model or os.environ.get("FATIAO_KB_EMBED_MODEL", "text-embedding-3-small")

    def __call__(self, input):
        return self.encode(list(input))

    def embed_query(self, input):
        return self.__call__(input)

    def name(self):
        return "cloud-openai"

    def get_config(self):
        return {}

    @classmethod
    def build_from_config(cls, config):
        return cls()

    @staticmethod
    def default_space():
        return "cosine"

    def is_legacy(self):
        return False

    def encode(self, texts):
        texts = [str(t) for t in texts]
        if not texts:
            return []
        out = []
        for i in range(0, len(texts), self._MAX_BATCH):
            out.extend(self._post(texts[i:i + self._MAX_BATCH]))
        return out

    def _post(self, batch):
        import httpx
        headers = {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}
        payload = {"model": self.model, "input": batch}
        last_err = None
        for attempt in range(2):  # one retry on transient failure
            try:
                r = httpx.post(
                    f"{self.base_url}/v1/embeddings",
                    json=payload, headers=headers, timeout=30.0,
                )
                if r.status_code in (200, 201):
                    data = r.json().get("data") or []
                    vecs = [d.get("embedding") for d in data]
                    if len(vecs) != len(batch) or any(v is None for v in vecs):
                        raise RuntimeError("E_KB_EMBED_CLOUD: 云端接口返回数据不完整")
                    return [_unit([float(x) for x in v]) for v in vecs]
                if r.status_code in (401, 403):
                    raise RuntimeError("E_KB_EMBED_CLOUD: 云端接口拒绝访问，请检查接口地址和密钥")
                if r.status_code == 404:
                    raise RuntimeError("E_KB_EMBED_CLOUD: 云端接口不存在，请检查接口地址和模型名称")
                if r.status_code == 429 or r.status_code >= 500:
                    last_err = RuntimeError("E_KB_EMBED_CLOUD: 云端接口暂时不可用")
                    continue
                last_err = RuntimeError(f"E_KB_EMBED_CLOUD: 云端接口异常 (HTTP {r.status_code})")
                break
            except RuntimeError:
                raise
            except Exception:
                last_err = RuntimeError("E_KB_EMBED_CLOUD: 无法连接云端接口，请检查接口地址")
        raise last_err

def get_embedding_function():
    global _ef_singleton
    if _ef_singleton is None:
        with _init_lock:
            if _ef_singleton is None:
                _ef_singleton = (
                    CloudEmbeddingModel()
                    if os.environ.get("FATIAO_KB_EMBED_MODE", "local") == "cloud"
                    else _LlamaCppEmbeddingFunction()
                )
    return _ef_singleton


def _cos(a, b):
    return float(np.dot(a, b))


def _selfcheck():
    model = EmbeddingModel()
    try:
        emb = model.encode(["今天天气不错", "the quick brown fox", "今天天气不错"])
    except RuntimeError as exc:
        if model._find_gguf() is not None:
            print(f"FAIL: {exc}", file=sys.stderr)
            return 1
        # model dir absent -> try to download once, then retry.
        try:
            from ensure_models import ensure_embedding_models

            ensure_embedding_models(os.environ.get("FATIAO_KB_DATA_ROOT"))
        except Exception as dexc:  # noqa: BLE001 - network failure is not a slice failure
            print(f"SKIP: model download failed: {dexc}")
            return 0
        try:
            model = EmbeddingModel()
            emb = model.encode(["今天天气不错", "the quick brown fox", "今天天气不错"])
        except Exception as exc2:  # noqa: BLE001
            print(f"FAIL: {exc2}", file=sys.stderr)
            return 1

    same = _cos(emb[0], emb[2])
    diff = _cos(emb[0], emb[1])
    print(f"PASS: dim={model.dim}")
    print(f"PASS: cosine('今天天气不错', '今天天气不错') = {same:.6f}")
    print(f"PASS: cosine('今天天气不错', 'the quick brown fox') = {diff:.6f}")

    assert model.dim > 0, "dim must be > 0"
    assert abs(same - 1.0) < 1e-3, f"identical text cosine {same} != 1.0"
    assert diff < 0.99, f"distinct text cosine {diff} not < 0.99"
    print("PASS: selfcheck OK")
    return 0


def main():
    parser = argparse.ArgumentParser(description="embedding selfcheck")
    parser.add_argument("--selfcheck", action="store_true", help="run self-check")
    args = parser.parse_args()
    if args.selfcheck:
        sys.exit(_selfcheck())
    parser.print_help()


if __name__ == "__main__":
    main()
