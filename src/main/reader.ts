import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { WebContents } from 'electron';
import type { Article } from '../inject/reader';

/**
 * Reader view (Firefox / Safari): pull the article out of a page with Mozilla's
 * Readability and show it as a clean, self-contained page in the same tab — Back
 * returns to the original. The reader page is a data: URL with a strict CSP: only
 * its own small script runs, never anything that came with the article.
 */

const READER_SCRIPT = join(__dirname, '../inject/reader.js');
const WORLD_ID = 1101; // isolated world: the page's own scripts can't see or tamper with ours
const MAX_URL = 1_900_000; // Chromium refuses URLs over 2 MB

let script: string | null = null;

export async function extractArticle(wc: WebContents): Promise<Article | null> {
  script ??= readFileSync(READER_SCRIPT, 'utf8');
  const result = (await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: `${script};BroReader.extract()` }])) as Article | null;
  return result && typeof result.content === 'string' ? result : null;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The reader page as a data: URL, or null if the article is too big for one. */
export function readerUrl(a: Article, source: string): string | null {
  const nonce = randomBytes(16).toString('base64');
  const minutes = Math.max(1, Math.round(a.words / 230));
  let host = '';
  try {
    host = new URL(source).hostname.replace(/^www\./, '');
  } catch {
    /* keep empty */
  }
  const meta = [a.siteName || host, a.byline, `${minutes} min read`].filter(Boolean).map(esc).join(' · ');
  const html = `<!doctype html>
<html lang="${esc(a.lang)}"${a.dir ? ` dir="${esc(a.dir)}"` : ''} data-theme="auto" data-font="serif">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data:; media-src https: http:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(a.title)}</title>
<style nonce="${nonce}">
:root { --size: 20px; --width: 680px; --bg: #fff; --text: #1d1d1f; --muted: #6e6e73; --link: #0a5ad4; --rule: #e5e5ea; }
:root[data-theme="sepia"] { --bg: #f6efe2; --text: #3b2f22; --muted: #7c6a55; --link: #8a4b0f; --rule: #e3d6bf; }
:root[data-theme="dark"] { --bg: #1c1c1e; --text: #e5e5e7; --muted: #98989d; --link: #7ab1ff; --rule: #38383a; }
@media (prefers-color-scheme: dark) {
  :root[data-theme="auto"] { --bg: #1c1c1e; --text: #e5e5e7; --muted: #98989d; --link: #7ab1ff; --rule: #38383a; }
}
html { background: var(--bg); color: var(--text); }
body { margin: 0; padding: 72px 20px 96px; font: var(--size)/1.65 Charter, "Iowan Old Style", Georgia, Cambria, serif; }
:root[data-font="sans"] body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: var(--width); margin: 0 auto; }
header { margin-bottom: 2em; padding-bottom: 1.2em; border-bottom: 1px solid var(--rule); }
.meta { color: var(--muted); font: 14px/1.4 system-ui, sans-serif; margin-bottom: .6em; }
h1 { font-size: 1.9em; line-height: 1.2; margin: 0; }
a { color: var(--link); }
img, video, figure, iframe { max-width: 100%; height: auto; }
figure { margin: 1.5em 0; }
figcaption, small { color: var(--muted); font-size: .8em; }
pre, code { font: .85em/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }
pre { overflow-x: auto; padding: 1em; background: color-mix(in srgb, var(--text) 6%, transparent); border-radius: 8px; }
blockquote { margin: 1.2em 0; padding-left: 1em; border-left: 3px solid var(--rule); color: var(--muted); }
table { border-collapse: collapse; max-width: 100%; display: block; overflow-x: auto; }
td, th { border: 1px solid var(--rule); padding: .3em .6em; }
.bar { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); display: flex; gap: 4px; padding: 5px;
  background: var(--bg); border: 1px solid var(--rule); border-radius: 12px; box-shadow: 0 4px 18px rgba(0,0,0,.12);
  font: 13px system-ui, sans-serif; z-index: 10; }
.bar button, .bar a { border: 0; background: transparent; color: var(--text); padding: 6px 10px; border-radius: 8px; cursor: pointer; font: inherit; text-decoration: none; }
.bar button:hover, .bar a:hover { background: color-mix(in srgb, var(--text) 10%, transparent); }
.bar .sep { width: 1px; background: var(--rule); margin: 4px 2px; }
.sw { width: 18px; height: 18px; padding: 0 !important; border-radius: 50% !important; border: 1px solid var(--rule) !important; align-self: center; }
.sw.light { background: #fff !important; } .sw.sepia { background: #f6efe2 !important; } .sw.dark { background: #1c1c1e !important; }
@media print { .bar { display: none; } }
</style>
</head>
<body>
<nav class="bar" aria-label="Reader settings">
  <a href="${esc(source)}" title="Leave reader view">✕ Exit</a>
  <span class="sep"></span>
  <button data-act="smaller" title="Smaller text">A−</button>
  <button data-act="bigger" title="Bigger text">A+</button>
  <button data-act="font" title="Serif / sans-serif">Aa</button>
  <button data-act="width" title="Narrow / wide column">↔</button>
  <span class="sep"></span>
  <button class="sw light" data-theme="light" title="Light"></button>
  <button class="sw sepia" data-theme="sepia" title="Sepia"></button>
  <button class="sw dark" data-theme="dark" title="Dark"></button>
</nav>
<main>
<header>
  <div class="meta">${meta}</div>
  <h1>${esc(a.title)}</h1>
</header>
<article>${a.content}</article>
</main>
<script nonce="${nonce}">
(() => {
  const root = document.documentElement;
  let size = 20, wide = false;
  document.querySelector('.bar').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.theme) root.dataset.theme = b.dataset.theme;
    const act = b.dataset.act;
    if (act === 'smaller') size = Math.max(14, size - 2);
    if (act === 'bigger') size = Math.min(32, size + 2);
    if (act === 'font') root.dataset.font = root.dataset.font === 'serif' ? 'sans' : 'serif';
    if (act === 'width') wide = !wide;
    root.style.setProperty('--size', size + 'px');
    root.style.setProperty('--width', wide ? '900px' : '680px');
  });
})();
</script>
</body>
</html>`;
  const url = `data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`;
  return url.length > MAX_URL ? null : url;
}
