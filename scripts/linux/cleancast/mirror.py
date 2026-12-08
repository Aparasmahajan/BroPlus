#!/usr/bin/env python3
"""MWA clean-screen mirror (X11).

The real fix on X11 for "share my whole screen but not the overlay": share a
WINDOW instead of the screen. This program is that window. It paints a live copy
of your desktop rebuilt by xclean — every window except the ones marked _BRO_HIDE
(the MWA overlay, and this mirror itself, so no feedback loop). You share this one
window ("Bro Clean Screen") in Google Meet / Zoom-web / Teams-web; viewers see your
desktop, the overlay never appears, and you still see the overlay normally.

Why a window and not the portal: Chromium only routes getDisplayMedia to the
xdg-desktop-portal ScreenCast backend on Wayland; on an X11 session it uses its own
full-screen X11 grabber, which has no per-window exclusion. Window capture reads the
target window's own composited pixmap, so it works on plain X11 with the compositor on.

Why raw Xlib (XPutImage) and not a GTK/Qt widget: a toolkit culls drawing for the
parts of the window that are occluded, so the shared pixmap goes black where other
windows cover it. We push the WHOLE frame to the window every tick with XPutImage, so
the window's pixmap is always complete no matter what covers it on screen.

The window is kept at the bottom of the stack (below your work), so you don't see it,
but the compositor keeps its pixmap current regardless, so the share stays live.

Needs: a compositing WM (xfwm4 compositor on), python3-gi. No sudo, no GTK, no cairo.
"""
import ctypes as C
import os
import signal
import socket
import subprocess
import sys

from gi.repository import GLib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import xclean as K  # ctypes Xlib bindings + the clean-desktop compositor

TITLE = b'Bro Clean Screen'
FPS = max(1, min(30, int(os.environ.get('BRO_MIRROR_FPS', '12'))))

vp, ulong, uint, cint = C.c_void_p, C.c_ulong, C.c_uint, C.c_int
X = K.X


def _sig(fn, res, *args):
    fn.restype = res
    fn.argtypes = list(args)


_sig(X.XCreateSimpleWindow, ulong, vp, ulong, cint, cint, uint, uint, uint, ulong, ulong)
_sig(X.XMapWindow, cint, vp, ulong)
_sig(X.XLowerWindow, cint, vp, ulong)
_sig(X.XStoreName, cint, vp, ulong, C.c_char_p)
_sig(X.XCreateGC, vp, vp, ulong, ulong, vp)
_sig(X.XCreateImage, C.POINTER(K.XImage), vp, vp, uint, cint, cint, vp, uint, uint, cint, cint)
_sig(X.XPutImage, cint, vp, ulong, vp, C.POINTER(K.XImage), cint, cint, cint, cint, uint, uint)
_sig(X.XDefaultDepth, cint, vp, cint)
_sig(X.XFlush, cint, vp)
_sig(X.XBlackPixel, ulong, vp, cint)
_sig(X.XChangeProperty, cint, vp, ulong, ulong, ulong, cint, cint, C.c_char_p, cint)
_sig(X.XInternAtom, ulong, vp, C.c_char_p, cint)
_sig(X.XSetWMNormalHints, None, vp, ulong, vp)
_sig(X.XSetWMHints, cint, vp, ulong, vp)

ZPixmap = 2
XA_CARDINAL = 6
InputHint = 1 << 0


class XWMHints(C.Structure):
    _fields_ = [('flags', C.c_long), ('input', cint), ('initial_state', cint), ('icon_pixmap', ulong),
                ('icon_window', ulong), ('icon_x', cint), ('icon_y', cint), ('icon_mask', ulong),
                ('window_group', ulong)]


class XSizeHints(C.Structure):
    _fields_ = [('flags', C.c_long), ('x', cint), ('y', cint), ('width', cint), ('height', cint),
                ('min_width', cint), ('min_height', cint), ('max_width', cint), ('max_height', cint),
                ('width_inc', cint), ('height_inc', cint),
                ('min_aspect_x', cint), ('min_aspect_y', cint), ('max_aspect_x', cint), ('max_aspect_y', cint),
                ('base_width', cint), ('base_height', cint), ('win_gravity', cint)]


class Mirror:
    def __init__(self):
        self.desk = K.CleanDesktop(os.environ.get('DISPLAY'), cursor=True)
        self.d = self.desk.d
        self.w, self.h = self.desk.w, self.desk.h
        root = X.XDefaultRootWindow(self.d)
        black = X.XBlackPixel(self.d, 0)
        self.win = X.XCreateSimpleWindow(self.d, root, 0, 0, self.w, self.h, 0, black, black)
        X.XStoreName(self.d, self.win, TITLE)
        # _NET_WM_NAME (UTF-8) too, since capture pickers prefer it.
        net_name = X.XInternAtom(self.d, b'_NET_WM_NAME', 0)
        utf8 = X.XInternAtom(self.d, b'UTF8_STRING', 0)
        X.XChangeProperty(self.d, self.win, net_name, utf8, 8, 0, TITLE, len(TITLE))
        # Pin the size to the full screen (min==max) so the WM can't shrink it to the
        # work area — the frame we push is screen-sized and a size mismatch shears it.
        h = XSizeHints()
        h.flags = (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5)  # PPosition|PSize|PMinSize|PMaxSize
        h.x = h.y = 0
        h.width = h.min_width = h.max_width = self.w
        h.height = h.min_height = h.max_height = self.h
        X.XSetWMNormalHints(self.d, self.win, C.byref(h))
        # Never accept keyboard focus: it's an invisible capture surface, so toggling
        # it on must not steal focus from (and swallow the keystrokes of) whatever you
        # are typing in. input=False is how panels/docks say "never focus me"; a
        # _NET_WM_USER_TIME of 0 also tells the WM not to focus it on map.
        wmh = XWMHints(); wmh.flags = InputHint; wmh.input = 0
        X.XSetWMHints(self.d, self.win, C.byref(wmh))
        ut = X.XInternAtom(self.d, b'_NET_WM_USER_TIME', 0)
        zero = (C.c_ulong * 1)(0)
        X.XChangeProperty(self.d, self.win, ut, XA_CARDINAL, 32, 0, C.cast(zero, C.c_char_p), 1)
        # Our own GC (the default GC can carry a clip that drops most of the image).
        self.gc = X.XCreateGC(self.d, self.win, 0, None)
        self.ximg = None
        self._hold = None  # keep the frame buffer alive while XPutImage reads it
        X.XMapWindow(self.d, self.win)
        X.XFlush(self.d)
        self._decorate_and_sink()

    def _decorate_and_sink(self):
        xid = str(self.win)
        # No titlebar/border, don't steal the taskbar, mark hidden from our own
        # compositor, and sink below everything so you never see it.
        subprocess.run(['xprop', '-id', xid, '-f', '_MOTIF_WM_HINTS', '32c',
                        '-set', '_MOTIF_WM_HINTS', '2, 0, 0, 0, 0'], stderr=subprocess.DEVNULL)
        subprocess.run(['xprop', '-id', xid, '-f', '_BRO_HIDE', '32c', '-set', '_BRO_HIDE', '1'],
                       stderr=subprocess.DEVNULL)
        # wmctrl applies at most TWO states per call, so split them — otherwise
        # skip_pager/below silently drop and Alt-Tab keeps showing us. skip_taskbar
        # + skip_pager are what xfwm4's switcher checks when cycle_hidden is off
        # (see docs/LINUX.md: that setting is the only lever, since the window has to
        # stay a "normal" type to appear in the meeting's share picker).
        subprocess.run(['wmctrl', '-i', '-r', xid, '-b', 'add,skip_taskbar,skip_pager'], stderr=subprocess.DEVNULL)
        subprocess.run(['wmctrl', '-i', '-r', xid, '-b', 'add,below'], stderr=subprocess.DEVNULL)
        X.XLowerWindow(self.d, self.win)
        X.XFlush(self.d)

    def tick(self):
        f = self.desk.grab()
        if f:
            w, h, buf = f
            self._hold = (C.c_char * len(buf)).from_buffer(buf)  # ctypes view over the bytes
            self.ximg = X.XCreateImage(self.d, X.XDefaultVisual(self.d, 0), 24, ZPixmap, 0,
                                       C.cast(self._hold, vp), w, h, 32, 0)
            X.XPutImage(self.d, self.win, self.gc, self.ximg, 0, 0, 0, 0, w, h)
            # Free only the XImage struct, not our Python buffer: null its data first.
            self.ximg.contents.data = None
            X.XFree(self.ximg)
            X.XLowerWindow(self.d, self.win)  # stay below anything that raised over it
            X.XFlush(self.d)
        return True


def main():
    # One instance only (abstract socket auto-released on exit) so a second launch
    # doesn't add a duplicate "Bro Clean Screen" source to the meeting picker.
    global _lock
    _lock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        _lock.bind('\0bro-clean-screen-mirror')
    except OSError:
        print('[bro-mirror] already running — exiting'); sys.exit(0)

    m = Mirror()
    loop = GLib.MainLoop()
    for s in (signal.SIGTERM, signal.SIGINT):
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, s, loop.quit)
    GLib.timeout_add(1000 // FPS, m.tick)
    print(f'[bro-mirror] "{TITLE.decode()}" up at {m.w}x{m.h}@{FPS} — share this window in your meeting', flush=True)
    loop.run()


if __name__ == '__main__':
    main()
