// Playwright settings for ship-safely's smoke tests, written by ship-safely.
// Smoke tests are named *.e2e.js (or .e2e.mjs / .e2e.ts) so that unit test runners skip them;
// this file tells Playwright to look for exactly those names, in this folder only.
// The qa check and the staging deploy run: npx playwright test --config smoke/playwright.config.mjs
export default {
  testDir: '.',
  testMatch: ['**/*.e2e.js', '**/*.e2e.mjs', '**/*.e2e.ts'],
  retries: 0,
};
