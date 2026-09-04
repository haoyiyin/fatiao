"""Text embedding via llama-cpp-python + embeddinggemma-300M-Q8_0.gguf.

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
_MODEL_FILE = "embeddinggemma-300M-Q8_0.gguf"
_MAX_TOKENS = 2048

_singleton = None
_ef_singleton = None
_init_lock = threading.RLock()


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
        self._dim = None
        # llama.cpp Llama is not thread-safe; concurrent embed calls can
        # segfault (NULL pointer / GGML_ASSERT). Serialize every call.
        self._lock = threading.Lock()

    def _find_gguf(self):
        if not self.model_dir.is_dir():
            return None
        p = self.model_dir / _MODEL_FILE
        if p.exists():
            return p
        # tolerate a flat layout as a fallback
        p = self.model_dir / "gguf" / _MODEL_FILE
        if p.exists():
            return p
        return None

    def _load(self):
        if self._llm is not None:
            return

        gguf_path = self._find_gguf()
        if gguf_path is None:
            raise RuntimeError(
                f"E_KB_EMBED_NOT_READY: 模型文件缺失 (missing {_MODEL_FILE} under {self.model_dir})"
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


def get_embedding_function():
    """Process-wide singleton EmbeddingFunction for Chroma collections."""
    global _ef_singleton
    if _ef_singleton is None:
        with _init_lock:
            if _ef_singleton is None:
                _ef_singleton = _LlamaCppEmbeddingFunction()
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
