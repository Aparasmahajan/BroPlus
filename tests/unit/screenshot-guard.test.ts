// Live check of ScreenshotGuard: a process whose comm matches a screenshot tool
// must make the guard hide the window, and reveal it after the tool exits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ScreenshotGuard } from '../../src/main/screenshot-guard.ts';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('hides the window while a screenshot tool runs, reveals it after', async () => {
  let visible = true;
  const calls = [];
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => visible,
    hide: () => { visible = false; calls.push('hide'); },
    showInactive: () => { visible = true; calls.push('show'); },
  };

  const guard = new ScreenshotGuard(() => [fakeWin]);
  guard.setEnabled(true);

  // A process whose /proc/<pid>/comm is "scrot" (a known tool), kept alive ~0.4s.
  const dir = mkdtempSync(join(tmpdir(), 'bro-shot-'));
  const fakeTool = join(dir, 'scrot');
  cpSync('/bin/sleep', fakeTool);
  const proc = spawn(fakeTool, ['0.4']);

  await sleep(200);            // guard should have hidden by now
  assert.equal(visible, false, 'window hidden while tool runs');

  await new Promise((r) => proc.on('exit', r));
  await sleep(500);            // > SHOW_DELAY_MS (250ms)
  assert.equal(visible, true, 'window revealed after tool exits');
  assert.deepEqual(calls, ['hide', 'show']);

  guard.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test('disabling the guard while hidden restores the window', async () => {
  let visible = true;
  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => visible,
    hide: () => { visible = false; },
    showInactive: () => { visible = true; },
  };
  const guard = new ScreenshotGuard(() => [fakeWin]);
  guard.setEnabled(true);

  const dir = mkdtempSync(join(tmpdir(), 'bro-shot-'));
  const fakeTool = join(dir, 'maim');
  cpSync('/bin/sleep', fakeTool);
  const proc = spawn(fakeTool, ['2']); // lingers

  await sleep(200);
  assert.equal(visible, false, 'hidden while tool runs');
  guard.setEnabled(false);     // turning off must un-hide
  assert.equal(visible, true, 'revealed when guard disabled');

  proc.kill();
  rmSync(dir, { recursive: true, force: true });
});
