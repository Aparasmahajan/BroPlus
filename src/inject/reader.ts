// Injected into a page (isolated world) when the user asks for Reader view. Bundled by
// esbuild as an IIFE exposing `BroReader`; main runs `BroReader.extract()` and gets the
// article back as plain data. Nothing here touches the page itself: Readability works
// on a clone of the document.
import { Readability } from '@mozilla/readability';

export interface Article {
  title: string;
  byline: string;
  siteName: string;
  lang: string;
  dir: string;
  content: string; // cleaned article HTML (relative links already made absolute)
  words: number;
}

export function extract(): Article | null {
  const clone = document.cloneNode(true) as Document;
  const parsed = new Readability(clone, { charThreshold: 300 }).parse();
  if (!parsed || !parsed.content) return null;
  const text = parsed.textContent ?? '';
  return {
    title: parsed.title || document.title,
    byline: parsed.byline ?? '',
    siteName: parsed.siteName ?? location.hostname,
    lang: parsed.lang || document.documentElement.lang || '',
    dir: parsed.dir ?? '',
    content: parsed.content,
    words: text.trim() ? text.trim().split(/\s+/).length : 0,
  };
}
