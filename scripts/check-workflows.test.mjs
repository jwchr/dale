import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

test('Pages serializes publishing and only deploys the newest app code on main', t => {
  const ci = workflow('ci.yml');
  const pages = ci.jobs.pages;
  const deploy = pages.steps.find(step => step.id === 'deploy');
  const guard = pages.steps.find(step => step.id === 'main-tip');
  assert.deepEqual(pages.concurrency, { group: 'dale-pages-main', 'cancel-in-progress': false, queue: 'max' });
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  assert.equal(pages.needs, 'pages-build');
  assert.equal(ci.jobs['pages-build'].needs, 'test');
  assert.equal(ci.jobs['pages-build'].outputs.attempt, '${{ github.run_attempt }}');
  assert.equal(guard.env.BUILD_ATTEMPT, '${{ needs.pages-build.outputs.attempt }}');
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
    'case "$*" in "api repos/owner/repo/compare/$GITHUB_SHA...$MAIN_TIP --jq "*) ;; *) exit 99 ;; esac',
    '[ "$COMPARE" != "unavailable" ] || exit 3',
    'printf "%s" "$COMPARE"',
  ].join('\n'), { mode: 0o700 });
  const newer = 'b'.repeat(40);
  for (const [tip, status, expected, compare = '', built = '1', attempt = '1'] of [
    [sha, 0, 'current=true\n'],
    // "Re-run failed jobs" keeps attempt 1's build; its site settings may be stale, so it never publishes (CodeRabbit, #434).
    [sha, 1, '', '', '1', '2'],
    [newer, 0, '', 'src/ui/App.tsx'],
    // A docs-only push after this build starts no CI run, so this build still publishes (CodeRabbit, #434).
    [newer, 0, 'current=true\n', 'docs/HANDOFF.md\nREADME.md'],
    [newer, 0, 'current=true\n', ''],
    [newer, 0, '', 'docs/HANDOFF.md\nworker/service.ts'],
    [newer, 0, '', '::not-docs-only::'],
    ['', 2, ''],
    [newer, 3, '', 'unavailable'],
  ]) {
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', guard.run], { env: {
      ...process.env, PATH: `${directory}/bin:${process.env.PATH}`, MAIN_TIP: tip, GITHUB_SHA: sha,
      COMPARE: compare, BUILD_ATTEMPT: built, GITHUB_RUN_ATTEMPT: attempt,
      GITHUB_OUTPUT: output, GITHUB_SERVER_URL: 'https://example.test', GITHUB_REPOSITORY: 'owner/repo',
    } });
    assert.equal(result.status, status, `main SHA ${tip}, compare ${compare}`);
    assert.equal(readFileSync(output, 'utf8'), expected);
  }
});

test('every publish takes the newest train timetable, and only a changed one starts a publish', () => {
  const steps = workflow('ci.yml').jobs['pages-build'].steps;
  const take = steps.findIndex(step => step.run === 'node scripts/refresh-rail-schedule.mjs --out public/data/rail.json');
  assert.ok(take > steps.findIndex(step => step.run === 'npm ci') && take < steps.findIndex(step => step.run === 'npm run build'));
  // A crash must stop the publish: the saved timetable could replace a newer one.
  assert.equal(steps[take]['continue-on-error'], undefined);

  // The bus routes' streets are taken too, and a publish never waits on them.
  const streets = steps.findIndex(step => step.run === 'node scripts/refresh-bus-lines.mjs --out public/data/bus-lines.json');
  assert.ok(streets > take && streets < steps.findIndex(step => step.run === 'npm run build'));
  assert.equal(steps[streets]['continue-on-error'], true);

  const timetable = workflow('train-timetable.yml'), { check, publish } = timetable.jobs;
  assert.deepEqual(Object.keys(timetable.jobs), ['check', 'publish']);
  assert.deepEqual(timetable.permissions, { contents: 'read' });
  assert.equal(check.if, "github.ref == 'refs/heads/main' && github.repository == 'jwchr/dale'");
  assert.equal(check.steps.find(step => step.id === 'timetable').run, 'node scripts/refresh-rail-schedule.mjs --check');
  assert.deepEqual(check.outputs, { changed: '${{ steps.timetable.outputs.changed }}' });
  // The job that runs packages and reads NJ Transit's file holds no token that can start anything; the one that does runs nothing else.
  assert.equal(check.permissions, undefined);
  assert.ok(!JSON.stringify(check).includes('github.token'));
  assert.deepEqual(publish.permissions, { actions: 'write' });
  assert.equal(publish.needs, 'check');
  assert.equal(publish.if, "needs.check.outputs.changed == 'true'");
  assert.deepEqual(publish.steps.map(step => step.run ?? step.uses), ['gh workflow run ci.yml --ref main']);
});

test('the night switch of the bus timetable can start runs on main and nothing more', t => {
  const night = workflow('bus-timetable.yml'), { take } = night.jobs;
  assert.deepEqual(Object.keys(night.jobs), ['take']);
  assert.deepEqual(night.permissions, { contents: 'read' });
  assert.deepEqual(take.permissions, { contents: 'read', actions: 'write' });
  assert.equal(take.if, "github.ref == 'refs/heads/main' && github.repository == 'jwchr/dale'");
  // One at a time, and a waiting one is never cut off by the next.
  assert.deepEqual(night.concurrency, { group: 'dale-bus-timetable', 'cancel-in-progress': false });
  // It loads in plain Node with nothing installed.
  const bare = fixture(t);
  for (const file of ['scripts/nightly-timetable.mjs', 'src/domain/time.ts']) { mkdirSync(join(bare, dirname(file)), { recursive: true }); copyFileSync(file, join(bare, file)); }
  const loads = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./scripts/nightly-timetable.mjs')"], { cwd: bare, encoding: 'utf8' });
  assert.equal(loads.status, 0, loads.stderr);
  // No package and no other command runs beside the token, and no secret is handed over.
  assert.deepEqual(take.steps.flatMap(step => step.run ?? []), ['node scripts/nightly-timetable.mjs']);
  assert.deepEqual(take.steps.at(-1).env, { GITHUB_TOKEN: '${{ github.token }}' });
  assert.ok(!JSON.stringify(night).includes('secrets.'));
  // The names it passes on must stay the ones live-worker.yml takes ("on" reads as true in this YAML).
  const inputs = workflow('live-worker.yml').true.workflow_dispatch.inputs;
  for (const mode of ['schedule-check', 'qualify-enabled', 'rollover-enabled']) assert.ok(inputs.history_collection.options.includes(mode));
  assert.ok(inputs.canonical_context_key && inputs.expected_worker_version);
});

test('the test result is green only when the unit tests and every browser half pass', () => {
  const { jobs } = workflow('ci.yml');
  const gate = jobs.test;
  assert.deepEqual(gate.needs, ['unit', 'browser']);
  assert.match(gate.if, /!cancelled\(\)/);
  assert.equal(gate.steps.length, 1);
  assert.deepEqual(gate.steps[0].env, { UNIT: '${{ needs.unit.result }}', BROWSER: '${{ needs.browser.result }}' });
  for (const UNIT of ['success', 'failure', 'cancelled', 'skipped', '']) for (const BROWSER of ['success', 'failure', 'cancelled', 'skipped', '']) {
    const { status } = spawnSync('bash', ['-eo', 'pipefail', '-c', gate.steps[0].run], { env: { ...process.env, UNIT, BROWSER } });
    assert.equal(status === 0, UNIT === 'success' && BROWSER === 'success', `unit ${UNIT}, browser ${BROWSER}`);
  }
  // Every test file runs exactly once: the halves are 1..n, and each run asks for its own part of n.
  const { half } = jobs.browser.strategy.matrix;
  assert.deepEqual(half, half.map((_, index) => index + 1));
  assert.ok(jobs.browser.steps.some(step => step.run === `npm run test:e2e -- --shard=\${{ matrix.half }}/${half.length}`));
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

test('a night switch that arrives too late is stopped after everything is prepared and before anything is uploaded', () => {
  const steps = workflow('live-worker.yml').jobs.deploy.steps, limit = steps.findIndex(step => step.if === "inputs.upload_before != ''");
  assert.equal(steps[limit - 1].run, 'npm run worker:prepare');
  assert.match(steps[limit + 1].if, /rollover-enabled/);
  assert.equal(steps[limit + 1].run, 'node scripts/deploy-live-worker.mjs');
  assert.deepEqual(steps[limit].env, { UPLOAD_BEFORE: '${{ inputs.upload_before }}' });
  const now = Math.floor(Date.now() / 1000);
  for (const [UPLOAD_BEFORE, goes] of [[now + 60, true], [now - 1, false], ['soon', false]]) {
    const { status } = spawnSync('bash', ['-e', '-c', steps[limit].run], { env: { ...process.env, UPLOAD_BEFORE: String(UPLOAD_BEFORE) } });
    assert.equal(status === 0, goes, String(UPLOAD_BEFORE));
  }
});

test('CI installs the headless Chromium shell and keeps every test command', () => {
  const { unit, browser } = workflow('ci.yml').jobs;
  const commands = unit.steps.map(step => step.run), pages = browser.steps.map(step => step.run);
  for (const command of ['node --test scripts/check-workflows.test.mjs', 'npm run check', 'npm test', 'npm run worker:check']) {
    assert.ok(commands.includes(command), command);
  }
  const run = pages.findIndex(command => command?.startsWith('npm run test:e2e'));
  for (const command of ['npm run build:test', 'npx playwright install --with-deps --only-shell chromium']) {
    assert.ok(pages.includes(command) && pages.indexOf(command) < run, command);
  }
});

// Module specifiers a source file loads at run time: static, re-export, side-effect and dynamic imports.
// Type-only imports are skipped because Node strips them before running.
function importSpecifiers(source) {
  const pattern = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^'"]*?\sfrom\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  return [...source.matchAll(pattern)].map(match => match[1] ?? match[2] ?? match[3]);
}

// Bare packages the archive script loads, following its relative imports.
function archivePackages() {
  const seen = new Set(), packages = new Set(), queue = ['scripts/archive-static-gtfs.mjs'];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('.')) queue.push(join(dirname(file), specifier));
      else if (!specifier.startsWith('node:')) packages.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]);
    }
  }
  return packages;
}

test('the archive import check sees every way a file can load a package', () => {
  assert.deepEqual(importSpecifiers([
    "import a from 'static-default';",
    "import { b,\n  c } from \"static-named\";",
    "import * as d from '@scope/pkg/sub';",
    "export { e } from 'reexport';",
    "export * from './local.ts';",
    "import 'side-effect';",
    "const f = await import('dynamic');",
    "import type { G } from 'types-only';",
    "// a comment that says from 'nothing' is not an import",
  ].join('\n')), ['static-default', 'static-named', '@scope/pkg/sub', 'reexport', './local.ts', 'side-effect', 'dynamic']);
});

test('the archive installs only locked archive dependencies before running the archive', t => {
  const steps = workflow('static-archive.yml').jobs.archive.steps;
  const prepare = steps.find(step => step.name === 'Prepare the archive-only dependency manifest');
  const install = steps.find(step => step.name === 'Install locked archive dependencies');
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
  const root = JSON.parse(lock).packages[''];
  assert.deepEqual(spec.dependencies, {
    wrangler: root.devDependencies.wrangler,
    'gtfs-realtime-bindings': root.dependencies['gtfs-realtime-bindings'],
  });
  // Every package the archive script imports must be installed, or the nightly run dies at start.
  for (const name of archivePackages()) assert.ok(spec.dependencies[name], `archive manifest is missing ${name}`);
  assert.equal(spec.devDependencies, undefined);
  assert.equal(readFileSync(join(modules, '..', 'package-lock.json'), 'utf8'), lock);
});
