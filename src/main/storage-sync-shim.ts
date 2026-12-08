import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * chrome.storage.sync for extensions.
 *
 * Electron implements chrome.storage.local but not .sync: every sync call fails with
 * `"sync" is not available in this instance of Chrome`. Plenty of extensions keep their
 * settings in sync storage (Video Speed Controller loads its settings from it before it
 * attaches to any video), so they silently do nothing.
 *
 * Electron gives us no hook into an extension's own JS worlds, so we patch the installed
 * extension instead: a small script is added in front of its background worker, its
 * isolated-world content scripts and its HTML pages (popup, options…). The script swaps in
 * a chrome.storage.sync that keeps its items in chrome.storage.local under a key prefix,
 * and reports their changes to onChanged listeners as area "sync", like Chrome would.
 * Nothing actually syncs between machines; the data stays on this one.
 */

const SHIM_FILE = 'bro-sync-shim.js';
const SW_WRAPPER = 'bro-sw-wrapper.js';
const SCRIPT_TAG = `<script src="/${SHIM_FILE}"></script>`;

/** Runs inside the extension (worker, content-script world or page): plain ES2020, no imports. */
const SHIM_SOURCE = String.raw`// Added by Bro: chrome.storage.sync stored in chrome.storage.local (Electron has no sync storage).
(() => {
  const storage = globalThis.chrome && globalThis.chrome.storage;
  if (!storage || !storage.local || storage.__broSync) return;
  const local = storage.local;
  // Callback form: works in MV2 too, where the promise form doesn't exist.
  const L = (method, ...args) => new Promise((resolve, reject) => {
    local[method](...args, (v) => {
      const err = globalThis.chrome.runtime && globalThis.chrome.runtime.lastError;
      err ? reject(new Error(err.message)) : resolve(v);
    });
  });
  const P = '__bro_sync__:';
  const isSync = (k) => typeof k === 'string' && k.startsWith(P);
  const strip = (obj, wantSync) => {
    const out = {};
    for (const k of Object.keys(obj || {})) {
      if (isSync(k) === wantSync) out[wantSync ? k.slice(P.length) : k] = obj[k];
    }
    return out;
  };
  // Promise or callback, like the real API: with a callback it returns nothing.
  const api = (fn) => function (...args) {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const p = Promise.resolve().then(() => fn(...args));
    if (!cb) return p;
    p.then((v) => cb(v), (e) => { console.error('[bro sync storage]', e); cb(undefined); });
  };
  const makeEvent = () => {
    const ls = new Set();
    return {
      addListener: (f) => { ls.add(f); },
      removeListener: (f) => { ls.delete(f); },
      hasListener: (f) => ls.has(f),
      hasListeners: () => ls.size > 0,
      dispatch: (...a) => { for (const f of [...ls]) { try { f(...a); } catch (e) { console.error(e); } } },
    };
  };

  const syncChanged = makeEvent();
  const localChanged = makeEvent();
  const anyChanged = makeEvent();
  const realOnChanged = storage.onChanged;
  realOnChanged.addListener((changes, area) => {
    if (area !== 'local') return anyChanged.dispatch(changes, area);
    const s = strip(changes, true);
    const l = strip(changes, false);
    if (Object.keys(l).length) { anyChanged.dispatch(l, 'local'); localChanged.dispatch(l); }
    if (Object.keys(s).length) { anyChanged.dispatch(s, 'sync'); syncChanged.dispatch(s); }
  });

  const sync = {
    QUOTA_BYTES: 102400,
    QUOTA_BYTES_PER_ITEM: 8192,
    MAX_ITEMS: 512,
    MAX_WRITE_OPERATIONS_PER_HOUR: 1800,
    MAX_WRITE_OPERATIONS_PER_MINUTE: 120,
    get: api(async (keys) => {
      if (keys == null) return strip(await L('get', null), true);
      if (typeof keys === 'string') keys = [keys];
      if (Array.isArray(keys)) return strip(await L('get', keys.map((k) => P + k)), true);
      const got = strip(await L('get', Object.keys(keys).map((k) => P + k)), true);
      return { ...keys, ...got }; // object form: values are defaults
    }),
    set: api(async (items) => {
      const out = {};
      for (const k of Object.keys(items || {})) out[P + k] = items[k];
      await L('set', out);
    }),
    remove: api(async (keys) => {
      await L('remove', (typeof keys === 'string' ? [keys] : keys || []).map((k) => P + k));
    }),
    clear: api(async () => {
      await L('remove', Object.keys(await L('get', null)).filter(isSync));
    }),
    getKeys: api(async () => Object.keys(strip(await L('get', null), true))),
    getBytesInUse: api(async (keys) => {
      const all = strip(await L('get', null), true);
      const pick = keys == null ? Object.keys(all) : typeof keys === 'string' ? [keys] : keys;
      return pick.reduce((n, k) => (k in all ? n + k.length + JSON.stringify(all[k]).length : n), 0);
    }),
    setAccessLevel: api(async () => {}),
    onChanged: syncChanged,
  };

  // Local storage now also holds the sync items: keep them out of what local callers see.
  // A proxy, so every other method is still called on the real object (bindings check the receiver).
  const overrides = {
    get: api(async (keys) => (keys == null ? strip(await L('get', null), false) : L('get', keys))),
    clear: api(async () => {
      await L('remove', Object.keys(await L('get', null)).filter((k) => !isSync(k)));
    }),
    onChanged: localChanged,
  };
  if (typeof local.getKeys === 'function') overrides.getKeys = api(async () => (await L('getKeys')).filter((k) => !isSync(k)));
  const localView = new Proxy(local, {
    get: (target, key) => {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      const v = target[key];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });

  const define = (name, value) => Object.defineProperty(storage, name, { value, configurable: true, writable: true, enumerable: true });
  define('sync', sync);
  define('local', localView);
  define('onChanged', anyChanged);
  define('__broSync', true);
})();
`;

function htmlFiles(dir: string, root = dir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== '_metadata' && e.name !== 'node_modules') out.push(...htmlFiles(p, root));
    } else if (/\.html?$/i.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/** Put the shim's <script> first in a page, without knocking it out of standards mode. */
function withScriptTag(html: string): string | null {
  if (html.includes(SCRIPT_TAG)) return null;
  for (const re of [/<head[^>]*>/i, /<html[^>]*>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + SCRIPT_TAG + html.slice(m.index + m[0].length);
  }
  return SCRIPT_TAG + html;
}

function writeIfChanged(file: string, text: string): boolean {
  try {
    if (readFileSync(file, 'utf8') === text) return false;
  } catch { /* new file */ }
  writeFileSync(file, text);
  return true;
}

interface Manifest {
  manifest_version?: number;
  permissions?: string[];
  background?: { service_worker?: string; type?: string; scripts?: string[] };
  content_scripts?: { js?: string[]; world?: string }[];
}

/** Patch one unpacked extension folder. True when a file changed (a loaded copy needs a reload). */
export function patchExtension(dir: string): boolean {
  const manifestPath = join(dir, 'manifest.json');
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return false; // not JSON we can safely rewrite (comments…): leave it alone
  }
  // Without the storage permission there's no chrome.storage to fix.
  if (!manifest.permissions?.includes('storage')) return false;

  let changed = writeIfChanged(join(dir, SHIM_FILE), SHIM_SOURCE);
  let manifestChanged = false;

  const bg = manifest.background;
  if (bg?.service_worker && bg.service_worker !== SW_WRAPPER) {
    const original = '/' + bg.service_worker.replace(/^\/+/, '');
    const wrapper =
      bg.type === 'module'
        ? `import '/${SHIM_FILE}';\nimport ${JSON.stringify(original)};\n`
        : `importScripts('/${SHIM_FILE}', ${JSON.stringify(original)});\n`;
    changed = writeIfChanged(join(dir, SW_WRAPPER), `// Added by Bro: load the storage shim first.\n${wrapper}`) || changed;
    bg.service_worker = SW_WRAPPER;
    manifestChanged = true;
  }
  if (bg?.scripts && !bg.scripts.includes(SHIM_FILE)) {
    bg.scripts.unshift(SHIM_FILE);
    manifestChanged = true;
  }
  for (const cs of manifest.content_scripts ?? []) {
    // MAIN-world scripts run as the page itself: no chrome.storage there.
    if (cs.world === 'MAIN' || !cs.js?.length || cs.js.includes(SHIM_FILE)) continue;
    cs.js.unshift(SHIM_FILE);
    manifestChanged = true;
  }
  if (manifestChanged) {
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    changed = true;
  }

  for (const file of htmlFiles(dir)) {
    const next = withScriptTag(readFileSync(file, 'utf8'));
    if (next != null) {
      writeFileSync(file, next);
      changed = true;
    }
  }
  return changed;
}

