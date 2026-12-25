// `npm test`: the unit tests, bundled first. Node can run .ts files itself, but not ones that use
// constructor parameter properties or import without an extension, as src/ does.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = mkdtempSync(join(tmpdir(), 'bro-plus-unit-'));
let code = 1;
try {
  await build({
    entryPoints: readdirSync('tests/unit').filter((f) => f.endsWith('.test.ts')).map((f) => join('tests/unit', f)),
    bundle: true,
    platform: 'node',
    format: 'esm',
    outExtension: { '.js': '.mjs' },
    external: ['electron'],
    outdir: out,
    logLevel: 'error',
  });
  code = spawnSync(process.execPath, ['--test', ...readdirSync(out).map((f) => join(out, f))], { stdio: 'inherit' }).status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(code);
