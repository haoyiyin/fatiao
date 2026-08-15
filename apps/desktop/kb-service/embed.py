"""Text embedding via embeddinggemma-300m ONNX (onnxruntime) + tokenizers.

The onnx-community export already computes `sentence_embedding` (mean-pooled,
shape [batch, 768]) as its second output, so this module only re-normalizes each
row to unit length (required for cosine similarity against chroma's
hnsw:space=cosine, which expects normalized vectors for exact cosine).
"""

import argparse
import multiprocessing
import os
import sys
from pathlib import Path

import numpy as np

MODEL_DIRNAME = "embeddinggemma-300m"
# int8 (q8) graph only — fp32 is no longer shipped or downloaded.
_ONNX_CANDIDATES = ("model_quantized.onnx",)
_MAX_TOKENS = 2048

_singleton = None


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
        _singleton = EmbeddingModel(model_dir=model_dir)
    return _singleton


class EmbeddingModel:
    def __init__(self, model_dir=None):
        self.model_dir = Path(model_dir) if model_dir else default_model_dir()
        self._session = None
        self._tokenizer = None
        self._embed_out = None
        self._dim = None

    def _find_onnx(self):
        if not self.model_dir.is_dir():
            return None
        for name in _ONNX_CANDIDATES:
            p = self.model_dir / "onnx" / name
            if p.exists():
                return p
        # tolerate a flat layout as a fallback
        for name in _ONNX_CANDIDATES:
            p = self.model_dir / name
            if p.exists():
                return p
        return None

    def _load(self):
        if self._session is not None:
            return

        onnx_path = self._find_onnx()
        if onnx_path is None:
            raise RuntimeError(
                f"E_KB_EMBED_NOT_READY: 模型文件缺失 (missing *.onnx under {self.model_dir})"
            )

        try:
            import onnxruntime as ort
            from tokenizers import Tokenizer

            tok_file = self.model_dir / "tokenizer.json"
            if not tok_file.exists():
                raise RuntimeError(
                    f"E_KB_EMBED_NOT_READY: 缺少 tokenizer.json ({tok_file})"
                )

            opts = ort.SessionOptions()
            opts.intra_op_num_threads = min(4, multiprocessing.cpu_count() or 1)
            self._session = ort.InferenceSession(
                str(onnx_path), sess_options=opts, providers=["CPUExecutionProvider"]
            )

            self._tokenizer = Tokenizer.from_file(str(tok_file))
            self._tokenizer.enable_padding(pad_id=0, pad_token="<pad>")
            self._tokenizer.enable_truncation(max_length=_MAX_TOKENS)

            out_names = [o.name for o in self._session.get_outputs()]
            if "sentence_embedding" in out_names:
                self._embed_out = "sentence_embedding"
            elif len(out_names) == 2:
                self._embed_out = out_names[1]  # onnx export: (last_hidden_state, sentence_embedding)
            else:
                self._embed_out = out_names[-1]

            for out in self._session.get_outputs():
                if out.name == self._embed_out:
                    self._dim = out.shape[-1]
                    break
            if self._dim is None:
                raise RuntimeError(
                    "E_KB_EMBED_NOT_READY: 无法确定输出维度 (unknown output dim)"
                )
        except RuntimeError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"E_KB_EMBED_NOT_READY: 模型加载失败 ({exc})") from exc

    @property
    def dim(self):
        self._load()
        return self._dim

    def encode(self, texts, task="search_document"):
        """Encode a list of texts -> np.ndarray (N, dim), L2-normalized.

        EmbeddingGemma trained prompt formats (HF embeddinggemma blog):
        query -> ``task: search result | query: <text>``
        document -> ``title: none | text: <text>``
        """
        self._load()
        if not texts:
            return np.zeros((0, self._dim), dtype=np.float32)

        if task == "search_query":
            texts = [f"task: search result | query: {t}" for t in texts]
        else:  # search_document (default)
            texts = [f"title: none | text: {t}" for t in texts]
        out = []
        for i in range(0, len(texts), 32):
            batch = texts[i:i + 32]
            encodings = self._tokenizer.encode_batch(list(batch))
            ids = np.array([e.ids for e in encodings], dtype=np.int64)
            mask = np.array([e.attention_mask for e in encodings], dtype=np.int64)

            feed = {}
            for inp in self._session.get_inputs():
                low = inp.name.lower()
                if "attention" in low or "mask" in low:
                    feed[inp.name] = mask
                else:
                    feed[inp.name] = ids

            outputs = self._session.run([self._embed_out], feed)
            emb = np.asarray(outputs[0], dtype=np.float32)

            if emb.ndim == 3:
                mask3 = mask.astype(np.float32)[..., None]
                emb = (emb * mask3).sum(axis=1) / np.maximum(mask3.sum(axis=1), 1.0)

            norms = np.linalg.norm(emb, axis=1, keepdims=True)
            norms[norms == 0.0] = 1.0
            out.append(emb / norms)

        return np.concatenate(out, axis=0)


def _cos(a, b):
    return float(np.dot(a, b))


def _selfcheck():
    model = EmbeddingModel()
    try:
        emb = model.encode(["今天天气不错", "the quick brown fox", "今天天气不错"])
    except RuntimeError as exc:
        if model._find_onnx() is not None:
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
