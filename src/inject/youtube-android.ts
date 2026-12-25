// YouTube ad shield for the Android app: bundled into android/app/src/main/assets/youtube.js
// and run by WebView before the page's own scripts (addDocumentStartJavaScript).
import { HIDE_CSS, YOUTUBE, pruneAdsInPage, skipLeftoverAds } from './youtube-shield';

/** m.youtube.com's own ad containers. */
const MOBILE_CSS = `
ytm-promoted-video-renderer, ytm-promoted-sparkles-text-search-renderer, ytm-statement-banner-renderer,
ytm-rich-item-renderer:has(ad-slot-renderer), ytm-rich-section-renderer:has(ytm-statement-banner-renderer),
ytm-enforcement-message-view-model, ytm-paid-content-overlay-renderer { display: none !important; }
`;

if (YOUTUBE.test(location.hostname)) {
  pruneAdsInPage();
  const addCss = () => {
    const style = document.createElement('style');
    style.textContent = HIDE_CSS + MOBILE_CSS;
    (document.head ?? document.documentElement).append(style);
  };
  if (document.documentElement) addCss();
  else new MutationObserver((_m, o) => { if (document.documentElement) { o.disconnect(); addCss(); } }).observe(document, { childList: true });
  skipLeftoverAds();
  // "Watch in the YouTube app" covers the video: press its own Close.
  setInterval(() => {
    document.querySelector('dialog yt-enforcement-message-view-model a[href^="intent:"]')
      ?.closest('dialog')?.querySelector<HTMLElement>('button[aria-label], button')?.click();
  }, 400);
}
