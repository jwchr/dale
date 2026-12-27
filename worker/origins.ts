/** The web pages that may ask Dale's server: Dale's own address, and the GitHub address it had until Dec 27, 2026. */
const DALE_ORIGINS: readonly string[] = [
  'https://dale.jeffchristman.com', 'https://jwchr.github.io',
  // Until GitHub has a certificate for the new address it sends riders to it without https. Remove once https is enforced.
  'http://dale.jeffchristman.com',
];
export const isDaleOrigin = (origin: string | null): origin is string => origin !== null && DALE_ORIGINS.includes(origin);
/** What `access-control-allow-origin` says: the page that asked when it is Dale's, else Dale's own address. */
export const allowedOrigin = (origin: string | null): string => isDaleOrigin(origin) ? origin : DALE_ORIGINS[0]!;
