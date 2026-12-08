import { readdirSync, readFileSync } from 'node:fs';
import type { BrowserWindow } from 'electron';

/**
 * Linux screenshot guard (X11), off by default.
 *
 * X11 has no exclude-from-capture, so a screenshot tool reads the whole
 * framebuffer, Bro included. The next best thing is to get out of the frame
 * before it grabs: watch /proc for a screenshot tool starting, hide Bro while it
 * runs (region pickers and save dialogs included), then bring it back without
 * stealing focus. Only NEW pids are inspected each tick, so a scan is one
 * readdir. Best-effort, not a guarantee — a bare C grabber can still win the race.
 *
 * Ported from the StudyOverlay/MWA project (see its docs/LINUX.md).
 */
const POLL_MS = 15;
const SHOW_DELAY_MS = 250; // the tool's last frame may still be in flight
// /proc/<pid>/comm is truncated to 15 chars, hence "xfce4-screensho".
const SHOT_COMMS = new Set([
  'xfce4-screensho', 'gnome-screensho', 'spectacle', 'scrot', 'maim', 'import',
  'xwd', 'ksnip', 'shutter', 'deepin-screensh', 'gscreenshot', 'escrotum', 'mate-screenshot',
]);

export class ScreenshotGuard {
  private timer: NodeJS.Timeout | null = null;
  private showTimer: NodeJS.Timeout | null = null;
  private known = new Set<string>();
  private active = new Set<string>();
  private hiddenByGuard = false;
  /** The windows the guard hid (only those come back). */
  private hidden: BrowserWindow[] = [];

  readonly supported = process.platform === 'linux';

  constructor(private readonly windows: () => BrowserWindow[]) {}

  setEnabled(on: boolean): void {
    if (on) this.start();
    else this.stop();
  }

  private start(): void {
    if (!this.supported || this.timer) return;
    // Seed with tools already running so one open at startup is caught too.
    try {
      for (const n of readdirSync('/proc')) if (this.isPid(n) && this.isShotTool(n)) this.active.add(n);
    } catch {
      /* /proc unreadable — the guard just never fires */
    }
    this.timer = setInterval(() => this.tick(), POLL_MS);
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.showTimer) clearTimeout(this.showTimer);
    this.timer = this.showTimer = null;
    this.known.clear();
    this.active.clear();
    // Turning the guard off must not leave Bro hidden.
    if (this.hiddenByGuard) this.reveal();
  }

  dispose(): void {
    this.stop();
  }

  private isPid(name: string): boolean {
    return name.charCodeAt(0) <= 57 && name.charCodeAt(0) >= 48;
  }

  private read(pid: string, f: string): string {
    try {
      return readFileSync(`/proc/${pid}/${f}`, 'utf8');
    } catch {
      return '';
    }
  }

  private isShotTool(pid: string): boolean {
    const comm = this.read(pid, 'comm').trim();
    if (SHOT_COMMS.has(comm)) return true;
    // flameshot keeps a tray daemon running all day; only its capture verbs count.
    if (comm === 'flameshot') return /\0(gui|full|screen|launcher)(\0|$)/.test(this.read(pid, 'cmdline'));
    return false;
  }

  private tick(): void {
    let pids: string[];
    try {
      pids = readdirSync('/proc');
    } catch {
      return;
    }
    const now = new Set<string>();
    for (const name of pids) {
      if (!this.isPid(name)) continue;
      now.add(name);
      if (!this.known.has(name) && this.isShotTool(name)) this.active.add(name);
    }
    this.known = now;
    for (const pid of this.active) if (!now.has(pid)) this.active.delete(pid);

    if (this.active.size) {
      if (this.showTimer) {
        clearTimeout(this.showTimer);
        this.showTimer = null;
      }
      if (!this.hiddenByGuard) {
        this.hidden = this.windows().filter((w) => !w.isDestroyed() && w.isVisible());
        for (const w of this.hidden) w.hide();
        this.hiddenByGuard = this.hidden.length > 0;
      }
    } else if (this.hiddenByGuard && !this.showTimer) {
      this.showTimer = setTimeout(() => {
        this.showTimer = null;
        if (!this.hiddenByGuard || this.active.size) return;
        this.reveal();
      }, SHOW_DELAY_MS);
    }
  }

  private reveal(): void {
    this.hiddenByGuard = false;
    // showInactive: don't steal focus back from whatever the user is doing. The
    // window's own always-on-top state (overlay mode) survives hide/show.
    for (const w of this.hidden) if (!w.isDestroyed()) w.showInactive();
    this.hidden = [];
  }
}
