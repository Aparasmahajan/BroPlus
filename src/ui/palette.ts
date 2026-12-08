// Command palette (Vivaldi / Arc) and tab search (Chrome) in one floating box.
// "all": tabs, commands, bookmarks, history — or "go to / search" what you typed.
// "tabs": just open and recently closed tabs. Typing ">" first searches commands only.
import type { CommandId } from '../shared/shortcuts';
import type { PaletteData, PaletteMode } from '../shared/ipc-contract';
import { formatAccel } from '../shared/keys';

const bro = window.bro;
const isMac = bro.platform === 'darwin';
const q = document.getElementById('q') as HTMLInputElement;
const list = document.getElementById('list')!;
const modeEl = document.getElementById('mode')!;
const hint = document.getElementById('hint')!;

interface Item {
  section: string;
  title: string;
  sub: string;
  icon?: string;
  letter?: string;
  tag?: string;
  score: number;
  run: () => void;
}

let data: PaletteData | null = null;
let mode: PaletteMode = 'all';
let items: Item[] = [];
let sel = 0;

/** Every word typed must appear in the title or address; earlier, title hits rank higher. */
function score(words: string[], title: string, url: string): number {
  if (!words.length) return 1;
  const t = title.toLowerCase();
  const u = url.toLowerCase();
  let total = 0;
  for (const w of words) {
    const ti = t.indexOf(w);
    const ui = u.indexOf(w);
    if (ti === -1 && ui === -1) return 0;
    if (ti === 0) total += 100;
    else if (ti > 0) total += /[\s\-_/.:]/.test(t[ti - 1]) ? 70 : 40;
    else total += 10;
  }
  return total;
}

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function build(): void {
  if (!data) return;
  const raw = q.value.trim();
  const commandsOnly = raw.startsWith('>');
  const text = commandsOnly ? raw.slice(1).trim() : raw;
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const out: Item[] = [];
  const add = (section: string, max: number, found: Item[]) => {
    out.push(...found.filter((i) => i.score > 0).sort((a, b) => b.score - a.score).slice(0, max).map((i) => ({ ...i, section })));
  };
  const open = (url: string) => () => {
    bro.closePalette();
    bro.newTab(url);
  };

  if (!commandsOnly) {
    add(
      'Open tabs',
      mode === 'tabs' ? 50 : 8,
      data.tabs.map((t) => ({
        section: '',
        title: t.title,
        sub: t.url || 'New Tab',
        icon: t.favicon,
        tag: [t.active ? 'current' : '', t.pinned ? 'pinned' : '', t.group?.name ?? '', t.sleeping ? 'sleeping' : '']
          .filter(Boolean)
          .join(' · '),
        score: score(words, t.title, t.url),
        run: () => {
          bro.closePalette();
          bro.activateTab(t.id);
        },
      })),
    );
    add(
      'Recently closed',
      mode === 'tabs' && !words.length ? 8 : 4,
      data.closed.map((c) => ({ section: '', title: c.title || c.url, sub: c.url, letter: '↺', score: score(words, c.title, c.url), run: open(c.url) })),
    );
  }
  if (mode === 'all') {
    if (words.length || commandsOnly) {
      add(
        'Commands',
        commandsOnly ? 40 : 6,
        data.commands.map((c) => ({
          section: '',
          title: c.label,
          sub: '',
          letter: '›',
          tag: c.keys ? formatAccel(c.keys, isMac) : '',
          score: score(words, c.label, c.id),
          run: () => {
            bro.closePalette();
            bro.runCommand(c.id as CommandId);
          },
        })),
      );
    }
    if (words.length && !commandsOnly) {
      add('Bookmarks', 5, data.bookmarks.map((b) => ({ section: '', title: b.title || b.url, sub: b.url, letter: '★', score: score(words, b.title, b.url), run: open(b.url) })));
      // History: one entry per address.
      const seen = new Set<string>();
      const hist = data.history.filter((h) => !seen.has(h.url) && seen.add(h.url));
      add('History', 5, hist.map((h) => ({ section: '', title: h.title || h.url, sub: h.url, letter: '⌚', score: score(words, h.title, h.url), run: open(h.url) })));
      // An address goes first; a search goes first only when nothing else matched.
      const looksLikeAddress = !/\s/.test(text) && (/^\w+:\/\//.test(text) || /\.[a-z]{2,}(\/|$)/i.test(text));
      (looksLikeAddress || !out.length ? out.unshift.bind(out) : out.push.bind(out))({
        section: 'Go',
        title: text,
        sub: /\s/.test(text) || !/\./.test(text) ? 'Search the web' : `Open ${host(/^\w+:/.test(text) ? text : `https://${text}`)}`,
        letter: '↵',
        score: 1,
        run: open(text),
      });
    }
  }
  items = out;
  sel = Math.min(sel, Math.max(0, items.length - 1));
  draw(words);
}

function highlight(el: HTMLElement, text: string, words: string[]): void {
  const lower = text.toLowerCase();
  const marks: [number, number][] = [];
  for (const w of words) {
    const i = lower.indexOf(w);
    if (i >= 0) marks.push([i, i + w.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  let at = 0;
  for (const [s, e] of marks) {
    if (s < at) continue;
    el.append(text.slice(at, s));
    const m = document.createElement('mark');
    m.textContent = text.slice(s, e);
    el.append(m);
    at = e;
  }
  el.append(text.slice(at));
}

function draw(words: string[]): void {
  list.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = mode === 'tabs' ? 'No tab matches' : 'Nothing matches — try fewer words';
    list.append(empty);
    return;
  }
  let section = '';
  items.forEach((it, i) => {
    if (it.section !== section && it.section !== 'Go') {
      section = it.section;
      const h = document.createElement('div');
      h.className = 'section';
      h.textContent = section;
      list.append(h);
    }
    const row = document.createElement('div');
    row.className = 'item' + (i === sel ? ' sel' : '');
    row.setAttribute('role', 'option');
    if (it.icon) {
      const img = document.createElement('img');
      img.src = it.icon;
      img.alt = '';
      row.append(img);
    } else {
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.textContent = it.letter ?? '';
      row.append(dot);
    }
    const text = document.createElement('div');
    text.className = 'text';
    const title = document.createElement('span');
    title.className = 'title';
    highlight(title, it.title, words);
    text.append(title);
    if (it.sub) {
      const sub = document.createElement('span');
      sub.className = 'sub';
      sub.textContent = it.sub;
      text.append(sub);
    }
    row.append(text);
    if (it.tag) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = it.tag;
      row.append(tag);
    }
    row.addEventListener('mousemove', () => {
      if (sel !== i) {
        sel = i;
        mark();
      }
    });
    row.addEventListener('click', () => it.run());
    list.append(row);
  });
}

function mark(): void {
  const rows = list.querySelectorAll('.item');
  rows.forEach((r, i) => r.classList.toggle('sel', i === sel));
  rows[sel]?.scrollIntoView({ block: 'nearest' });
}

q.addEventListener('input', () => {
  sel = 0;
  build();
});
q.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
    e.preventDefault();
    sel = Math.min(items.length - 1, sel + 1);
    mark();
  } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
    e.preventDefault();
    sel = Math.max(0, sel - 1);
    mark();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    items[sel]?.run();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    bro.closePalette();
  }
});

bro.onPaletteOpen(async (m) => {
  mode = m;
  modeEl.textContent = m === 'tabs' ? 'Tabs' : 'Everything';
  q.placeholder = m === 'tabs' ? 'Search open tabs' : 'Search tabs, commands, bookmarks, history — or type an address';
  hint.textContent = m === 'tabs' ? '' : 'Start with > for commands only';
  q.value = '';
  sel = 0;
  data = await bro.getPaletteData();
  // Tab search starts on the tab before the current one (quick back-and-forth, like Chrome).
  if (m === 'tabs') {
    build();
    const cur = items.findIndex((i) => i.tag?.includes('current'));
    if (cur >= 0 && items.length > 1) sel = cur === 0 ? 1 : 0;
    mark();
  } else {
    build();
  }
  q.focus();
});
