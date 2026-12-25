// `npm test`: the unit tests, bundled first. Node can run .ts files itself, but not ones that use
// constructor parameter properties or import without an extension, as src/ does.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

mkdirSync('dist', { recursive: true });
const out = mkdtempSync(join('dist', '.unit-')); // inside the project, so packages resolve
let code = 1;
try {
  await build({
    entryPoints: readdirSync('tests/unit').filter((f) => f.endsWith('.test.ts')).map((f) => join('tests/unit', f)),
    bundle: true,
    platform: 'node',
    format: 'cjs', // as the app's main process
    outExtension: { '.js': '.cjs' },
    packages: 'external',
    outdir: out,
    logLevel: 'error',
  });
  code = spawnSync(process.execPath, ['--test', ...readdirSync(out).map((f) => join(out, f))], { stdio: 'inherit' }).status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(code);
