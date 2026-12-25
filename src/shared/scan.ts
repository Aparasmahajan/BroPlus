// The vulnerability scanner's shared vocabulary (research tool). The engine (main
// process), its UI panel and the tests all speak Finding / ScanTarget, so a report
// built in one place reads the same everywhere. Passive checks and report formatting
// live here as pure functions, with no Electron, so they are unit-testable.
import type { Header } from './http-model';

export type Severity = 'high' | 'medium' | 'low' | 'info';

/** One thing worth reporting about one URL. `id` is stable, for de-duplication. */
export interface Finding {
  id: string;
  /** Check slug, e.g. 'missing-csp'. */
  check: string;
  severity: Severity;
  title: string;
  url: string;
  evidence?: string;
  remediation: string;
}

/** A response to look at: from an active scan, or from traffic the proxy captured. */
export interface ScanTarget {
  url: string;
  host: string;
  scheme: 'http' | 'https';
  status: number;
  headers: Header[];
  /** Decoded response body as text ('' for binary or empty). */
  body: string;
}

export const SEVERITIES: Severity[] = ['high', 'medium', 'low', 'info'];
const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

/** Most severe first, then by title — a stable order for the panel and the report. */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.title.localeCompare(b.title));
}

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const out: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) out[f.severity]++;
  return out;
}

// --- Passive checks ------------------------------------------------------------------
// Each reads only the response (no extra request), so running them is safe and repeatable.

const header = (t: ScanTarget, name: string): string | undefined =>
  t.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const headerAll = (t: ScanTarget, name: string): string[] =>
  t.headers.filter(([k]) => k.toLowerCase() === name.toLowerCase()).map(([, v]) => v);
const key = (parts: Array<string | number>) => parts.join('|');

type Check = (t: ScanTarget) => Finding[];

const checks: Check[] = [
  // --- Security response headers ---
  (t) => (header(t, 'content-security-policy') ? [] : [{
    id: key(['missing-csp', t.host]), check: 'missing-csp', severity: 'medium',
    title: 'No Content-Security-Policy', url: t.url,
    remediation: 'Send a Content-Security-Policy header to limit where scripts and other resources may load from.',
  }]),
  (t) => {
    if (t.scheme !== 'https') return [];
    const hsts = header(t, 'strict-transport-security');
    if (!hsts) return [{
      id: key(['missing-hsts', t.host]), check: 'missing-hsts', severity: 'medium',
      title: 'No HTTP Strict-Transport-Security', url: t.url,
      remediation: 'Send Strict-Transport-Security with a long max-age so browsers refuse to talk to this host over plain HTTP.',
    }];
    const age = Number(/max-age=(\d+)/i.exec(hsts)?.[1] ?? 0);
    return age >= 15_552_000 ? [] : [{
      id: key(['weak-hsts', t.host]), check: 'weak-hsts', severity: 'low',
      title: 'Short HSTS max-age', url: t.url, evidence: hsts,
      remediation: 'Use a max-age of at least 180 days (15552000 seconds).',
    }];
  },
  (t) => {
    const xfo = header(t, 'x-frame-options');
    const csp = header(t, 'content-security-policy') ?? '';
    return xfo || /frame-ancestors/i.test(csp) ? [] : [{
      id: key(['clickjacking', t.host]), check: 'clickjacking', severity: 'medium',
      title: 'No clickjacking protection', url: t.url,
      remediation: "Set a CSP frame-ancestors directive (or X-Frame-Options) so the page can't be framed by other sites.",
    }];
  },
  (t) => /nosniff/i.test(header(t, 'x-content-type-options') ?? '') ? [] : [{
    id: key(['missing-nosniff', t.host]), check: 'missing-nosniff', severity: 'low',
    title: 'No X-Content-Type-Options: nosniff', url: t.url,
    remediation: 'Send X-Content-Type-Options: nosniff so the browser does not MIME-sniff responses.',
  }],
  (t) => header(t, 'referrer-policy') ? [] : [{
    id: key(['missing-referrer-policy', t.host]), check: 'missing-referrer-policy', severity: 'info',
    title: 'No Referrer-Policy', url: t.url,
    remediation: 'Send a Referrer-Policy (e.g. strict-origin-when-cross-origin) to control what is leaked in the Referer header.',
  }],
  // --- Version / technology disclosure ---
  (t) => {
    const out: Finding[] = [];
    const server = header(t, 'server');
    if (server && /\d/.test(server)) out.push({
      id: key(['server-version', t.host, server]), check: 'server-version', severity: 'low',
      title: 'Server version disclosed', url: t.url, evidence: `Server: ${server}`,
      remediation: 'Drop the version from the Server header so its known weaknesses are not advertised.',
    });
    const powered = header(t, 'x-powered-by');
    if (powered) out.push({
      id: key(['powered-by', t.host, powered]), check: 'powered-by', severity: 'low',
      title: 'Technology disclosed in X-Powered-By', url: t.url, evidence: `X-Powered-By: ${powered}`,
      remediation: 'Remove the X-Powered-By header.',
    });
    return out;
  },
  // --- Cookies ---
  (t) => headerAll(t, 'set-cookie').flatMap((c) => {
    const name = c.split('=')[0]?.trim() || 'cookie';
    const attrs = c.toLowerCase();
    const out: Finding[] = [];
    if (t.scheme === 'https' && !/;\s*secure/.test(attrs)) out.push({
      id: key(['cookie-insecure', t.host, name]), check: 'cookie-insecure', severity: 'medium',
      title: `Cookie without Secure: ${name}`, url: t.url, evidence: c.slice(0, 120),
      remediation: 'Add the Secure attribute so the cookie is never sent over plain HTTP.',
    });
    if (!/;\s*httponly/.test(attrs)) out.push({
      id: key(['cookie-nohttponly', t.host, name]), check: 'cookie-nohttponly', severity: 'low',
      title: `Cookie readable by scripts: ${name}`, url: t.url, evidence: c.slice(0, 120),
      remediation: 'Add HttpOnly so JavaScript (and thus XSS) cannot read the cookie.',
    });
    if (!/;\s*samesite/.test(attrs)) out.push({
      id: key(['cookie-nosamesite', t.host, name]), check: 'cookie-nosamesite', severity: 'low',
      title: `Cookie without SameSite: ${name}`, url: t.url, evidence: c.slice(0, 120),
      remediation: 'Set SameSite (Lax or Strict) to reduce cross-site request forgery.',
    });
    return out;
  }),
  // --- Body signals ---
  (t) => {
    if (t.scheme !== 'https' || !t.body) return [];
    const m = /\b(?:src|href|action)\s*=\s*["']?(http:\/\/[^"'\s>]+)/i.exec(t.body);
    return m ? [{
      id: key(['mixed-content', t.host]), check: 'mixed-content', severity: 'medium',
      title: 'Mixed content on an HTTPS page', url: t.url, evidence: m[1].slice(0, 120),
      remediation: 'Load every subresource over HTTPS; a plain-HTTP one can be tampered with in transit.',
    }] : [];
  },
  (t) => {
    if (!t.body) return [];
    const leak = /(SQL syntax.*MySQL|ORA-\d{5}|PostgreSQL.*ERROR|Traceback \(most recent call last\)|java\.lang\.[A-Za-z.]+Exception|<b>Warning<\/b>:.*on line|Index of \/)/i.exec(t.body);
    return leak ? [{
      id: key(['info-leak', t.host, leak[0].slice(0, 24)]), check: 'info-leak', severity: 'high',
      title: 'Error or listing leaks internals', url: t.url, evidence: leak[0].slice(0, 120),
      remediation: 'Return a generic error page and turn off directory listing; never show stack traces or SQL errors to clients.',
    }] : [];
  },
];

/** Run every passive check over one response. */
export function runPassiveChecks(t: ScanTarget): Finding[] {
  return checks.flatMap((c) => c(t));
}

// --- Report formatting ---------------------------------------------------------------

export function reportMarkdown(findings: Finding[], target: string): string {
  const sorted = sortFindings(findings);
  const n = countBySeverity(sorted);
  const lines = [
    `# Scan report — ${target}`,
    '',
    `Generated ${new Date().toISOString()}.`,
    '',
    `**${sorted.length} findings** — ${n.high} high, ${n.medium} medium, ${n.low} low, ${n.info} info.`,
    '',
  ];
  for (const f of sorted) {
    lines.push(`## [${f.severity.toUpperCase()}] ${f.title}`, '', `- URL: ${f.url}`);
    if (f.evidence) lines.push(`- Evidence: \`${f.evidence.replace(/`/g, "'")}\``);
    lines.push(`- Remediation: ${f.remediation}`, '');
  }
  return lines.join('\n');
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export function reportHtml(findings: Finding[], target: string): string {
  const sorted = sortFindings(findings);
  const n = countBySeverity(sorted);
  const rows = sorted.map((f) =>
    `<tr class="${f.severity}"><td>${f.severity}</td><td>${esc(f.title)}</td><td>${esc(f.url)}</td>` +
    `<td>${f.evidence ? esc(f.evidence) : ''}</td><td>${esc(f.remediation)}</td></tr>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Scan report — ${esc(target)}</title>
<style>body{font:14px system-ui;margin:2rem;color:#111}table{border-collapse:collapse;width:100%}
td,th{border:1px solid #ccc;padding:6px 8px;text-align:left;vertical-align:top}
.high td:first-child{color:#b00020;font-weight:700}.medium td:first-child{color:#b5651d;font-weight:700}
.low td:first-child{color:#7a7a00}.info td:first-child{color:#555}</style></head>
<body><h1>Scan report — ${esc(target)}</h1>
<p>Generated ${new Date().toISOString()}. <b>${sorted.length} findings</b> — ${n.high} high, ${n.medium} medium, ${n.low} low, ${n.info} info.</p>
<table><thead><tr><th>Severity</th><th>Finding</th><th>URL</th><th>Evidence</th><th>Remediation</th></tr></thead>
<tbody>${rows}</tbody></table></body></html>`;
}
