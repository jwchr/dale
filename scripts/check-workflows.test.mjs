import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

function workflow(name) {
  const directory = process.env.DALE_WORKFLOW_TEST_DIR ?? '.github/workflows';
  const json = execFileSync('ruby', ['-rjson', '-ryaml', '-e',
    'puts JSON.generate(YAML.safe_load(File.read(ARGV.fetch(0))))', join(directory, name)], { encoding: 'utf8' });
  return JSON.parse(json);
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dale-workflow-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'bin'));
  return directory;
}

test('Pages serializes publishing and only deploys the latest run at the current main SHA', t => {
  const ci = workflow('ci.yml');
  const pages = ci.jobs.pages;
  const deploy = pages.steps.find(step => step.id === 'deploy');
  const guard = pages.steps.find(step => step.id === 'main-tip');
  assert.deepEqual(pages.concurrency, { group: 'dale-pages-main', 'cancel-in-progress': false, queue: 'max' });
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  assert.equal(pages.needs, 'pages-build');
  assert.equal(ci.jobs['pages-build'].needs, 'test');
  assert.equal(guard.shell, 'bash');
  assert.equal(pages.steps.indexOf(guard) + 1, pages.steps.indexOf(deploy));
  assert.equal(deploy.if, "steps.main-tip.outputs.current == 'true'");

  const directory = fixture(t);
  const sha = 'a'.repeat(40);
  const output = join(directory, 'output');
  writeFileSync(join(directory, 'bin', 'git'), [
    '#!/bin/sh',
    '[ "$*" = "ls-remote --exit-code https://example.test/owner/repo.git refs/heads/main" ] || exit 99',
    '[ -n "$MAIN_TIP" ] || exit 2',
    'printf "%s\\trefs/heads/main\\n" "$MAIN_TIP"',
  ].join('\n'), { mode: 0o700 });
  writeFileSync(join(directory, 'bin', 'gh'), [
    '#!/bin/sh',
    'case "$*" in "api repos/owner/repo/compare/$GITHUB_SHA...$MAIN_TIP --jq "*) printf "%s" "$COMPARE"; exit 0 ;; esac',
    'case "$*" in "api --method GET --paginate repos/owner/repo/actions/workflows/ci.yml/runs -f branch=main -f head_sha=$GITHUB_SHA "*) ;; *) exit 99 ;; esac',
    '[ "$RUN_NUMBERS" != "unavailable" ] || exit 3',
    'printf "%s\\n" "$RUN_NUMBERS"',
  ].join('\n'), { mode: 0o700 });
  const newer = 'b'.repeat(40);
  for (const [tip, runs, status, expected, compare = ''] of [
    [sha, '40\n42\n41', 0, 'current=true\n'],
    [sha, '43\n42', 0, ''],
    [newer, '42', 0, '', 'src/ui/App.tsx'],
    // A docs-only push after this build starts no CI run, so this build still publishes (CodeRabbit, #434).
    [newer, '42', 0, 'current=true\n', 'docs/HANDOFF.md\nREADME.md'],
    [newer, '42', 0, 'current=true\n', ''],
    [newer, '42', 0, '', 'docs/HANDOFF.md\nworker/service.ts'],
    [newer, '42', 0, '', '::not-docs-only::'],
    ['', '42', 2, ''],
    [sha, 'unavailable', 3, ''],
    [sha, '', 1, ''],
  ]) {
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', guard.run], { env: {
      ...process.env, PATH: `${directory}/bin:${process.env.PATH}`, MAIN_TIP: tip, GITHUB_SHA: sha,
      RUN_NUMBERS: runs, GITHUB_RUN_NUMBER: '42', COMPARE: compare,
      GITHUB_OUTPUT: output, GITHUB_SERVER_URL: 'https://example.test', GITHUB_REPOSITORY: 'owner/repo',
    } });
    assert.equal(result.status, status, `main SHA ${tip}, CI runs ${runs}`);
    assert.equal(readFileSync(output, 'utf8'), expected);
  }
});

test('a newer failed or cancelled run on the same commit does not stop an older successful build from publishing', () => {
  const guard = workflow('ci.yml').jobs.pages.steps.find(step => step.id === 'main-tip');
  const filter = guard.run.match(/--jq '([^']+)'/)[1];
  const runs = { workflow_runs: [
    { run_number: 100, event: 'push', conclusion: null },
    { run_number: 101, event: 'workflow_dispatch', conclusion: 'failure' },
    { run_number: 102, event: 'workflow_dispatch', conclusion: 'cancelled' },
    { run_number: 103, event: 'pull_request', conclusion: null },
    { run_number: 99, event: 'push', conclusion: 'success' },
    { run_number: 104, event: 'workflow_dispatch', conclusion: null },
  ] };
  const out = execFileSync('jq', ['-r', filter], { input: JSON.stringify(runs), encoding: 'utf8' });
  assert.deepEqual(out.trim().split('\n').map(Number), [100, 99, 104]);
});

test('a file renamed from app code into docs still counts as an app change', () => {
  const guard = workflow('ci.yml').jobs.pages.steps.find(step => step.id === 'main-tip');
  const filter = guard.run.match(/compare[^\n]*\n\s*--jq '([^']+)'/)[1];
  const run = files => execFileSync('jq', ['-r', filter], { input: JSON.stringify({ status: 'ahead', files }), encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(run([{ filename: 'docs/old.md', previous_filename: 'src/ui/App.tsx' }]), ['docs/old.md', 'src/ui/App.tsx']);
  assert.deepEqual(run([{ filename: 'docs/HANDOFF.md' }]), ['docs/HANDOFF.md']);
});

test('an omitted Worker dispatch mode selects read-only qualification', () => {
  const worker = workflow('live-worker.yml');
  // Psych uses YAML 1.1 and interprets the unquoted "on" key as true.
  const mode = (worker.on ?? worker.true).workflow_dispatch.inputs.history_collection;
  assert.equal(mode.default, 'qualify-enabled');
  assert.ok(mode.options.includes(mode.default) && mode.options.includes('disabled'));
  const steps = worker.jobs.deploy.steps;
  assert.ok(steps.some(step => step.if === "inputs.history_collection == 'qualify-enabled'"
    && step.run === 'node scripts/deploy-live-worker.mjs'));
  assert.equal(steps.find(step => step.run === 'node scripts/stop-history-collection.mjs').if,
    "inputs.history_collection == 'disabled'");
});

test('CI installs the headless Chromium shell and keeps every test command', () => {
  const commands = workflow('ci.yml').jobs.test.steps.map(step => step.run);
  for (const command of ['npm run check', 'npm test', 'npm run worker:check', 'npm run build:test']) {
    assert.ok(commands.includes(command), command);
  }
  const browser = commands.indexOf('npx playwright install --with-deps --only-shell chromium');
  assert.ok(browser >= 0 && browser < commands.indexOf('npm run test:e2e'));
});

test('the archive installs only locked Wrangler dependencies before running the archive', t => {
  const steps = workflow('static-archive.yml').jobs.archive.steps;
  const prepare = steps.find(step => step.name === 'Prepare the Wrangler-only dependency manifest');
  const install = steps.find(step => step.name === 'Install locked Wrangler dependencies');
  assert.ok(prepare && install);
  assert.equal(install['working-directory'], '${{ runner.temp }}/dale-static-archive');
  assert.equal(install.run, 'npm ci --no-audit --no-fund');
  assert.equal(steps.indexOf(prepare) + 1, steps.indexOf(install));
  assert.equal(steps[steps.indexOf(install) + 1].run, 'node scripts/archive-static-gtfs.mjs');
  const directory = fixture(t);
  const lock = readFileSync('package-lock.json', 'utf8');
  copyFileSync('package-lock.json', join(directory, 'package-lock.json'));
  execFileSync('bash', ['-eo', 'pipefail', '-c', prepare.run], { cwd: directory, env: {
    ...process.env, RUNNER_TEMP: directory,
  } });
  const modules = readlinkSync(join(directory, 'node_modules'));
  assert.equal(modules, join(directory, 'dale-static-archive', 'node_modules'));
  const spec = JSON.parse(readFileSync(join(modules, '..', 'package.json'), 'utf8'));
  assert.deepEqual(spec.dependencies, { wrangler: JSON.parse(lock).packages[''].devDependencies.wrangler });
  assert.equal(spec.devDependencies, undefined);
  assert.equal(readFileSync(join(modules, '..', 'package-lock.json'), 'utf8'), lock);
});
