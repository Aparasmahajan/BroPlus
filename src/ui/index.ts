// Browser chrome: renders the tab strip + toolbar + mode switch and drives
// navigation via the typed `window.bro` bridge. The screen-share control is NOT here — it lives on
// the Settings page (gear button / Ctrl/Cmd+Shift+S).
import {
  GROUP_COLORS,
  type AdblockStats,
  type DownloadInfo,
  type LayoutState,
  type OfflineItem,
  type PanelsState,
  type PluginInfo,
  type ProfilesState,
  type SearchConfig,
  type TabGroupInfo,
  type TabState,
} from '../shared/ipc-contract';
import { hostKey, onList } from '../shared/sites';

const bro = window.bro;
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const isMac = bro.platform === 'darwin';
if (isMac) document.body.classList.add('is-mac'); // native traffic lights → hide ours

// --- Window controls -------------------------------------------------------
$('btn-min').addEventListener('click', () => bro.minimize());
$('btn-max').addEventListener('click', () => bro.toggleMaximize());
$('btn-close').addEventListener('click', () => bro.close());

// --- Toolbar actions -------------------------------------------------------
$('btn-back').addEventListener('click', () => bro.goBack());
$('btn-forward').addEventListener('click', () => bro.goForward());
$('btn-reload').addEventListener('click', () => bro.reload());
$('new-tab').addEventListener('click', () => bro.newTab());
$('new-private').addEventListener('click', () => bro.runCommand('tab.newPrivate'));
$('btn-settings').addEventListener('click', () => bro.toggleSettings());
$('btn-library').addEventListener('click', () => bro.toggleLibrary());
$('shield').addEventListener('click', () => bro.plugin.send('adblock:menu'));
$('btn-webstore').addEventListener('click', () => bro.newTab('https://chromewebstore.google.com/'));
$('btn-zoom').addEventListener('click', () => bro.runCommand('page.zoomReset'));
$('btn-profile').addEventListener('click', () => bro.showProfileMenu());
$('btn-downloads').addEventListener('click', () => bro.runCommand('app.downloads'));
$('btn-offline').addEventListener('click', () => bro.showOfflineMenu());

const bookmarkBtn = $<HTMLButtonElement>('btn-bookmark');
bookmarkBtn.addEventListener('click', () => {
  if (activeTab && activeTab.url) bro.toggleBookmark(activeTab.url, activeTab.title);
});

// --- Omnibox ---------------------------------------------------------------
const omnibox = $<HTMLInputElement>('omnibox');
let omniboxEditing = false;
omnibox.addEventListener('focus', () => {
  omniboxEditing = true;
  omnibox.select();
});
omnibox.addEventListener('blur', () => (omniboxEditing = false));
omnibox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    bro.navigate(omnibox.value);
    omnibox.blur();
  } else if (e.key === 'Escape') {
    omnibox.value = activeTab?.url ?? '';
    omnibox.blur();
  }
});

bro.onFocusOmnibox(() => {
  omnibox.focus();
  omnibox.select();
});

function renderSearch(cfg: SearchConfig): void {
  const def = cfg.engines.find((e) => e.keyword === cfg.defaultKeyword);
  omnibox.placeholder = `Search ${def?.name ?? 'the web'} or type a URL`;
}
bro.onSearchChanged(renderSearch);
void bro.getSearch().then(renderSearch);

// --- Find in page ----------------------------------------------------------
const findbar = $('findbar');
const findInput = $<HTMLInputElement>('find-input');
const findCount = $('find-count');

function openFind(): void {
  findbar.hidden = false;
  findInput.focus();
  findInput.select();
  if (findInput.value) bro.findInPage({ text: findInput.value, forward: true, newSession: true });
}

function closeFind(): void {
  if (findbar.hidden) return;
  findbar.hidden = true;
  findCount.textContent = '';
  bro.stopFind();
}

function findStep(forward: boolean): void {
  if (findInput.value) bro.findInPage({ text: findInput.value, forward, newSession: false });
}

findInput.addEventListener('input', () => {
  bro.findInPage({ text: findInput.value, forward: true, newSession: true });
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    findStep(!e.shiftKey);
  } else if (e.key === 'Escape') {
    closeFind();
  }
});
$('find-next').addEventListener('click', () => findStep(true));
$('find-prev').addEventListener('click', () => findStep(false));
$('find-close').addEventListener('click', closeFind);

bro.onFindShow(openFind);
bro.onFindResult((r) => {
  findCount.textContent = !findInput.value ? '' : r.total ? `${r.active}/${r.total}` : 'No results';
  findCount.classList.toggle('none', !!findInput.value && !r.total);
});

// --- Tab strip + state sync ------------------------------------------------
const tabsEl = $('tabs');
const back = $<HTMLButtonElement>('btn-back');
const forward = $<HTMLButtonElement>('btn-forward');
const zoomBtn = $<HTMLButtonElement>('btn-zoom');
let activeTab: TabState | undefined;
let profiles: ProfilesState | null = null;
let lastTabs: TabState[] = [];
/** Group whose name is being typed into its chip (renders wait until it's done). */
let editingGroup: string | null = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(id: string, cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `ico ${cls}`);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

function placeholder(t: TabState): HTMLElement {
  const dot = document.createElement('span');
  dot.className = t.loading ? 'spinner' : 'favicon-placeholder';
  return dot;
}

/** A tab group's chip in the strip. */
function groupChip(g: TabGroupInfo, members: number): HTMLElement {
  const chip = document.createElement('button');
  chip.className = 'group-chip' + (g.name ? '' : ' empty') + (g.collapsed ? ' collapsed' : '');
  chip.style.setProperty('--g', GROUP_COLORS[g.color] ?? GROUP_COLORS.grey);
  chip.dataset.group = g.id;
  chip.title = `${g.name || 'Unnamed group'} — ${members} tab${members === 1 ? '' : 's'}. Click to ${g.collapsed ? 'expand' : 'collapse'}, double-click to rename, right-click for more`;
  if (g.name) {
    chip.textContent = g.name;
    if (g.collapsed) {
      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = `· ${members}`;
      chip.appendChild(count);
    }
  }
  // Click collapses; wait a beat so a double-click (rename) doesn't collapse it first.
  let clickTimer = 0;
  chip.addEventListener('click', () => {
    clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => bro.toggleGroup(g.id), 220);
  });
  chip.addEventListener('dblclick', (e) => {
    e.preventDefault();
    clearTimeout(clickTimer);
    editGroup(g.id);
  });
  chip.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    bro.showGroupMenu(g.id);
  });
  makeDraggable(chip, { group: g.id }); // drag the chip = take the whole group along
  return chip;
}

/** Turn a group's chip into a text box for its name (new groups start like this, as in Chrome). */
function editGroup(id: string): void {
  const chip = document.querySelector<HTMLElement>(`.group-chip[data-group="${CSS.escape(id)}"]`);
  const g = lastTabs.find((t) => t.group?.id === id)?.group;
  if (!chip || !g) return;
  editingGroup = id;
  chip.classList.remove('empty');
  const input = document.createElement('input');
  input.value = g.name;
  input.placeholder = 'Name this group';
  input.maxLength = 60;
  chip.replaceChildren(input);
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    editingGroup = null;
    if (save) bro.renameGroup(id, input.value);
    render(lastTabs);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
  input.focus();
  input.select();
}
bro.onGroupEdit((id) => editGroup(id));

// --- Drag tabs (Chrome): reorder, pull out into a window, drop on another window ----
// Pressing a tab (or a group's chip) and moving starts a drag; from then on the main
// process follows the pointer: along the strip the tab moves with it, out of the strip a
// window carrying it follows the pointer, and over another window's strip it joins that
// window. This page only reports the start, the release and Escape (it keeps the pointer
// captured, so the release arrives even outside the window).
const DRAG_START_PX = 5;
let press: { id?: number; group?: string; x: number; y: number; offX: number; offY: number; pointer: number } | null = null;
let tabDragging = false;
/** The click that follows a drag's release must not activate / collapse anything. */
let swallowClick = false;

function makeDraggable(el: HTMLElement, what: { id?: number; group?: string }): void {
  el.draggable = false;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || tabDragging) return;
    const r = el.getBoundingClientRect();
    press = { ...what, x: e.clientX, y: e.clientY, offX: e.clientX - r.left, offY: e.clientY - r.top, pointer: e.pointerId };
  });
}

function endTabDrag(cancel: boolean): void {
  if (!tabDragging) return;
  tabDragging = false;
  document.body.classList.remove('tab-dragging');
  if (cancel) bro.tabDragCancel();
  else bro.tabDragEnd();
}

document.addEventListener('pointermove', (e) => {
  if (!press || tabDragging || e.pointerId !== press.pointer) return;
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_START_PX) return;
  tabDragging = true;
  swallowClick = true;
  document.body.classList.add('tab-dragging');
  try {
    document.documentElement.setPointerCapture(e.pointerId);
  } catch {
    /* pointer already gone */
  }
  bro.tabDragStart({ id: press.id, group: press.group, clientX: press.x, clientY: press.y, offX: press.offX, offY: press.offY });
});
document.addEventListener('pointerup', () => {
  press = null;
  endTabDrag(false);
  setTimeout(() => (swallowClick = false), 0);
});
document.addEventListener('pointercancel', () => {
  press = null;
  endTabDrag(false);
});
document.documentElement.addEventListener('lostpointercapture', () => endTabDrag(false));
window.addEventListener('blur', () => {
  // Another app took over mid-press: never leave a drag running.
  if (!tabDragging) press = null;
});
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && tabDragging) {
      e.preventDefault();
      e.stopPropagation();
      press = null;
      endTabDrag(true);
    }
  },
  true,
);
document.addEventListener(
  'click',
  (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.stopPropagation();
    e.preventDefault();
  },
  true,
);

/**
 * Where tab `id` belongs if dropped at (x, y) in this window — the index for moving it within
 * this strip, or for inserting it here when it comes from another window. Main calls this.
 */
(window as unknown as { broDropIndex: (x: number, y: number, id: number) => number }).broDropIndex = (x, y, id) => {
  const from = lastTabs.findIndex((t) => t.id === id);
  const els = [...document.querySelectorAll<HTMLElement>('.tab[data-index]')].filter((el) => el.offsetParent !== null);
  for (const el of els) {
    if (Number(el.dataset.id) === id) continue;
    const r = el.getBoundingClientRect();
    const before = el.closest('#vtabs-list')
      ? y < r.top + r.height / 2
      : el.closest('#vtabs-pinned')
        ? y < r.top || (y <= r.bottom && x < r.left + r.width / 2)
        : x < r.left + r.width / 2;
    if (before) {
      const i = Number(el.dataset.index);
      return from !== -1 && from < i ? i - 1 : i;
    }
  }
  return from === -1 ? lastTabs.length : lastTabs.length - 1;
};

function render(tabs: TabState[]): void {
  lastTabs = tabs;
  renderShield();
  if (editingGroup) return; // re-rendering would throw away the name being typed; done on Enter/blur
  const multi = !!profiles && profiles.profiles.length > 1;
  const vertical = document.body.classList.contains('vertical');
  const strip = vertical ? $('vtabs-list') : tabsEl;
  const pinnedBox = vertical ? $('vtabs-pinned') : tabsEl;
  tabsEl.replaceChildren();
  $('vtabs-list').replaceChildren();
  $('vtabs-pinned').replaceChildren();

  let lastGroup: string | undefined;
  tabs.forEach((t, index) => {
    // A group starts: its chip goes first (click = collapse, right-click = menu, double-click = rename).
    if (t.group && t.group.id !== lastGroup) {
      const members = tabs.filter((x) => x.group?.id === t.group!.id).length;
      strip.appendChild(groupChip(t.group, members));
    }
    lastGroup = t.group?.id;
    if (t.group?.collapsed && !t.active) return;

    const tab = document.createElement('div');
    tab.className =
      'tab' +
      (t.active ? ' active' : '') +
      (t.sleeping ? ' sleeping' : '') +
      (t.private ? ' private' : '') +
      (t.pinned ? ' pinned' : '') +
      (t.group ? ' grouped' : '') +
      (t.split ? ' split' : '') +
      (t.audible ? ' audible' : '');
    if (t.group) tab.style.setProperty('--g', GROUP_COLORS[t.group.color] ?? GROUP_COLORS.grey);
    const prof = profiles?.profiles.find((p) => p.id === t.profileId);
    tab.title =
      (t.private ? '[Private] ' : multi && prof ? `[${prof.name}] ` : '') +
      (t.pinned ? `${t.title}\n` : '') +
      (t.url || t.title) +
      (t.sleeping ? '\n(sleeping — click to wake)' : '');
    if (multi && prof && !t.private) {
      tab.classList.add('profiled');
      tab.style.setProperty('--profile', prof.color);
    }

    if (t.favicon) {
      const img = document.createElement('img');
      img.className = 'favicon';
      img.draggable = false;
      img.src = t.favicon;
      img.onerror = () => img.replaceWith(placeholder(t));
      tab.appendChild(img);
    } else {
      tab.appendChild(placeholder(t));
    }

    if (t.split) tab.appendChild(icon('i-split', 'split-ico'));

    const label = document.createElement('span');
    label.className = 'tab-title';
    label.textContent = t.title;
    tab.appendChild(label);

    // Speaker: shown while a tab plays sound (or is muted); click mutes, like Chrome.
    if (t.audible || t.muted) {
      const audio = document.createElement('button');
      audio.className = 'tab-audio';
      audio.title = t.muted ? 'Unmute this tab' : 'Mute this tab';
      audio.appendChild(icon(t.muted ? 'i-muted' : 'i-speaker', 'ico'));
      audio.addEventListener('click', (e) => {
        e.stopPropagation();
        bro.muteTab(t.id, !t.muted);
      });
      tab.appendChild(audio);
    }

    const close = document.createElement('button');
    close.className = 'tab-close';
    close.textContent = '✕';
    close.title = 'Close tab';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      bro.closeTab(t.id);
    });
    tab.appendChild(close);

    tab.addEventListener('click', () => bro.activateTab(t.id));
    // Right-click: Chrome's tab menu (new tab to the right, pin, group, split, close others, …).
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      bro.showTabMenu(t.id);
    });
    // Middle-click closes the tab (Chrome behaviour). mousedown preventDefault
    // suppresses the middle-click autoscroll cursor.
    tab.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault();
    });
    tab.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        bro.closeTab(t.id);
      }
    });
    tab.dataset.id = String(t.id);
    tab.dataset.index = String(index);
    makeDraggable(tab, { id: t.id });
    (t.pinned ? pinnedBox : strip).appendChild(tab);
  });

  // Toolbar reflects the active tab.
  const prevId = activeTab?.id;
  activeTab = tabs.find((t) => t.active);
  if (activeTab) {
    // Switching tabs ends the search (its matches belong to the old page).
    if (prevId !== undefined && prevId !== activeTab.id) closeFind();
    if (!omniboxEditing) omnibox.value = activeTab.url;
    // Private look + no extension buttons (extensions can't see private tabs).
    document.body.classList.toggle('private-active', activeTab.private);
    $('private-badge').hidden = !activeTab.private;
    // Extension buttons belong to the active tab's profile.
    const actions = $('actions');
    if (activeTab.partition && !activeTab.private) actions.setAttribute('partition', activeTab.partition);
    else actions.removeAttribute('partition');
    back.disabled = !activeTab.canGoBack;
    forward.disabled = !activeTab.canGoForward;
    const canBookmark = !!activeTab.url;
    bookmarkBtn.disabled = !canBookmark;
    bookmarkBtn.classList.toggle('on', activeTab.bookmarked); // filled star
    bookmarkBtn.title = activeTab.bookmarked ? 'Edit bookmark — click to remove (Ctrl/Cmd+D)' : 'Bookmark this page (Ctrl/Cmd+D)';
    const zoom = Math.round(activeTab.zoom * 100);
    zoomBtn.hidden = zoom === 100;
    omnibox.classList.toggle('zoomed', zoom !== 100); // room for the badge
    zoomBtn.textContent = `${zoom}%`;
    // "Save for offline" works on any web page (the menu says what it can do); a small dot
    // says a video was found. It is never greyed out — Bro's own pages just have nothing to save.
    const offline = $<HTMLButtonElement>('btn-offline');
    const web = /^https?:/i.test(activeTab.url);
    offline.classList.toggle('has-video', activeTab.hasVideo);
    offline.classList.toggle('idle', !web);
    // Reader view: offered on web pages; lit while reading.
    const reader = $<HTMLButtonElement>('btn-reader');
    reader.hidden = !web && !activeTab.reader;
    reader.classList.toggle('on', activeTab.reader);
    reader.title = activeTab.reader ? 'Leave reader view (F9)' : 'Reader view (F9)';
    $('btn-pip').hidden = !activeTab.hasVideo;
    offline.title = activeTab.hasVideo
      ? 'Video found — save this page and its video for offline (Ctrl/Cmd+S)'
      : web
        ? 'Save this page (and any video on it) for offline (Ctrl/Cmd+S)'
        : 'Save for offline — open a web page to save it';
  }
}

/** Fill a toolbar progress ring: 0–1, or null for "busy, size unknown" (spins). */
function setRing(ring: Element, fraction: number | null): void {
  ring.classList.toggle('spin', fraction === null);
  (ring as SVGElement).style.setProperty('--p', String(fraction === null ? 25 : Math.max(2, Math.min(100, fraction * 100))));
}

bro.onTabsChanged(render);

// --- New toolbar / strip buttons -----------------------------------------------
$('btn-reader').addEventListener('click', () => bro.runCommand('page.reader'));
$('btn-pip').addEventListener('click', () => bro.runCommand('page.pip'));
$('btn-tabsearch').addEventListener('click', () => bro.runCommand('tab.search'));
$('btn-vtabs').addEventListener('click', () => bro.runCommand('tab.verticalTabs'));
$('vtabs-new').addEventListener('click', () => bro.newTab());
$('rail-add').addEventListener('click', () => bro.addPanel());

// Short messages from main ("No video on this page"…), shown over the address bar.
let noticeTimer = 0;
bro.onNotice((text) => {
  const el = $('notice');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => (el.hidden = true), 3500);
});

// --- Layout: vertical tabs, sidebar rail, split-view divider --------------------
function renderLayout(s: LayoutState): void {
  const wasVertical = document.body.classList.contains('vertical');
  document.body.classList.toggle('vertical', s.verticalTabs);
  $('vtabs').hidden = !s.verticalTabs;
  $('btn-vtabs').classList.toggle('on', s.verticalTabs);
  $('btn-vtabs').title = s.verticalTabs ? 'Tabs on top (Ctrl/Cmd+Alt+V)' : 'Vertical tabs (Ctrl/Cmd+Alt+V)';
  $('rail').hidden = !s.sidebar;
  const handle = $('split-handle');
  handle.hidden = s.splitX == null;
  if (s.splitX != null && !handle.classList.contains('dragging')) handle.style.left = `${s.splitX}px`;
  if (wasVertical !== s.verticalTabs) render(lastTabs);
}
bro.onLayout(renderLayout);

// Drag the split-view divider. Moves are throttled to one per frame.
{
  const handle = $('split-handle');
  let frame = 0;
  handle.addEventListener('pointerdown', (e) => {
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!handle.classList.contains('dragging')) return;
    handle.style.left = `${e.clientX}px`;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => bro.setSplitRatio(e.clientX));
  });
  const stop = () => handle.classList.remove('dragging');
  handle.addEventListener('pointerup', stop);
  handle.addEventListener('pointercancel', stop);
}

// --- Sidebar web panels (rail on the right) -------------------------------------
const RAIL_COLORS = ['#25d366', '#2aabee', '#10a37f', '#d97757', '#7c3aed', '#e5484d', '#f59e0b', '#0ea5e9'];
function renderPanels(s: PanelsState): void {
  const box = $('rail-panels');
  box.replaceChildren();
  for (const p of s.panels) {
    const b = document.createElement('button');
    b.className = 'rail-btn' + (s.open === p.id ? ' open' : '');
    let hash = 0;
    for (const ch of p.url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    b.style.setProperty('--rail-c', RAIL_COLORS[hash % RAIL_COLORS.length]);
    b.textContent = (p.title.trim()[0] ?? '?').toUpperCase();
    b.title = `${p.title} — click to ${s.open === p.id ? 'close' : 'open'}, right-click for more`;
    b.addEventListener('click', () => bro.togglePanel(p.id));
    b.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      bro.showPanelMenu(p.id);
    });
    box.appendChild(b);
  }
}
bro.onPanelsChanged(renderPanels);
void bro.getPanels().then(renderPanels);

// --- Profiles ---------------------------------------------------------------
function renderProfiles(s: ProfilesState): void {
  profiles = s;
  const p = s.profiles.find((x) => x.id === s.current) ?? s.profiles[0];
  const btn = $('btn-profile');
  btn.textContent = (p?.name.trim()[0] ?? 'P').toUpperCase();
  btn.style.background = p?.color ?? '';
  btn.title = `Profile: ${p?.name ?? ''} — switch, add or manage profiles`;
  render(lastTabs); // stripes depend on how many profiles exist
}
bro.onProfilesChanged(renderProfiles);
void bro.getProfiles().then(renderProfiles);

// --- Downloads button ---------------------------------------------------------
let knownDownloads = new Set<string>();
function renderDownloads(list: DownloadInfo[]): void {
  const btn = $('btn-downloads');
  const active = list.filter((d) => d.status === 'downloading');
  const queued = list.filter((d) => d.status === 'queued').length;
  const badge = $('dl-badge');
  badge.hidden = active.length + queued === 0;
  badge.textContent = String(active.length + queued);
  // Chrome-style ring around the icon: overall progress of what's running.
  const sized = active.filter((d) => d.total > 0);
  const total = sized.reduce((a, d) => a + d.total, 0);
  const got = sized.reduce((a, d) => a + d.received, 0);
  const ring = $('dl-ring');
  ring.toggleAttribute('hidden', active.length === 0);
  setRing(ring, total > 0 ? got / total : null);
  btn.classList.toggle('busy', active.length > 0);
  btn.title = active.length || queued
    ? `Downloads — ${active.length} downloading${queued ? `, ${queued} queued` : ''} (Ctrl/Cmd+J)`
    : 'Downloads (Ctrl/Cmd+J)';
  // A new download started: draw the eye to the button.
  const fresh = list.some((d) => !knownDownloads.has(d.id));
  if (fresh && knownDownloads.size + list.length > 0 && btn.dataset.ready) {
    btn.classList.remove('pulse');
    void btn.offsetWidth;
    btn.classList.add('pulse');
  }
  knownDownloads = new Set(list.map((d) => d.id));
  btn.dataset.ready = '1';
}
bro.onDownloadsChanged(renderDownloads);

// --- Save for offline button: badge + progress while saves run ---------------
let knownOffline = new Set<string>();
function renderOffline(list: OfflineItem[]): void {
  const btn = $('btn-offline');
  const active = list.filter((o) => o.status === 'working' || o.status === 'queued');
  const badge = $('off-badge');
  badge.hidden = active.length === 0;
  badge.textContent = String(active.length);
  const cur = list.find((o) => o.status === 'working');
  const ring = $('off-ring');
  ring.toggleAttribute('hidden', !cur);
  setRing(ring, cur && cur.total > 0 ? cur.received / cur.total : null);
  btn.classList.toggle('busy', !!cur);
  if (list.some((o) => !knownOffline.has(o.id)) && btn.dataset.ready) {
    btn.classList.remove('pulse');
    void btn.offsetWidth;
    btn.classList.add('pulse');
  }
  knownOffline = new Set(list.map((o) => o.id));
  btn.dataset.ready = '1';
}
bro.onOfflineChanged(renderOffline);
void bro.getOffline().then(renderOffline);
void bro.getDownloads().then(renderDownloads);
void bro.listTabs().then(render);

// --- Adblock shield counter (adblock plugin) --------------------------------
const shieldCount = $('shield-count');
let adStats: AdblockStats | undefined;
function renderShield(stats = adStats): void {
  adStats = stats;
  if (!stats) return;
  shieldCount.textContent = String(stats.blocked);
  const allowed = onList(hostKey(lastTabs.find((t) => t.active)?.url ?? ''), stats.offSites);
  $('shield').classList.toggle('off', !stats.enabled || allowed);
  $('shield').title = !stats.enabled ? 'Ad blocking is off' : allowed ? 'Ads are allowed on this site' : 'Ads and trackers blocked since Bro started';
}
function wireShield(): void {
  $('shield').removeAttribute('hidden');
  bro.plugin.on<AdblockStats>('adblock:stats', renderShield);
  void bro.plugin.invoke<AdblockStats>('adblock:get').then(renderShield);
}

// --- Mode switch (Browse + plugin surfaces) --------------------------------
// Built from the plugins actually present in THIS build: a surface plugin that
// was excluded simply never shows a button (and with none, no switch at all).
const modeSwitch = $('mode-switch');
let currentMode = 'browse';

function renderModes(infos: PluginInfo[]): void {
  const surfaces = infos.flatMap((p) => (p.surface ? [p.surface] : []));
  modeSwitch.replaceChildren();
  modeSwitch.toggleAttribute('hidden', surfaces.length === 0);
  const mk = (mode: string, label: string) => {
    const b = document.createElement('button');
    b.className = 'mode-btn' + (mode === currentMode ? ' active' : '');
    b.textContent = label;
    b.dataset.mode = mode;
    b.addEventListener('click', () => bro.setMode(mode));
    modeSwitch.appendChild(b);
  };
  mk('browse', 'Browse');
  for (const sf of surfaces) mk(sf.mode, sf.label);
}

bro.onModeChanged((m) => {
  currentMode = m;
  document.body.dataset.mode = m;
  modeSwitch.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.mode === m),
  );
});

void bro.activePlugins().then((infos) => {
  renderModes(infos);
  if (infos.some((p) => p.id === 'adblock')) wireShield();
});
