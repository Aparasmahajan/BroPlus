// Scanner panel. Collects findings from the main-process engine (active scans you
// authorize + passive checks over proxy traffic) and draws them, grouped by severity,
// with an exportable report. The bus (window.bro.plugin) is the only way to main.
import { type Finding, type Severity, SEVERITIES, countBySeverity, sortFindings } from '../../../shared/scan';

interface Changes {
  added: Finding[];
  fixed: Finding[];
}
interface State {
  findings: Finding[];
  scope: string[];
  authorized: string[];
  proxyRunning: boolean;
  hasBaseline: boolean;
  changes: Changes;
}

const bro = window.bro;
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

let findings: Finding[] = [];
let proxyRunning = false;
let hasBaseline = false;
let addedIds = new Set<string>();

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

function setStatus(text: string): void {
  $('status').textContent = text;
}

// --- rendering --------------------------------------------------------------
function render(): void {
  const n = countBySeverity(findings);
  $('summary').replaceChildren(
    ...SEVERITIES.map((s) => {
      const chip = document.createElement('span');
      chip.className = `sc-chip ${s}`;
      chip.textContent = `${n[s]} ${s}`;
      return chip;
    }),
  );

  const list = $('list');
  if (!findings.length) {
    list.innerHTML = `<div class="sc-empty">No findings yet. ${proxyRunning ? '' : 'Tip: start the Proxy so browsing is checked too.'}</div>`;
    return;
  }
  list.replaceChildren(...sortFindings(findings).map(row));
}

/** The "since baseline" line, shown once a baseline is set. */
function renderChanges(changes: Changes): void {
  addedIds = new Set(changes.added.map((f) => f.id));
  const box = $('changes');
  box.hidden = !hasBaseline;
  if (!hasBaseline) return;
  box.replaceChildren(
    text('span', 'sc-change-new', `${changes.added.length} new`),
    text('span', 'sc-change-fixed', `${changes.fixed.length} fixed`),
    text('span', 'sc-change-label', 'since baseline'),
    ...changes.fixed.map((f) => text('span', 'sc-fixed-item', `fixed: ${f.title}`)),
  );
}

function row(f: Finding): HTMLElement {
  const el = document.createElement('div');
  el.className = 'sc-item';
  const head = document.createElement('div');
  head.className = 'sc-item-head';
  head.append(tag(f.severity), text('span', 'sc-title', f.title), text('span', 'sc-url', f.url));
  if (addedIds.has(f.id)) head.append(text('span', 'sc-new-badge', 'new'));
  el.appendChild(head);
  if (f.evidence) el.appendChild(text('pre', 'sc-evidence', f.evidence));
  el.appendChild(text('div', 'sc-fix', f.remediation));
  return el;
}
function tag(s: Severity): HTMLElement {
  return text('span', `sc-tag ${s}`, s);
}
function text(tagName: string, className: string, content: string): HTMLElement {
  const el = document.createElement(tagName);
  el.className = className;
  el.textContent = content;
  return el;
}

// --- actions ----------------------------------------------------------------
function applyState(s: State): void {
  findings = s.findings;
  proxyRunning = s.proxyRunning;
  hasBaseline = s.hasBaseline;
  ($('scope') as HTMLInputElement).value = s.scope.join(', ');
  void refreshAuthorized();
  renderChanges(s.changes);
  render();
}

async function refreshAuthorized(): Promise<void> {
  const host = hostOf(($('url') as HTMLInputElement).value);
  ($('authorized') as HTMLInputElement).checked = !!host && (await bro.plugin.invoke<boolean>('scan:authorized', host));
}

$('url').addEventListener('input', () => void refreshAuthorized());

$('authorized').addEventListener('change', () => {
  const host = hostOf(($('url') as HTMLInputElement).value);
  if (!host) {
    ($('authorized') as HTMLInputElement).checked = false;
    setStatus('Type a full http(s) URL first.');
    return;
  }
  bro.plugin.send('scan:authorize', { host, on: ($('authorized') as HTMLInputElement).checked });
});

$('scan').addEventListener('click', async () => {
  const url = ($('url') as HTMLInputElement).value.trim();
  if (!url) return;
  $('scan').setAttribute('disabled', 'true');
  setStatus('Scanning…');
  try {
    const r = await bro.plugin.invoke<{ added: number } | { error: string }>('scan:run', url);
    setStatus('error' in r ? r.error : r.added ? `Added ${r.added} finding(s).` : 'No new findings.');
  } catch (e) {
    setStatus(String(e));
  }
  $('scan').removeAttribute('disabled');
});

$('probe').addEventListener('click', async () => {
  const url = ($('url') as HTMLInputElement).value.trim();
  if (!url) return;
  $('probe').setAttribute('disabled', 'true');
  setStatus('Active probing (sending test payloads)…');
  try {
    const r = await bro.plugin.invoke<{ tests: number; added: number } | { error: string }>('scan:probe', url);
    setStatus('error' in r ? r.error : `Sent ${r.tests} probe(s); ${r.added} new finding(s).`);
  } catch (e) {
    setStatus(String(e));
  }
  $('probe').removeAttribute('disabled');
});

$('nuclei').addEventListener('click', async () => {
  const url = ($('url') as HTMLInputElement).value.trim();
  if (!url) return;
  setStatus('Running nuclei…');
  const r = await bro.plugin.invoke<{ found: number } | { error: string }>('scan:nuclei', url);
  setStatus('error' in r ? r.error : `nuclei added ${r.found} finding(s).`);
});

bro.plugin.on<{ running: boolean; found: number; current: string }>('scan:nuclei', (p) => {
  $('nuclei').toggleAttribute('disabled', p.running);
  $('stop').toggleAttribute('hidden', !p.running);
  const box = $('crawl-progress');
  box.hidden = !p.running;
  if (p.running) box.textContent = `nuclei: ${p.found} finding(s) so far — ${p.current}`;
});

// Show the nuclei button only when the binary is available.
void bro.plugin.invoke<{ available: boolean }>('scan:nuclei-available').then((r) => {
  $('nuclei').toggleAttribute('hidden', !r.available);
});

$('crawl').addEventListener('click', async () => {
  const url = ($('url') as HTMLInputElement).value.trim();
  if (!url) return;
  const maxPages = Number(($('max-pages') as HTMLInputElement).value) || 25;
  const maxDepth = Number(($('max-depth') as HTMLInputElement).value);
  setStatus('Crawling…');
  const r = await bro.plugin.invoke<{ pages: number; added: number } | { error: string }>('scan:crawl', { url, maxPages, maxDepth });
  setStatus('error' in r ? r.error : `Crawled ${r.pages} page(s); added ${r.added} finding(s).`);
});

$('stop').addEventListener('click', () => {
  bro.plugin.send('scan:crawl-stop'); // stops whichever long run is active
  bro.plugin.send('scan:nuclei-stop');
  setStatus('Stopping…');
});

bro.plugin.on<{ running: boolean; done: number; queued: number; current: string }>('scan:crawl', (p) => {
  $('stop').toggleAttribute('hidden', !p.running);
  $('crawl').toggleAttribute('disabled', p.running);
  const box = $('crawl-progress');
  box.hidden = !p.running;
  if (p.running) box.textContent = `Crawling: ${p.done} done, ${p.queued} queued — ${p.current}`;
});

$('scope').addEventListener('change', () => {
  const list = ($('scope') as HTMLInputElement).value.split(',').map((s) => s.trim()).filter(Boolean);
  bro.plugin.send('scan:scope-set', list);
});

$('clear').addEventListener('click', () => {
  bro.plugin.send('scan:clear');
  setStatus('Cleared.');
});

$('baseline').addEventListener('click', async () => {
  const r = await bro.plugin.invoke<{ count: number }>('scan:baseline'); // main broadcasts the new state
  setStatus(`Baseline set (${r.count} findings). Scan again, then Export diff to see what changed.`);
});

for (const [id, fmt] of [['exp-md', 'md'], ['exp-html', 'html'], ['exp-json', 'json'], ['exp-diff', 'diff']] as const) {
  $(id).addEventListener('click', async () => {
    const r = await bro.plugin.invoke<{ saved?: string; canceled?: boolean; error?: string }>('scan:export', fmt);
    setStatus(r.error ?? (r.saved ? `Saved ${r.saved}` : 'Export canceled.'));
  });
}

// Main broadcasts the full state on every change, so one handler keeps everything in step.
bro.plugin.on<State>('scan:changed', applyState);

// --- boot -------------------------------------------------------------------
void bro.plugin.invoke<State>('scan:state').then(applyState);
