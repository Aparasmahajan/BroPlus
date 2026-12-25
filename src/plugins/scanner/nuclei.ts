// Optional nuclei integration (research tool). nuclei (projectdiscovery.io) is a template-based
// scanner with thousands of community checks. If its binary is available, the scanner can run it
// against an authorized target and fold its results into the same findings list and report.
//
// We do not bundle the binary (it is large and platform-specific, and its templates are fetched and
// updated by nuclei itself). Instead we DISCOVER it: the BRO_NUCLEI_BIN env var, then the app's
// tools/ folder, then PATH. Parsing nuclei's JSONL output is pure and unit-tested; the run is a
// child process, gated on authorization + scope by the caller.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type { Finding, Severity } from '../../shared/scan';

const SEVERITY: Record<string, Severity> = {
  critical: 'high',
  high: 'high',
  medium: 'medium',
  low: 'low',
  info: 'info',
  unknown: 'info',
};

/** Map one nuclei JSONL result object to a Finding, or null if it isn't one. */
export function parseNucleiFinding(obj: unknown): Finding | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, any>;
  const templateId: string | undefined = o['template-id'] ?? o.templateID ?? o.template;
  if (!templateId) return null;
  const info = (o.info ?? {}) as Record<string, any>;
  const url = String(o['matched-at'] ?? o.matched ?? o.host ?? o.url ?? '');
  const sev = SEVERITY[String(info.severity ?? '').toLowerCase()] ?? 'info';
  const name: string = info.name || templateId;
  const refs: string[] = Array.isArray(info.reference) ? info.reference.filter(Boolean) : info.reference ? [info.reference] : [];
  const extracted = Array.isArray(o['extracted-results']) ? o['extracted-results'].join(', ') : o['extracted-results'];
  const evidence = [o['matcher-name'], extracted].filter(Boolean).join(' — ') || undefined;
  const desc = info.description ? String(info.description).trim() : `nuclei template "${templateId}" matched.`;
  return {
    id: ['nuclei', templateId, url].join('|'),
    check: `nuclei:${templateId}`,
    severity: sev,
    title: `[nuclei] ${name}`,
    url,
    evidence,
    remediation: desc + (refs.length ? ` See: ${refs[0]}` : ''),
  };
}

/** Parse a block of nuclei JSONL output into findings (one object per line). */
export function parseNucleiOutput(text: string): Finding[] {
  const out: Finding[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const f = parseNucleiFinding(JSON.parse(t));
      if (f) out.push(f);
    } catch {
      /* not a JSON result line (progress, banner) — ignore */
    }
  }
  return out;
}

/** nuclei's command line for a single target: JSON lines, quiet, no self-update, no colour. */
export function nucleiArgs(url: string, extra: string[] = []): string[] {
  return ['-target', url, '-jsonl', '-silent', '-disable-update-check', '-no-color', ...extra];
}

/**
 * Find the nuclei binary: BRO_NUCLEI_BIN, then <configDir>/tools/nuclei, then PATH.
 * `exists` and `which` are injected so the lookup is testable without a filesystem.
 */
export function resolveNucleiBin(
  configDir: string,
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean,
  which: (name: string) => string | null,
): string | null {
  const exe = process.platform === 'win32' ? 'nuclei.exe' : 'nuclei';
  if (env.BRO_NUCLEI_BIN && exists(env.BRO_NUCLEI_BIN)) return env.BRO_NUCLEI_BIN;
  const local = join(configDir, 'tools', exe);
  if (exists(local)) return local;
  return which('nuclei');
}

export interface NucleiHandle {
  done: Promise<{ count: number }>;
  stop: () => void;
}

/** Run nuclei against one URL, calling `onFinding` for each result as it streams in. */
export function runNuclei(bin: string, url: string, onFinding: (f: Finding) => void, extra: string[] = []): NucleiHandle {
  const child: ChildProcess = spawn(bin, nucleiArgs(url, extra), { windowsHide: true });
  let buf = '';
  let count = 0;
  const take = (line: string): void => {
    const t = line.trim();
    if (!t) return;
    try {
      const f = parseNucleiFinding(JSON.parse(t));
      if (f) {
        count++;
        onFinding(f);
      }
    } catch {
      /* ignore non-result lines */
    }
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      take(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  const done = new Promise<{ count: number }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => {
      take(buf); // a last line with no trailing newline
      resolve({ count });
    });
  });
  return { done, stop: () => killProcess(child) };
}

function killProcess(p: ChildProcess): void {
  if (p.exitCode !== null || p.pid == null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }).on('error', () => p.kill());
  } else {
    p.kill('SIGTERM');
  }
}
