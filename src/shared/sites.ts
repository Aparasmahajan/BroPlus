/** The part of an address a per-site setting belongs to: its host, without "www.". '' if it isn't a website. */
export function hostKey(url: string): string {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

/** Is this host, or a site it belongs to, on the list? */
export function onList(host: string, list: Iterable<string>): boolean {
  for (const s of list) if (host === s || host.endsWith(`.${s}`)) return true;
  return false;
}
