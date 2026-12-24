// Run from the repository root with its installed dependencies (Node 22).
// ETA_BACKTEST_READER=http://127.0.0.1:8787 node scripts/eta-backtest.mjs --from 2026-11-08 --to 2026-11-14 --out /tmp/eta-backtest.json
// Both dates are inclusive UTC archive days. Use a new output file outside the repository's worktrees.
// The reader must serve GET /list?prefix=...[&cursor=...] (one page: { objects: [key, size][], cursor? })
// and GET /get?key=... and stay on localhost.
// The JSON is aggregate-only. A "read-cap" stop means it describes a partial replay.
import { execFileSync } from 'node:child_process';
import { realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

class CliError extends Error {}
const repo = fileURLToPath(new URL('../', import.meta.url));

function readerBase(value) {
  let url;
  try { url = new URL(value); } catch { /* Report the allowed URL below. */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new CliError('Set ETA_BACKTEST_READER to an HTTP(S) URL on 127.0.0.1 or localhost.');
  }
  return url;
}

function inside(root, path) {
  const fold = value => process.platform === 'darwin' ? value.toLowerCase() : value;
  const rest = relative(fold(root), fold(path));
  return rest === '' || (rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest));
}

async function outputPath(value) {
  const path = resolve(value);
  const worktrees = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length));
  const roots = [await realpath(repo), ...worktrees];
  const check = candidate => {
    if (roots.some(root => inside(root, candidate))) throw new CliError('Choose an --out file outside this git repository.');
  };
  check(path);
  let parent;
  try { parent = await realpath(dirname(path)); }
  catch { throw new CliError('Choose an --out file in an existing, writable directory.'); }
  const target = join(parent, basename(path));
  check(target);
  return target;
}

async function main() {
  let args;
  try {
    args = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' } } }).values;
  } catch { throw new CliError('Provide --from YYYY-MM-DD --to YYYY-MM-DD --out /path/to/aggregate.json.'); }
  if (!args.from || !args.to || !args.out) throw new CliError('Provide --from YYYY-MM-DD --to YYYY-MM-DD --out /path/to/aggregate.json.');
  const base = readerBase(process.env.ETA_BACKTEST_READER);
  const out = await outputPath(args.out);
  const { runnerImport } = await import('vite');
  const { module: { runEtaBacktest } } = await runnerImport(join(repo, 'scripts/eta-backtest-core.ts'), { root: repo });

  async function request(endpoint, params) {
    const url = new URL(endpoint, base);
    for (const [param, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(param, value);
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (response.ok) return response;
    await response.body?.cancel();
    if (endpoint !== '/get' || response.status !== 404) throw new Error('reader-response-failed');
  }
  const reader = {
    async list(prefix, cursor) {
      const page = await (await request('/list', { prefix, cursor })).json();
      const objects = page?.objects, next = page?.cursor;
      if (!Array.isArray(objects) || objects.length > 1000 || !objects.every(row => Array.isArray(row) && row.length === 2
        && typeof row[0] === 'string' && Number.isSafeInteger(row[1]) && row[1] >= 0)
        || (next !== undefined && (typeof next !== 'string' || !next || next.length > 2048 || next === cursor))) throw new Error('reader-list-invalid');
      return { objects, ...(next ? { cursor: next } : {}) };
    },
    async get(key) {
      const response = await request('/get', { key });
      return response && new Uint8Array(await response.arrayBuffer());
    },
  };
  let report;
  try { report = await runEtaBacktest(reader, args.from, args.to); }
  catch {
    throw new CliError('Backtest failed. Check the UTC date range and the local reader responses.');
  }
  try { await writeFile(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch { throw new CliError('Could not save the aggregate report. Use a new file in a writable directory.'); }
  console.log(`${report.daysRead} UTC days listed, ${report.reads} reads, ${report.eventsCounted} arrivals${report.stopped ? ' (read cap reached)' : ''}.`);
}

main().catch(error => {
  console.error(error instanceof CliError ? error.message : 'Backtest setup failed. Check Git and the installed project dependencies.');
  process.exitCode = 1;
});
