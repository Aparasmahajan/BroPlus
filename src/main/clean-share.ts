import { app, type BrowserWindow } from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { Event, type CleanShareState } from '../shared/ipc-contract';

/**
 * Linux screen-share invisibility.
 *
 * Windows/macOS hide Bro from capture with `setContentProtection`. X11 has no
 * equivalent — every program can read the whole root framebuffer — so the trick
 * (borrowed from the StudyOverlay/MWA project) is to share a WINDOW instead of
 * the screen: we run a helper ("Bro Clean Screen") that repaints a live copy of
 * the desktop with Bro's own window left out, and you pick that window in Meet /
 * Zoom / Teams. Viewers see your desktop; Bro never appears; you still see Bro.
 *
 * The helper is Python (scripts/linux/cleancast/mirror.py + xclean.py), spawned
 * on demand and killed when you turn it off or quit. Nothing here runs — or is
 * even reachable — off Linux: the toggle reports "unsupported" instead.
 */
export class CleanShare {
  private proc: ChildProcess | null = null;
  private readonly marked = new WeakSet<BrowserWindow>();
  private lastError = '';

  /** The feature exists on Linux. X11 uses the live mirror; Wayland uses the portal. */
  readonly supported = process.platform === 'linux';
  /** Wayland needs the one-time ScreenCast portal (install.sh), not the X11 mirror. */
  private readonly wayland =
    process.platform === 'linux' && (process.env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland';

  constructor(
    /** Every open Bro window (all of them are kept out of the clean copy). */
    private readonly windows: () => BrowserWindow[],
    private readonly emit: (channel: string, payload: unknown) => void,
  ) {}

  state(): CleanShareState {
    return { supported: this.supported, active: this.isActive(), error: this.lastError || undefined };
  }

  isActive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  /** Where the helper scripts live: alongside the app in dev, under resources/ when packaged. */
  private scriptsDir(): string {
    return app.isPackaged
      ? join(process.resourcesPath, 'scripts', 'linux', 'cleancast')
      : join(__dirname, '..', '..', 'scripts', 'linux', 'cleancast');
  }

  /**
   * Tag Bro's native windows with the `_BRO_HIDE` X property the mirror looks for,
   * so it's excluded from the clean copy. Safe to call more than once; it's a
   * no-op off X11 or if the window has no native handle yet.
   */
  markWindow(): void {
    // xprop is X11-only; on Wayland the portal does the exclusion instead.
    if (!this.supported || this.wayland) return;
    for (const win of this.windows()) {
      if (this.marked.has(win) || win.isDestroyed()) continue;
      let xid: number;
      try {
        // On X11 getNativeWindowHandle() is the X11 Window id (fits in 32 bits).
        xid = win.getNativeWindowHandle().readUInt32LE(0);
      } catch {
        continue;
      }
      if (!xid) continue;
      execFile(
        'xprop',
        ['-id', String(xid), '-f', '_BRO_HIDE', '32c', '-set', '_BRO_HIDE', '1'],
        (err) => {
          if (!err) this.marked.add(win);
        },
      );
    }
  }

  toggle(): void {
    if (this.isActive()) this.stop();
    else this.start();
  }

  start(): void {
    if (!this.supported) {
      this.lastError = 'Clean screen share is Linux only.';
      this.emit(Event.CleanShareChanged, this.state());
      return;
    }
    if (this.wayland) {
      // The X11 mirror doesn't apply on Wayland; the ScreenCast portal does.
      this.lastError =
        'On Wayland, set up the clean portal once: run scripts/linux/cleancast/install.sh, then share “Entire screen”. (X11 uses the live mirror automatically.)';
      this.emit(Event.CleanShareChanged, this.state());
      return;
    }
    if (this.isActive()) return;
    this.markWindow(); // make sure Bro is excluded before the mirror starts

    const dir = this.scriptsDir();
    const child = spawn('python3', [join(dir, 'mirror.py')], {
      cwd: dir,
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.proc = child;
    this.lastError = '';

    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (e) => {
      // python3 missing, etc.
      this.lastError = /ENOENT/.test(e.message)
        ? 'python3 not found — install python3 and python3-gi to use clean screen share.'
        : e.message;
      this.proc = null;
      this.emit(Event.CleanShareChanged, this.state());
    });
    child.on('exit', (code, signal) => {
      // A clean toggle-off kills it (signal set); any other early exit is a failure.
      if (this.proc === child) {
        if (code && !signal) this.lastError = friendlyMirrorError(stderr);
        this.proc = null;
        this.emit(Event.CleanShareChanged, this.state());
      }
    });

    this.emit(Event.CleanShareChanged, this.state());
  }

  stop(): void {
    const child = this.proc;
    this.proc = null;
    if (child && child.exitCode === null) child.kill('SIGTERM');
    this.emit(Event.CleanShareChanged, this.state());
  }

  /** App quit / window closed: never leave the helper running. */
  dispose(): void {
    const child = this.proc;
    this.proc = null;
    if (child && child.exitCode === null) child.kill('SIGTERM');
  }
}

/** Turn the Python helper's stderr into one actionable line. */
function friendlyMirrorError(stderr: string): string {
  if (/No module named 'gi'|gi\.repository/.test(stderr)) {
    return 'Missing python3-gi — install it (e.g. sudo apt install python3-gi) for clean screen share.';
  }
  if (/libX|cannot open .*display|XOpenDisplay/i.test(stderr)) {
    return 'Clean screen share needs an X11 session with a compositor (xfwm4 compositing on).';
  }
  const line = stderr.trim().split('\n').pop() ?? '';
  return line ? `Clean screen share failed: ${line}` : 'Clean screen share stopped unexpectedly.';
}
