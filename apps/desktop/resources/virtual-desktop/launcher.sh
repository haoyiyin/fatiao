#!/usr/bin/env bash
# launcher.sh — Issue #273: container entrypoint for the Linux virtual desktop.
#
# Starts, in order: TigerVNC `Xvnc` on :1, the four minimal Xfce processes
# (xfsettingsd, xfwm4, xfdesktop, xfce4-panel), a `chromium` + `xfce4-terminal` pair so
# the desktop is never empty, and finally `websockify` serving noVNC on 6080.
#
# Everything runs in the foreground group: when Docker stops the container, tini reaps
# the whole tree, so no orphan Xvnc survives a restart.
#
# The container is published loopback-only by the host manager. Do NOT bind anything
# else here — websockify must stay on 0.0.0.0 INSIDE the container (that is the
# container's own network namespace), because docker maps 127.0.0.1::6080 -> here.
set -euo pipefail

DISPLAY_NUM="${VNC_DISPLAY:-:1}"
GEOMETRY="${VNC_GEOMETRY:-1280x800}"
DEPTH="${VNC_DEPTH:-24}"
PORT="${NOVNC_PORT:-6080}"

log() { printf '[virtual-desktop] %s\n' "$*" >&2; }

# ── TigerVNC server ────────────────────────────────────────────────────────────────
mkdir -p /root/.vnc
# #273: `-SecurityTypes None`, never `VncAuth`. The RFB socket only exists inside this
# container's network namespace and the only way in is the loopback-published noVNC port,
# so a password bought nothing and cost the user a prompt that noVNC's own `autoconnect`
# cannot answer (the embedded viewer deadlocked on "Password required").
log "starting Xvnc on ${DISPLAY_NUM} (${GEOMETRY}x${DEPTH})"
Xvnc "${DISPLAY_NUM}" \
  -geometry "${GEOMETRY}" \
  -depth "${DEPTH}" \
  -rfbport 5900 \
  -AlwaysShared \
  -localhost yes \
  -SecurityTypes None \
  -nolisten tcp \
  &
XVNC_PID=$!

for _ in $(seq 1 100); do
  if xdpyinfo -display "${DISPLAY_NUM}" >/dev/null 2>&1; then break; fi
  sleep 0.1
done
if ! xdpyinfo -display "${DISPLAY_NUM}" >/dev/null 2>&1; then
  log "Xvnc did not come up"
  exit 1
fi

export DISPLAY="${DISPLAY_NUM}"

# ── Minimal Xfce (exactly the four processes the desktop needs) ────────────────────
log "starting xfsettingsd"
xfsettingsd --sm-client-disable &
log "starting xfwm4"
xfwm4 --compositor=off --sm-client-disable &
log "starting xfdesktop"
xfdesktop --sm-client-disable &
log "starting xfce4-panel"
xfce4-panel --disable-wm-check --sm-client-disable &
# Give the WM a moment to map before clients start, otherwise the window layout is
# applied by whatever happens to be first.
sleep 1

# ── Something to look at: a terminal + the browser the agent will drive ────────────
if command -v chromium >/dev/null 2>&1; then
  CHROME_BIN=chromium
elif command -v chromium-browser >/dev/null 2>&1; then
  CHROME_BIN=chromium-browser
elif command -v google-chrome >/dev/null 2>&1; then
  CHROME_BIN=google-chrome
else
  CHROME_BIN=""
fi

if [ -n "${CHROME_BIN}" ]; then
  log "starting ${CHROME_BIN}"
  "${CHROME_BIN}" --no-sandbox --disable-dev-shm-usage --no-first-run \
    --disable-gpu --start-maximized about:blank &
fi
if command -v xfce4-terminal >/dev/null 2>&1; then
  log "starting xfce4-terminal"
  xfce4-terminal --maximize --command=/bin/bash &
fi

# ── noVNC viewer (static files + websockify proxy to the RFB port) ─────────────────
WEB_ROOT=/usr/share/novnc
if [ ! -d "${WEB_ROOT}" ]; then
  log "noVNC static files are missing (${WEB_ROOT})"
  exit 1
fi
# Start vncconfig in background right after Xvnc is ready (X11 CLIPBOARD/PRIMARY syncs
# bidirectionally with TigerVNC RFB ServerCutText/ClientCutText).
if command -v vncconfig >/dev/null 2>&1; then
  log "starting vncconfig"
  vncconfig -nowin >/tmp/vncconfig.log 2>&1 &
fi
log "serving noVNC on :${PORT} (rfb://127.0.0.1:5900)"
websockify --web "${WEB_ROOT}" "${PORT}" 127.0.0.1:5900 &
WEBSOCKIFY_PID=$!

# Tear down the whole group when either the viewer or X dies, so `docker stop` is clean.
wait -n "${XVNC_PID}" "${WEBSOCKIFY_PID}" || true
log "shutting down"
kill "${WEBSOCKIFY_PID}" "${XVNC_PID}" 2>/dev/null || true
wait || true
