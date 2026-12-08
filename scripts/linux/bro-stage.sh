#!/usr/bin/env bash
# Bro share stage — keep the overlay out of full-screen shares on Linux / X11.
#
# Why this exists: setContentProtection is Windows/macOS only. Under X11 any
# client can read the whole framebuffer, so no window can opt out of a capture.
# Instead we flip it around: the apps you SHARE (browser / Zoom / IDE) run on a
# nested X server (Xephyr) shown as an ordinary window that fills your monitor,
# and Bro stays on the real display, floating above it. A screen share started
# from inside the stage captures the stage's display, which Bro is not part of.
#
#   bro-stage.sh start            open the stage (fills the primary monitor)
#   bro-stage.sh run <cmd> [args] launch an app inside the stage
#   bro-stage.sh term             open a terminal inside the stage
#   bro-stage.sh status | stop
#
# Env: BRO_STAGE_DISPLAY (default :7), BRO_STAGE_SIZE (WxH, default = primary
# monitor), BRO_STAGE_GLAMOR=1 (GPU accel in Xephyr; off by default — it breaks
# on some drivers), XEPHYR (path to the Xephyr binary).
#
# Needs: Xephyr (apt install xserver-xephyr), xdotool, wmctrl, xprop, xclip.
set -euo pipefail

STAGE="${BRO_STAGE_DISPLAY:-:7}"
HOST="${DISPLAY:?DISPLAY is not set — run this from your X session}"
XEPHYR="${XEPHYR:-Xephyr}"
RUN="${XDG_RUNTIME_DIR:-/tmp}/bro-stage${STAGE#:}"
TITLE="Bro stage"

die() { echo "bro-stage: $*" >&2; exit 1; }
alive() { [[ -f "$RUN/$1.pid" ]] && kill -0 "$(cat "$RUN/$1.pid")" 2>/dev/null; }
need() { command -v "$1" >/dev/null || die "'$1' not found — $2"; }

in_stage() { DISPLAY="$STAGE" setsid "$@" </dev/null >>"$RUN/apps.log" 2>&1 & }

# Xephyr has no clipboard integration: copying an Bro answer and pasting it into
# an app on the stage needs a bridge. Text only, polled — the X selection
# protocol has no cheap "changed" event across two servers.
clip_bridge() {
  local h="$RUN/clip.host" s="$RUN/clip.stage" last="$RUN/clip.last"
  : >"$last"
  while alive xephyr; do
    if timeout 1 xclip -o -selection clipboard -display "$HOST" >"$h" 2>/dev/null && [[ -s "$h" ]] && ! cmp -s "$h" "$last"; then
      cp "$h" "$last"; xclip -i -selection clipboard -display "$STAGE" <"$last" 2>/dev/null || true
    elif timeout 1 xclip -o -selection clipboard -display "$STAGE" >"$s" 2>/dev/null && [[ -s "$s" ]] && ! cmp -s "$s" "$last"; then
      cp "$s" "$last"; xclip -i -selection clipboard -display "$HOST" <"$last" 2>/dev/null || true
    fi
    sleep 0.4
  done
}

start() {
  alive xephyr && { echo "stage already running on $STAGE"; exit 0; }
  command -v "$XEPHYR" >/dev/null || die "Xephyr not found — sudo apt install xserver-xephyr"
  need xdotool "sudo apt install xdotool"; need wmctrl "sudo apt install wmctrl"
  need xprop "sudo apt install x11-utils"; need xclip "sudo apt install xclip"
  [[ -e "/tmp/.X11-unix/X${STAGE#:}" ]] && die "display $STAGE is taken — set BRO_STAGE_DISPLAY"
  mkdir -p "$RUN"; : >"$RUN/apps.log"

  # Primary monitor size and origin, e.g. "1920x1080+0+0".
  local geo size ox oy
  geo="$(xrandr --query | awk '/ connected primary/ {for(i=1;i<=NF;i++) if ($i ~ /^[0-9]+x[0-9]+\+/) {print $i; exit}}')"
  [[ -n "$geo" ]] || geo="$(xrandr --query | awk '/ connected/ {for(i=1;i<=NF;i++) if ($i ~ /^[0-9]+x[0-9]+\+/) {print $i; exit}}')"
  [[ -n "$geo" ]] || geo="1920x1080+0+0"
  size="${BRO_STAGE_SIZE:-${geo%%+*}}"
  ox="$(cut -d+ -f2 <<<"$geo")"; oy="$(cut -d+ -f3 <<<"$geo")"

  # -no-host-grab: Xephyr's default Ctrl+Shift grab toggle would swallow Bro's
  #   Ctrl+Shift hotkeys (they're passive grabs on the host root, which still
  #   win as long as Xephyr holds no active grab).
  # -resizeable: the nested screen follows the window if you un-fullscreen it.
  local extra=(); [[ "${BRO_STAGE_GLAMOR:-0}" == 1 ]] && extra+=(-glamor)
  "$XEPHYR" "$STAGE" -screen "$size" -resizeable -no-host-grab -title "$TITLE" -br -nolisten tcp "${extra[@]}" \
    >"$RUN/xephyr.log" 2>&1 &
  echo $! >"$RUN/xephyr.pid"

  for _ in $(seq 50); do [[ -e "/tmp/.X11-unix/X${STAGE#:}" ]] && break; sleep 0.1; done
  alive xephyr || die "Xephyr failed to start — see $RUN/xephyr.log"

  local wid
  wid="$(timeout 5 xdotool search --sync --onlyvisible --name "^${TITLE}" 2>/dev/null | head -1 || true)"
  [[ -n "$wid" ]] || { stop >/dev/null; die "stage window never appeared"; }
  # Fullscreen on the primary monitor, so the nested screen is exactly the size
  # of a real one. (Xephyr's -fullscreen picks its own monitor, hence the WM
  # route.) Bro's 'screen-saver' level still stays on top of a focused
  # fullscreen window under xfwm4 — checked 2026-11-14. Don't use the
  # _MOTIF_WM_HINTS no-border trick instead: xfwm4 ignores it once mapped.
  xdotool windowmove "$wid" "$ox" "$oy"
  wmctrl -i -r "$wid" -b add,fullscreen
  echo "$wid" >"$RUN/wid"

  # A window manager inside, so stage apps can be moved/resized/focused.
  if command -v xfwm4 >/dev/null; then
    DISPLAY="$STAGE" xfwm4 --compositor=off --sm-client-disable >"$RUN/wm.log" 2>&1 &
    echo $! >"$RUN/wm.pid"
  elif command -v openbox >/dev/null; then
    DISPLAY="$STAGE" openbox >"$RUN/wm.log" 2>&1 &
    echo $! >"$RUN/wm.pid"
  else
    echo "bro-stage: no xfwm4/openbox — stage apps will have no window decorations" >&2
  fi
  command -v xsetroot >/dev/null && DISPLAY="$STAGE" xsetroot -solid '#20232a' || true

  clip_bridge >/dev/null 2>&1 &
  echo $! >"$RUN/clip.pid"

  echo "stage up on $STAGE ($size). Launch what you'll share inside it:"
  echo "  $0 run google-chrome     (quit it on the main desktop first)"
  echo "  $0 term"
  echo "Then share the ENTIRE SCREEN from that app — Bro won't be in it."
}

run() {
  [[ $# -gt 0 ]] || die "usage: $0 run <command> [args]"
  alive xephyr || die "stage not running — $0 start"
  # Single-instance apps hand a new launch to the copy already running on the
  # main display, so the window would open THERE (outside the stage).
  local base pat=""; base="$(basename "$1")"
  case "$base" in  # process names differ from launcher names (google-chrome → chrome)
    google-chrome*|chrome|chromium*) pat='chrome|chromium' ;;
    brave*) pat='brave' ;;
    microsoft-edge*) pat='msedge' ;;
    firefox*) pat='firefox(-esr|-bin)?' ;;
    code|zoom|slack|discord|teams*) pat="$base" ;;
  esac
  if [[ -n "$pat" ]] && pgrep -u "$USER" -x "$pat" >/dev/null; then
    echo "bro-stage: '$base' is already running on the main desktop — quit it first, or the new window opens there" >&2
    echo "           (or give it its own profile, e.g. --user-data-dir=\$HOME/.config/bro-stage-$base)." >&2
  fi
  in_stage "$@"
}

term() {
  alive xephyr || die "stage not running — $0 start"
  # --disable-server: otherwise xfce4-terminal opens the tab in the instance
  # already running on the main display.
  if command -v xfce4-terminal >/dev/null; then in_stage xfce4-terminal --disable-server
  elif command -v x-terminal-emulator >/dev/null; then in_stage x-terminal-emulator
  else in_stage xterm; fi
}

stop() {
  local p
  for p in clip wm xephyr; do
    if [[ -f "$RUN/$p.pid" ]]; then kill "$(cat "$RUN/$p.pid")" 2>/dev/null || true; rm -f "$RUN/$p.pid"; fi
  done
  echo "stage stopped"
}

status() {
  if alive xephyr; then echo "running on $STAGE (window $(cat "$RUN/wid" 2>/dev/null || echo ?))"; else echo "not running"; fi
}

cmd="${1:-}"; shift || true
case "$cmd" in
  start) start ;;
  run) run "$@" ;;
  term) term ;;
  stop) stop ;;
  status) status ;;
  *) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
