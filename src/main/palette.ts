import { join } from 'node:path';
import { WebContentsView, webContents, type BrowserWindow, type WebContents } from 'electron';
import { Event, type PaletteMode } from '../shared/ipc-contract';

const PALETTE_HTML = join(__dirname, '../ui/palette.html');
const WIDTH = 640;
const HEIGHT = 460;
const TOP = 40; // drops down over the toolbar, like Chrome's tab search

/**
 * The floating search box shared by the command palette (Vivaldi / Arc: every
 * command, tab, bookmark and history entry in one place) and tab search
 * (Chrome). A transparent view laid over everything; it hides when it loses focus.
 */
export class Palette {
  private view: WebContentsView | null = null;
  private ready = false;
  private pending: PaletteMode | null = null;

  constructor(
    private win: BrowserWindow,
    private preload: string,
    private onWebContents: (wc: WebContents) => void,
    /** Where focus goes when the palette closes (the active tab). */
    private refocus: () => void,
  ) {}

  /** Is this the palette's own page? */
  owns(wc: WebContents): boolean {
    return this.view?.webContents === wc;
  }

  /** The window is closing. */
  destroy(): void {
    try { this.view?.webContents.close(); } catch { /* gone */ }
    this.view = null;
  }

  get visible(): boolean {
    return !!this.view?.getVisible();
  }

  show(mode: PaletteMode): void {
    const v = this.ensure();
    this.place();
    this.win.contentView.addChildView(v); // on top of tabs, panels and overlays
    v.setVisible(true);
    v.webContents.focus();
    if (this.ready) v.webContents.send(Event.PaletteOpen, mode);
    else this.pending = mode;
  }

  toggle(mode: PaletteMode): void {
    if (this.visible) this.hide();
    else this.show(mode);
  }

  /** `refocus` false when focus already went somewhere the user clicked. */
  hide(refocus = true): void {
    if (!this.visible) return;
    const own = this.view!.webContents;
    this.view!.setVisible(false);
    if (!refocus) return;
    // The command it ran may focus something itself (e.g. the address bar): only
    // hand focus back to the page if it's still sitting in the hidden palette.
    setTimeout(() => {
      const f = webContents.getFocusedWebContents();
      if (!f || f === own) this.refocus();
    }, 60);
  }

  /** Window resized: keep it centred. */
  place(): void {
    if (!this.view) return;
    const [w, h] = this.win.getContentSize();
    const width = Math.min(WIDTH, w - 32);
    const height = Math.min(HEIGHT, h - TOP - 16);
    this.view.setBounds({ x: Math.round((w - width) / 2), y: TOP, width, height });
  }

  private ensure(): WebContentsView {
    if (this.view) return this.view;
    const v = new WebContentsView({
      webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    v.setBackgroundColor('#00000000'); // the page draws its own rounded card + shadow
    const wc = v.webContents;
    this.onWebContents(wc);
    wc.on('blur', () => {
      // Clicking anywhere else in Bro closes it (a beat later, so a click inside isn't mistaken
      // for leaving). Switching to another app leaves it open for when you come back.
      setTimeout(() => {
        if (this.visible && !wc.isFocused() && this.win.isFocused()) this.hide(false);
      }, 80);
    });
    wc.once('did-finish-load', () => {
      this.ready = true;
      if (this.pending) wc.send(Event.PaletteOpen, this.pending);
      this.pending = null;
    });
    void wc.loadFile(PALETTE_HTML);
    this.view = v;
    return v;
  }
}
