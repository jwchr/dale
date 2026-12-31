/**
 * dale.jeffchristman.com (D147, docs/plans/2026-12-31-own-address.md): Dale's own address is its published copy on GitHub, passed on file by file.
 * Nothing about the rider goes to GitHub: no cookie, no address, not the page they came from.
 */
const HOST = 'dale.jeffchristman.com', PUBLISHED = 'https://jwchr.github.io/dale/';
/** For part of a file, and for "not changed since". */
const PASSED = ['accept', 'if-modified-since', 'if-none-match', 'if-range', 'range'];

export const isOwnAddress = (url: URL): boolean => url.hostname === HOST;

const say = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(text, { status, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8', ...headers } });

export async function ownAddress(request: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') return say(405, 'Method not allowed', { allow: 'GET, HEAD' });
  // A phone gives its location and keeps an app offline only over https.
  if (url.protocol !== 'https:') { url.protocol = 'https:'; return say(302, '', { location: url.href }); }
  const file = new URL(`.${url.pathname}${url.search}`, PUBLISHED);
  // The browser has already worked out "..", so what is left is hidden in escapes.
  if (!file.href.startsWith(PUBLISHED) || /%(2e|2f|5c)/i.test(url.pathname)) return say(404, 'Not found');
  const headers = new Headers();
  for (const name of PASSED) { const value = request.headers.get(name); if (value) headers.set(name, value); }
  let answer: Response;
  try {
    // Files in assets/ are named after what is in them, so Cloudflare may keep them. Everything else is asked for each time: a new version shows at once.
    answer = await fetchImpl(file, { method: request.method, headers, redirect: 'manual', signal: request.signal, ...(!url.pathname.startsWith('/assets/') && { cache: 'no-store' as const }) });
  } catch { return say(502, 'Dale! could not be reached. Try again in a minute.'); }
  const reply = new Response(answer.body, answer);
  reply.headers.delete('set-cookie');
  const forward = answer.headers.get('location');
  if (forward !== null) {
    const to = new URL(forward, file);
    // GitHub adds a missing slash to a folder by naming its own address. Any other forward is not Dale's.
    if (to.host !== file.host || !to.pathname.startsWith('/dale/')) return say(502, 'Dale! could not be reached. Try again in a minute.');
    reply.headers.set('location', `https://${HOST}/${to.pathname.slice('/dale/'.length)}${to.search}`);
  }
  return reply;
}
