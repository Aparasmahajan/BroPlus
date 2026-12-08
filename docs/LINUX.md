# Bro on Linux — hiding from screen capture

Windows and macOS hide Bro from screen capture with a single call
(`setContentProtection` → `WDA_EXCLUDEFROMCAPTURE` / `NSWindowSharingNone`).
**Linux has no equivalent.** On X11 every client can read the whole screen; on
Wayland the compositor decides what a share contains and gives apps no opt-out.

So Bro gives you four tools instead. All are Linux-only and inert on Windows/macOS.
Ported from the StudyOverlay (MWA) project.

| Tool | Hides Bro from | How |
|---|---|---|
| **Clean-share window** (X11) | browser-based Meet/Zoom/Teams | share a window that mirrors the desktop without Bro |
| **Screenshot guard** (X11) | screenshot tools | hides Bro for the moment a tool grabs |
| **ScreenCast portal** (Wayland) | portal-based captures | a PipeWire source of the desktop without Bro |
| **Stage** (X11) | *everything*, incl. "Entire screen" | run shared apps in a nested display Bro isn't on |

## 1. Clean-share window — `Ctrl+Shift+M` (X11)
The everyday answer, no sudo, no browser flags. Bro tags its own window with an
`_BRO_HIDE` X property and runs a helper window titled **"Bro Clean Screen"**
(`scripts/linux/cleancast/mirror.py` + `xclean.py`) that repaints the desktop
window-by-window from the compositor's pixmaps, leaving Bro out. It sits at the
bottom of the stack (you never see it) but the compositor keeps its pixmap live,
so a meeting can capture it.

In Meet / Zoom-web / Teams-web: **Present / Share → a window → "Bro Clean Screen"**
(a window, **not** "Entire screen"). Toggle it from Settings → Privacy, or
`Ctrl+Shift+M`. Needs a compositing WM (xfwm4's compositor is on by default) and
costs ~15 % of one core at 12 fps while on (`BRO_MIRROR_FPS` to change).

## 2. Screenshot guard — Settings → Privacy (X11, default **off**)
Watches `/proc` for a screenshot tool starting (xfce4-screenshooter, flameshot,
spectacle, scrot, maim, gnome-screenshot, …) and hides Bro for the moment it
grabs — region pickers and save dialogs included — then brings Bro back without
stealing focus. Best-effort, not a guarantee: a bare C grabber can still win the
~15 ms race. Off by default because it hides your main browser window.

## 3. ScreenCast portal (Wayland only)
On Wayland, browsers route screen sharing through `xdg-desktop-portal`. Install
Bro's portal backend once; then every share is the clean desktop (Bro excluded),
including "Entire screen".

```bash
sudo apt install gstreamer1.0-pipewire                 # if pipewiresink is missing
scripts/linux/cleancast/install.sh                     # installs into your user dirs, no sudo
# Chromium/Chrome: launch with  --enable-features=WebRTCPipeWireCapturer
# Firefox: about:config → media.webrtc.capture.allow-pipewire = true
scripts/linux/cleancast/install.sh uninstall           # revert
```
Self-test without a browser: `python3 scripts/linux/cleancast/portal.py --selftest`
→ writes `/tmp/bro-clean-selftest.png`. On X11 the portal is ignored by Chromium
(it uses its own grabber) — use the clean-share window (#1) there instead.

## 4. Stage — full-screen share without Bro (X11)
The strongest option: the apps you **share** run on a nested X server (Xephyr)
shown fullscreen; Bro stays on the real display, above it. A share started from
inside the stage can't contain Bro, even "Entire screen".

```bash
sudo apt install xserver-xephyr xdotool wmctrl xclip x11-utils
scripts/linux/bro-stage.sh start               # opens the stage
scripts/linux/bro-stage.sh run google-chrome   # launch an app inside it
scripts/linux/bro-stage.sh term                # a terminal inside it
scripts/linux/bro-stage.sh stop
```
Env: `BRO_STAGE_DISPLAY` (default `:7`), `BRO_STAGE_SIZE`, `BRO_STAGE_GLAMOR=1`.

## Dependencies
- **Clean-share window / screenshot guard (X11):** `python3`, `python3-gi`,
  `xprop`, `wmctrl`, libX11/libXcomposite/libXrender/libXfixes, a compositing WM.
- **Portal (Wayland):** the above plus `gstreamer1.0-pipewire`.
- **Stage:** `xserver-xephyr`, `xdotool`, `wmctrl`, `xclip`, `x11-utils`.

```bash
sudo apt install python3 python3-gi x11-utils wmctrl   # x11-utils provides xprop
```

Content protection on Windows/macOS still works as before; none of this changes it.
