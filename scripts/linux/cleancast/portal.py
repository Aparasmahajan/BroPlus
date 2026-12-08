#!/usr/bin/env python3
"""Bro clean-desktop ScreenCast portal backend (X11).

Browsers (and other portal clients) ask xdg-desktop-portal for a screen to share;
portals.conf routes ScreenCast here. Every share gets the same thing: a PipeWire
video source of the desktop rebuilt by xclean, which leaves out windows marked
_BRO_HIDE (the Bro overlay). This is the Linux stand-in for Windows'
WDA_EXCLUDEFROMCAPTURE, for apps that capture through the portal. Apps that read
X11 directly (Zoom on X11, ffmpeg x11grab, OBS's XSHM source) bypass it.

No picker dialog: a native dialog is a window that would itself be shared, and
there is only one sensible source anyway.

Install with install.sh; debug with  BRO_CAST_LOG=/tmp/cast.log python3 portal.py --replace
"""
import itertools
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gi  # noqa: E402
gi.require_version('Gio', '2.0')
gi.require_version('Gst', '1.0')
from gi.repository import Gio, GLib, Gst  # noqa: E402
import xclean  # noqa: E402

BUS_NAME = 'org.freedesktop.impl.portal.desktop.bro'
OBJ_PATH = '/org/freedesktop/portal/desktop'
SC_IFACE = 'org.freedesktop.impl.portal.ScreenCast'
FPS = max(1, min(60, int(os.environ.get('BRO_CAST_FPS', '15'))))
SOURCE_MONITOR = 1
CURSOR_HIDDEN, CURSOR_EMBEDDED = 1, 2

_log_file = open(os.environ['BRO_CAST_LOG'], 'a', buffering=1) if os.environ.get('BRO_CAST_LOG') else None


def log(*a):
    msg = '[cleancast] ' + ' '.join(str(x) for x in a)
    print(msg, file=sys.stderr, flush=True)
    if _log_file:
        _log_file.write(time.strftime('%H:%M:%S ') + msg + '\n')


# The gstreamer1.0-pipewire plugin ships libgstpipewire.so but it is often absent
# from GStreamer's auto-scanned registry (a stale blacklist after a core version
# bump), so ElementFactory.find('pipewiresink') returns None even though the
# plugin is installed and loads cleanly. Load it by hand before building any
# pipeline, from the usual multiarch path or anywhere on GST_PLUGIN_PATH. No sudo,
# no apt — the .so is already on disk.
def ensure_pipewiresink():
    if Gst.ElementFactory.find('pipewiresink'):
        return True
    import glob
    cands = []
    for base in (os.environ.get('GST_PLUGIN_PATH', ''),
                 '/usr/lib/x86_64-linux-gnu/gstreamer-1.0', '/usr/lib/gstreamer-1.0',
                 '/usr/lib64/gstreamer-1.0'):
        if base:
            cands += glob.glob(os.path.join(base, 'libgstpipewire.so'))
    reg = Gst.Registry.get()
    for so in cands:
        try:
            plug = Gst.Plugin.load_file(so)
            if plug:
                reg.add_plugin(plug)
                if Gst.ElementFactory.find('pipewiresink'):
                    log('loaded pipewire plugin from', so)
                    return True
        except Exception as e:  # noqa: BLE001
            log('could not load', so, e)
    return False


SC_XML = f'''<node><interface name="{SC_IFACE}">
  <method name="CreateSession">
    <arg type="o" name="handle" direction="in"/><arg type="o" name="session_handle" direction="in"/>
    <arg type="s" name="app_id" direction="in"/><arg type="a{{sv}}" name="options" direction="in"/>
    <arg type="u" name="response" direction="out"/><arg type="a{{sv}}" name="results" direction="out"/>
  </method>
  <method name="SelectSources">
    <arg type="o" name="handle" direction="in"/><arg type="o" name="session_handle" direction="in"/>
    <arg type="s" name="app_id" direction="in"/><arg type="a{{sv}}" name="options" direction="in"/>
    <arg type="u" name="response" direction="out"/><arg type="a{{sv}}" name="results" direction="out"/>
  </method>
  <method name="Start">
    <arg type="o" name="handle" direction="in"/><arg type="o" name="session_handle" direction="in"/>
    <arg type="s" name="app_id" direction="in"/><arg type="s" name="parent_window" direction="in"/>
    <arg type="a{{sv}}" name="options" direction="in"/>
    <arg type="u" name="response" direction="out"/><arg type="a{{sv}}" name="results" direction="out"/>
  </method>
  <property name="AvailableSourceTypes" type="u" access="read"/>
  <property name="AvailableCursorModes" type="u" access="read"/>
  <property name="version" type="u" access="read"/>
</interface></node>'''
SESSION_XML = '''<node><interface name="org.freedesktop.impl.portal.Session">
  <method name="Close"/><signal name="Closed"/>
  <property name="version" type="u" access="read"/>
</interface></node>'''


class Cast:
    """One clean-desktop PipeWire video source, pushed at FPS from the GLib loop."""
    _seq = itertools.count(1)

    def __init__(self, cursor=True):
        self.name = f'bro-clean-desktop-{os.getpid()}-{next(Cast._seq)}'
        self.desk = xclean.CleanDesktop(os.environ.get('DISPLAY'), cursor=cursor)
        w, h = self.desk.w, self.desk.h
        # leaky queue: if the consumer is slow, drop old frames rather than lag.
        self.pipe = Gst.parse_launch(
            f'appsrc name=src is-live=true do-timestamp=true format=time '
            f'caps=video/x-raw,format=BGRx,width={w},height={h},framerate={FPS}/1 '
            f'! queue leaky=downstream max-size-buffers=2 '
            f'! pipewiresink name=sink mode=provide sync=false client-name=bro-cleancast '
            f'stream-properties="props,media.class=(string)Video/Source,node.name=(string){self.name},'
            f'node.description=(string)Bro-clean-desktop"')
        self.src = self.pipe.get_by_name('src')
        self.pipe.set_state(Gst.State.PLAYING)
        self.push()  # caps reach pipewiresink with the first buffer; that's when the node appears
        self.timer = GLib.timeout_add(1000 // FPS, self.push)
        self.frames, self.t0 = 0, time.time()

    def push(self):
        f = self.desk.grab()
        if f:
            self.src.emit('push-buffer', Gst.Buffer.new_wrapped(bytes(f[2])))
            self.frames = getattr(self, 'frames', 0) + 1
        return True

    def node_id(self, timeout=6.0):
        end = time.time() + timeout
        while time.time() < end:
            try:
                for o in json.loads(subprocess.run(['pw-dump'], capture_output=True, text=True, timeout=3).stdout or '[]'):
                    props = (o.get('info') or {}).get('props') or {}
                    if props.get('node.name') == self.name:
                        return o['id']
            except Exception as e:  # noqa: BLE001
                log('pw-dump failed:', e)
            self.push()
            time.sleep(0.15)
        raise RuntimeError('PipeWire node never appeared (is gstreamer1.0-pipewire installed?)')

    def stop(self):
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = None
        self.pipe.set_state(Gst.State.NULL)
        self.desk.close()
        log(f'{self.name} stopped after {self.frames} frames ({self.frames / max(1e-3, time.time() - self.t0):.1f} fps)')


sessions = {}  # session_handle → {'reg': registration id, 'cast': Cast|None, 'cursor': int}
sc_info = Gio.DBusNodeInfo.new_for_xml(SC_XML).interfaces[0]
session_info = Gio.DBusNodeInfo.new_for_xml(SESSION_XML).interfaces[0]


def close_session(conn, sh, emit=False):
    s = sessions.pop(sh, None)
    if not s:
        return
    if s['cast']:
        s['cast'].stop()
    if emit:
        conn.emit_signal(None, sh, 'org.freedesktop.impl.portal.Session', 'Closed', None)
    conn.unregister_object(s['reg'])
    log('session closed', sh)


def session_call(conn, sender, path, iface, method, params, inv):
    if method == 'Close':
        close_session(conn, path)
        inv.return_value(None)


def session_prop(conn, sender, path, iface, prop):
    return GLib.Variant('u', 1)


def ok(inv, results=None):
    inv.return_value(GLib.Variant('(ua{sv})', (0, results or {})))


def sc_call(conn, sender, path, iface, method, params, inv):
    try:
        if method == 'CreateSession':
            handle, sh, app_id, opts = params.unpack()
            reg = conn.register_object(sh, session_info, session_call, session_prop, None)
            sessions[sh] = {'reg': reg, 'cast': None, 'cursor': CURSOR_EMBEDDED}
            log('session', sh, 'for', app_id or '(unknown app)')
            ok(inv)
        elif method == 'SelectSources':
            handle, sh, app_id, opts = params.unpack()
            if sh in sessions and 'cursor_mode' in opts:
                sessions[sh]['cursor'] = opts['cursor_mode']
            ok(inv)
        elif method == 'Start':
            handle, sh, app_id, parent, opts = params.unpack()
            s = sessions.get(sh)
            if not s:
                inv.return_value(GLib.Variant('(ua{sv})', (2, {})))
                return
            cast = Cast(cursor=s['cursor'] != CURSOR_HIDDEN)
            s['cast'] = cast
            nid = cast.node_id()
            log(f'streaming {cast.desk.w}x{cast.desk.h}@{FPS} as node {nid} to', app_id or '(unknown app)')
            stream = (nid, {
                'position': GLib.Variant('(ii)', (0, 0)),
                'size': GLib.Variant('(ii)', (cast.desk.w, cast.desk.h)),
                'source_type': GLib.Variant('u', SOURCE_MONITOR),
            })
            ok(inv, {'streams': GLib.Variant('a(ua{sv})', [stream]), 'persist_mode': GLib.Variant('u', 0)})
        else:
            inv.return_dbus_error('org.freedesktop.DBus.Error.UnknownMethod', method)
    except Exception as e:  # noqa: BLE001 — a portal error must reach the client, not kill us
        log(f'{method} failed:', repr(e))
        inv.return_value(GLib.Variant('(ua{sv})', (2, {})))


def sc_prop(conn, sender, path, iface, prop):
    return GLib.Variant('u', {'AvailableSourceTypes': SOURCE_MONITOR,
                              'AvailableCursorModes': CURSOR_HIDDEN | CURSOR_EMBEDDED,
                              'version': 5}[prop])


def selftest(out='/tmp/bro-clean-selftest.png'):
    """Create the clean node, consume it through pipewiresrc, save one frame.
    Proves xclean → pipewiresink → (the node Meet will read) end to end, no browser.
    A GLib main loop must run so the producer's frame timer actually fires."""
    Gst.init(None)
    if not ensure_pipewiresink():
        log('pipewiresink unavailable'); return 1
    cast = Cast()
    nid = cast.node_id()
    log('self-test: node', nid, 'up; pulling a frame')
    loop = GLib.MainLoop()
    rc = [1]
    sink = Gst.parse_launch(
        f'pipewiresrc path={nid} ! videoconvert ! video/x-raw,format=RGB ! pngenc snapshot=true ! filesink location={out}')

    def on_msg(_bus, msg):
        if msg.type == Gst.MessageType.EOS:
            rc[0] = 0; loop.quit()
        elif msg.type == Gst.MessageType.ERROR:
            log('self-test error:', msg.parse_error()); loop.quit()
    bus = sink.get_bus(); bus.add_signal_watch(); bus.connect('message', on_msg)
    sink.set_state(Gst.State.PLAYING)
    GLib.timeout_add_seconds(10, loop.quit)  # safeguard
    loop.run()
    sink.set_state(Gst.State.NULL)
    cast.stop()
    if rc[0] == 0:
        log('self-test wrote', out)
    else:
        log('self-test FAILED — no frame pulled')
    return rc[0]


def main():
    Gst.init(None)
    if '--selftest' in sys.argv:
        sys.exit(selftest())
    if not ensure_pipewiresink():
        log('pipewiresink unavailable — the gstreamer1.0-pipewire plugin could not be loaded')
        sys.exit(1)
    loop = GLib.MainLoop()
    flags = Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT
    if '--replace' in sys.argv:
        flags |= Gio.BusNameOwnerFlags.REPLACE

    def on_bus(conn, name):
        conn.register_object(OBJ_PATH, sc_info, sc_call, sc_prop, None)

    def on_lost(conn, name):
        log('lost bus name', name)
        loop.quit()

    Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME, flags, on_bus, lambda c, n: log('ready as', n), on_lost)
    loop.run()


if __name__ == '__main__':
    main()
