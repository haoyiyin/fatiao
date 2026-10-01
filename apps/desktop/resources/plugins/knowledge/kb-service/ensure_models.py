"""Ensure the embedding model is present locally.

Default runtime is ONNX: ``ensure_embedding_models()`` provisions the bundled
``embeddinggemma-300m-onnx`` export — ``model_quantized.onnx`` (+ ``_data``),
int8 weight-only, ~309MB — from ``onnx-community/embeddinggemma-300m-ONNX``.
Only ``FATIAO_KB_EMBED_RUNTIME=gguf`` falls back to llama.cpp, which pulls
``embeddinggemma-300M-Q8_0.gguf`` (~333MB, 8.5 bpw, near-lossless vs fp32 —
cosine parity 0.9998) from ``ggml-org/embeddinggemma-300M-GGUF``.
"""

import os
import sys
from pathlib import Path

REPO_ID = "ggml-org/embeddinggemma-300M-GGUF"
MODEL_DIRNAME = "embeddinggemma-300m"
MODEL_FILE_Q4 = "embeddinggemma-300M-Q4_K_M.gguf"
MODEL_FILE = "embeddinggemma-300M-Q8_0.gguf"

def _default_data_root():
    return os.environ.get("FATIAO_KB_DATA_ROOT") or os.path.join(
        os.environ.get("APPDATA", str(Path.home())), "Fatiao"
    )

def bundled_model_dir():
    """Installer-bundled model dir (read-only resources), or None when absent."""
    env_dir = os.environ.get("FATIAO_KB_MODEL_DIR")
    if env_dir:
        return Path(env_dir)
    pack = Path(__file__).resolve().parents[1] / "models" / "embeddinggemma-300m"
    if _has_model(pack):
        return pack
    return None

def model_dir(data_root=None):
    return Path(data_root or _default_data_root()) / "knowledge" / "models" / MODEL_DIRNAME

def _has_model(d):
    return bool(d) and d.is_dir() and ((d / MODEL_FILE_Q4).is_file() or (d / MODEL_FILE).is_file())

ONNX_REPO_ID = "onnx-community/embeddinggemma-300m-ONNX"
ONNX_DIRNAME = "embeddinggemma-300m-onnx"
ONNX_FILES = ("model_quantized.onnx", "model_quantized.onnx_data", "tokenizer.json",
              "tokenizer_config.json", "special_tokens_map.json", "config.json")

def bundled_onnx_dir():
    env_dir = os.environ.get("FATIAO_KB_ONNX_DIR")
    if env_dir:
        return Path(env_dir)
    d = Path(__file__).resolve().parents[1] / "models" / ONNX_DIRNAME
    return d if (d / "model_quantized.onnx").is_file() else None

def ensure_onnx_models(data_root=None):
    """ONNX export (default runtime on every platform); bundled first, otherwise downloaded."""
    bundled = bundled_onnx_dir()
    if bundled:
        print(f"[ensure_models] using bundled onnx model: {bundled}")
        return str(bundled)
    local = Path(data_root or _default_data_root()) / "knowledge" / "models" / ONNX_DIRNAME
    if (local / "model_quantized.onnx").is_file():
        return str(local)
    local.mkdir(parents=True, exist_ok=True)
    from huggingface_hub import hf_hub_download

    for name in ONNX_FILES:
        src = name if "/" in name else f"onnx/{name}"
        if name.endswith(".json"):
            src = name
        hf_hub_download(repo_id=ONNX_REPO_ID, filename=src, local_dir=str(local))
    # what hf_hub_download writes under local_dir/onnx/; keep the flat layout embed.py expects
    nested = local / "onnx"
    if nested.is_dir():
        for f in nested.iterdir():
            f.replace(local / f.name)
        nested.rmdir()
    return str(local)

def ensure_embedding_models(data_root=None):
    """Provision the runtime embed.py will load. Default onnx; FATIAO_KB_EMBED_RUNTIME=gguf keeps GGUF."""
    runtime = (os.environ.get("FATIAO_KB_EMBED_RUNTIME") or "").strip().lower()
    if runtime != "gguf":
        return ensure_onnx_models(data_root)
    bundled = bundled_model_dir()
    if bundled and _has_model(bundled):
        print(f"[ensure_models] using bundled model: {bundled / MODEL_FILE}")
        return str(bundled)
    local_dir = model_dir(data_root)
    if _has_model(local_dir):
        print(f"[ensure_models] model already present: {local_dir / MODEL_FILE}")
        return str(local_dir)

    local_dir.mkdir(parents=True, exist_ok=True)
    url = f"https://huggingface.co/{REPO_ID}/resolve/main/{MODEL_FILE}"
    endpoint = os.environ.get("HF_ENDPOINT")
    print(
        f"[ensure_models] downloading {url} -> {local_dir / MODEL_FILE}"
        + (f" (HF_ENDPOINT={endpoint})" if endpoint else "")
    )

    try:
        from huggingface_hub import hf_hub_download

        hf_hub_download(
            repo_id=REPO_ID,
            filename=MODEL_FILE,
            local_dir=str(local_dir),
        )
    except Exception as exc:  # noqa: BLE001 - surface any network/HF failure to caller
        raise RuntimeError(
            "E_KB_EMBED_NOT_READY: 模型下载失败，请检查网络 (model download failed): "
            f"{exc}"
        ) from exc

    if not _has_model(local_dir):
        raise RuntimeError(
            "E_KB_EMBED_NOT_READY: 模型文件不完整 (incomplete model files under "
            f"{local_dir})"
        )

    print(f"[ensure_models] ready: {local_dir / MODEL_FILE}")
    return str(local_dir)

if __name__ == "__main__":
    try:
        print(ensure_embedding_models(os.environ.get("FATIAO_KB_DATA_ROOT")))
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
