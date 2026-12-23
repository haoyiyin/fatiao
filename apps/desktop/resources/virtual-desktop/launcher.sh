#!/usr/bin/env bash
# launcher.sh — Issue #273 v3: container entrypoint for the Linux virtual desktop.
#
# Starts, in order: TigerVNC `Xvnc` on :1, D-Bus session + clean desktop config with
# 3 trusted English icons (Files, Browser, Terminal), the four minimal Xfce processes
# (xfsettingsd, xfwm4, xfdesktop, xfce4-panel), vncconfig clipboard sync, and websockify
# serving noVNC on 6080. All apps stay CLOSED by default on entry.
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

# ── Session D-Bus + clean desktop icons (MUST run before xfdesktop) ────────────────
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && command -v dbus-launch >/dev/null 2>&1; then
  eval "$(dbus-launch --sh-syntax)" || true
fi

# Configure Xfce desktop: disable default Home/Filesystem/Trash/Removable icons so only
# our 3 clean launchers (Files, Browser, Terminal) appear on the desktop.
mkdir -p /root/.config/xfce4/xfconf/xfce-perchannel-xml
XFCDESKTOP_XML="/root/.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml"
if [ ! -f "$XFCDESKTOP_XML" ]; then
  cat > "$XFCDESKTOP_XML" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-desktop" version="1.0">
  <property name="last" type="empty"/>
  <property name="desktop-icons" type="empty">
    <property name="file-icons" type="empty">
      <property name="show-home" type="bool" value="false"/>
      <property name="show-filesystem" type="bool" value="false"/>
      <property name="show-trash" type="bool" value="false"/>
      <property name="show-removable" type="bool" value="false"/>
    </property>
  </property>
</channel>
EOF
fi

XSETTINGS_XML="/root/.config/xfce4/xfconf/xfce-perchannel-xml/xsettings.xml"
if [ ! -f "$XSETTINGS_XML" ]; then
  cat > "$XSETTINGS_XML" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xsettings" version="1.0">
  <property name="Net" type="empty">
    <property name="IconThemeName" type="string" value="Adwaita"/>
  </property>
</channel>
EOF
fi

mkdir -p /root/Desktop

if [ ! -f /root/Desktop/files.desktop ]; then
  cat > /root/Desktop/files.desktop << 'EOF'
[Desktop Entry]
Name=Files
Exec=thunar /root
Icon=system-file-manager
Type=Application
Terminal=false
EOF
fi

# Always refresh browser.desktop so upgraded volumes get the loopback CDP endpoint
# (127.0.0.1:9222 inside the container; never published on the host).
if [ ! -f /root/Desktop/browser.desktop ] || ! grep -q -- '--remote-debugging-port=9222' /root/Desktop/browser.desktop 2>/dev/null; then
  cat > /root/Desktop/browser.desktop << 'EOF'
[Desktop Entry]
Name=Browser
Exec=chromium --no-sandbox --disable-dev-shm-usage --no-first-run --disable-gpu --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
Icon=chromium
Type=Application
Terminal=false
EOF
fi

if [ ! -f /root/Desktop/terminal.desktop ]; then
  cat > /root/Desktop/terminal.desktop << 'EOF'
[Desktop Entry]
Name=Terminal
Exec=xfce4-terminal
Icon=utilities-terminal
Type=Application
Terminal=false
EOF
fi

chmod 0755 /root/Desktop/*.desktop 2>/dev/null || true
for f in /root/Desktop/*.desktop; do
  [ -f "$f" ] || continue
  gio set -t string "$f" metadata::trusted true 2>/dev/null || true
done

# ── Minimal Xfce (exactly the four processes the desktop needs; apps stay closed) ──
log "starting xfsettingsd"
xfsettingsd --sm-client-disable &
log "starting xfwm4"
xfwm4 --compositor=off --sm-client-disable &
log "starting xfdesktop"
xfdesktop --sm-client-disable &
log "starting xfce4-panel"
xfce4-panel --disable-wm-check --sm-client-disable &

sleep 1

# Unconditionally hide default icons on upgraded volumes (best-effort || true)
if command -v xfconf-query >/dev/null 2>&1; then
  for k in show-home show-filesystem show-trash show-removable; do
    xfconf-query -c xfce4-desktop -p "/desktop-icons/file-icons/${k}" -n -t bool -s false 2>/dev/null || true
  done
  xfconf-query -c xsettings -p /Net/IconThemeName -n -t string -s Adwaita 2>/dev/null || true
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
