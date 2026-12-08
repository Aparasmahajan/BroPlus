import type { WebContents, WebFrameMain } from 'electron';

/**
 * Picture-in-picture (Firefox / Opera): float the page's main video in its own
 * always-on-top window. Looks in every frame, so embedded players (a YouTube video
 * inside a blog post) work too. Running it again closes the floating video.
 */

/** Score of the best video in a frame: its on-screen area, ×10 if it's playing. */
const SCORE = `(() => {
  let best = 0;
  for (const v of document.querySelectorAll('video')) {
    const r = v.getBoundingClientRect();
    if (v.readyState === 0 || r.width < 2 || r.height < 2) continue;
    best = Math.max(best, r.width * r.height * (v.paused ? 1 : 10));
  }
  return best;
})()`;

const OPEN = `(async () => {
  let pick = null, best = 0;
  for (const v of document.querySelectorAll('video')) {
    const r = v.getBoundingClientRect();
    if (v.readyState === 0 || r.width < 2 || r.height < 2) continue;
    const s = r.width * r.height * (v.paused ? 1 : 10);
    if (s > best) { best = s; pick = v; }
  }
  if (!pick) return 'none';
  pick.disablePictureInPicture = false; // some sites switch it off
  await pick.requestPictureInPicture();
  return 'ok';
})()`;

const IS_OPEN = `!!document.pictureInPictureElement`;
const CLOSE = `document.exitPictureInPicture().then(() => 'closed')`;

const run = (f: WebFrameMain, code: string): Promise<unknown> =>
  f.executeJavaScript(code, true).catch(() => null); // userGesture: PiP needs one

/** Toggle PiP for the page; returns a message for the user when nothing could float. */
export async function togglePip(wc: WebContents): Promise<string | null> {
  const frames = wc.mainFrame.framesInSubtree;
  for (const f of frames) {
    if ((await run(f, IS_OPEN)) === true) {
      await run(f, CLOSE);
      return null;
    }
  }
  let bestFrame: WebFrameMain | null = null;
  let best = 0;
  for (const f of frames) {
    const s = Number(await run(f, SCORE)) || 0;
    if (s > best) {
      best = s;
      bestFrame = f;
    }
  }
  if (!bestFrame) return 'No video on this page to float';
  const res = await run(bestFrame, OPEN);
  return res === 'ok' ? null : 'This video can’t be shown picture-in-picture';
}
