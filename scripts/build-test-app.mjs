// Exercise the complete live path with intercepted synthetic data. Pages builds use `npm run build`.
import { spawnSync } from 'node:child_process';
const env = { ...process.env, VITE_LIVE_API_URL: 'https://dale-live.test.workers.dev', VITE_CONTACT_EMAIL: '', VITE_SPANISH: '1' };
delete env.VITE_NY_NOW;
const build = (args, settings) => spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', ...args], {
  stdio: 'inherit', env: settings,
}).status ?? 1;
process.exitCode = build([], env) || build(['--outDir', 'dist/ny-now-test'], { ...env, BASE: '/ny-now-test/', VITE_NY_NOW: '1' });
