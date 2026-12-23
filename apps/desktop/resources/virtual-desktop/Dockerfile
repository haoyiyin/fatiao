# syntax=docker/dockerfile:1
#
# Fatiao containerized Linux virtual desktop — Issue #273.
#
# A throwaway desktop for the right-sidebar Desktop View: Xvnc (TigerVNC) + a minimal
# Xfce session + chromium + xfce4-terminal, with noVNC/websockify serving the viewer on
# 6080. The host binds it loopback-only (`--publish 127.0.0.1::6080`), so this container
# never listens on a routable interface of the machine and needs no authentication —
# see `apps/desktop/src/main/desktopView/containerDesktop.ts`.
#
# Build:  docker build -t fatiao/virtual-desktop:5 apps/desktop/resources/virtual-desktop
# Run  :  docker run -d --rm --name fatiao-vd --publish 127.0.0.1::6080 fatiao/virtual-desktop:5
#
# v3 changes (issue #254 lane 2):
#   - Apps stay CLOSED on startup (no auto-launch chromium/xfce4-terminal).
#   - Desktop has 3 clean icons: Files, Browser, Terminal (via thunar/chromium/xfce4-terminal).
#   - .desktop launchers are marked trusted via gio so double-click launches directly.
#   - Icon theme Adwaita for crisp English icons (no CJK fonts, image stays lean).
#
# Deliberately NOT `:latest`: a pinned release keeps the image reproducible. Debian rather
# than Ubuntu on purpose — Ubuntu 24.04 only ships `chromium-browser` as a snap shim,
# which cannot run in a container; Debian bookworm ships a real `chromium` deb.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:1 \
    VNC_DISPLAY=:1 \
    VNC_GEOMETRY=1280x800 \
    VNC_DEPTH=24 \
    NOVNC_PORT=6080 \
    LANG=C.UTF-8

# Minimal Xfce (the four processes launcher.sh starts) + TigerVNC + Chromium + noVNC.
# `xfce4` metapackage is intentionally avoided: it drags in a full desktop we never show.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tigervnc-standalone-server \
      tigervnc-common \
      novnc \
      websockify \
      xfce4-session \
      xfce4-settings \
      xfwm4 \
      xfdesktop4 \
      xfce4-panel \
      xfce4-terminal \
      thunar \
      adwaita-icon-theme \
      xdotool \
      scrot \
      libglib2.0-bin \
      chromium \
      dbus-x11 \
      xauth \
      x11-utils \
      fonts-dejavu-core \
      ca-certificates \
      tini \
 && rm -rf /var/lib/apt/lists/*

# The image ships its launcher next to the noVNC static files so a `docker cp` or a
# plain `docker run <image>` needs no bind mount.
COPY fatiao.html /usr/share/novnc/fatiao.html
COPY launcher.sh /usr/local/bin/fatiao-virtual-desktop
COPY fill_credential.py /usr/local/bin/fatiao-fill-credential.py
RUN chmod 0755 /usr/local/bin/fatiao-virtual-desktop /usr/local/bin/fatiao-fill-credential.py \
 && mkdir -p /root/.vnc /root/Desktop

# noVNC is served from the distro package; keep the viewer path stable for the host
# (`/vnc.html?autoconnect=1&resize=scale&reconnect=1`).
RUN if [ ! -e /usr/share/novnc/vnc.html ] && [ -e /usr/share/novnc/vnc_lite.html ]; then \
      ln -s /usr/share/novnc/vnc_lite.html /usr/share/novnc/vnc.html; \
    fi

EXPOSE 6080

HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD bash -c 'exec 3<>/dev/tcp/127.0.0.1/6080'

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/fatiao-virtual-desktop"]
