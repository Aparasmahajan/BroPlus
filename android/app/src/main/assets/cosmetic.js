// Hides the holes ads leave. Asks the app (over a channel taken off `window` before the page's
// own scripts run) for this site's selectors, then for ones matching the class names and ids
// that turn up in the page.
(() => {
  const port = window.__broShield;
  try { delete window.__broShield; } catch { /* keep going */ }
  if (!port || !/^https?:$/.test(location.protocol)) return;
  const sheet = new CSSStyleSheet();
  const attach = () => {
    if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  };
  port.onmessage = (e) => {
    for (const s of JSON.parse(e.data)) {
      try { sheet.insertRule(`${s}{display:none!important}`, sheet.cssRules.length); } catch { /* selector this WebView can't read */ }
    }
    attach();
  };
  port.postMessage('init');

  const seen = new Set();
  let fresh = [];
  let timer = 0;
  const note = (el) => {
    if (el.id && typeof el.id === 'string') add('#' + el.id);
    for (const c of el.classList ?? []) add('.' + c);
  };
  const add = (n) => {
    if (seen.has(n)) return;
    seen.add(n);
    fresh.push(n);
    timer ||= setTimeout(ask, 60);
  };
  const ask = () => {
    timer = 0;
    attach();
    if (fresh.length) port.postMessage(JSON.stringify(fresh.splice(0)));
  };
  const scan = (root) => {
    if (root.nodeType !== 1) return;
    note(root);
    for (const el of root.querySelectorAll('[class],[id]')) note(el);
  };
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') note(m.target);
      else for (const n of m.addedNodes) scan(n);
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id'] });
  if (document.documentElement) scan(document.documentElement);
})();
