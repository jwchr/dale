// The real-data check (tests/real), run by `npm run check:real` and .github/workflows/real-data-check.yml. It reads
// Dale's live public answers, so it never belongs in the ordinary test run.
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['tests/real/**/*.test.ts'], environment: 'node', testTimeout: 240_000, hookTimeout: 120_000 } });
