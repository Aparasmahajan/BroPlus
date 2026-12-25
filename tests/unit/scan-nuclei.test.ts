// nuclei integration: JSONL parsing, binary discovery, and the streaming runner (stand-in binary).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nucleiArgs, parseNucleiFinding, parseNucleiOutput, resolveNucleiBin, runNuclei } from '../../src/plugins/scanner/nuclei.ts';

test('a nuclei JSONL result becomes a finding, with mapped severity', () => {
  const f = parseNucleiFinding({
    'template-id': 'CVE-2021-1234',
    info: { name: 'Example RCE', severity: 'critical', description: 'Remote code execution.', reference: ['https://nvd.example/CVE-2021-1234'] },
    'matched-at': 'https://app.example/x',
    'matcher-name': 'body',
  });
  assert.equal(f.check, 'nuclei:CVE-2021-1234');
  assert.equal(f.severity, 'high'); // critical maps to our top severity
  assert.equal(f.url, 'https://app.example/x');
  assert.ok(f.title.includes('Example RCE'));
  assert.ok(f.remediation.includes('Remote code execution') && f.remediation.includes('nvd.example'));
});

test('non-results and junk lines are ignored', () => {
  assert.equal(parseNucleiFinding({ foo: 'bar' }), null);
  assert.equal(parseNucleiFinding(null), null);
  const findings = parseNucleiOutput(`not json\n{"template-id":"a","info":{"severity":"low"},"matched-at":"http://h/1"}\n\n{"template-id":"b","info":{"severity":"medium"},"host":"http://h/2"}`);
  assert.deepEqual(findings.map((f) => f.check), ['nuclei:a', 'nuclei:b']);
  assert.equal(findings[1].severity, 'medium');
});

test('command line targets the URL as JSONL, quietly', () => {
  const args = nucleiArgs('https://x/');
  assert.ok(args.includes('-target') && args.includes('https://x/') && args.includes('-jsonl') && args.includes('-silent'));
});

test('binary discovery order: env, then tools dir, then PATH', () => {
  const have = new Set(['/env/nuclei', '/cfg/tools/nuclei']);
  const exists = (p) => have.has(p);
  const which = () => '/usr/bin/nuclei';
  assert.equal(resolveNucleiBin('/cfg', { BRO_NUCLEI_BIN: '/env/nuclei' }, exists, which), '/env/nuclei');
  assert.equal(resolveNucleiBin('/cfg', {}, exists, which), '/cfg/tools/nuclei');
  assert.equal(resolveNucleiBin('/cfg', {}, () => false, which), '/usr/bin/nuclei');
  assert.equal(resolveNucleiBin('/cfg', {}, () => false, () => null), null);
});

test('the runner streams findings from a stand-in nuclei binary, and can be stopped', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nuclei-fake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A fake nuclei: emits one result for the -target, then (slowly) a second; honours SIGTERM.
  const bin = join(dir, 'nuclei');
  writeFileSync(bin, `#!/usr/bin/env node
const i = process.argv.indexOf('-target'); const url = process.argv[i + 1];
process.on('SIGTERM', () => process.exit(0));
console.log(JSON.stringify({ 'template-id': 'tech-detect', info: { severity: 'info', name: 'Tech' }, 'matched-at': url }));
setTimeout(() => { console.log(JSON.stringify({ 'template-id': 'open-redirect', info: { severity: 'medium', name: 'Redirect' }, 'matched-at': url })); process.exit(0); }, 3000);
`);
  chmodSync(bin, 0o755);

  const got = [];
  const h = runNuclei(bin, 'https://app.example/', (f) => got.push(f.check));
  await new Promise((r) => setTimeout(r, 500)); // the first finding has streamed by now
  assert.deepEqual(got, ['nuclei:tech-detect']);
  h.stop();
  const { count } = await h.done;
  assert.equal(count, 1, 'stopped before the second finding');
});

test('the runner delivers all findings when left to finish', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nuclei-fake2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'nuclei');
  writeFileSync(bin, `#!/usr/bin/env node
console.log(JSON.stringify({ 'template-id': 'a', info: { severity: 'low' }, 'matched-at': 'http://h/' }));
process.stdout.write(JSON.stringify({ 'template-id': 'b', info: { severity: 'high' }, 'matched-at': 'http://h/' })); // no trailing newline
`);
  chmodSync(bin, 0o755);
  const got = [];
  const { count } = await runNuclei(bin, 'http://h/', (f) => got.push(f.check)).done;
  assert.equal(count, 2);
  assert.deepEqual(got, ['nuclei:a', 'nuclei:b']);
});
