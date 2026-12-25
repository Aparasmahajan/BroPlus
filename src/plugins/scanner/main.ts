// scanner — SURFACE plugin (research vulnerability scanner). Contributes the 'scan'
// mode + panel. Actively scans hosts you have authorized, and passively checks the
// traffic the proxy captures as you browse. Depends on `proxy` (for capture) and `diff`.
import { dialog, net, type IncomingMessage } from 'electron';
import { writeFile } from 'node:fs/promises';
import type { BroPlugin, MainContext } from '../../core/plugin';
import type { ProxyService } from '../../shared/services';
import { reportHtml, reportMarkdown } from '../../shared/scan';
import { diffLines } from '../diff';
import { ScanEngine, type FetchResult, safeHost } from './engine';

const MAX_BODY = 512 * 1024; // enough to see headers, forms and error pages, without holding whole downloads

const plugin: BroPlugin = {
  manifest: {
    id: 'scanner',
    title: 'Vulnerability scanner',
    description:
      'Research scanner: passive checks over authorized traffic (security headers, cookies, mixed content, info leaks) with an exportable report. Scans only hosts YOU mark authorized.',
    dependsOn: ['proxy', 'diff'],
    surface: { mode: 'scan', label: 'Scan', html: 'scanner.html' },
  },

  registerMain(ctx: MainContext): void {
    // Fetch through the shared session (so scans carry the user's cookies and ride the proxy when it
    // runs). net.request with redirect:'manual' surfaces a 3xx's status + Location — session.fetch
    // would hide them behind an opaque response, which open-redirect detection needs to see.
    const fetchUrl = (url: string): Promise<FetchResult> =>
      new Promise((resolve, reject) => {
        const req = net.request({ url, session: ctx.session, useSessionCookies: true, redirect: 'manual' });
        const timer = setTimeout(() => {
          try {
            req.abort();
          } catch {
            /* already done */
          }
          reject(new Error('timed out'));
        }, 15_000);
        const toHeaders = (h: Record<string, string | string[]>): [string, string][] => {
          const out: [string, string][] = [];
          for (const [k, v] of Object.entries(h)) {
            if (Array.isArray(v)) v.forEach((x) => out.push([k, String(x)]));
            else if (v != null) out.push([k, String(v)]);
          }
          return out;
        };
        // A 3xx in manual mode arrives as 'redirect' (and is not followed): capture it as the response.
        req.on('redirect', (status: number, _method: string, redirectUrl: string, responseHeaders: Record<string, string | string[]>) => {
          clearTimeout(timer);
          try {
            req.abort();
          } catch {
            /* already done */
          }
          const headers = toHeaders(responseHeaders);
          if (!headers.some(([k]) => k.toLowerCase() === 'location')) headers.push(['location', redirectUrl]);
          resolve({ status, headers, body: '' });
        });
        req.on('response', (res: IncomingMessage) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            if (size < MAX_BODY) {
              chunks.push(c);
              size += c.length;
            }
          });
          res.on('end', () => {
            clearTimeout(timer);
            const buf = Buffer.concat(chunks).subarray(0, MAX_BODY);
            const body = Buffer.from(buf.toString('utf8'), 'utf8').equals(buf) ? buf.toString('utf8') : '';
            resolve({ status: res.statusCode ?? 0, headers: toHeaders(res.headers as Record<string, string | string[]>), body });
          });
          res.on('error', (e: Error) => {
            clearTimeout(timer);
            reject(e);
          });
        });
        req.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        req.end();
      });

    const engine = new ScanEngine(fetchUrl);
    // Passive pass: watch what the proxy captures while browsing an in-scope host.
    const proxy = ctx.lookup<ProxyService>('proxy');
    proxy?.onExchange((ex) => engine.observe(ex));

    const state = () => ({
      findings: engine.list(),
      scope: engine.scope,
      authorized: [...new Set(engine.list().map((f) => safeHost(f.url)))].filter((h) => engine.isAuthorized(h)),
      proxyRunning: !!proxy?.running,
      hasBaseline: engine.hasBaseline(),
      changes: engine.changes(),
      crawling: engine.isCrawling(),
    });
    // Broadcast the whole state on every change, so the panel re-renders from one source of truth
    // (no dependence on event ordering, which matters when its view is hidden/throttled).
    const broadcast = () => ctx.sendToUi('scan:changed', state());
    engine.onUpdate = broadcast;
    engine.onCrawl = (p) => ctx.sendToUi('scan:crawl', p);

    ctx.ipc.handle('scan:state', () => state());
    ctx.ipc.handle('scan:run', (_e, url: string) => engine.scan(String(url)));
    ctx.ipc.handle('scan:crawl', (_e, p: { url: string; maxPages?: number; maxDepth?: number }) => {
      const opts: { maxPages?: number; maxDepth?: number } = {};
      if (Number.isFinite(p.maxPages)) opts.maxPages = Math.max(1, Math.min(200, Number(p.maxPages)));
      if (Number.isFinite(p.maxDepth)) opts.maxDepth = Math.max(0, Math.min(6, Number(p.maxDepth)));
      return engine.crawl(String(p.url), opts);
    });
    ctx.ipc.on('scan:crawl-stop', () => engine.stopCrawl());
    ctx.ipc.handle('scan:probe', (_e, url: string) => engine.probe(String(url)));
    ctx.ipc.handle('scan:authorized', (_e, host: string) => engine.isAuthorized(String(host)));
    ctx.ipc.on('scan:authorize', (_e, p: { host: string; on: boolean }) => engine.authorize(String(p.host), !!p.on));
    ctx.ipc.on('scan:scope-set', (_e, scope: string[]) => {
      engine.scope = Array.isArray(scope) ? scope.map(String) : [];
    });
    ctx.ipc.on('scan:clear', () => engine.clear());
    ctx.ipc.handle('scan:baseline', () => {
      const count = engine.setBaseline();
      broadcast(); // let the panel learn hasBaseline + the (empty) changes at once
      return { count };
    });
    ctx.ipc.handle('scan:changes', () => engine.changes());

    ctx.ipc.handle('scan:export', async (_e, format: 'json' | 'md' | 'html' | 'diff') => {
      const findings = engine.list();
      if (!findings.length && format !== 'diff') return { error: 'Nothing to export yet.' };
      const label = engine.scope.join(', ') || 'all captured hosts';
      const name = { json: 'scan-report.json', md: 'scan-report.md', html: 'scan-report.html', diff: 'scan-diff.txt' }[format] ?? 'scan-report.txt';
      let text: string;
      if (format === 'diff') {
        if (!engine.hasBaseline()) return { error: 'Set a baseline first, then scan again and export the diff.' };
        const before = reportMarkdown(engine.baselineFindings(), `${label} (baseline)`);
        const after = reportMarkdown(findings, `${label} (current)`);
        text = diffLines(before, after)
          .map((l) => (l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  ') + l.text)
          .join('\n');
      } else {
        text =
          format === 'json' ? JSON.stringify({ target: label, generated: new Date().toISOString(), findings }, null, 2)
          : format === 'html' ? reportHtml(findings, label)
          : reportMarkdown(findings, label);
      }
      const win = ctx.win;
      const picked = win ? await dialog.showSaveDialog(win, { defaultPath: name }) : await dialog.showSaveDialog({ defaultPath: name });
      if (picked.canceled || !picked.filePath) return { canceled: true };
      await writeFile(picked.filePath, text, 'utf8');
      return { saved: picked.filePath };
    });
  },
};

export default plugin;
