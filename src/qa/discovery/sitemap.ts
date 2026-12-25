/** The addresses a site lists itself (#348): `Sitemap:` lines of robots.txt, else /sitemap.xml. Only files of the same site are read. */
export type FetchText = (url: string) => Promise<string | undefined>;

export const MAX_SITEMAP_FILES = 10;
export const MAX_SITEMAP_ADDRESSES = 1_000;

const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (m, e: string) => {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  if (!e.startsWith('#')) return named[e.toLowerCase()] ?? m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

/** `loc` values of a sitemap or a sitemap index. The worker has no XML parser, and only this one element matters. */
export function readSitemap(xml: string): { index: boolean; urls: string[] } {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '');
  const urls = [...text.matchAll(/<(?:\w+:)?loc\s*>\s*(?:<!\[CDATA\[)?([^<\]]{1,4000}?)(?:\]\]>)?\s*<\/(?:\w+:)?loc\s*>/gi)].map((m) => decode(m[1]!.trim()));
  return { index: /<(?:\w+:)?sitemapindex[\s>]/i.test(text), urls };
}

export async function sitemapAddresses(origin: string, fetchText: FetchText): Promise<string[]> {
  const own = (url: string) => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  const robots = (await fetchText(`${origin}/robots.txt`)) ?? '';
  const listed = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]!).filter(own);
  const files = listed.length ? listed : [`${origin}/sitemap.xml`];
  const read = new Set<string>();
  const out = new Set<string>();
  while (files.length && read.size < MAX_SITEMAP_FILES) {
    const file = files.shift()!;
    if (read.has(file)) continue;
    read.add(file);
    const text = await fetchText(file);
    if (!text) continue;
    const { index, urls } = readSitemap(text);
    // Relative addresses are not allowed there, and other sites are not this one's to list.
    for (const u of urls.filter(own)) {
      if (index) files.push(u);
      else if (out.size < MAX_SITEMAP_ADDRESSES) out.add(u);
    }
  }
  return [...out];
}
