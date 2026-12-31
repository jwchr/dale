/** The web pages that may ask Dale's server: the address on GitHub, which old icons keep, and Dale's own (D147). */
const OLD = 'https://jwchr.github.io', DALE_ORIGINS: readonly string[] = [OLD, 'https://dale.jeffchristman.com'];
export const isDaleOrigin = (origin: string | null): origin is string => origin !== null && DALE_ORIGINS.includes(origin);
/** What `access-control-allow-origin` says: the page that asked when it is Dale's. Every answer that uses it also says `vary: Origin`. */
export const allowedOrigin = (origin: string | null): string => isDaleOrigin(origin) ? origin : OLD;
