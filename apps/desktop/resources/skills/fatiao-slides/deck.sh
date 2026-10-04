#!/usr/bin/env sh
# ── DEV/CI ORACLE ONLY ─────────────────────────────────────────────────────────
# The fatiao-slides product path does NOT call this launcher. The agent uses the
# host tools deck.status / deck.scaffold / deck.check / deck.render / deck.finalize,
# which run in the app process with no shell, no Python and no system browser.
# This script and the scripts tree are kept so the Python implementation can be run
# as the reference and gate oracle in dev/CI.
# ───────────────────────────────────────────────────────────────────────────────
# fatiao-slides launcher. The target machine has NO python / python3 / bash on PATH
# (measured), so the interpreter is resolved the same way scripts/runner.py does:
# the app's own runtimes first, PATH only as a last resort. Every subcommand is one
# call:  ./deck.sh scaffold --audience tech-share --out slides.html
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# The child writes UTF-8 out of deck.py; pin the codec so neither the caller's code page
# nor the child's locale decides how its output is decoded (issue #7 S1 on cp936/GBK).
PYTHONIOENCODING=utf-8
export PYTHONIOENCODING

if [ -n "${APPDATA:-}" ]; then
  for p in \
    "$APPDATA/Fatiao/knowledge/runtime/venv/Scripts/python.exe" \
    "$APPDATA/Fatiao/pyruntime/venv/Scripts/python.exe" \
    "$APPDATA/Fatiao/knowledge/runtime/pbs/extracted/python/python.exe" \
    "$APPDATA/Fatiao/pyruntime/pbs/extracted/python/python.exe"
  do
    if [ -f "$p" ]; then exec "$p" "$HERE/scripts/deck.py" "$@"; fi
  done
fi

if [ -n "${HOME:-}" ]; then
  for p in \
    "$HOME/Library/Application Support/Fatiao/knowledge/runtime/venv/bin/python3" \
    "$HOME/Library/Application Support/Fatiao/pyruntime/venv/bin/python3" \
    "$HOME/.local/share/Fatiao/knowledge/runtime/venv/bin/python3"
  do
    if [ -f "$p" ]; then exec "$p" "$HERE/scripts/deck.py" "$@"; fi
  done
fi

for name in python3 python; do
  if command -v "$name" >/dev/null 2>&1; then exec "$name" "$HERE/scripts/deck.py" "$@"; fi
done

# One line per path the loops above actually probe, in the same form, so the one
# diagnostic a stuck user gets points at the real locations (issue #7 D-NEW9).
echo "fatiao-slides: no python interpreter found. Looked at:" >&2
echo "  \$APPDATA/Fatiao/knowledge/runtime/venv/Scripts/python.exe" >&2
echo "  \$APPDATA/Fatiao/pyruntime/venv/Scripts/python.exe" >&2
echo "  \$APPDATA/Fatiao/knowledge/runtime/pbs/extracted/python/python.exe" >&2
echo "  \$APPDATA/Fatiao/pyruntime/pbs/extracted/python/python.exe" >&2
echo "  \$HOME/Library/Application Support/Fatiao/knowledge/runtime/venv/bin/python3" >&2
echo "  \$HOME/Library/Application Support/Fatiao/pyruntime/venv/bin/python3" >&2
echo "  \$HOME/.local/share/Fatiao/knowledge/runtime/venv/bin/python3" >&2
echo "  PATH: python3, python" >&2
exit 127
