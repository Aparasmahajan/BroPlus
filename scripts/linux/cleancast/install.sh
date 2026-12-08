#!/usr/bin/env bash
# Install / remove the Bro clean-desktop ScreenCast portal (X11). NO SUDO:
# everything lands in your user dirs. See docs/LINUX.md.
#   install.sh            install
#   install.sh uninstall  put everything back
#   install.sh status     show what's registered
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
NAME=org.freedesktop.impl.portal.desktop.bro
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/xdg-desktop-portal"
PORTAL_FILE="$DATA/xdg-desktop-portal/portals/bro.portal"   # user portal dir, scanned since xdg-desktop-portal 1.17
SERVICE="$DATA/dbus-1/services/$NAME.service"
DESK="$(tr '[:upper:]' '[:lower:]' <<<"${XDG_CURRENT_DESKTOP:-xfce}" | cut -d: -f1)"
CONF="$CONF_DIR/$DESK-portals.conf"   # a user portals.conf beats /usr/share

restart_portal() {
  systemctl --user restart xdg-desktop-portal.service 2>/dev/null \
    || { pkill -u "$USER" -x xdg-desktop-portal 2>/dev/null; sleep 1; (setsid /usr/libexec/xdg-desktop-portal >/dev/null 2>&1 &); }
  sleep 1
}

case "${1:-install}" in
status)
  echo "portal file : $([ -f "$PORTAL_FILE" ] && echo "$PORTAL_FILE" || echo 'not installed')"
  echo "dbus service: $([ -f "$SERVICE" ] && echo "$SERVICE" || echo 'not installed')"
  echo "routing     : $(grep -h ScreenCast "$CONF" 2>/dev/null || echo 'default (not routed to bro)')"
  pgrep -u "$USER" -f "$HERE/portal.py" >/dev/null && echo "backend     : running" || echo "backend     : idle (D-Bus starts it on demand)"
  exit 0 ;;
uninstall)
  pkill -u "$USER" -f "$HERE/portal.py" 2>/dev/null || true
  rm -f "$SERVICE" "$PORTAL_FILE"
  if [[ -f "$CONF.bro-backup" ]]; then mv -f "$CONF.bro-backup" "$CONF"; else rm -f "$CONF"; fi
  restart_portal
  echo "removed — browsers use their normal X11 screen capture again."
  exit 0 ;;
install) : ;;
*) echo "usage: $0 [install|uninstall|status]" >&2; exit 1 ;;
esac

# --- deps: all already present on this box; probe, don't apt ---
python3 - <<'PY' || { echo "Python GStreamer (gi) missing — sudo apt install python3-gi gir1.2-gstreamer-1.0" >&2; exit 1; }
import gi; gi.require_version('Gst','1.0')
from gi.repository import Gst; Gst.init(None)
import sys, os, glob
if not Gst.ElementFactory.find('pipewiresink'):
    ok=False
    for b in ('/usr/lib/x86_64-linux-gnu/gstreamer-1.0','/usr/lib/gstreamer-1.0','/usr/lib64/gstreamer-1.0'):
        for so in glob.glob(os.path.join(b,'libgstpipewire.so')):
            p=Gst.Plugin.load_file(so); Gst.Registry.get().add_plugin(p)
            if Gst.ElementFactory.find('pipewiresink'): ok=True
    sys.exit(0 if ok else 1)
PY
command -v pw-dump >/dev/null || { echo "pw-dump missing — sudo apt install pipewire-bin" >&2; exit 1; }
[[ "$(xfconf-query -c xfwm4 -p /general/use_compositing 2>/dev/null || echo true)" == true ]] \
  || echo "warning: xfwm4 compositing is OFF — the clean desktop needs it (Window Manager Tweaks → Compositor → Enable)" >&2
# This portal only helps on Wayland. On X11 Chromium ignores the ScreenCast portal and
# uses its own X11 grabber, so installing this changes nothing for browser sharing there.
if [[ "${XDG_SESSION_TYPE:-x11}" != wayland ]]; then
  echo "note: this is an X11 session — browsers ignore the ScreenCast portal here." >&2
  echo "      Use the clean-share window instead: press Ctrl+Shift+M in Bro and share the" >&2
  echo "      'Bro Clean Screen' window. Continuing only matters if you switch to Wayland." >&2
fi

# 1. Tell xdg-desktop-portal that our D-Bus name implements ScreenCast.
mkdir -p "$(dirname "$PORTAL_FILE")"
printf '[portal]\nDBusName=%s\nInterfaces=org.freedesktop.impl.portal.ScreenCast;\nUseIn=%s;\n' "$NAME" "$DESK" >"$PORTAL_FILE"

# 2. Let D-Bus start the backend on demand (no root).
mkdir -p "$(dirname "$SERVICE")"
printf '[D-BUS Service]\nName=%s\nExec=/usr/bin/python3 %s/portal.py\n' "$NAME" "$HERE" >"$SERVICE"

# 3. Route ScreenCast to us; keep every other portal as it was.
mkdir -p "$CONF_DIR"
[[ -f "$CONF" && ! -f "$CONF.bro-backup" ]] && cp "$CONF" "$CONF.bro-backup"
base=""
for f in "/usr/share/xdg-desktop-portal/$DESK-portals.conf" /usr/share/xdg-desktop-portal/portals.conf; do
  [[ -f "$f" ]] && { base="$f"; break; }
done
{ echo "[preferred]"
  if [[ -n "$base" ]]; then grep -v -e '^\[preferred\]' -e 'impl.portal.ScreenCast' "$base"; else echo "default=gtk;"; fi
  echo "org.freedesktop.impl.portal.ScreenCast=bro;"; } >"$CONF"

restart_portal
cat <<EOF
installed (no sudo). On a Wayland session, ScreenCast now serves the clean desktop.

  Chromium/Brave: start with  --enable-features=WebRTCPipeWireCapturer
  Firefox: about:config -> media.webrtc.capture.allow-pipewire = true

On X11 this is inert (browsers ignore the portal) — use Ctrl+Shift+M in Bro and share
the "Bro Clean Screen" window instead. Remove anytime with: $0 uninstall
EOF
