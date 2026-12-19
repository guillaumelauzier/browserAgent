/**
 * The page an address shows (#144): the URL without an in-page anchor
 * ("#section-2" is the same page), but with a hash route ("#/inbox/2",
 * "#!/inbox/2"), which single-page apps use to show another page.
 */
export function pageKey(url: string | undefined): string {
  const u = url ?? '';
  const i = u.indexOf('#');
  if (i < 0) return u;
  return /^#!?\//.test(u.slice(i)) ? u : u.slice(0, i);
}
