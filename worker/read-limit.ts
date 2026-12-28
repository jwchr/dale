/** Cloudflare's own counter (the `ratelimits` binding in wrangler.jsonc); counts are approximate and kept per Cloudflare location.
 * 300 a minute for one address: an open screen asks a few times a minute, so a whole household stays far below it (roadmap B7). */
export interface RateLimiter { limit(options: { key: string; delta?: number }): Promise<{ success: boolean }> }
/** One home internet line can hold 2^64 IPv6 addresses, so those count together by their first four groups. */
export function addressKey(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip; // IPv4, or IPv4 written inside IPv6
  const [head = '', tail] = ip.toLowerCase().split('::');
  const groups = (text: string) => text ? text.split(':') : [];
  const start = groups(head), end = tail === undefined ? [] : groups(tail);
  const all = tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  const plain = all.map(group => group.replace(/^0+(?=.)/, '')), home = plain.slice(0, 4);
  // Four zero groups are no home line: that range holds IPv4 written in hex (::ffff:c000:201), so the whole address counts.
  return (home.every(group => group === '0') ? plain : home).join(':');
}
/** True when this address has asked too often. A missing or failing counter never blocks a rider.
 *  A `route` with a tighter limit counts apart from the rest, each request as `delta` of the 300. */
export async function tooManyRequests(request: Request, limiter?: RateLimiter, route?: { name: string; delta: number }): Promise<boolean> {
  const ip = request.headers.get('cf-connecting-ip');
  if (!limiter || !ip) return false;
  try { return !(await limiter.limit(route ? { key: `${route.name}:${addressKey(ip)}`, delta: route.delta } : { key: addressKey(ip) })).success; }
  catch { return false; }
}
