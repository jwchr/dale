import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// Version, commit and build time shown in the footer and Settings, so the rider can tell which Dale they have.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };
// The last number counts releases: every GitHub build gets the next run number (0.3.157, 0.3.158…), so
// a newer Dale always shows a bigger number. A build on a laptop says "local".
const [major, minor] = pkg.version.split('.');
const version = process.env.GITHUB_RUN_NUMBER ? `${major}.${minor}.${process.env.GITHUB_RUN_NUMBER}` : `${major}.${minor}.local`;
const commit = (() => {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try { return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return 'local'; }
})();

const SW_SMALL_BYTES = 100_000;
// BASE is "./" for riders and for the tests, so one build works at any address; local dev uses "/".
// Laptop only: `npm run dev` with DALE_LIVE_PROXY_TARGET (the Worker address) and
// VITE_LIVE_API_URL set to the address `npm run dev` prints (for example http://localhost:5173)
// in a git-ignored .env.development.local shows real buses.
// The read-through drops the browser's origin, so the Worker serves reads and refuses every write (403 or 405).
const proxyTarget = loadEnv('development', process.cwd(), 'DALE_').DALE_LIVE_PROXY_TARGET;
// Only `npm run dev` forwards; `vite preview` would otherwise inherit server.proxy and reach the real Worker.
export default defineConfig(({ command, isPreview }) => ({
  base: process.env.BASE ?? '/',
  server: command === 'serve' && !isPreview && proxyTarget && /^https:\/\/dale-live\.[a-z0-9-]+\.workers\.dev$/.test(proxyTarget) ? {
    proxy: { '/v1': { target: proxyTarget, changeOrigin: true,
      configure: (proxy) => proxy.on('proxyReq', (req) => { req.removeHeader('origin'); req.removeHeader('referer'); req.removeHeader('cookie'); }) } },
  } : undefined,
  plugins: [react(), {
    name: 'dale-service-worker-build',
    apply: 'build',
    writeBundle({ dir }) {
      if (!dir) return;
      const path = join(dir, 'sw.js');
      const source = readFileSync(path, 'utf8');
      // Without the stamp every build would share one cache name and updates would mix old and new files.
      if (!source.includes('__DALE_SW_BUILD__')) throw new Error('public/sw.js lost its __DALE_SW_BUILD__ cache stamp');
      // The worker carries hashed files it still uses over from the old build's cache, and saves the small
      // lazy ones (rarely opened screens, the sign font) at install. The map code and photos stay on demand.
      for (const mark of ['/*__DALE_SW_FILES__*/', '/*__DALE_SW_SMALL__*/']) {
        if (!source.includes(mark)) throw new Error(`public/sw.js lost its ${mark} file list`);
      }
      const assets = join(dir, 'assets');
      const files = existsSync(assets) ? readdirSync(assets).sort() : [];
      // Chase downloads its routing worker on demand, live PATH loads with its trip disclosure, and the charging companies' icons with the Charge tab.
      const small = files.filter((name) => !['roads.worker-', 'livePath-', 'logos-'].some(start => name.startsWith(start))
        && /\.(js|css|woff2)$/.test(name) && statSync(join(assets, name)).size <= SW_SMALL_BYTES);
      const list = (names: string[]) => names.map((name) => JSON.stringify(`assets/${name}`)).join(',');
      writeFileSync(path, source.replace('__DALE_SW_BUILD__', randomUUID())
        .replace('/*__DALE_SW_FILES__*/', list(files)).replace('/*__DALE_SW_SMALL__*/', list(small)));
    },
  }],
  // The map's worker is an ES module (maplibre-gl 6).
  worker: { format: 'es' },
  define: {
    __DALE_VERSION__: JSON.stringify(version),
    __DALE_COMMIT__: JSON.stringify(commit),
    __DALE_BUILT_AT__: JSON.stringify(new Date().toISOString()),
  },
  test: { include: ['tests/unit/**/*.test.ts', 'tests/worker/**/*.test.ts'], environment: 'node' },
}));
