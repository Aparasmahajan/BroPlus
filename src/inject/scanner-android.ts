// BroPlus scanner, bundled for the Android app. The whole detection engine (passive checks, library
// CVEs, crawler, active probes) runs here in a hidden WebView; Kotlin does the HTTP (OkHttp, so no
// CORS) and drives the engine. This file is the only thing the app's WebView loads, and it exposes
// a small global API in both directions.
//
// Kotlin → JS:  BroScan.authorize/setScope/scan/crawl/probe/clear/list
// JS → Kotlin:  AndroidScan.fetch(reqId, url)   — do the request, then call __scanResolve(reqId,json)
//               AndroidScan.onFindings(json)     — the current findings, on every change
//               AndroidScan.onProgress(json)      — crawl progress {running,done,queued,current}
import { ScanEngine, type FetchResult } from '../plugins/scanner/engine';

declare global {
  interface Window {
    AndroidScan: {
      fetch(reqId: string, url: string): void;
      onFindings(json: string): void;
      onProgress(json: string): void;
    };
    BroScan: unknown;
    __scanResolve: (reqId: string, json: string) => void;
  }
}

const bridge = window.AndroidScan;
const pending = new Map<string, (r: FetchResult | { error: string }) => void>();
let counter = 0;

// Kotlin calls this with the fetched response (or an {error}).
window.__scanResolve = (reqId, json) => {
  const resolve = pending.get(reqId);
  if (!resolve) return;
  pending.delete(reqId);
  try {
    resolve(JSON.parse(json));
  } catch {
    resolve({ error: 'bad response from host' });
  }
};

const fetchUrl = (url: string): Promise<FetchResult> =>
  new Promise((resolve, reject) => {
    const id = 'r' + counter++;
    pending.set(id, (r) => ('error' in r ? reject(new Error(r.error)) : resolve(r)));
    bridge.fetch(id, url);
  });

const engine = new ScanEngine(fetchUrl);
engine.onUpdate = () => bridge.onFindings(JSON.stringify(engine.list()));
engine.onCrawl = (p) => bridge.onProgress(JSON.stringify(p));

// The API Kotlin calls via evaluateJavascript. Async methods return a Promise; Kotlin awaits the
// result through a WebMessage/值 callback, but the findings also stream via onFindings.
window.BroScan = {
  authorize: (host: string, on: boolean) => engine.authorize(host, !!on),
  setScope: (csv: string) => {
    engine.scope = csv ? csv.split(',').map((s) => s.trim()).filter(Boolean) : [];
  },
  scan: (url: string) => engine.scan(url),
  crawl: (url: string, maxPages: number, maxDepth: number) => engine.crawl(url, { maxPages, maxDepth }),
  probe: (url: string) => engine.probe(url),
  stopCrawl: () => engine.stopCrawl(),
  clear: () => engine.clear(),
  list: () => JSON.stringify(engine.list()),
};
