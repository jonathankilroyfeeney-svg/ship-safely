#!/usr/bin/env node
// Renders ship-safely's workflows for every sample project in tests/fixtures into
// tests/.tmp/rendered/<fixture>/ (and a few variants with other settings), so a workflow linter can check what users would really get.
//   node tools/render-fixtures.mjs
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { renderProject } from '../skills/ship-safely/scripts/render.mjs';
import { DEFAULTS } from '../skills/ship-safely/scripts/lib/config.mjs';
import { loadRecipe } from '../skills/ship-safely/scripts/lib/recipes.mjs';
import { detectStack } from '../skills/ship-safely/scripts/detect-stack.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(root, 'tests', 'fixtures');
const outDir = path.join(root, 'tests', '.tmp', 'rendered');

// Which host recipe each sample project is rendered with.
export const FIXTURES = {
  'netlify-vite': 'netlify',
  'vercel-next': 'vercel',
  'vercel-dotdir': 'vercel',
  'cloudflare-worker': 'cloudflare',
  'fly-node': 'fly',
  'render-python': 'render',
  'railway-node': 'railway',
  'expo-eas': 'expo-eas',
  'docker-vps': 'docker-vps',
  'unknown-node': 'generic',
  'no-tests': 'generic',
  'supabase-app': 'generic',
};

const PM_COMMANDS = {
  npm: { install: 'npm ci', lint: 'npm run lint', test: 'npm test', build: 'npm run build', start: 'npm run start' },
  pnpm: { install: 'pnpm install --frozen-lockfile', lint: null, test: 'pnpm test', build: 'pnpm build', start: 'pnpm start' },
  yarn: { install: 'yarn install --frozen-lockfile', lint: 'yarn lint', test: 'yarn test', build: 'yarn build', start: 'yarn start' },
  bun: { install: 'bun install --frozen-lockfile', lint: null, test: 'bun test', build: 'bun run build', start: 'bun run start' },
  poetry: { install: 'poetry install --no-interaction', lint: null, test: 'poetry run pytest', build: null, start: 'poetry run uvicorn app.main:app --port "$PORT"' },
};

// Extra renders of a sample project with other settings, so the workflow branches every
// fixture above leaves out are linted too: a public repo (CodeQL, security-events) and an app
// with no canary method.
export const VARIANTS = {
  'netlify-vite--public': ['netlify-vite', { github: { visibility: 'public', plan: 'free', enforcement: 'protection' } }],
  'fly-node--no-canary': ['fly-node', { canary: { method: 'none' } }],
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function deepMerge(base, over) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : structuredClone(v);
  return out;
}

rmSync(outDir, { recursive: true, force: true });
const renders = [
  ...Object.keys(FIXTURES).map((fixture) => [fixture, fixture, {}]),
  ...Object.entries(VARIANTS).map(([name, [fixture, over]]) => [name, fixture, over]),
];
for (const [name, fixture, over] of renders) {
  const recipeId = FIXTURES[fixture];
  const pm = detectStack(path.join(fixturesDir, fixture)).packageManager ?? 'npm';
  const mobile = fixture === 'expo-eas';
  const config = deepMerge(DEFAULTS, {
    app: { name: 'example-app', kind: mobile ? 'mobile-ota' : 'web' },
    host: recipeId,
    packageManager: pm,
    commands: { ...PM_COMMANDS[pm], typecheck: pm === 'npm' ? 'npx tsc --noEmit' : null },
    urls: mobile
      ? { staging: null, production: null, healthPath: '/' }
      : { staging: 'https://staging.example.com', production: 'https://www.example.com', healthPath: '/health' },
    github: { visibility: 'private', plan: 'free', enforcement: 'gate' },
  });
  const dir = path.join(outDir, name);
  mkdirSync(dir, { recursive: true });
  const r = renderProject({ config: deepMerge(config, over), recipe: loadRecipe(recipeId), projectDir: dir, starterTests: true });
  console.log(`${name}: ${r.written.length} files`);
}
