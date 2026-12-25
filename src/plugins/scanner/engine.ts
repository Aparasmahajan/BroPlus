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

export interface FetchResult {
  status: number;
  headers: ScanTarget['headers'];
  body: string;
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
  /** Hosts to scan; empty = any host. Mirrors the proxy's scope. */
  scope: string[] = [];

  onUpdate: () => void = () => {};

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
    return { added: this.ingest(target) };
  }

  /** Traffic the proxy captured while you browsed: check in-scope responses passively. */
  observe(ex: HttpExchange): void {
    if (!ex.response) return;
    const host = safeHost(ex.request.url);
    if (!this.inScope(host)) return;
    const body = ex.response.body?.b64 ? decodeBody(ex.response.body.b64) : '';
    const target = targetOf(ex.request.url, { status: ex.response.status, headers: ex.response.headers, body });
    if (target) this.ingest(target);
  }

  private ingest(target: ScanTarget): number {
    let added = 0;
    for (const f of runPassiveChecks(target)) {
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
    this.onUpdate();
  }
}

/** A captured body is text if it decodes as UTF-8; otherwise there is nothing to grep. */
function decodeBody(b64: string): string {
  try {
    const buf = Buffer.from(b64, 'base64');
    const text = buf.toString('utf8');
    return Buffer.from(text, 'utf8').equals(buf) ? text : '';
  } catch {
    return '';
  }
}
