"""Office-backend resolver shared by the Fatiao office skills.

Original work for the Fatiao desktop app.
Copyright (C) 2026 haoyiyin
SPDX-License-Identifier: AGPL-3.0-only

Two backends exist and they do not speak the same command language:

* the **bundled engine** (``dsoffice``) is subcommand-first and every option
  takes its value as the next argument::

      dsoffice capabilities --json
      dsoffice convert     --input <in> --output <out> [--sheet <name>]
      dsoffice recalculate --input <in> --output <out>
      dsoffice render      --input <in> --output-dir <fresh-dir>

  ``convert``/``recalculate`` refuse an ``--output`` that already exists; that
  is intentional, so in-place updates must write a fresh path and rename it.

* a **user LibreOffice** (``soffice``) is flag-first::

      soffice --headless --convert-to pdf --outdir <dir> <file>

  It has no subcommands and would silently ignore an engine one.

Because a wrong dialect fails in a confusing way far from its cause,
:func:`run_office` validates the argv against the resolved backend and raises
``ValueError`` at the call site.

Resolution order (first hit wins)::

    FATIAO_OFFICE_CLI  >  <resources>/office/bin/dsoffice  >  dsoffice on PATH  >  soffice on PATH

The desktop host exports ``FATIAO_OFFICE_CLI`` and prepends the launcher's
directory to PATH. The PATH tiers keep a dev checkout and machines with their
own LibreOffice working; ``soffice`` stays last so it never shadows the engine.

The ``LD_PRELOAD`` shim and the throwaway profile concern the *soffice* backend
only. LibreOffice needs an ``AF_UNIX`` socket for its single-instance pipe, so a
sandbox that blocks ``socket(AF_UNIX)`` aborts it with "User installation could
not be completed". :func:`run_soffice` is the supported way to call that backend:
it carries both the shim and a private ``-env:UserInstallation`` profile.
"""

from __future__ import annotations

import contextlib
import os
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
from collections.abc import Iterable
from pathlib import Path

# Every subcommand the bundled engine understands.
ENGINE_COMMANDS = ("capabilities", "convert", "recalculate", "render")

# A binary with one of these basenames is LibreOffice, never the engine launcher.
_LAUNCHER_BASENAMES = ("soffice", "soffice.exe", "soffice.com", "libreoffice", "libreoffice.exe")

_LAUNCHER_NAME = "dsoffice.cmd" if sys.platform == "win32" else "dsoffice"


class OfficeCliUnavailable(RuntimeError):
    """No office backend could be found at all."""


class OfficeCli:
    """A resolved backend: its dialect, the command prefix, and where it came from."""

    __slots__ = ("kind", "argv", "source")

    def __init__(self, kind: str, argv, source: str):
        self.kind = kind  # 'engine' | 'soffice'
        self.argv = tuple(str(part) for part in argv)
        self.source = source

    def describe(self) -> str:
        return f"{self.kind} [{self.source}]: {' '.join(self.argv)}"

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        return f"OfficeCli({self.describe()!r})"


# ── the soffice backend: environment, throwaway profile, socket shim ──────────


def get_soffice_env() -> dict:
    """Environment for a LibreOffice child process (VCL plugin + optional shim)."""
    env = os.environ.copy()
    env["SAL_USE_VCLPLUGIN"] = "svp"
    if _shim_needed():
        env["LD_PRELOAD"] = str(_build_shim())
    return env


def run_soffice(args: Iterable[str], **kwargs) -> subprocess.CompletedProcess:
    """Run LibreOffice with a private profile, adding one if the caller omitted it."""
    argv = list(args)
    with contextlib.ExitStack() as stack:
        already_profiled = any(
            str(part).startswith("-env:UserInstallation") for part in argv
        )
        if not already_profiled:
            profile = stack.enter_context(
                tempfile.TemporaryDirectory(
                    prefix="lo_profile_", ignore_cleanup_errors=True
                )
            )
            argv = [f"-env:UserInstallation={Path(profile).as_uri()}"] + argv
        return subprocess.run(["soffice"] + argv, env=get_soffice_env(), **kwargs)


_SHIM_PATH = Path(tempfile.gettempdir()) / "lo_socket_shim.so"


def _shim_needed() -> bool:
    """True when this process is not allowed to create an ``AF_UNIX`` socket."""
    try:
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    except OSError:
        return True
    probe.close()
    return False


def _build_shim() -> Path:
    """Compile the AF_UNIX fallback shim once per machine."""
    if _SHIM_PATH.exists():
        return _SHIM_PATH
    source = Path(tempfile.gettempdir()) / "lo_socket_shim.c"
    source.write_text(_SHIM_C_SOURCE, encoding="utf-8")
    try:
        subprocess.run(
            ["gcc", "-shared", "-fPIC", "-o", str(_SHIM_PATH), str(source), "-ldl"],
            check=True,
            capture_output=True,
        )
    finally:
        source.unlink(missing_ok=True)
    return _SHIM_PATH


_SHIM_C_SOURCE = r"""
/* Route a blocked AF_UNIX socket() through socketpair() so LibreOffice can
 * bootstrap its single-instance pipe inside a socket-restricted sandbox. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

#define MAX_FD 1024

static int (*real_socket)(int, int, int);
static int (*real_socketpair)(int, int, int, int[2]);
static int (*real_listen)(int, int);
static int (*real_accept)(int, struct sockaddr *, socklen_t *);
static int (*real_close)(int);
static int (*real_read)(int, void *, size_t);

static int shimmed[MAX_FD];
static int peer[MAX_FD];
static int wake_read[MAX_FD];
static int wake_write[MAX_FD];
static int listening = -1;

__attribute__((constructor))
static void load_real(void) {
    real_socket = dlsym(RTLD_NEXT, "socket");
    real_socketpair = dlsym(RTLD_NEXT, "socketpair");
    real_listen = dlsym(RTLD_NEXT, "listen");
    real_accept = dlsym(RTLD_NEXT, "accept");
    real_close = dlsym(RTLD_NEXT, "close");
    real_read = dlsym(RTLD_NEXT, "read");
    for (int i = 0; i < MAX_FD; i++) {
        peer[i] = -1;
        wake_read[i] = -1;
        wake_write[i] = -1;
    }
}

int socket(int domain, int type, int protocol) {
    if (domain != AF_UNIX) {
        return real_socket(domain, type, protocol);
    }
    int fd = real_socket(domain, type, protocol);
    if (fd >= 0) {
        return fd;
    }
    int pair[2];
    if (real_socketpair(domain, type, protocol, pair) != 0) {
        errno = EPERM;
        return -1;
    }
    if (pair[0] >= 0 && pair[0] < MAX_FD) {
        shimmed[pair[0]] = 1;
        peer[pair[0]] = pair[1];
        int pipe_fds[2];
        if (pipe(pipe_fds) == 0) {
            wake_read[pair[0]] = pipe_fds[0];
            wake_write[pair[0]] = pipe_fds[1];
        }
    }
    return pair[0];
}

int listen(int fd, int backlog) {
    if (fd >= 0 && fd < MAX_FD && shimmed[fd]) {
        listening = fd;
        return 0;
    }
    return real_listen(fd, backlog);
}

int accept(int fd, struct sockaddr *addr, socklen_t *len) {
    if (fd >= 0 && fd < MAX_FD && shimmed[fd]) {
        if (wake_read[fd] >= 0) {
            char byte;
            real_read(wake_read[fd], &byte, 1);
        }
        errno = ECONNABORTED;
        return -1;
    }
    return real_accept(fd, addr, len);
}

int close(int fd) {
    if (fd < 0 || fd >= MAX_FD || !shimmed[fd]) {
        return real_close(fd);
    }
    int was_listening = (fd == listening);
    shimmed[fd] = 0;
    if (wake_write[fd] >= 0) {
        char byte = 0;
        write(wake_write[fd], &byte, 1);
        real_close(wake_write[fd]);
        wake_write[fd] = -1;
    }
    if (wake_read[fd] >= 0) {
        real_close(wake_read[fd]);
        wake_read[fd] = -1;
    }
    if (peer[fd] >= 0) {
        real_close(peer[fd]);
        peer[fd] = -1;
    }
    if (was_listening) {
        _exit(0);
    }
    return real_close(fd);
}
"""


# ── backend resolution ────────────────────────────────────────────────────────


def _split_command(value: str):
    """Split ``FATIAO_OFFICE_CLI`` into an argv.

    The host writes a bare absolute path, or the same path quoted when the
    install root has spaces. Only a value that actually carries quoting goes
    through shlex — shlex would otherwise eat the backslashes of a Windows path.
    """
    text = value.strip()
    if not text:
        return []
    if '"' in text or "'" in text:
        try:
            return shlex.split(text, posix=(sys.platform != "win32"))
        except ValueError:
            return [text]
    return [text]


def _resources_dir() -> Path:
    """``<resources>`` as seen from ``<resources>/skills/<slug>/scripts/office/soffice.py``."""
    try:
        return Path(__file__).resolve().parents[4]
    except IndexError:  # pragma: no cover - defensive
        return Path(__file__).resolve().parent


def bundled_launcher_path() -> Path:
    """``<resources>/office/bin/dsoffice[.cmd]`` — the launcher this repo ships."""
    return _resources_dir() / "office" / "bin" / _LAUNCHER_NAME


def _classify(argv, source: str) -> OfficeCli:
    """Decide the dialect from the executable's basename."""
    base = Path(argv[0]).name.lower() if argv else ""
    kind = "soffice" if base in _LAUNCHER_BASENAMES else "engine"
    return OfficeCli(kind, argv, source)


def resolve_office_cli():
    """The backend to use, or ``None`` when none is installed (never raises)."""
    override = os.environ.get("FATIAO_OFFICE_CLI", "").strip()
    if override:
        argv = _split_command(override)
        if argv:
            return _classify(argv, "FATIAO_OFFICE_CLI")

    launcher = bundled_launcher_path()
    try:
        if launcher.is_file():
            return OfficeCli("engine", [str(launcher)], f"bundled launcher {launcher}")
    except OSError:  # pragma: no cover - defensive
        pass

    found = shutil.which("dsoffice")
    if found:
        return OfficeCli("engine", [found], f"dsoffice on PATH ({found})")

    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            return OfficeCli("soffice", [found], f"{name} on PATH ({found})")
    return None


def office_cli_missing_message() -> str:
    """The one message every caller shows when there is no backend at all."""
    return (
        "no office engine and no LibreOffice found: FATIAO_OFFICE_CLI is unset, "
        f"{bundled_launcher_path()} does not exist, and neither 'dsoffice' nor 'soffice' is on PATH. "
        "Install the app's office engine payload (resources/office/<platform>) or install LibreOffice."
    )


def require_office_cli() -> OfficeCli:
    """Like :func:`resolve_office_cli`, but raise ``OfficeCliUnavailable`` instead of None."""
    backend = resolve_office_cli()
    if backend is None:
        raise OfficeCliUnavailable(office_cli_missing_message())
    return backend


def _check_argv_dialect(backend: OfficeCli, args) -> None:
    """Reject an argv written for the other backend, naming the shape."""
    first = str(args[0]) if args else ""
    if backend.kind == "engine":
        if first not in ENGINE_COMMANDS:
            raise ValueError(
                f"the engine backend ({backend.describe()}) was given soffice-shaped argv {list(args[:3])!r}; "
                f"the engine CLI is subcommand-first ({'|'.join(ENGINE_COMMANDS)}) and knows nothing "
                "about --convert-to/--outdir."
            )
    elif first in ENGINE_COMMANDS or not first.startswith("-"):
        raise ValueError(
            f"the soffice backend ({backend.describe()}) was given engine-shaped argv {list(args[:3])!r}; "
            "LibreOffice is flag-first (e.g. --headless --convert-to pdf --outdir D) and has no "
            "capabilities/convert/recalculate subcommands."
        )


def _is_batch_launcher(path: str) -> bool:
    return sys.platform == "win32" and str(path).lower().endswith((".cmd", ".bat"))


def _run_windows_batch(argv, timeout, kwargs):
    """Run a ``.cmd``/``.bat`` launcher through cmd.exe (CreateProcess cannot)."""
    comspec = os.environ.get("ComSpec") or "cmd.exe"
    inner = subprocess.list2cmdline([str(part) for part in argv])
    return subprocess.run(f'{comspec} /d /s /c "{inner}"', timeout=timeout, **kwargs)


def run_office(args, timeout=None, backend=None, **kwargs):
    """Run one office operation on the resolved (or supplied) backend.

    ``args`` must match the backend's dialect; a mismatch raises ``ValueError``
    here. ``**kwargs`` are forwarded to ``subprocess.run``.
    """
    resolved = backend or require_office_cli()
    argv = [str(part) for part in args]
    _check_argv_dialect(resolved, argv)
    if resolved.kind == "soffice":
        return run_soffice(argv, timeout=timeout, **kwargs)
    command = list(resolved.argv) + argv
    if _is_batch_launcher(command[0]):
        return _run_windows_batch(command, timeout, kwargs)
    return subprocess.run(command, timeout=timeout, **kwargs)


# ── engine argv builders ──────────────────────────────────────────────────────


def engine_convert_args(input_path, output_path, sheet=None):
    """``dsoffice convert --input … --output … [--sheet …]`` (``--sheet`` is CSV-only)."""
    args = ["convert", "--input", str(input_path), "--output", str(output_path)]
    if sheet is not None:
        args += ["--sheet", str(sheet)]
    return args


def engine_recalculate_args(input_path, output_path, timeout_ms=None):
    """``dsoffice recalculate --input … --output …`` (``--output`` must not exist yet)."""
    args = ["recalculate", "--input", str(input_path), "--output", str(output_path)]
    if timeout_ms is not None:
        args += ["--timeout-ms", str(int(timeout_ms))]
    return args


def engine_capabilities_args():
    """``dsoffice capabilities --json`` — the readiness/liveness probe."""
    return ["capabilities", "--json"]


if __name__ == "__main__":
    raise SystemExit(run_soffice(sys.argv[1:]).returncode)
