import { defineConfig, devices } from '@playwright/test';

// PW_PORT gives each concurrent run (another session, a reviewer's worktree) its own preview server,
// so a run never tests another branch's build. Reuse only when asked (PW_REUSE=1), e.g. while
// `npm run preview` is already running on that port; otherwise a busy port fails the run.
const port = Number.parseInt(process.env.PW_PORT ?? '', 10) || 4173;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  // One retry: the map tests draw with software WebGL and time out when the machine is busy. A test that
  // passes only on retry is listed as "flaky" in the summary, so it still shows.
  retries: 1,
  // Laptop runs print failures and the final count only (a full list is about 830 lines); GitHub keeps the list.
  reporter: process.env.CI ? [['github'], ['list']] : 'dot',
  use: { baseURL: `http://localhost:${port}`, ...devices['Pixel 7'], timezoneId: 'America/New_York',
    // Tests must never talk out loud: spoken alerts go straight to macOS, past Playwright's own mute. Specs that check speech bring a stand-in.
    // The test server's address leads nowhere: a request no spec answers fails at once instead of reaching the internet.
    launchOptions: { args: ['--disable-speech-api', '--host-resolver-rules=MAP dale-live.test.workers.dev ~NOTFOUND'] } },
  webServer: { command: `npx vite preview --port ${port} --strictPort`, port, reuseExistingServer: process.env.PW_REUSE === '1' },
});
