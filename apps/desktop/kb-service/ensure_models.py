"""Ensure the embedding model (embeddinggemma-300m ONNX) + tokenizer are present locally.

The canonical google/embeddinggemma-300m repo is gated and ships no ONNX graph,
so we pull from the transformers.js ONNX export instead:
    onnx-community/embeddinggemma-300m-ONNX

The int8 (q8) graph is preferred over fp32: smaller download, ~equal quality,
and EmbeddingGemma fp16 is unsupported so fp32 is the only full-precision option.
"""

import os
import sys
from pathlib import Path

REPO_ID = "onnx-community/embeddinggemma-300m-ONNX"
MODEL_DIRNAME = "embeddinggemma-300m"

# int8 graph only — fp32 stays out of the installer and out of the fallback
# download (tokenizer files are shared).
ALLOW_PATTERNS = [
    "onnx/model_quantized.onnx",
    "onnx/model_quantized.onnx_data",
    "tokenizer.json",
    "tokenizer.model",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "added_tokens.json",
    "config.json",
]

_TOKENIZER_FILES = ("tokenizer.json", "tokenizer.model")


def _default_data_root():
    return os.environ.get("FATIAO_KB_DATA_ROOT") or os.path.join(
        os.environ.get("APPDATA", str(Path.home())), "Fatiao"
    )


def bundled_model_dir():
    """Installer-bundled model dir (read-only resources), or None when absent."""
    env_dir = os.environ.get("FATIAO_KB_MODEL_DIR")
    if env_dir:
        return Path(env_dir)
    return None


def model_dir(data_root=None):
    return Path(data_root or _default_data_root()) / "knowledge" / "models" / MODEL_DIRNAME


def _has_models(d):
    if not d or not d.is_dir():
        return False
    has_onnx = any(p.suffix == ".onnx" for p in d.rglob("*.onnx"))
    has_tokenizer = any((d / name).exists() for name in _TOKENIZER_FILES)
    return has_onnx and has_tokenizer


def ensure_embedding_models(data_root=None):
    """Use bundled model if present; else dataRoot copy; else download (q8 only)."""
    bundled = bundled_model_dir()
    if bundled and _has_models(bundled):
        print(f"[ensure_models] using bundled models: {bundled}")
        return str(bundled)
    local_dir = model_dir(data_root)
    if _has_models(local_dir):
        print(f"[ensure_models] models already present: {local_dir}")
        return str(local_dir)

    local_dir.mkdir(parents=True, exist_ok=True)
    endpoint = os.environ.get("HF_ENDPOINT")
    print(
        f"[ensure_models] downloading {REPO_ID} -> {local_dir}"
        + (f" (HF_ENDPOINT={endpoint})" if endpoint else " (endpoint: huggingface.co)")
    )

    try:
        from huggingface_hub import snapshot_download

        snapshot_download(
            repo_id=REPO_ID,
            local_dir=str(local_dir),
            allow_patterns=ALLOW_PATTERNS,
        )
    except Exception as exc:  # noqa: BLE001 - surface any network/HF failure to caller
        raise RuntimeError(
            "E_KB_EMBED_NOT_READY: 模型下载失败，请检查网络 (model download failed): "
            f"{exc}"
        ) from exc

    if not _has_models(local_dir):
        raise RuntimeError(
            "E_KB_EMBED_NOT_READY: 模型文件不完整 (incomplete model files under "
            f"{local_dir})"
        )

    print(f"[ensure_models] ready: {local_dir}")
    return str(local_dir)


if __name__ == "__main__":
    try:
        print(ensure_embedding_models(os.environ.get("FATIAO_KB_DATA_ROOT")))
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
