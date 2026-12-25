// Tells the app what this frame is playing, and does what the notification's buttons say. Like
// cosmetic.js it takes its channel off `window` before the page's own scripts run.
(() => {
  const port = window.__broMedia;
  try { delete window.__broMedia; } catch { /* keep going */ }
  if (!port) return;
  let cur = null;
  let last = '';
  const on = (v) => !!v && !v.paused && !v.ended && !v.srcObject; // a call isn't something to pause
  const loud = (v) => on(v) && !v.muted && v.volume > 0;
  const tell = () => {
    const m = navigator.mediaSession?.metadata;
    const s = JSON.stringify({
      playing: loud(cur),
      title: String(m?.title || ''),
      artist: String(m?.artist || ''),
      pos: Math.round((cur?.currentTime || 0) * 1000),
      dur: Number.isFinite(cur?.duration) ? Math.round(cur.duration * 1000) : 0,
    });
    if (s !== last) port.postMessage((last = s));
  };
  const seen = new WeakSet();
  const EVENTS = ['play', 'playing', 'pause', 'ended', 'emptied', 'volumechange', 'seeked', 'durationchange'];
  const handle = (e) => {
    const v = e.target;
    if (!(v instanceof HTMLMediaElement)) return;
    if (loud(v)) cur = v;
    if (v === cur) tell();
  };
  for (const t of EVENTS) document.addEventListener(t, handle, true);
  // Sound players that are never put in the page (new Audio()).
  HTMLMediaElement.prototype.play = new Proxy(HTMLMediaElement.prototype.play, {
    apply(f, v, args) {
      if (v instanceof HTMLMediaElement && !v.isConnected && !seen.has(v)) {
        seen.add(v);
        for (const t of EVENTS) v.addEventListener(t, handle);
      }
      return Reflect.apply(f, v, args);
    },
  });
  port.onmessage = (e) => {
    if (!cur) return;
    const [what, to] = String(e.data).split(' ');
    if (what === 'pause') cur.pause();
    else if (what === 'play') cur.play().catch(() => {});
    else if (what === 'by') cur.currentTime = Math.max(0, cur.currentTime + Number(to));
    else if (what === 'to') cur.currentTime = Number(to);
  };
})();
