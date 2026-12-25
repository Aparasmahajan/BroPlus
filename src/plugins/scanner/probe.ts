// Active probes (research tool). Unlike the passive checks, these send crafted inputs to a target
// to confirm a vulnerability: a reflected-XSS marker, a SQL-breaking quote, and an off-site redirect
// value. They run ONLY on explicit request, and only against a host the user has authorized — the
// engine enforces that gate. The payloads here are benign markers, not working exploits.
//
// Pure and offline: point discovery and the response checks are plain functions, unit-testable with
// no network. The engine does the fetching.
import type { Finding, Severity } from '../../shared/scan';

/** Where a value can be injected: a URL/form action plus the parameters to fuzz, with current values. */
export interface InjectionPoint {
  action: string;
  params: string[];
  values: Record<string, string>;
}

/** A nonexistent host used as the open-redirect target — if a redirect lands here, it's user-controlled. */
export const PROBE_MARKER_HOST = 'bro-redirect-probe.example';

/** Injection points from a URL's own query string and from GET forms on the page. */
export function injectionPoints(url: string, body: string): InjectionPoint[] {
  const points: InjectionPoint[] = [];
  const add = (action: string, values: Record<string, string>) => {
    const params = Object.keys(values);
    if (!params.length) return;
    const sig = `${action}?${params.sort().join(',')}`;
    if (!points.some((p) => `${p.action}?${[...p.params].sort().join(',')}` === sig)) points.push({ action, params: Object.keys(values), values });
  };

  try {
    const u = new URL(url);
    if (u.search) add(u.origin + u.pathname, Object.fromEntries(u.searchParams));
  } catch {
    return points;
  }

  // GET forms: action + the names of their fields.
  const forms = body.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi);
  for (const [, attrs, inner] of forms) {
    const method = (/\bmethod\s*=\s*["']?(\w+)/i.exec(attrs)?.[1] ?? 'get').toLowerCase();
    if (method !== 'get') continue; // POST forms are out of scope for now
    let action: string;
    try {
      action = new URL(/\baction\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] || url, url).href.split('#')[0].split('?')[0];
    } catch {
      continue;
    }
    const values: Record<string, string> = {};
    for (const [, name] of inner.matchAll(/<(?:input|textarea|select)\b[^>]*\bname\s*=\s*["']([^"']+)["']/gi)) {
      const val = new RegExp(`name\\s*=\\s*["']${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*\\bvalue\\s*=\\s*["']([^"']*)["']`, 'i').exec(inner)?.[1];
      values[name] = val ?? '';
    }
    add(action, values);
  }
  return points;
}

/** A test URL where one parameter carries the payload and the others keep a harmless filler. */
export function buildTestUrl(point: InjectionPoint, name: string, payload: string): string {
  const u = new URL(point.action);
  for (const p of point.params) u.searchParams.set(p, p === name ? payload : point.values[p] || 'bro');
  return u.href;
}

/** The marker reflected as raw markup (angle brackets intact) → the response did not encode it. */
export function reflectsMarkup(body: string, token: string): boolean {
  return body.includes(`<${token}>`);
}

const SQL_ERROR =
  /(SQL syntax.*MySQL|valid MySQL result|ORA-\d{5}|PostgreSQL.*ERROR|SQLite3?::|SQLiteException|SQLSTATE\[|Unclosed quotation mark after the character string|System\.Data\.SqlClient|org\.hibernate|near ".*": syntax error)/i;

export function looksLikeSqlError(body: string): boolean {
  return SQL_ERROR.test(body);
}

/** A 3xx whose Location points at the marker host — the redirect target is attacker-controlled. */
export function isOpenRedirect(status: number, headers: Array<[string, string]>, markerHost: string): boolean {
  if (status < 300 || status >= 400) return false;
  const loc = headers.find(([k]) => k.toLowerCase() === 'location')?.[1];
  if (!loc) return false;
  try {
    return new URL(loc, 'http://base.invalid/').host === markerHost;
  } catch {
    return false;
  }
}

// --- finding builders ---------------------------------------------------------

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
const make = (check: string, severity: Severity, title: string, url: string, name: string, remediation: string): Finding => ({
  id: [check, host(url), new URL(url).pathname, name].join('|'),
  check,
  severity,
  title,
  url,
  evidence: `parameter "${name}"`,
  remediation,
});

export const xssFinding = (url: string, name: string): Finding =>
  make('reflected-xss', 'high', `Reflected XSS via "${name}"`, url, name,
    'Context-encode this parameter on output (HTML-escape it); the value is reflected into the page as raw markup.');

export const sqliFinding = (url: string, name: string): Finding =>
  make('sql-injection', 'high', `SQL error from "${name}"`, url, name,
    'Use parameterized queries; a single quote in this parameter reaches the database and raises an SQL error.');

export const redirectFinding = (url: string, name: string): Finding =>
  make('open-redirect', 'medium', `Open redirect via "${name}"`, url, name,
    'Validate redirect targets against an allow-list; this parameter can send users to an arbitrary external site.');
