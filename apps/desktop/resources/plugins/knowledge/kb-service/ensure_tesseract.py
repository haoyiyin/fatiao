"""Ensure a working Tesseract OCR engine (chi_sim + eng) for the KB sidecar.

Prefer an existing tesseract on the machine; only if none exists, attempt a
best-effort silent install (may fail without admin). Never assumes admin and
fails closed with E_KB_TESSERACT_FAILED when no usable engine is available.

macOS: there is no silent auto-install. We use ``shutil.which("tesseract")``
(plus the usual Homebrew/MacPorts locations) and otherwise fail closed with a
clear, actionable message. A locally-bundled OCR alternative (e.g. Apple Vision
via ``pyobjc-framework-Vision``) is deliberately out of scope for this step:
the single documented fallback is ``brew install tesseract tesseract-lang``,
and we never attempt to download the Windows .exe on darwin.
"""

import os
import platform
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

import pytesseract

INSTALLER_URL = (
    "https://github.com/tesseract-ocr/tesseract/releases/download/"
    "5.5.0/tesseract-ocr-w64-setup-5.5.0.20241111.exe"
)
TESSDATA_URL = (
    "https://raw.githubusercontent.com/tesseract-ocr/tessdata_best/main/"
    "chi_sim.traineddata"
)
INSTALL_TIMEOUT_S = 300
# macOS has no silent installer; this is the single documented fallback.
DARWIN_INSTALL_HINT = "brew install tesseract tesseract-lang"


def _default_data_root():
    return os.environ.get("FATIAO_KB_DATA_ROOT") or os.path.join(
        os.environ.get("APPDATA", str(Path.home())), "Fatiao"
    )


def tesseract_dir(data_root=None):
    return (
        Path(data_root or _default_data_root())
        / "knowledge"
        / "runtime"
        / "tesseract"
    )


def _download(url, dest):
    with urllib.request.urlopen(url, timeout=INSTALL_TIMEOUT_S) as resp, open(
        dest, "wb"
    ) as fh:
        shutil.copyfileobj(resp, fh)


def _candidate_exes(data_root):
    """Ordered candidate tesseract paths, best first."""
    cands = []
    # 1. pytesseract's own resolution (TESSERACT_CMD / PATH).
    try:
        pytesseract.get_tesseract_version()
        cmd = pytesseract.pytesseract.tesseract_cmd
        if cmd:
            cands.append(Path(cmd))
    except Exception:  # noqa: BLE001 - not found is expected here
        pass
    # 2. PATH (``shutil.which`` — the darwin primary path).
    which = shutil.which("tesseract")
    if which:
        cands.append(Path(which))
    # 3. Workshop-bundled runtime next to backend.js (FATIAO_KB_TESSERACT_DIR or pack fallback), before platform installs.
    exe_name = "tesseract.exe" if sys.platform == "win32" else "tesseract"
    env_tess = os.environ.get("FATIAO_KB_TESSERACT_DIR")
    if env_tess:
        p = Path(env_tess)
        cands.append(p / "tesseract.exe")
        cands.append(p / "Tesseract-OCR" / "tesseract.exe")
    pack_tess = Path(__file__).resolve().parents[1] / "runtime" / "tesseract"
    _key = {
        ("win32", "arm64"): "win32-arm64",
        ("win32", "x64"): "win32-x64",
        ("darwin", "arm64"): "darwin-arm64",
        ("linux", "x86_64"): "linux",
    }.get((sys.platform, platform.machine().lower().replace("amd64", "x64").replace("aarch64", "arm64")))
    if _key and (pack_tess / _key).exists():
        pack_tess = pack_tess / _key
    cands.append(pack_tess / "tesseract.exe")
    cands.append(pack_tess / "Tesseract-OCR" / "tesseract.exe")
    cands.append(pack_tess / "bin" / "tesseract")
    _bundled_data = pack_tess / "share" / "tessdata"
    if (pack_tess / "bin" / "tesseract").exists() and _bundled_data.exists():
        os.environ.setdefault("TESSDATA_PREFIX", str(_bundled_data))
    # 4. Standard install locations.
    if sys.platform == "darwin":
        for base in (
            "/opt/homebrew/bin",  # Apple Silicon Homebrew
            "/usr/local/bin",     # Intel Homebrew
            "/opt/local/bin",     # MacPorts
        ):
            cands.append(Path(base) / "tesseract")
    else:
        for base in (
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
            os.path.join(os.environ.get("LOCALAPPDATA", str(Path.home())), "Programs"),
        ):
            cands.append(Path(base) / "Tesseract-OCR" / "tesseract.exe")
    # 5. Runtime dir copy.
    cands.append(tesseract_dir(data_root) / exe_name)
    cands.append(tesseract_dir(data_root) / "Tesseract-OCR" / exe_name)
    return cands


def _works(exe):
    try:
        result = subprocess.run(
            [str(exe), "--version"],
            capture_output=True,
            text=True,
            check=False,
            timeout=INSTALL_TIMEOUT_S,
        )
        return result.returncode == 0
    except Exception:  # noqa: BLE001 - any failure means not usable
        return False


def find_tesseract(data_root=None):
    """Return the first candidate that actually runs, or None."""
    seen = set()
    for cand in _candidate_exes(data_root):
        key = os.path.normcase(str(cand))
        if key in seen:
            continue
        seen.add(key)
        if _works(cand):
            return cand
    return None


def _ensure_tessdata(exe, data_root=None):
    """Return a tessdata dir containing eng + chi_sim, downloading if needed."""
    cand_dirs = [Path(exe).parent / "tessdata"]
    if sys.platform == "darwin":
        # Homebrew installs tessdata under share/, not next to the binary.
        cand_dirs += [
            Path("/opt/homebrew/share/tessdata"),
            Path("/usr/local/share/tessdata"),
            Path("/opt/local/share/tessdata"),
        ]
    sys_td = next(
        (d for d in cand_dirs if (d / "eng.traineddata").is_file()), cand_dirs[0]
    )
    runtime_td = tesseract_dir(data_root) / "tessdata"

    # System install already carries chi_sim + eng: use it untouched.
    if (sys_td / "chi_sim.traineddata").is_file() and (
        sys_td / "eng.traineddata"
    ).is_file():
        return sys_td

    # Otherwise materialize a writable runtime tessdata with eng + chi_sim.
    runtime_td.mkdir(parents=True, exist_ok=True)
    for lang in ("eng", "chi_sim"):
        dst = runtime_td / f"{lang}.traineddata"
        if dst.is_file():
            continue
        src = sys_td / f"{lang}.traineddata"
        if src.is_file():
            shutil.copy2(src, dst)
        elif lang == "chi_sim":
            print(f"[ensure_tesseract] downloading {TESSDATA_URL}")
            _download(TESSDATA_URL, dst)
    return runtime_td


def _silent_install_best_effort(data_root=None):
    """Download and run the installer silently into runtime dir. Best effort, never fatal here."""
    dest = tesseract_dir(data_root)
    dest.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix="tesseract-staging-"))
    try:
        installer = staging / "tesseract-setup.exe"
        try:
            print(f"[ensure_tesseract] downloading {INSTALLER_URL}")
            _download(INSTALLER_URL, installer)
        except Exception as exc:  # noqa: BLE001 - network/disk failure is fine
            print(f"[ensure_tesseract] installer download failed: {exc}")
            return
        print(f"[ensure_tesseract] running silent installer (best effort) -> {dest}")
        try:
            # NSIS rule: /D= must be last, must be unquoted even if spaces
            subprocess.run(
                [str(installer), "/S", "/D=" + str(dest)],
                check=False,
                capture_output=True,
                text=True,
                timeout=INSTALL_TIMEOUT_S,
            )
        except subprocess.TimeoutExpired:
            print(f"[ensure_tesseract] installer timed out after {INSTALL_TIMEOUT_S}s")
        except (OSError, subprocess.SubprocessError) as exc:
            # WinError 740 = installer requires elevation; expected on non-admin machines.
            print(f"[ensure_tesseract] installer could not run: {exc}")
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def ensure_tesseract(data_root=None):
    """Return a working tesseract path, installing/repairing if possible.

    Idempotent. Raises RuntimeError (E_KB_TESSERACT_FAILED) when no engine is
    available and none could be installed. On darwin we never attempt a silent
    install (the Windows .exe is not applicable); instead the error text carries
    the single documented fallback (``brew install tesseract tesseract-lang``).
    """
    exe = find_tesseract(data_root)
    if exe is None and sys.platform != "darwin":
        _silent_install_best_effort(data_root)
        exe = find_tesseract(data_root)

    if exe is None:
        if sys.platform == "darwin":
            raise RuntimeError(
                "E_KB_TESSERACT_FAILED: 未检测到 Tesseract OCR 引擎。"
                f"请安装后重试：{DARWIN_INSTALL_HINT}"
            )
        raise RuntimeError("E_KB_TESSERACT_FAILED")

    tessdata = _ensure_tessdata(exe, data_root)
    os.environ["TESSDATA_PREFIX"] = str(tessdata)
    pytesseract.pytesseract.tesseract_cmd = str(exe)
    print(f"[ensure_tesseract] ready: {exe} (tessdata: {tessdata})")
    return str(exe)


if __name__ == "__main__":
    try:
        print(ensure_tesseract(os.environ.get("FATIAO_KB_DATA_ROOT")))
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
