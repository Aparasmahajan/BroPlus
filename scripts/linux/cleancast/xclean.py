"""Clean desktop frames for X11: the screen as it looks, minus marked windows.

Linux has no WDA_EXCLUDEFROMCAPTURE, but a compositing X server keeps every
top-level window's full image in an off-screen pixmap (Composite extension), even
where other windows cover it. So instead of reading the screen, we rebuild it:
paint each mapped top-level, bottom to top, with XRender, skipping windows marked
with the _BRO_HIDE property (Bro sets it on its window) or listed by WM_CLASS.
Nothing under the overlay has to be guessed. Needs a compositing WM (xfwm4
compositor on, picom, ...). Measured ~20 ms per 1920x1080 frame on the dev laptop.

ctypes only, against the runtime libs, so no -dev packages are needed.
"""
import ctypes as C

X = C.CDLL('libX11.so.6')
Xc = C.CDLL('libXcomposite.so.1')
Xr = C.CDLL('libXrender.so.1')
Xf = C.CDLL('libXfixes.so.3')
ulong = C.c_ulong

HIDE_ATOM = b'_BRO_HIDE'
HIDE_CLASSES = {b'bro', b'Bro', b'bro-browser', b'Bro-browser'}


class XWindowAttributes(C.Structure):
    _fields_ = [('x', C.c_int), ('y', C.c_int), ('width', C.c_int), ('height', C.c_int), ('border_width', C.c_int),
                ('depth', C.c_int), ('visual', C.c_void_p), ('root', ulong), ('c_class', C.c_int),
                ('bit_gravity', C.c_int), ('win_gravity', C.c_int), ('backing_store', C.c_int),
                ('backing_planes', ulong), ('backing_pixel', ulong), ('save_under', C.c_int),
                ('colormap', ulong), ('map_installed', C.c_int), ('map_state', C.c_int),
                ('all_event_masks', C.c_long), ('your_event_mask', C.c_long),
                ('do_not_propagate_mask', C.c_long), ('override_redirect', C.c_int), ('screen', C.c_void_p)]


class XRenderDirectFormat(C.Structure):
    _fields_ = [(n, C.c_short) for n in ('red', 'redMask', 'green', 'greenMask', 'blue', 'blueMask', 'alpha', 'alphaMask')]


class XRenderPictFormat(C.Structure):
    _fields_ = [('id', ulong), ('type', C.c_int), ('depth', C.c_int), ('direct', XRenderDirectFormat), ('colormap', ulong)]


class XRenderPictureAttributes(C.Structure):
    _fields_ = [('repeat', C.c_int), ('alpha_map', ulong), ('alpha_x_origin', C.c_int), ('alpha_y_origin', C.c_int),
                ('clip_x_origin', C.c_int), ('clip_y_origin', C.c_int), ('clip_mask', ulong),
                ('graphics_exposures', C.c_int), ('subwindow_mode', C.c_int), ('poly_edge', C.c_int),
                ('poly_mode', C.c_int), ('dither', ulong), ('component_alpha', C.c_int)]


class XClassHint(C.Structure):
    _fields_ = [('res_name', C.c_void_p), ('res_class', C.c_void_p)]  # void*: XFree needs Xlib's own pointers


class XImage(C.Structure):
    _fields_ = [('width', C.c_int), ('height', C.c_int), ('xoffset', C.c_int), ('format', C.c_int),
                ('data', C.c_void_p), ('byte_order', C.c_int), ('bitmap_unit', C.c_int),
                ('bitmap_bit_order', C.c_int), ('bitmap_pad', C.c_int), ('depth', C.c_int),
                ('bytes_per_line', C.c_int), ('bits_per_pixel', C.c_int)]


class XFixesCursorImage(C.Structure):
    _fields_ = [('x', C.c_short), ('y', C.c_short), ('width', C.c_ushort), ('height', C.c_ushort),
                ('xhot', C.c_ushort), ('yhot', C.c_ushort), ('cursor_serial', ulong),
                ('pixels', C.POINTER(ulong)), ('atom', ulong), ('name', C.c_char_p)]


def _sig(fn, res, *args):
    fn.restype = res
    fn.argtypes = list(args)


vp = C.c_void_p
_sig(X.XOpenDisplay, vp, C.c_char_p)
_sig(X.XDefaultRootWindow, ulong, vp)
_sig(X.XDefaultVisual, vp, vp, C.c_int)
_sig(X.XQueryTree, C.c_int, vp, ulong, C.POINTER(ulong), C.POINTER(ulong), C.POINTER(C.POINTER(ulong)), C.POINTER(C.c_uint))
_sig(X.XGetWindowAttributes, C.c_int, vp, ulong, C.POINTER(XWindowAttributes))
_sig(X.XGetClassHint, C.c_int, vp, ulong, C.POINTER(XClassHint))
_sig(X.XInternAtom, ulong, vp, C.c_char_p, C.c_int)
_sig(X.XGetWindowProperty, C.c_int, vp, ulong, ulong, C.c_long, C.c_long, C.c_int, ulong,
     C.POINTER(ulong), C.POINTER(C.c_int), C.POINTER(ulong), C.POINTER(ulong), C.POINTER(vp))
_sig(X.XFree, C.c_int, vp)
_sig(X.XCreatePixmap, ulong, vp, ulong, C.c_uint, C.c_uint, C.c_uint)
_sig(X.XFreePixmap, C.c_int, vp, ulong)
_sig(X.XGetImage, C.POINTER(XImage), vp, ulong, C.c_int, C.c_int, C.c_uint, C.c_uint, ulong, C.c_int)
_sig(X.XDestroyImage, C.c_int, C.POINTER(XImage))
_sig(X.XCloseDisplay, C.c_int, vp)
_sig(X.XSetErrorHandler, vp, vp)
_sig(Xc.XCompositeNameWindowPixmap, ulong, vp, ulong)
_sig(Xr.XRenderFindVisualFormat, C.POINTER(XRenderPictFormat), vp, vp)
_sig(Xr.XRenderCreatePicture, ulong, vp, ulong, C.POINTER(XRenderPictFormat), ulong, C.POINTER(XRenderPictureAttributes))
_sig(Xr.XRenderFreePicture, None, vp, ulong)
_sig(Xr.XRenderComposite, None, vp, C.c_int, ulong, ulong, ulong, *([C.c_int] * 6), C.c_uint, C.c_uint)
_sig(Xr.XRenderFillRectangle, None, vp, C.c_int, ulong, vp, C.c_int, C.c_int, C.c_uint, C.c_uint)
_sig(Xf.XFixesGetCursorImage, C.POINTER(XFixesCursorImage), vp)

# A window can vanish between XQueryTree and the next call; like any compositor,
# ignore BadWindow/BadMatch/BadDrawable instead of letting Xlib exit().
_ERRH = C.CFUNCTYPE(C.c_int, vp, vp)(lambda d, e: 0)
X.XSetErrorHandler(C.cast(_ERRH, vp))

PictOpSrc, PictOpOver = 1, 3
CPSubwindowMode = 1 << 8
IncludeInferiors = 1
ZPixmap = 2


class XRenderColor(C.Structure):
    _fields_ = [(n, C.c_ushort) for n in ('red', 'green', 'blue', 'alpha')]


class CleanDesktop:
    """Grab() → (width, height, BGRx bytes) of the screen without hidden windows."""

    def __init__(self, display=None, cursor=True):
        if isinstance(display, str):
            display = display.encode()  # XOpenDisplay takes char*, not a Python str
        self.d = X.XOpenDisplay(display)
        if not self.d:
            raise RuntimeError('cannot open X display')
        self.root = X.XDefaultRootWindow(self.d)
        ra = XWindowAttributes()
        X.XGetWindowAttributes(self.d, self.root, C.byref(ra))
        self.w, self.h = ra.width, ra.height
        self.cursor = cursor
        self.hide_atom = X.XInternAtom(self.d, HIDE_ATOM, 0)
        self.pm = X.XCreatePixmap(self.d, self.root, self.w, self.h, 24)
        self.dst = Xr.XRenderCreatePicture(self.d, self.pm, Xr.XRenderFindVisualFormat(self.d, X.XDefaultVisual(self.d, 0)), 0, None)
        self.pa = XRenderPictureAttributes()
        self.pa.subwindow_mode = IncludeInferiors
        self.black = XRenderColor(0, 0, 0, 0xffff)
        self._hidden = {}  # top-level id → bool; WM frames don't change owner

    def close(self):
        if self.d:
            Xr.XRenderFreePicture(self.d, self.dst)
            X.XFreePixmap(self.d, self.pm)
            X.XCloseDisplay(self.d)
            self.d = None

    def _children(self, w):
        r, p, ch, n = ulong(), ulong(), C.POINTER(ulong)(), C.c_uint()
        if not X.XQueryTree(self.d, w, C.byref(r), C.byref(p), C.byref(ch), C.byref(n)):
            return []
        out = [ch[i] for i in range(n.value)]
        if ch:
            X.XFree(ch)
        return out

    def _marked(self, w, depth=0):
        """w (a WM frame) or the client inside it carries _BRO_HIDE or a hidden WM_CLASS."""
        t, f, n, rest, data = ulong(), C.c_int(), ulong(), ulong(), vp()
        if X.XGetWindowProperty(self.d, w, self.hide_atom, 0, 1, 0, 0, C.byref(t), C.byref(f),
                                C.byref(n), C.byref(rest), C.byref(data)) == 0:
            if data:
                X.XFree(data)
            if t.value:
                return True
        h = XClassHint()
        if X.XGetClassHint(self.d, w, C.byref(h)):
            names = {C.string_at(p) for p in (h.res_name, h.res_class) if p}
            for p in (h.res_name, h.res_class):
                if p:
                    X.XFree(p)
            if names & HIDE_CLASSES:
                return True
        return depth < 3 and any(self._marked(c, depth + 1) for c in self._children(w))

    def grab(self):
        d = self.d
        Xr.XRenderFillRectangle(d, PictOpSrc, self.dst, C.byref(self.black), 0, 0, self.w, self.h)
        tops = self._children(self.root)
        for w in tops:  # bottom → top
            a = XWindowAttributes()
            if not X.XGetWindowAttributes(d, w, C.byref(a)) or a.map_state != 2 or a.c_class != 1:
                continue
            hid = self._hidden.get(w)
            if hid is None:
                hid = self._hidden[w] = self._marked(w)
            if hid:
                continue
            fmt = Xr.XRenderFindVisualFormat(d, a.visual)
            if not fmt:
                continue
            pm = Xc.XCompositeNameWindowPixmap(d, w)
            if not pm:
                continue
            src = Xr.XRenderCreatePicture(d, pm, fmt, CPSubwindowMode, C.byref(self.pa))
            op = PictOpOver if fmt.contents.direct.alphaMask else PictOpSrc
            bw2 = 2 * a.border_width
            Xr.XRenderComposite(d, op, src, 0, self.dst, 0, 0, 0, 0, a.x, a.y, a.width + bw2, a.height + bw2)
            Xr.XRenderFreePicture(d, src)
            X.XFreePixmap(d, pm)
        if len(self._hidden) > 4 * len(tops) + 64:  # forget closed windows
            live = set(tops)
            self._hidden = {k: v for k, v in self._hidden.items() if k in live}
        img = X.XGetImage(d, self.pm, 0, 0, self.w, self.h, 0xFFFFFFFF, ZPixmap)
        if not img:
            return None
        frame = bytearray(C.string_at(img.contents.data, img.contents.bytes_per_line * self.h))
        X.XDestroyImage(img)
        if self.cursor:
            self._draw_cursor(frame)
        return self.w, self.h, frame

    def _draw_cursor(self, frame):
        ci = Xf.XFixesGetCursorImage(self.d)
        if not ci:
            return
        c = ci.contents
        x0, y0, cw, ch, stride = c.x - c.xhot, c.y - c.yhot, c.width, c.height, self.w * 4
        for j in range(ch):
            y = y0 + j
            if not 0 <= y < self.h:
                continue
            for i in range(cw):
                x = x0 + i
                if not 0 <= x < self.w:
                    continue
                p = c.pixels[j * cw + i]  # premultiplied ARGB in the low 32 bits
                a = (p >> 24) & 0xff
                if not a:
                    continue
                o = y * stride + x * 4
                k = 255 - a
                frame[o] = (p & 0xff) + frame[o] * k // 255
                frame[o + 1] = ((p >> 8) & 0xff) + frame[o + 1] * k // 255
                frame[o + 2] = ((p >> 16) & 0xff) + frame[o + 2] * k // 255
        X.XFree(ci)


if __name__ == '__main__':  # python3 xclean.py out.ppm → one clean frame
    import sys, time
    cd = CleanDesktop()
    t = time.time()
    w, h, f = cd.grab()
    dt = time.time() - t
    rgb = bytearray(w * h * 3)
    rgb[0::3], rgb[1::3], rgb[2::3] = f[2::4], f[1::4], f[0::4]
    with open(sys.argv[1] if len(sys.argv) > 1 else 'clean.ppm', 'wb') as fh:
        fh.write(b'P6 %d %d 255\n' % (w, h) + rgb)
    print(f'{w}x{h} in {dt * 1000:.0f} ms')
