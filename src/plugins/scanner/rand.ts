// A short random hex token, from the Web Crypto API — present in Node, Electron's main process and
// an Android WebView alike, so the scanner engine stays free of Node-only imports and bundles for
// the browser as it is.
export function randomToken(bytes = 4): string {
  const a = new Uint8Array(bytes);
  (globalThis.crypto as Crypto).getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** base64 → UTF-8 text, or '' if the bytes aren't valid UTF-8 (e.g. an image). Cross-environment. */
export function base64ToText(b64: string): string {
  try {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return '';
  }
}
