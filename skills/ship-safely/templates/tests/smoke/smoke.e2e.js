// Starter smoke test written by ship-safely. The qa check and the staging deploy run it with
// Playwright against BASE_URL (the app started on the runner for pull requests, or staging).
// The .e2e.js name keeps unit test runners (Vitest, Jest, Bun, node --test) from picking it up;
// Playwright finds it through playwright.config.mjs in this folder.
// Keep this folder self-contained (it only imports @playwright/test): the workflows copy it to a
// scratch folder with its own Playwright. Add more tests for the pages that matter most, named *.e2e.js.
// Run it yourself: BASE_URL=http://localhost:3000 npx playwright test --config tests/smoke/playwright.config.mjs
// That needs Playwright in the project (npm i -D @playwright/test) and a browser
// (npx playwright install chromium). The workflows install their own copy, so CI needs neither.
// An API-only server with no page at /: replace the home page test with requests to the endpoints
// that matter, like the health path test below.
import { test, expect } from '@playwright/test';

const baseUrl = process.env.BASE_URL;
const healthPath = process.env.HEALTH_PATH || '/';

function urlFor(pathname) {
  if (!baseUrl) throw new Error('Set BASE_URL to the site to test, for example http://localhost:3000');
  return `${baseUrl.replace(/\/+$/, '')}/${pathname.replace(/^\/+/, '')}`;
}

test('home page loads without errors', async ({ page }) => {
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`page error: ${err.message}`));
  const response = await page.goto(urlFor('/'), { waitUntil: 'load' });
  expect(response, 'the page did not answer').not.toBeNull();
  expect(response.status()).toBeLessThan(400);
  expect(errors, 'errors in the browser console').toEqual([]);
});

test('health path answers', async ({ request }) => {
  const response = await request.get(urlFor(healthPath));
  expect(response.status()).toBeLessThan(400);
});
