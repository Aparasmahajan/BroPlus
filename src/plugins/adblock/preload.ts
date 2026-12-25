// YouTube ad shield. A session-level frame preload (registered by AdBlock while
// blocking is on) that runs in every page BEFORE the page's own scripts, and
// only does anything on YouTube.
//
// Why it exists: YouTube serves ads from the same servers as the videos, so
// network filters can't block them; ad breaks are listed in the player's data
// instead. The filter lists' fix ("json-prune" scriptlets) reaches the page via
// an async IPC round trip — after YouTube has already read that data. Here we
// install the pruning straight into the page's world, synchronously, first.
import { contextBridge, ipcRenderer, webFrame } from 'electron';
import { HIDE_CSS, YOUTUBE, pruneAdsInPage, skipLeftoverAds } from '../../inject/youtube-shield';
import { ADS_ALLOWED_HERE } from './channels';

if (YOUTUBE.test(location.hostname) && ipcRenderer.sendSync(ADS_ALLOWED_HERE) !== true) {
  try {
    contextBridge.executeInMainWorld({ func: pruneAdsInPage });
  } catch (e) {
    console.warn('[bro] YouTube ad shield could not start', e);
  }
  webFrame.insertCSS(HIDE_CSS, { cssOrigin: 'user' });
  skipLeftoverAds();
}
