// Run from the repository root with its installed dependencies (Node 22).
// With ETA_BACKTEST_READER and ETA_READER_TOKEN set, run:
// node scripts/eta-backtest.mjs --from 2026-11-08 --to 2026-11-14 --out /tmp/eta-report.json --ledger /tmp/eta-ledger.json --worker-class-b COUNT
// Both dates are inclusive UTC archive days. Use a new output file outside the repository's worktrees.
// The reader must serve GET /list?prefix=...[&cursor=...] (one page: { objects: [key, size][], cursor? })
// and GET /get?key=... and stay on localhost.
// The JSON is aggregate-only. A "read-cap" stop means it describes a partial replay.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

class CliError extends Error {}
const repo = fileURLToPath(new URL('../', import.meta.url));
const usage = 'Provide --from YYYY-MM-DD --to YYYY-MM-DD --out FILE --ledger FILE --worker-class-b COUNT.';

function readerBase(value) {
  const match = value && value.trim() === value && /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
    throw new CliError('Set ETA_BACKTEST_READER to http://127.0.0.1:<port>.');
  }
  return new URL(value);
}

function count(value, flag) {
  const parsed = Number(value);
  if (!value || /\D/.test(value) || !Number.isSafeInteger(parsed)) throw new CliError(`Set ${flag} to a nonnegative integer.`);
  return parsed;
}

function inside(root, path) {
  const fold = value => process.platform === 'darwin' ? value.toLowerCase() : value;
  const rest = relative(fold(root), fold(path));
  return rest === '' || (rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest));
}

async function outputPath(value, flag) {
  const path = resolve(value);
  const worktrees = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length));
  const roots = [await realpath(repo), ...worktrees];
  const check = candidate => {
    if (roots.some(root => inside(root, candidate))) throw new CliError(`Choose an ${flag} file outside this git repository.`);
  };
  check(path);
  let parent;
  try { parent = await realpath(dirname(path)); }
  catch { throw new CliError(`Choose an ${flag} file in an existing, writable directory.`); }
  const target = join(parent, basename(path));
  check(target);
  return target;
}

async function existingFile(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function ledgerReads(path, month) {
  try {
    const file = await existingFile(path);
    if (!file) return 0;
    if (!file.isFile() || file.size > 1024) throw new Error();
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    if (typeof ledger?.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(ledger.month)
      || !Number.isSafeInteger(ledger.reads) || ledger.reads < 0) throw new Error();
    return ledger.month === month ? ledger.reads : 0;
  } catch { throw new CliError('Could not read the monthly ledger. Check that it is a valid JSON ledger file.'); }
}

async function saveJson(path, value, noOverwrite = false) {
  const temp = join(dirname(path), `.eta-backtest-${randomUUID()}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); }
    finally { await file.close(); }
    // Claim a new report path only after the complete file is ready to rename.
    const reserved = noOverwrite ? await open(path, 'wx', 0o600) : undefined;
    try { await rename(temp, path); }
    catch (error) {
      if (reserved) await unlink(path);
      throw error;
    } finally { await reserved?.close(); }
  } finally {
    try { await unlink(temp); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

async function main() {
  const month = new Date().toISOString().slice(0, 7);
  let args;
  try {
    args = parseArgs({ options: {
      from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' }, ledger: { type: 'string' },
      'worker-class-b': { type: 'string' }, 'read-cap': { type: 'string' },
    } }).values;
  } catch { throw new CliError(usage); }
  if (!args.from || !args.to || !args.out || !args.ledger || args['worker-class-b'] === undefined) throw new CliError(usage);
  const workerClassB = count(args['worker-class-b'], '--worker-class-b');
  const base = readerBase(process.env.ETA_BACKTEST_READER);
  const token = process.env.ETA_READER_TOKEN;
  if (!token || token.length < 32 || /[^a-f0-9]/i.test(token)) throw new CliError('Set ETA_READER_TOKEN to at least 32 hexadecimal characters.');
  const out = await outputPath(args.out, '--out'), ledger = await outputPath(args.ledger, '--ledger');
  if (inside(out, ledger) && inside(ledger, out)) throw new CliError('Choose separate files for --out and --ledger.');
  const reportError = 'Could not save the aggregate report. Use a new file in a writable directory.';
  if (await existingFile(out)) throw new CliError(reportError);
  const { runnerImport } = await import('vite');
  const { module: { runEtaBacktest, MONTHLY_READ_CAP } } = await runnerImport(join(repo, 'scripts/eta-backtest-core.ts'), { root: repo });
  const optionCap = args['read-cap'] === undefined ? MONTHLY_READ_CAP : count(args['read-cap'], '--read-cap');

  let reads = 0;
  async function request(endpoint, params) {
    const url = new URL(endpoint, base);
    for (const [param, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(param, value);
    reads++;
    const response = await fetch(url, { headers: { 'x-reader-token': token }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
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
  const lock = ledger + '.lock';
  // The ledger covers this run's reads once it holds them or the whole reserved cap; only then may the lock go.
  let ledgerCovers = false;
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw new CliError('Could not lock the monthly ledger. Check the directory and whether a run is active or needs reconciliation.'); }
  try {
    const previousReads = await ledgerReads(ledger, month);
    const readCap = Math.min(MONTHLY_READ_CAP - previousReads, optionCap);
    if (readCap <= 0) throw new CliError('No reads remain in the backtest cap.');
    if (workerClassB + readCap > 5_000_000) throw new CliError('The backtest cap exceeds the remaining monthly Class B headroom.');
    // Count the whole cap before the first read, so a run that is killed still counts every read it could have made.
    try { await saveJson(ledger, { month, reads: previousReads + readCap }); }
    catch { throw new CliError('Could not reserve reads in the monthly ledger. Check the ledger directory.'); }
    ledgerCovers = true;
    try { report = await runEtaBacktest(reader, args.from, args.to, { readCap }); }
    catch { throw new CliError('Backtest failed. Check the UTC date range and the local reader responses.'); }
    finally {
      try { await saveJson(ledger, { month, reads: previousReads + reads }); }
      catch { throw new CliError('Could not save the monthly ledger. It still counts the whole read cap for this run.'); }
    }
  } finally {
    if (reads === 0 || ledgerCovers) await rmdir(lock);
  }
  try { await saveJson(out, report, true); }
  catch { throw new CliError(reportError); }
  console.log(`${report.daysRead} UTC days listed, ${report.reads} reads, ${report.eventsCounted} arrivals${report.stopped ? ' (read cap reached)' : ''}.`);
}

main().catch(error => {
  console.error(error instanceof CliError ? error.message : 'Backtest setup failed. Check Git and the installed project dependencies.');
  process.exitCode = 1;
});
