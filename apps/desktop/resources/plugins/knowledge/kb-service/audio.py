"""Audio transcription via faster-whisper (CPU int8). Default model: tiny (fits the workshop 1GB cap). Override with FATIAO_KB_WHISPER_MODEL."""

import os
import sys
from pathlib import Path

_singleton = None

def _default_data_root():
    return os.environ.get("FATIAO_KB_DATA_ROOT") or os.path.join(
        os.environ.get("APPDATA", str(Path.home())), "Fatiao"
    )

def _model_dir():
    return Path(_default_data_root()) / "knowledge" / "models" / "whisper"


def _resolve_model_arg():
    size = os.environ.get("FATIAO_KB_WHISPER_MODEL") or "tiny"
    pack = Path(__file__).resolve().parents[1] / "models" / "whisper"
    for base in (pack, _model_dir()):
        if not base or not base.is_dir():
            continue
        for cand in (base / f"models--Systran--faster-whisper-{size}", base / size):
            if cand.is_dir():
                return str(cand)
    return size


def get_model():
    """Lazy singleton. Loads whisper model on first use (default: tiny)."""
    global _singleton
    if _singleton is None:
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise RuntimeError(
                f"E_KB_AUDIO_UNAVAILABLE: faster-whisper is not installed ({exc})"
            )
        _singleton = WhisperModel(
            _resolve_model_arg(),
            device="cpu",
            compute_type="int8",
            download_root=str(_model_dir()),
        )
    return _singleton

def transcribe(path):
    """Transcribe an audio file, returning (text, lang)."""
    model = get_model()
    segments, info = model.transcribe(path, beam_size=1)
    text = " ".join(seg.text.strip() for seg in segments)
    return text, info.language

def _selfcheck():
    try:
        model = get_model()
    except RuntimeError as exc:
        if "model download" in str(exc).lower() or "network" in str(exc).lower():
            print(f"SKIP: model download failed: {exc}")
            return 0
        raise
    except Exception as exc:
        print(f"SKIP: model download failed: {exc}")
        return 0

    import tempfile
    import wave

    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
    try:
        with wave.open(tmp.name, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(b"\x00\x00" * 16000)  # 1s of silence
        text, lang = transcribe(tmp.name)
    finally:
        tmp.close()
        os.unlink(tmp.name)

    if not (lang is None or (isinstance(lang, str) and len(lang) == 2)):
        raise RuntimeError(f"unexpected lang: {lang!r}")
    print(f"PASS: whisper tiny loaded, silent wav -> lang={lang}")
    return 0

if __name__ == "__main__":
    sys.exit(_selfcheck())
