// Known-vulnerable JavaScript library detection (research tool). Given a script URL
// and/or its text, name the library and version, then flag versions with published
// vulnerabilities. The signature shape (uri/content extractors + atOrAbove/below
// ranges) follows retire.js (https://retirejs.github.io, Apache-2.0); the data here
// is a small curated starter set — paste more retire.js entries to widen it.
//
// Pure and offline: no network, no Electron, so the matcher is fully unit-testable.
import type { Finding, Severity } from '../../shared/scan';

interface Vuln {
  below: string;
  atOrAbove?: string;
  severity: Severity;
  ids?: string[];
}
interface LibDef {
  name: string;
  /** Match the script URL; capture group 1 is the version. */
  uri?: RegExp[];
  /** Match the script/page text; capture group 1 is the version. */
  content?: RegExp[];
  vulnerabilities: Vuln[];
}

const LIBS: LibDef[] = [
  {
    name: 'jQuery',
    uri: [/jquery[.-]?v?(\d+\.\d+(?:\.\d+)?)(?:\.min|\.slim)*\.js/i],
    content: [/jQuery (?:JavaScript Library )?v(\d+\.\d+(?:\.\d+)?)/],
    vulnerabilities: [
      { below: '1.9.0', severity: 'medium', ids: ['CVE-2012-6708'] },
      { below: '3.0.0', severity: 'medium', ids: ['CVE-2015-9251'] },
      { below: '3.4.0', severity: 'medium', ids: ['CVE-2019-11358'] },
      { below: '3.5.0', severity: 'medium', ids: ['CVE-2020-11022', 'CVE-2020-11023'] },
    ],
  },
  {
    name: 'Bootstrap',
    uri: [/bootstrap[.-]?v?(\d+\.\d+(?:\.\d+)?)(?:\.min)?\.(?:js|css)/i],
    content: [/Bootstrap v(\d+\.\d+(?:\.\d+)?)/],
    vulnerabilities: [
      { below: '3.4.1', severity: 'medium', ids: ['CVE-2019-8331', 'CVE-2018-14041'] },
      { atOrAbove: '4.0.0', below: '4.3.1', severity: 'medium', ids: ['CVE-2019-8331'] },
    ],
  },
  {
    name: 'AngularJS',
    uri: [/angular[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/\bAngularJS v(\d+\.\d+\.\d+)/],
    vulnerabilities: [{ below: '1.8.0', severity: 'medium', ids: ['CVE-2019-10768', 'CVE-2020-7676'] }],
  },
  {
    name: 'Lodash',
    uri: [/lodash[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/lodash[\s\S]{0,120}?\b(\d+\.\d+\.\d+)\b/i],
    vulnerabilities: [
      { below: '4.17.12', severity: 'high', ids: ['CVE-2019-10744'] },
      { below: '4.17.19', severity: 'medium', ids: ['CVE-2020-8203'] },
      { below: '4.17.21', severity: 'high', ids: ['CVE-2021-23337'] },
    ],
  },
  {
    name: 'Moment.js',
    uri: [/moment[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/moment\.js[\s\S]{0,400}?version[\s\S]{0,20}?(\d+\.\d+\.\d+)/i],
    vulnerabilities: [
      { below: '2.29.2', severity: 'high', ids: ['CVE-2022-24785'] },
      { below: '2.29.4', severity: 'medium', ids: ['CVE-2022-31129'] },
    ],
  },
  {
    name: 'Handlebars',
    uri: [/handlebars[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/Handlebars[\s\S]{0,40}?v?(\d+\.\d+\.\d+)/],
    vulnerabilities: [{ below: '4.7.7', severity: 'high', ids: ['CVE-2019-20920', 'CVE-2019-19919'] }],
  },
  // --- widened from the retire.js community repository (https://retirejs.github.io) ---
  {
    name: 'jQuery UI',
    uri: [/jquery[.-]ui[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/jQuery UI[\s-]+v?(\d+\.\d+\.\d+)/i],
    vulnerabilities: [
      { below: '1.12.0', severity: 'medium', ids: ['CVE-2016-7103'] },
      { below: '1.13.2', severity: 'medium', ids: ['CVE-2022-31160'] },
    ],
  },
  {
    name: 'Underscore.js',
    uri: [/underscore[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/Underscore\.js (\d+\.\d+\.\d+)/],
    vulnerabilities: [{ below: '1.12.1', severity: 'high', ids: ['CVE-2021-23358'] }],
  },
  {
    name: 'Axios',
    uri: [/axios[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/axios[\s\S]{0,40}?v?(\d+\.\d+\.\d+)/i],
    vulnerabilities: [
      { below: '0.21.2', severity: 'medium', ids: ['CVE-2021-3749'] },
      { below: '1.6.0', severity: 'medium', ids: ['CVE-2023-45857'] },
    ],
  },
  {
    name: 'DOMPurify',
    uri: [/(?:dom)?purify[.-]?v?(\d+\.\d+\.\d+)(?:\.min)?\.js/i],
    content: [/DOMPurify[\s\S]{0,40}?(\d+\.\d+\.\d+)/],
    vulnerabilities: [
      { below: '2.5.4', severity: 'medium', ids: ['CVE-2024-45801'] },
      { atOrAbove: '3.0.0', below: '3.1.3', severity: 'medium', ids: ['CVE-2024-45801'] },
    ],
  },
];

const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };

/** Compare dotted numeric versions: <0, 0, or >0. Pre-release suffixes are ignored. */
export function cmpVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

export interface Detected {
  name: string;
  version: string;
}

/** Name the libraries (one version each) visible in a script URL or its text. */
export function detectLibraries(url: string, body: string): Detected[] {
  const out: Detected[] = [];
  for (const lib of LIBS) {
    let version: string | undefined;
    for (const re of lib.uri ?? []) {
      const m = re.exec(url);
      if (m) {
        version = m[1];
        break;
      }
    }
    if (!version && body) {
      for (const re of lib.content ?? []) {
        const m = re.exec(body);
        if (m) {
          version = m[1];
          break;
        }
      }
    }
    if (version) out.push({ name: lib.name, version });
  }
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One finding per outdated library: the newest fix to reach, and every CVE in between. */
export function libraryFindings(url: string, body: string): Finding[] {
  const out: Finding[] = [];
  for (const { name, version } of detectLibraries(url, body)) {
    const def = LIBS.find((l) => l.name === name)!;
    const hit = def.vulnerabilities.filter(
      (v) => cmpVersions(version, v.below) < 0 && (!v.atOrAbove || cmpVersions(version, v.atOrAbove) >= 0),
    );
    if (!hit.length) continue;
    const target = hit.reduce((a, b) => (cmpVersions(a.below, b.below) >= 0 ? a : b)).below;
    const severity = hit.reduce((a, b) => (RANK[a.severity] <= RANK[b.severity] ? a : b)).severity;
    const ids = [...new Set(hit.flatMap((v) => v.ids ?? []))];
    out.push({
      id: ['vulnerable-library', hostOf(url), name, version, target].join('|'),
      check: 'vulnerable-library',
      severity,
      title: `Outdated ${name} ${version}`,
      url,
      evidence: ids.length ? `${name} ${version} — ${ids.join(', ')}` : `${name} ${version}`,
      remediation: `Upgrade ${name} to ${target} or later; the running version has known vulnerabilities.`,
    });
  }
  return out;
}
