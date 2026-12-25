// Scanner engine (research tool). Two ways in: it actively fetches a target you have
// marked authorized and runs the passive checks on the reply, and it watches the traffic
// the proxy captures as you browse an in-scope host and checks that too. Findings are
// de-duplicated and kept in memory until cleared. Active requests are the sensitive part,
// so the engine refuses to make one unless its host has been authorized for this session.
//
// This is deliberately passive-only for now: it looks at responses, it does not inject
// payloads. Active probing is a later, separately gated step (see ROADMAP).
import type { HttpExchange } from '../../shared/http-model';
import { type Finding, type ScanTarget, runPassiveChecks } from '../../shared/scan';
import { libraryFindings } from './libs';
import { base64ToText, randomToken } from './rand';
import {
  PROBE_MARKER_HOST,
  buildTestUrl,
  injectionPoints,
  isOpenRedirect,
  looksLikeSqlError,
  redirectFinding,
  reflectsMarkup,
  sqliFinding,
  xssFinding,
} from './probe';

const MAX_POINTS = 6; // injection points probed per request
const MAX_PARAMS = 10; // parameters fuzzed per point

export interface FetchResult {
  status: number;
  headers: ScanTarget['headers'];
  body: string;
}

const MAX_SCRIPTS = 12; // cap the subresource fetches one scan makes

/** The src of every <script src="…"> in an HTML body, resolved against the page URL. */
export function scriptSources(pageUrl: string, body: string): string[] {
  const out = new Set<string>();
  const re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) && out.size < MAX_SCRIPTS * 2) {
    try {
      const u = new URL(m[1], pageUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.add(u.href);
    } catch {
      /* skip a malformed src */
    }
  }
  return [...out].slice(0, MAX_SCRIPTS);
}

const looksLikeJs = (url: string, contentType?: string): boolean =>
  /javascript|ecmascript/i.test(contentType ?? '') || /\.m?js(\?|$)/i.test(url);

/** The href of every <a> in an HTML body, resolved against the page URL, fragments dropped. */
export function pageLinks(pageUrl: string, body: string): string[] {
  const out = new Set<string>();
  const re = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith('#') || /^(?:mailto|tel|javascript|data):/i.test(raw)) continue;
    try {
      const u = new URL(raw, pageUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      u.hash = '';
      out.add(u.href);
    } catch {
      /* skip a malformed href */
    }
  }
  return [...out];
}

/** A tiny robots.txt reader: the Disallow prefixes that apply to everyone (User-agent: *). */
export function parseRobots(text: string): { disallow: string[] } {
  const disallow: string[] = [];
  let applies = false;
  for (const line of text.split('\n')) {
    const clean = line.replace(/#.*/, '').trim();
    const m = /^(user-agent|disallow)\s*:\s*(.*)$/i.exec(clean);
    if (!m) continue;
    if (m[1].toLowerCase() === 'user-agent') applies = m[2].trim() === '*';
    else if (applies && m[2].trim()) disallow.push(m[2].trim());
  }
  return { disallow };
}

const robotsAllows = (robots: { disallow: string[] } | null, url: string): boolean => {
  if (!robots) return true;
  try {
    const path = new URL(url).pathname;
    return !robots.disallow.some((d) => path.startsWith(d));
  } catch {
    return true;
  }
};

/** Drop the fragment so two links to the same page aren't crawled twice. */
const normalizeUrl = (url: string): string => {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface CrawlOptions {
  maxPages: number;
  maxDepth: number;
  /** Follow links only on the start host (safest). Off also needs each other host authorized + in scope. */
  sameHostOnly: boolean;
  respectRobots: boolean;
  /** Pause between page fetches, to stay polite. */
  delayMs: number;
}

export const DEFAULT_CRAWL: CrawlOptions = { maxPages: 25, maxDepth: 2, sameHostOnly: true, respectRobots: true, delayMs: 150 };

export interface CrawlProgress {
  running: boolean;
  done: number;
  queued: number;
  current: string;
}

export function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function targetOf(url: string, res: FetchResult): ScanTarget | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return { url, host: u.host, scheme: u.protocol === 'https:' ? 'https' : 'http', status: res.status, headers: res.headers, body: res.body };
}

export class ScanEngine {
  private findings: Finding[] = [];
  private authorized = new Set<string>();
  private baseline: Finding[] | null = null;
  private crawling = false;
  private stopFlag = false;
  private observed = new Set<string>();
  /** Hosts to scan; empty = any host. Mirrors the proxy's scope. */
  scope: string[] = [];

  onUpdate: () => void = () => {};
  onCrawl: (p: CrawlProgress) => void = () => {};

  /** `fetchUrl` is injected so the engine stays free of Electron (ride the user's session in main.ts). */
  constructor(private fetchUrl: (url: string) => Promise<FetchResult>) {}

  inScope(host: string): boolean {
    if (!host) return false;
    return this.scope.length === 0 || this.scope.some((s) => s && host.includes(s));
  }

  isAuthorized(host: string): boolean {
    return this.authorized.has(host);
  }

  /** Confirm (or withdraw) that you are allowed to actively test a host. */
  authorize(host: string, on: boolean): void {
    if (on) this.authorized.add(host);
    else this.authorized.delete(host);
  }

  /** Actively fetch a URL you have authorized and check the reply. Returns new-finding count or an error. */
  async scan(url: string): Promise<{ added: number } | { error: string }> {
    const host = safeHost(url);
    if (!host) return { error: 'That is not a valid http(s) URL.' };
    if (!this.inScope(host)) return { error: `${host} is out of scope. Add it to the scope, or clear the scope.` };
    if (!this.isAuthorized(host)) return { error: `Confirm you are authorized to test ${host} before scanning it.` };
    let res: FetchResult;
    try {
      res = await this.fetchUrl(url);
    } catch (e) {
      return { error: `Could not reach ${url}: ${e instanceof Error ? e.message : String(e)}` };
    }
    const target = targetOf(url, res);
    if (!target) return { error: 'That is not a valid http(s) URL.' };
    let added = this.checkPage(target);
    // Follow the page's scripts to spot outdated libraries (CDN subresources included).
    for (const src of scriptSources(url, res.body)) {
      try {
        added += this.checkScript(src, await this.fetchUrl(src));
      } catch {
        /* a script we couldn't fetch is simply skipped */
      }
    }
    return { added };
  }

  /**
   * Walk an authorized, in-scope site from a start URL, checking each page (and its scripts) as it
   * goes. Stays within the authorization gate: a link is followed only to a host that is both in
   * scope and authorized. Polite by default (robots.txt, a small delay, page/depth caps).
   */
  async crawl(startUrl: string, options: Partial<CrawlOptions> = {}): Promise<{ pages: number; added: number } | { error: string }> {
    const opts = { ...DEFAULT_CRAWL, ...options };
    const startHost = safeHost(startUrl);
    if (!startHost) return { error: 'That is not a valid http(s) URL.' };
    if (!this.inScope(startHost)) return { error: `${startHost} is out of scope.` };
    if (!this.isAuthorized(startHost)) return { error: `Confirm you are authorized to test ${startHost} before crawling it.` };
    if (this.crawling) return { error: 'A crawl is already running.' };

    this.crawling = true;
    this.stopFlag = false;
    let robots: { disallow: string[] } | null = null;
    if (opts.respectRobots) {
      try {
        const r = await this.fetchUrl(new URL('/robots.txt', startUrl).href);
        if (r.status === 200) robots = parseRobots(r.body);
      } catch {
        /* no robots.txt — proceed */
      }
    }

    const seen = new Set<string>([normalizeUrl(startUrl)]);
    const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];
    let pages = 0;
    let added = 0;
    try {
      while (queue.length && pages < opts.maxPages && !this.stopFlag) {
        const { url, depth } = queue.shift()!;
        this.onCrawl({ running: true, done: pages, queued: queue.length, current: url });
        let res: FetchResult;
        try {
          res = await this.fetchUrl(url);
        } catch {
          continue; // a page we couldn't fetch is skipped
        }
        pages++;
        const target = targetOf(url, res);
        if (!target) continue;
        added += this.checkPage(target);
        for (const src of scriptSources(url, res.body)) {
          try {
            added += this.checkScript(src, await this.fetchUrl(src));
          } catch {
            /* skip an unreachable script */
          }
        }
        if (depth < opts.maxDepth) {
          for (const link of pageLinks(url, res.body)) {
            const host = safeHost(link);
            const allowedHost = opts.sameHostOnly ? host === startHost : this.inScope(host) && this.isAuthorized(host);
            if (!allowedHost || !robotsAllows(robots, link)) continue;
            const norm = normalizeUrl(link);
            if (seen.has(norm) || seen.size > opts.maxPages * 10) continue;
            seen.add(norm);
            queue.push({ url: link, depth: depth + 1 });
          }
        }
        if (opts.delayMs && queue.length && !this.stopFlag) await sleep(opts.delayMs);
      }
    } finally {
      this.crawling = false;
      this.onCrawl({ running: false, done: pages, queued: 0, current: '' });
    }
    return { pages, added };
  }

  stopCrawl(): void {
    this.stopFlag = true;
  }

  /**
   * ACTIVE probing: send crafted inputs to the URL's parameters (and its GET forms) to confirm
   * reflected XSS, SQL errors and open redirects. This sends attack-shaped payloads, so it is gated
   * on authorization + scope just like scan(), and runs only when explicitly called — never from
   * observe() or crawl(). Payloads are benign markers.
   */
  async probe(url: string): Promise<{ tests: number; added: number } | { error: string }> {
    const host = safeHost(url);
    if (!host) return { error: 'That is not a valid http(s) URL.' };
    if (!this.inScope(host)) return { error: `${host} is out of scope.` };
    if (!this.isAuthorized(host)) return { error: `Confirm you are authorized to test ${host} before probing it.` };

    let pageBody = '';
    try {
      pageBody = (await this.fetchUrl(url)).body;
    } catch {
      /* probe the URL's own params even if the page itself won't load */
    }
    const points = injectionPoints(url, pageBody).slice(0, MAX_POINTS);
    if (!points.length) {
      return { error: 'No parameters to probe. Point at a URL with a query string (e.g. ?q=…) or a page with a GET form.' };
    }

    const token = 'broxss' + randomToken();
    let tests = 0;
    let added = 0;
    const fetchSafe = async (u: string): Promise<FetchResult | null> => {
      try {
        return await this.fetchUrl(u);
      } catch {
        return null;
      }
    };

    for (const point of points) {
      for (const name of point.params.slice(0, MAX_PARAMS)) {
        // Reflected XSS: does an angle-bracketed marker come back unencoded?
        const xss = await fetchSafe(buildTestUrl(point, name, `'"><${token}>`));
        tests++;
        if (xss && reflectsMarkup(xss.body, token)) added += this.record([xssFinding(buildTestUrl(point, name, 'bro'), name)]);

        // Error-based SQLi: a quote raises a DB error that a benign value does not.
        const benign = await fetchSafe(buildTestUrl(point, name, 'bro'));
        const quoted = await fetchSafe(buildTestUrl(point, name, "bro'"));
        tests++;
        if (quoted && looksLikeSqlError(quoted.body) && !(benign && looksLikeSqlError(benign.body))) {
          added += this.record([sqliFinding(buildTestUrl(point, name, 'bro'), name)]);
        }

        // Open redirect: does the parameter send us to an external marker host?
        const redirUrl = buildTestUrl(point, name, `https://${PROBE_MARKER_HOST}/`);
        const redir = await fetchSafe(redirUrl);
        tests++;
        if (redir && isOpenRedirect(redir.status, redir.headers, PROBE_MARKER_HOST)) {
          added += this.record([redirectFinding(buildTestUrl(point, name, 'bro'), name)]);
        }
      }
    }
    return { tests, added };
  }

  isCrawling(): boolean {
    return this.crawling;
  }

  /**
   * Passively check one URL seen while browsing (Android: a request the in-app browser made). Scope-
   * gated only, like the desktop proxy's passive pass — no active payloads, so no authorization gate.
   * Each URL is fetched and checked once; a script URL gets the library check, a page the full passive
   * set. Returns how many new findings it added.
   */
  async observeUrl(url: string): Promise<{ added: number }> {
    const host = safeHost(url);
    if (!host || !this.inScope(host)) return { added: 0 };
    const norm = url.split('#')[0];
    if (this.observed.has(norm)) return { added: 0 };
    this.observed.add(norm);
    let res: FetchResult;
    try {
      res = await this.fetchUrl(url);
    } catch {
      return { added: 0 };
    }
    const contentType = res.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    if (looksLikeJs(url, contentType)) return { added: this.checkScript(url, res) };
    const target = targetOf(url, res);
    return { added: target ? this.checkPage(target) : 0 };
  }

  /** Traffic the proxy captured while you browsed: check in-scope responses passively. */
  observe(ex: HttpExchange): void {
    if (!ex.response) return;
    const host = safeHost(ex.request.url);
    if (!this.inScope(host)) return;
    const contentType = ex.response.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const body = ex.response.body?.b64 ? decodeBody(ex.response.body.b64) : '';
    if (looksLikeJs(ex.request.url, contentType)) {
      this.checkScript(ex.request.url, { status: ex.response.status, headers: ex.response.headers, body });
      return;
    }
    const target = targetOf(ex.request.url, { status: ex.response.status, headers: ex.response.headers, body });
    if (target) this.checkPage(target);
  }

  /** Full checks for a page: response headers, cookies, body signals, and its own library banners. */
  private checkPage(target: ScanTarget): number {
    return this.record([...runPassiveChecks(target), ...libraryFindings(target.url, target.body)]);
  }

  /** A script subresource: only the outdated-library check, so a CDN host isn't flagged for headers. */
  private checkScript(url: string, res: FetchResult): number {
    return this.record(libraryFindings(url, res.body));
  }

  /** Merge findings from elsewhere (e.g. a nuclei run) into the list, de-duplicated. */
  addFindings(findings: Finding[]): number {
    return this.record(findings);
  }

  private record(findings: Finding[]): number {
    let added = 0;
    for (const f of findings) {
      if (this.findings.some((x) => x.id === f.id)) continue;
      this.findings.push(f);
      added++;
    }
    if (added) this.onUpdate();
    return added;
  }

  list(): Finding[] {
    return this.findings;
  }

  clear(): void {
    this.findings = [];
    this.observed.clear();
    this.onUpdate();
  }

  // --- scan-to-scan comparison -------------------------------------------------
  /** Remember the current findings as the "before" to compare later scans against. */
  setBaseline(): number {
    this.baseline = [...this.findings];
    return this.baseline.length;
  }

  hasBaseline(): boolean {
    return this.baseline !== null;
  }

  baselineFindings(): Finding[] {
    return this.baseline ?? [];
  }

  /** What changed since the baseline: findings that are new, and ones that are gone. */
  changes(): { added: Finding[]; fixed: Finding[] } {
    if (!this.baseline) return { added: [], fixed: [] };
    const baseIds = new Set(this.baseline.map((f) => f.id));
    const nowIds = new Set(this.findings.map((f) => f.id));
    return {
      added: this.findings.filter((f) => !baseIds.has(f.id)),
      fixed: this.baseline.filter((f) => !nowIds.has(f.id)),
    };
  }
}

/** A captured body is text if it decodes as UTF-8; otherwise there is nothing to grep. */
function decodeBody(b64: string): string {
  return base64ToText(b64);
}
