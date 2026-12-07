import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const recipesDir = path.join(root, 'skills', 'ship-safely', 'recipes');
const readme = readFileSync(path.join(root, 'README.md'), 'utf8');

function readmeHosts() {
  const section = readme.split(/^## Supported hosts$/m)[1]?.split(/^## /m)[0] ?? '';
  const rows = {};
  for (const line of section.split('\n')) {
    const m = line.match(/^\|\s*`([a-z0-9-]+)`\s*\|[^|]*\|\s*([^|]*?)\s*\|\s*$/);
    if (m) rows[m[1]] = m[2];
  }
  return rows;
}

test('README hosts table lists every recipe with its testedLive value', () => {
  const rows = readmeHosts();
  const expected = {};
  for (const f of readdirSync(recipesDir).filter((n) => n.endsWith('.json'))) {
    const r = JSON.parse(readFileSync(path.join(recipesDir, f), 'utf8'));
    assert.equal(typeof r.testedLive, 'boolean', `${f}: testedLive must be a boolean`);
    expected[r.id] = r.testedLive ? 'yes' : 'no';
  }
  assert.ok(Object.keys(expected).length > 0, 'no recipes found');
  assert.deepEqual(rows, expected);
});

test('README install lines name one repository address, and the personal check allows exactly it', () => {
  const add = readme.match(/^\/plugin marketplace add ([A-Za-z0-9-]+\/ship-safely)$/m);
  assert.ok(add, 'a copy-paste marketplace line with a real owner');
  const slug = add[1];
  assert.doesNotMatch(readme, /<owner>\/ship-safely/, 'no placeholder left to fill in');
  assert.match(readme, new RegExp(`git clone https://github\\.com/${slug}\\.git`), 'the clone line names the same repository');
  for (const m of readme.matchAll(/(?:github\.com\/|marketplace add )([A-Za-z0-9-]+)\/ship-safely/g)) {
    assert.equal(`${m[1]}/ship-safely`, slug, `every mention names the same owner: ${m[0]}`);
  }
  const allow = readFileSync(path.join(root, '.personal-allow'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(allow, [slug], '.personal-allow holds the repository address and nothing else');
});

test('README and the plan-limits reference say what taking a release out of the trusted set can do', () => {
  const limits = readFileSync(path.join(root, 'skills', 'ship-safely', 'references', 'github-plan-limits.md'), 'utf8');
  for (const [name, text] of [['README', readme], ['github-plan-limits.md', limits]]) {
    const flat = text.replace(/\s+/g, ' ');
    assert.doesNotMatch(flat, /nuisance/, `${name}: no longer calls it a nuisance`);
    for (const how of [/forge a `rolled-back\/\*` marker/, /move or delete its tag/, /edit its Release text/, /delete its `deploy-production\.yml` run/]) assert.match(flat, how, `${name}: names ${how}`);
    assert.match(flat, /changes what gets rolled back/, `${name}: rollback target`);
    assert.match(flat, /while an unmerged hotfix is live, a later release from `main` passes the history check and undoes it/, `${name}: hotfix`);
    assert.match(flat, /None of this goes beyond what any writer can already do by merging a workflow change/, `${name}: not an escalation`);
    assert.match(flat, /the protections are the same/, `${name}: same protections`);
  }
});

test('the docs say how a health endpoint can confirm which release is live, and how to get the commit into the build', () => {
  const ref = (p) => readFileSync(path.join(root, 'skills', 'ship-safely', ...p.split('/')), 'utf8').replace(/\s+/g, ' ');
  const docs = {
    README: readme.replace(/\s+/g, ' '),
    'setup.md': ref('references/setup.md'),
    'hosts/README.md': ref('references/hosts/README.md'),
    'hosts/netlify.md': ref('references/hosts/netlify.md'),
    'RELEASING.md': ref('templates/RELEASING.md'),
  };
  for (const [name, text] of Object.entries(docs)) {
    assert.match(text, /git rev-parse HEAD/, `${name}: how to get the commit into the build`);
  }
  for (const name of ['README', 'setup.md', 'RELEASING.md']) {
    assert.match(docs[name], /\{"(?:ok": true, ")?commit": "<sha>"\}/, `${name}: the response shape`);
    assert.match(docs[name], /`local`/, `${name}: a placeholder fails`);
  }
  for (const name of ['setup.md', 'RELEASING.md']) assert.match(docs[name], /not `GITHUB_SHA`|Do not use `GITHUB_SHA`/, `${name}: GITHUB_SHA is wrong in a hotfix or rollback`);
  assert.match(docs['setup.md'], /### A health endpoint that names its commit/);
});

test('RELEASING.md explains the baseline, hotfix_sha and fresh runs; the smoke test says what a local run needs', () => {
  const tpl = (p) => readFileSync(path.join(root, 'skills', 'ship-safely', 'templates', ...p.split('/')), 'utf8');
  const releasing = tpl('RELEASING.md');
  const flat = releasing.replace(/\s+/g, ' ');
  const production = flat.split('## Production')[1].split('## When production is broken')[0];
  // The one-time baseline, before the first ordinary release.
  assert.ok(production.includes('gh workflow run deploy-production.yml --ref main -f mode=baseline -f rollout=full'), 'the baseline command');
  assert.match(production, /Before the first release: the baseline \(once\)/);
  assert.match(production, /A repository admin/);
  assert.match(production, /Confirm production already runs the head of `main`/);
  assert.match(production, /it does not deploy/);
  // Every mention of the baseline command comes before the inputs of an ordinary release.
  assert.ok(production.lastIndexOf('mode=baseline') < production.indexOf('| Input |'), 'the baseline comes before the inputs of an ordinary release');
  // The inputs table: hotfix_sha, never a sha row; how single and batch pick their commit.
  const rows = releasing.split('\n').filter((l) => /^\| `[a-z_]+` \|/.test(l)).map((l) => l.match(/^\| `([a-z_]+)`/)[1]);
  assert.ok(rows.includes('hotfix_sha'), rows.join(', '));
  assert.ok(!rows.includes('sha'), 'no sha input row');
  const hotfixRow = releasing.split('\n').find((l) => l.startsWith('| `hotfix_sha` |'));
  assert.match(hotfixRow, /`single` and `batch`: they release `main` as it is when the run starts/);
  assert.match(releasing.split('\n').find((l) => l.startsWith('| `mode` |')), /`hotfix` = the hotfix commit in `hotfix_sha`\. `baseline`/);
  assert.match(production, /Never re-run a production or rollback run/);
  // The smoke test: what a local run needs, next to the local command.
  const smoke = tpl('tests/smoke/smoke.e2e.js');
  const lines = smoke.split('\n');
  const at = lines.findIndex((l) => l.includes('npx playwright test --config tests/smoke/playwright.config.mjs'));
  assert.ok(at >= 0);
  const near = lines.slice(at, at + 3).join('\n');
  assert.match(near, /npm i -D @playwright\/test/);
  assert.match(near, /npx playwright install chromium/);
});

test('rollback-hotfix.md lists the known limits, each with its manual way out', () => {
  const text = readFileSync(path.join(root, 'skills', 'ship-safely', 'references', 'rollback-hotfix.md'), 'utf8');
  const section = text.split('### Known limits')[1]?.split(/^## /m)[0] ?? '';
  const flat = section.replace(/\s+/g, ' ');
  const items = section.split('\n').filter((l) => /^\d+\. \*\*/.test(l));
  assert.equal(items.length, 5, items.join('\n'));
  assert.match(flat, /Canary steps are not enforced in order.*`percent=100` is a full release of that commit/);
  assert.match(flat, /tagging failed.*A tag or Release made by hand is never trusted.*gh workflow run deploy-production\.yml --ref main -f mode=single -f rollout=full.*gh workflow run rollback\.yml --ref main -f tag=<last release>/);
  assert.match(flat, /`flag_only` trusts the `sha` it is given/);
  assert.match(flat, /hotfix canary that is not merged back is refused.*-f tag=<release to put back> -f flag=<name>/);
  assert.match(flat, /writing a `rolled-back\/` marker failed.*gh api -X POST repos\/\{owner\}\/\{repo\}\/git\/refs -f ref=refs\/tags\/rolled-back\/<tag> -f sha=\$\(git rev-parse <tag>\^\{commit\}\)/);
});
