import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseDocument } from 'yaml';
import { renderProject } from '../skills/ship-safely/scripts/render.mjs';
import { DEFAULTS } from '../skills/ship-safely/scripts/lib/config.mjs';
import { loadRecipe } from '../skills/ship-safely/scripts/lib/recipes.mjs';
import { detectStack } from '../skills/ship-safely/scripts/detect-stack.mjs';
import { stagingWorkflowProblem, RUN_LINE } from '../skills/ship-safely/templates/ci-scripts/release-gate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturesDir = path.join(root, 'tests', 'fixtures');
const tmp = () => mkdtempSync(path.join(tmpdir(), 'ss-wf-'));

// Which recipe each detection fixture is rendered with. two-hosts and monorepo are detection-only.
const FIXTURES = {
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
/** Whether deploy-production builds the rollback target in a job of its own: prebuilt hosts, except those whose deploy hook builds from git on the host. */
const rollbackBuilt = (fixture) => { const r = loadRecipe(FIXTURES[fixture]); return r.buildsInDeploy !== true && r.deploysFromGit !== true; };
const WORKFLOWS = ['ci', 'security', 'qa', 'stress', 'deploy-staging', 'deploy-production', 'rollback'];
const CHECK_GREP = "grep -RnE '__FILL_ME__[A-Za-z]' .github/ RELEASING.md";
const NOT_SET_UP = 'ship-safely is not fully set up';
const GATE_RUN = 'node .github/ship-safely/release-gate.mjs --sha "$SHA" --mode "$MODE" --last-tag "$LAST_TAG"';

const PM_COMMANDS = {
  npm: { install: 'npm ci', lint: 'npm run lint', test: 'npm test', build: 'npm run build', start: 'npm run start' },
  pnpm: { install: 'pnpm install --frozen-lockfile', lint: null, test: 'pnpm test', build: 'pnpm build', start: 'pnpm start' },
  yarn: { install: 'yarn install --frozen-lockfile', lint: 'yarn lint', test: 'yarn test', build: 'yarn build', start: 'yarn start' },
  bun: { install: 'bun install --frozen-lockfile', lint: null, test: 'bun test', build: 'bun run build', start: 'bun run start' },
  poetry: { install: 'poetry install --no-interaction', lint: null, test: 'poetry run pytest', build: null, start: 'poetry run uvicorn app.main:app --port "$PORT"' },
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function deepMerge(base, over) {
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : structuredClone(v);
  return out;
}

function filledConfig(fixture, recipeId, over = {}) {
  const det = detectStack(path.join(fixturesDir, fixture));
  const pm = det.packageManager ?? 'npm';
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
  return deepMerge(config, over);
}

const cache = new Map();
function renderFixture(fixture, over = {}) {
  const key = `${fixture} ${JSON.stringify(over)}`;
  if (cache.has(key)) return cache.get(key);
  const recipe = loadRecipe(FIXTURES[fixture]);
  const config = filledConfig(fixture, recipe.id, over);
  const dir = tmp();
  const result = renderProject({ config, recipe, projectDir: dir, starterTests: true });
  const wf = {};
  for (const name of WORKFLOWS) {
    const file = path.join(dir, '.github', 'workflows', `${name}.yml`);
    assert.ok(existsSync(file), `${fixture}: ${name}.yml was not written`);
    const text = readFileSync(file, 'utf8');
    const doc = parseDocument(text);
    assert.deepEqual(doc.errors.map((e) => e.message), [], `${fixture} ${name}.yml is not valid YAML`);
    wf[name] = { text, data: doc.toJS() };
  }
  const out = { dir, result, wf, config, recipe };
  cache.set(key, out);
  return out;
}

const jobsOf = (data) => Object.entries(data.jobs ?? {});
const needsOf = (job) => [].concat(job.needs ?? []);
const stepsOf = (data) => jobsOf(data).flatMap(([, j]) => j.steps ?? []);
const triggers = (data) => (typeof data.on === 'string' ? [data.on] : Object.keys(data.on ?? {}));
const isStub = (id) => id === 'not-used';

function findBash() {
  const candidates = process.platform === 'win32'
    ? [process.env.SHIP_SAFELY_BASH, 'C:/Program Files/Git/bin/bash.exe'].filter(Boolean)
    : ['bash'];
  for (const c of candidates) {
    const r = spawnSync(c, ['-c', 'echo ok'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === 'ok') return c;
  }
  return null;
}
const bash = findBash();

/** A folder holding a `gh` that fails on every call: the plan and pick steps must not need it. */
function fakeGh() {
  const dir = tmp();
  writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\necho "unexpected gh call: $*" >&2; exit 1\n', { mode: 0o755 });
  return dir;
}
const ghDir = fakeGh();
/**
 * Stands in for the default branch's release-gate.mjs --list-releases (its selection has its own
 * tests in release-gate.test.mjs): it prints `<tag> <commit>` for the release-shaped tags named in
 * FAKE_RELEASES (ALL = every one), oldest first, leaving out tags with a rolled-back/ marker, and
 * logs the others like the real one. FAKE_RELEASES_FAIL=1 makes it fail; FAKE_LIST_LOG records
 * its arguments.
 */
const LIST_STUB = `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--canary-live') {
  // Whether a later canary step may widen: record the arguments, exit as told (FAKE_CANARY_EXIT).
  if (process.env.FAKE_CANARY_LOG) writeFileSync(process.env.FAKE_CANARY_LOG, JSON.stringify(args));
  if (process.env.FAKE_CANARY_EXIT === '1') console.log('Refused: the default branch moved (stub).');
  process.exit(Number(process.env.FAKE_CANARY_EXIT || '0'));
}
if (args[0] !== '--list-releases') {
  // Called as the release gate (rollback.yml flag_only): record the arguments, exit as told.
  if (process.env.FAKE_GATE_LOG) writeFileSync(process.env.FAKE_GATE_LOG, JSON.stringify(args));
  process.exit(Number(process.env.FAKE_GATE_EXIT || '0'));
}
if (process.env.FAKE_LIST_LOG) writeFileSync(process.env.FAKE_LIST_LOG, JSON.stringify(args));
if (process.env.FAKE_RELEASES_FAIL === '1') { console.error('release-gate: GitHub answered 500'); process.exit(2); }
const style = args[args.indexOf('--tag-style') + 1];
const re = style === 'date' ? /^v\\d{4}\\.\\d{2}\\.\\d{2}(-\\d+)?$/ : /^v\\d+\\.\\d+\\.\\d+$/;
const tags = execFileSync('git', ['tag', '--list'], { encoding: 'utf8' }).split(/\\r?\\n/).filter(Boolean);
const key = (t) => t.slice(1).split(/[.-]/).map(Number);
const cmp = (a, b) => { const x = key(a); const y = key(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; } return 0; };
const wanted = (process.env.FAKE_RELEASES ?? 'ALL').split(/\\s+/).filter(Boolean);
for (const t of tags.filter((t) => re.test(t)).sort(cmp)) {
  if (tags.includes('rolled-back/' + t)) { console.error('Not counted as a release: ' + t + ', because it was rolled back.'); continue; }
  if (!wanted.includes('ALL') && !wanted.includes(t)) { console.error('Not counted as a release: ' + t + ', because (stub) it is not in FAKE_RELEASES.'); continue; }
  console.log(t + ' ' + execFileSync('git', ['rev-parse', t + '^{commit}'], { encoding: 'utf8' }).trim());
}
`;
/** The env every deploy-production plan run needs: the run's commit, a gh that must not be called, every tag released. */
const planBase = (repo) => ({
  GITHUB_SHA: repo.head, DEFAULT_BRANCH: 'main', MODE: 'single', INPUT_HOTFIX_SHA: '', GITHUB_REPOSITORY: 'example-org/example-app',
  PATH: `${ghDir}${path.delimiter}${process.env.PATH}`, FAKE_RELEASES: 'ALL',
});

/** Run a workflow step's script the way GitHub runs `shell: bash`. */
function runStep(script, { cwd, env = {} }) {
  const file = path.join(tmp(), 'step.sh');
  writeFileSync(file, script);
  const output = path.join(tmp(), 'github_output');
  writeFileSync(output, '');
  const r = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', file.split(path.sep).join('/')], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(tmp(), 'summary'), ...env },
  });
  const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), outputs };
}

test('every fixture renders valid YAML for every workflow', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    for (const name of WORKFLOWS) assert.ok(isObj(wf[name].data) && isObj(wf[name].data.jobs), `${fixture} ${name}: no jobs`);
  }
});

test('host recipes with a filled config leave no FILL_ME markers', () => {
  for (const [fixture, recipeId] of Object.entries(FIXTURES)) {
    if (recipeId === 'generic') continue;
    const { result, wf } = renderFixture(fixture);
    assert.deepEqual(result.unfilled, [], `${fixture}: unfilled ${result.unfilled.join(', ')}`);
    for (const name of WORKFLOWS) assert.doesNotMatch(wf[name].text, /__FILL_ME__[A-Za-z]/, `${fixture} ${name}`);
  }
});

test('every workflow starts with the check-filled step', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    for (const name of WORKFLOWS) {
      const { data } = wf[name];
      const where = `${fixture} ${name}.yml`;
      const jobs = jobsOf(data);
      assert.ok(jobs.length > 0, `${where}: no jobs`);
      if (jobs.every(([id]) => isStub(id))) {
        // A switched-off workflow: never runs by itself and runs no project command.
        assert.deepEqual(triggers(data), ['workflow_dispatch'], where);
        for (const s of jobs[0][1].steps) {
          assert.equal(s.uses, undefined, where);
          assert.match(s.run, /^echo /, where);
        }
        continue;
      }
      const ids = new Set(jobs.map(([id]) => id));
      for (const [id, job] of jobs) {
        assert.ok(!isStub(id), `${where}: a stub job sits next to real jobs`);
        const needs = needsOf(job);
        if (needs.length === 0) {
          // A job may open with a branch guard (deploy-staging: hotfix branches only; deploy-production
          // and rollback: the default branch only), which needs no checkout.
          const steps = /^Only (hotfix branches|the default branch)/.test(job.steps[0].name ?? '') ? job.steps.slice(1) : job.steps;
          assert.match(steps[0].uses ?? '', /^actions\/checkout@[0-9a-f]{40}$/, `${where} job ${id}: first step must be checkout`);
          assert.equal(steps[1].name, 'check-filled', `${where} job ${id}: second step must be check-filled`);
          assert.ok(steps[1].run.includes(CHECK_GREP), `${where} job ${id}: check-filled must run ${CHECK_GREP}`);
          assert.ok(steps[1].run.includes(NOT_SET_UP), `${where} job ${id}: check-filled message`);
        } else {
          for (const n of needs) assert.ok(ids.has(n), `${where} job ${id} needs missing job ${n}`);
        }
      }
    }
  }
});

test('check-filled fails on a marker and passes on a fully rendered project', { skip: !bash && 'bash not found' }, () => {
  const { dir, wf } = renderFixture('netlify-vite');
  const script = wf.ci.data.jobs.ci.steps[1].run;
  // The rendered project contains the check-filled text itself; it must not match its own pattern.
  const clean = runStep(script, { cwd: dir });
  assert.equal(clean.status, 0, clean.out);

  const dirty = tmp();
  cpSync(path.join(dir, '.github'), path.join(dirty, '.github'), { recursive: true });
  writeFileSync(path.join(dirty, '.github', 'workflows', 'extra.yml'), 'x: __FILL_ME__commands.install__\n');
  const r = runStep(script, { cwd: dirty });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /ship-safely is not fully set up: __FILL_ME__commands\.install__/);

  const releasing = tmp();
  cpSync(path.join(dir, '.github'), path.join(releasing, '.github'), { recursive: true });
  writeFileSync(path.join(releasing, 'RELEASING.md'), 'Staging: __FILL_ME__urls.staging__\n');
  const r2 = runStep(script, { cwd: releasing });
  assert.equal(r2.status, 1, r2.out);
  assert.match(r2.out, /__FILL_ME__urls\.staging__/);
});

test('required check names are ci, security, qa and stress', () => {
  const { wf } = renderFixture('netlify-vite');
  for (const name of ['ci', 'security', 'qa', 'stress']) {
    const job = wf[name].data.jobs[name];
    assert.ok(job, `${name}.yml has no job ${name}`);
    assert.equal(job.name, name);
    assert.ok(triggers(wf[name].data).includes('pull_request'), `${name}.yml runs on pull_request`);
  }
  assert.ok(triggers(wf.security.data).includes('schedule'));
  assert.ok(stepsOf(wf.ci.data).some((s) => (s.run ?? '').includes('assert-tests-ran.mjs')), 'ci asserts tests ran');
  assert.ok(stepsOf(wf.qa.data).some((s) => (s.run ?? '').includes('assert-tests-ran.mjs')), 'qa asserts tests ran');
});

test('stress job absent when stress.enabled is false', () => {
  const on = renderFixture('netlify-vite');
  assert.ok(on.wf.stress.data.jobs.stress, 'control: stress job present when enabled');
  assert.ok(stepsOf(on.wf['deploy-staging'].data).some((s) => /run-k6-action/.test(s.uses ?? '')), 'control: staging stress');

  const off = renderFixture('netlify-vite', { stress: { enabled: false } });
  assert.equal(off.wf.stress.data.jobs.stress, undefined);
  assert.ok(!triggers(off.wf.stress.data).includes('pull_request'));
  assert.ok(!stepsOf(off.wf['deploy-staging'].data).some((s) => /k6/.test(s.uses ?? '')), 'no stress on staging');
  assert.ok(off.wf.qa.data.jobs.qa, 'qa is unaffected');
});

test('qa and stress absent for mobile apps', () => {
  const web = renderFixture('netlify-vite');
  assert.ok(web.wf.qa.data.jobs.qa, 'control: web app has qa');
  assert.ok(stepsOf(web.wf['deploy-staging'].data).some((s) => /playwright/i.test(s.run ?? '')), 'control: web staging smoke');

  const { wf } = renderFixture('expo-eas');
  for (const name of ['qa', 'stress']) {
    assert.equal(wf[name].data.jobs[name], undefined, `${name} job present for a mobile app`);
    assert.ok(!triggers(wf[name].data).includes('pull_request'), `${name}.yml must not run on PRs`);
  }
  const staging = stepsOf(wf['deploy-staging'].data);
  assert.ok(!staging.some((s) => /playwright/i.test(s.run ?? '') || /k6/.test(s.uses ?? '')), 'no web smoke or stress on staging');
  assert.ok(wf.ci.data.jobs.ci, 'mobile apps still run ci');
});

test('CodeQL only when public', () => {
  const pub = renderFixture('netlify-vite', { github: { visibility: 'public' } });
  const priv = renderFixture('netlify-vite');
  const codeql = (r) => stepsOf(r.wf.security.data).some((s) => /^github\/codeql-action\//.test(s.uses ?? ''));
  const semgrep = (r) => stepsOf(r.wf.security.data).some((s) => (s.run ?? '').includes('semgrep scan --config auto --error'));
  assert.equal(codeql(pub), true);
  assert.equal(semgrep(pub), false);
  assert.equal(codeql(priv), false);
  assert.equal(semgrep(priv), true);
  assert.equal(pub.wf.security.data.jobs.security.permissions['security-events'], 'write');
  assert.equal(priv.wf.security.data.jobs.security.permissions['security-events'], undefined);
  for (const r of [pub, priv]) {
    const steps = stepsOf(r.wf.security.data);
    assert.ok(steps.some((s) => /^gitleaks\/gitleaks-action@/.test(s.uses ?? '')), 'gitleaks');
    assert.ok(steps.some((s) => (s.run ?? '').includes('npm audit')), 'dependency audit');
  }
});

test('ci and security also run on every push to a hotfix branch, and on no other push', () => {
  // A hotfix PR that conflicts with the default branch gets no pull request checks; the release
  // gate counts these push runs instead.
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    for (const name of ['ci', 'security']) {
      assert.deepEqual(wf[name].data.on.push, { branches: ['hotfix/**'] }, `${fixture} ${name}.yml`);
    }
    for (const name of ['qa', 'stress']) assert.equal(wf[name].data.on?.push, undefined, `${fixture} ${name}.yml`);
  }
});

test('Semgrep fails a pull request or hotfix push only on the findings it adds', { skip: !bash && 'bash not found' }, () => {
  const step = stepsOf(renderFixture('netlify-vite').wf.security.data).find((st) => st.name === 'Code scanning (Semgrep)');
  assert.ok(step, 'a private repo scans with Semgrep');
  assert.equal(step.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}');
  assert.equal(step.env.EVENT, '${{ github.event_name }}');
  // A repository whose default branch moved on after the branch left it, as a pull request sees it.
  const dir = tmp();
  const git = (...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-q', '-c', 'feature');
  git('commit', '-q', '--allow-empty', '-m', 'change');
  git('switch', '-q', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'main moved on');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('switch', '-q', 'feature');
  const log = path.join(tmp(), 'pipx.log');
  // pipx is faked as a shell function, loaded through BASH_ENV (as in the symlink test below).
  const fake = path.join(tmp(), 'fake-pipx.sh');
  writeFileSync(fake, 'pipx() { printf "%s\\n" "$*" > "$PIPX_LOG"; }\n');
  const slash = (p) => p.split(path.sep).join('/');
  const scan = (env) => {
    const r = runStep(step.run, { cwd: dir, env: { BASH_ENV: slash(fake), PIPX_LOG: log, DEFAULT_BRANCH: 'main', ...env } });
    return { ...r, args: existsSync(log) ? readFileSync(log, 'utf8').trim() : '' };
  };
  for (const event of ['pull_request', 'push']) {
    rmSync(log, { force: true });
    const r = scan({ EVENT: event });
    assert.equal(r.status, 0, r.out);
    assert.match(r.args, /semgrep scan --config auto --error --baseline-commit (\w+)$/, event);
    assert.equal(r.args.split(' ').pop(), base, `${event}: the baseline is where the branch left main, not main's tip`);
  }
  for (const event of ['schedule', 'workflow_dispatch']) {
    rmSync(log, { force: true });
    const r = scan({ EVENT: event });
    assert.equal(r.status, 0, r.out);
    assert.match(r.args, /semgrep scan --config auto --error$/, `${event} scans everything`);
  }
  rmSync(log, { force: true });
  const lost = scan({ EVENT: 'pull_request', DEFAULT_BRANCH: 'trunk' });
  assert.equal(lost.status, 1, lost.out);
  assert.match(lost.out, /Could not find where this branch left trunk/);
  assert.equal(lost.args, '', 'no scan without a baseline');
});

test('deploy-production gate job runs before deploy', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { jobs } = renderFixture(fixture).wf['deploy-production'].data;
    const inDeploy = loadRecipe(FIXTURES[fixture]).buildsInDeploy === true;
    assert.ok(jobs.gate, `${fixture}: no gate job`);
    assert.ok(jobs.gate.steps.some((s) => (s.run ?? '').includes(GATE_RUN)), `${fixture}: gate step`);
    const gateStep = jobs.gate.steps.find((s) => (s.run ?? '').includes(GATE_RUN));
    assert.equal(gateStep.env.GITHUB_TOKEN, '${{ github.token }}');
    const builds = inDeploy ? [] : rollbackBuilt(fixture) ? ['build', 'build-rollback'] : ['build'];
    assert.deepEqual(needsOf(jobs.deploy), ['gate', ...builds], `${fixture}: deploy needs`);
    assert.equal(jobs.deploy.environment, 'production');
    assert.ok(needsOf(jobs.release).includes('deploy') && needsOf(jobs.release).includes('gate'));
    assert.match(jobs.release.if, /final == 'true'/);
    // No separate rollback job: it would need production credentials outside the approved job.
    // (baseline only tags a release, once, at setup.)
    assert.deepEqual(Object.keys(jobs), ['gate', ...builds, 'deploy', 'release', 'baseline'], fixture);
  }
});

test('the build jobs run project code with no environment and no secrets, and the deploy job runs none of it', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    const inDeploy = loadRecipe(FIXTURES[fixture]).buildsInDeploy === true;
    for (const [name, buildJobs, deployJob, folder] of [
      ['deploy-production', ['build', 'build-rollback'], 'deploy', 'release'],
      ['deploy-staging', ['build'], 'deploy', 'release'],
      ['rollback', ['build'], 'rollback', 'rollback'],
    ]) {
      const { jobs } = wf[name].data;
      const where = `${fixture} ${name}`;
      for (const id of buildJobs) {
        // deploy-staging always has its build job (it finds the commit); it builds only for prebuilt hosts.
        if (inDeploy && name !== 'deploy-staging') { assert.equal(jobs[id], undefined, `${where}: no ${id} job when the host builds in its deploy`); continue; }
        if (id === 'build-rollback' && !rollbackBuilt(fixture)) { assert.equal(jobs[id], undefined, `${where}: no ${id} job when the host rebuilds from git`); continue; }
        const job = jobs[id];
        assert.ok(job, `${where}: ${id} job`);
        assert.equal(job.environment, undefined, `${where} ${id}: no environment`);
        assert.deepEqual(job.permissions, { contents: 'read' }, `${where} ${id}: read only`);
        assert.doesNotMatch(JSON.stringify(job), /secrets\./, `${where} ${id}: no secrets`);
        assert.equal(job.steps.some((s) => s.name === 'Build'), !inDeploy, `${where} ${id}: builds`);
        assert.equal(job.steps.some((s) => /^actions\/upload-artifact@/.test(s.uses ?? '')), !inDeploy, `${where} ${id}: hands the build on`);
      }
      const steps = jobs[deployJob].steps;
      const runs = steps.map((s) => s.run ?? '').join('\n');
      if (!inDeploy) {
        // Prebuilt: no install, no build, no checkout of the project; the build arrives as an artifact.
        assert.ok(!steps.some((s) => ['Install', 'Build'].includes(s.name)), `${where}: the deploy job builds nothing`);
        assert.ok(steps.some((s) => /^actions\/download-artifact@/.test(s.uses ?? '')), `${where}: gets the build`);
        for (const s of steps.filter((x) => /^actions\/checkout@/.test(x.uses ?? ''))) {
          assert.equal(s.with.path, 'trusted', `${where}: only the ship-safely scripts are checked out`);
          assert.equal(s.with['sparse-checkout'], '.github/ship-safely', where);
        }
        assert.match(runs, /realpath -m -- "\$link"/, `${where}: symlinks out of the build are refused`);
      }
      // The host CLI installs outside the project, and every host command runs in the project folder.
      const cli = steps.find((s) => s.name === 'Install the host CLI');
      assert.equal(cli['working-directory'], '${{ runner.temp }}', where);
      for (const s of steps.filter((x) => ['full', 'canary', 'deploy', 'rollback', 'flag-off'].includes(x.id))) {
        assert.equal(s['working-directory'], name === 'deploy-production' && s.id !== 'rollback' && s.id !== 'flag-off' ? folder : (name === 'deploy-staging' ? folder : 'rollback'), `${where} ${s.id}: runs in the project folder`);
      }
    }
  }
});

// The automatic rollback: the steps of the approved production job that run only after a failure.
const ROLLBACK_IDS = ['rollback-target', 'rollback-checkout', 'rollback-install', 'rollback-build', 'rollback-compose', 'flag-off', 'rollback', 'rollback-health'];
const STARTED_AND_FAILED = "(failure() || cancelled()) && steps.started.outcome == 'success'";

test('automatic rollback runs inside the production job, and only once production was touched', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { jobs } = renderFixture(fixture).wf['deploy-production'].data;
    assert.equal(jobs.deploy.environment, 'production', fixture);
    const steps = jobs.deploy.steps;
    const rb = steps.filter((s) => ROLLBACK_IDS.includes(s.id));
    const inDeploy = loadRecipe(FIXTURES[fixture]).buildsInDeploy === true;
    // Prebuilt hosts put back the build made before production changed; the others rebuild here.
    const expected = (inDeploy ? ['rollback-target', 'rollback-checkout', 'rollback-install', 'rollback-build', 'rollback-compose'] : ['rollback-target', 'rollback-compose'])
      .concat(rb.some((x) => x.id === 'flag-off') ? ['flag-off'] : [], ['rollback'], rb.some((x) => x.id === 'rollback-health') ? ['rollback-health'] : []);
    assert.deepEqual(rb.map((x) => x.id), expected, fixture);
    for (const step of rb) {
      // failure() plus the deploy-started condition, on every step: a failure before production
      // changed (install, build, host CLI) rolls nothing back.
      assert.ok(step.if.startsWith(STARTED_AND_FAILED), `${fixture} ${step.id}: if is ${step.if}`);
    }
    // Each rollback step waits for the one before it, so a failed check or checkout stops the rest.
    const chain = rb.filter((s) => !['flag-off', 'rollback', 'rollback-health'].includes(s.id));
    for (let i = 1; i < chain.length; i += 1) {
      assert.ok(chain[i].if.includes(`steps.${chain[i - 1].id}.outcome == 'success'`), `${fixture} ${chain[i].id} waits for ${chain[i - 1].id}`);
    }
    const ids = steps.map((s) => s.id ?? s.name);
    const firstRollback = ids.indexOf('rollback-target');
    for (const id of ['full', 'canary']) assert.ok(ids.indexOf(id) < firstRollback, `${fixture}: ${id} before the rollback`);
    if (ids.includes('Health check on production')) assert.ok(ids.indexOf('Health check on production') < firstRollback, `${fixture}: the health check decides the rollback`);
    assert.ok(ids.indexOf('Summary') > ids.lastIndexOf(rb.at(-1).id), `${fixture}: summary last`);
    // The target comes from the gate, never from an input.
    if (inDeploy) assert.equal(steps.find((s) => s.id === 'rollback-checkout').with.ref, '${{ needs.gate.outputs.rollback_sha }}', `${fixture}: the resolved commit, never the tag name`);
    else if (rollbackBuilt(fixture)) {
      assert.equal(steps.find((s) => s.id === 'rollback-target').env.ROLLBACK_BUILT, '${{ needs.build-rollback.result }}', fixture);
      assert.match(steps.find((s) => s.id === 'rollback-target').run, /could not be built before it/, `${fixture}: no build of the target, no rollback`);
    } else {
      assert.equal(steps.find((s) => s.id === 'rollback-target').env?.ROLLBACK_BUILT, undefined, `${fixture}: the host rebuilds the old release from git`);
      assert.ok(!steps.some((s) => s.with?.name === 'rollback'), `${fixture}: no rollback build to download`);
    }
    assert.equal(jobs.deploy.env.ROLLBACK_KIND, '${{ needs.gate.outputs.rollback_kind }}', fixture);
    assert.equal(jobs.deploy.env.ROLLBACK_SHA, '${{ needs.gate.outputs.rollback_sha }}', fixture);
    assert.match(steps.find((s) => s.id === 'rollback-target').run, /there is no earlier release to go back to/);
    assert.equal(jobs.deploy.outputs.deploy_started, undefined, `${fixture}: nothing outside the job needs it`);
    const started = ids.indexOf('started');
    assert.equal(ids[started + 1], 'full', `${fixture}: deploy_started is set immediately before the first production change`);
    assert.ok(started > ids.indexOf('Install the host CLI'), `${fixture}: install, build and CLI failures happen before it`);
    // Its outcome is what the rollback steps read, so it must run only on the normal path.
    assert.equal(jobs.deploy.steps[started].if, undefined, fixture);
  }
});

test('post-rollback health checks use the scripts from the workflow commit', () => {
  for (const fixture of ['netlify-vite', 'vercel-next']) {
    const { wf } = renderFixture(fixture);
    for (const [where, job] of [['deploy-production', wf['deploy-production'].data.jobs.deploy], ['rollback', wf.rollback.data.jobs.rollback]]) {
      const trusted = job.steps.findIndex((s) => /^actions\/checkout@/.test(s.uses ?? '') && s.with?.path === 'trusted');
      assert.ok(trusted >= 0, `${fixture} ${where}: the scripts are checked out`);
      assert.equal(job.steps[trusted].with.ref, '${{ github.sha }}', `${fixture} ${where}: from this run's default-branch commit`);
      assert.equal(job.steps[trusted].with['sparse-checkout'], '.github/ship-safely', `${fixture} ${where}`);
      const health = job.steps.filter((s) => /Health check/.test(s.name));
      assert.ok(health.length >= 1, `${fixture} ${where}`);
      for (const h of health) {
        assert.match(h.run, /node trusted\/\.github\/ship-safely\/synthetic-check\.mjs/, `${fixture} ${where}`);
        assert.ok(job.steps.indexOf(h) > trusted, `${fixture} ${where}: checked out before it is used`);
        assert.equal(h['working-directory'], undefined, `${fixture} ${where}: run from the workspace, not the old release`);
      }
    }
  }
});

test('health checks after a deploy or a rollback expect the commit that should be live', { skip: !bash && 'bash not found' }, () => {
  // A stub node that records the arguments of each synthetic-check call.
  const stub = tmp();
  const log = path.join(stub, 'node.log').split(path.sep).join('/');
  writeFileSync(path.join(stub, 'node'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`, { mode: 0o755 });
  const calls = (script, env) => {
    writeFileSync(log, '');
    const r = runStep(script, { cwd: tmp(), env: { PATH: `${stub}${path.delimiter}${process.env.PATH}`, ...env } });
    assert.equal(r.status, 0, r.out);
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  };
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  for (const fixture of ['netlify-vite', 'vercel-next', 'docker-vps', 'render-python']) {
    const { wf } = renderFixture(fixture);
    // Staging: the commit the run staged.
    const stagingHealth = wf['deploy-staging'].data.jobs.verify.steps.find((s) => s.name === 'Health check');
    assert.equal(stagingHealth.env.SHA, '${{ needs.build.outputs.sha }}', fixture);
    assert.deepEqual(calls(stagingHealth.run, { SHA: A }).map((c) => c.split(' ').slice(-2).join(' ')), [`--expect-commit ${A}`], `${fixture}: staging`);
    // Production after the deploy: the released commit, on a full rollout or a flag canary.
    const deploy = wf['deploy-production'].data.jobs.deploy;
    const prodHealth = deploy.steps.find((s) => s.name === 'Health check on production');
    assert.equal(prodHealth.env.ROLLOUT, '${{ inputs.rollout }}', fixture);
    assert.equal(deploy.env.DEPLOY_SHA, '${{ needs.gate.outputs.sha }}', fixture);
    assert.match(calls(prodHealth.run, { ROLLOUT: 'full', DEPLOY_SHA: A, FLAG_NAME: '' })[0], new RegExp(`--expect-commit ${A}$`), `${fixture}: full`);
    assert.match(calls(prodHealth.run, { ROLLOUT: 'canary', DEPLOY_SHA: A, FLAG_NAME: 'ROLLOUT_X' })[0], new RegExp(`--expect-commit ${A}$`), `${fixture}: flag canary`);
    // A native or OTA canary step serves both releases at once: status only.
    assert.doesNotMatch(calls(prodHealth.run, { ROLLOUT: 'canary', DEPLOY_SHA: A, FLAG_NAME: '' })[0], /expect-commit/, `${fixture}: native canary`);
    // After the automatic rollback: the commit that was put back.
    const rbHealth = deploy.steps.find((s) => s.id === 'rollback-health');
    assert.match(calls(rbHealth.run, { ROLLBACK_SHA: B, DEPLOY_SHA: A })[0], new RegExp(`--expect-commit ${B}$`), `${fixture}: automatic rollback`);
    // rollback.yml: the commit it put back.
    const job = wf.rollback.data.jobs.rollback;
    assert.equal(job.env.SHA, '${{ needs.pick.outputs.sha }}', fixture);
    const manual = job.steps.find((s) => s.id === 'health');
    assert.match(calls(manual.run, { SHA: B })[0], new RegExp(`--expect-commit ${B}$`), `${fixture}: rollback.yml`);
  }
});

test('production and rollback runs refuse to start anywhere but the default branch', { skip: !bash && 'bash not found' }, () => {
  const { dir, wf } = renderFixture('netlify-vite');
  let checked = 0;
  for (const name of ['deploy-production', 'rollback']) {
    for (const [id, job] of jobsOf(wf[name].data)) {
      const first = job.steps[0];
      const where = `${name} job ${id}`;
      assert.match(first.name, /^Only the default branch can/, `${where}: the guard is the first step`);
      assert.equal(first.uses, undefined, where);
      assert.equal(first.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}', where);
      assert.doesNotMatch(first.run, /\$\{\{/, `${where}: no expression inside run`);
      const guard = (ref, branch = 'main', attempt = '1') => runStep(first.run, { cwd: dir, env: { GITHUB_REF: ref, DEFAULT_BRANCH: branch, GITHUB_RUN_ATTEMPT: attempt } });
      assert.equal(guard('refs/heads/main').status, 0, where);
      assert.equal(guard('refs/heads/trunk', 'trunk').status, 0, `${where}: any default branch name`);
      for (const [ref, branch] of [['refs/heads/hotfix/x', 'main'], ['refs/heads/feature', 'main'], ['refs/tags/v1.0.0', 'main'], ['refs/heads/main', 'trunk'], ['refs/heads/main-x', 'main'], ['refs/heads/main', '']]) {
        const r = guard(ref, branch);
        assert.equal(r.status, 1, `${where}: ${ref} with default ${branch || '(none)'}: ${r.out}`);
        assert.match(r.out, /Start this workflow on the default branch/);
      }
      // A re-run reuses the first attempt's gate outputs and the old commit of main, so it could
      // put an older release over a newer one: every job refuses it in its first step.
      for (const attempt of ['2', '3', '10', '', '01', '1 ']) {
        const r = guard('refs/heads/main', 'main', attempt);
        assert.equal(r.status, 1, `${where}: attempt '${attempt}' must be refused: ${r.out}`);
        assert.match(r.out, /never re-run/, `${where}: says why`);
        assert.ok(r.out.includes(`gh workflow run ${name}.yml --ref main`), `${where}: says how to start a fresh run: ${r.out}`);
        // rollback.yml has no gate job: what a re-run would reuse is the pick job's choice.
        if (name === 'rollback') {
          assert.match(r.out, /rollback runs are never re-run: a re-run reuses the pick job's earlier choice/, where);
          assert.doesNotMatch(r.out, /gate outputs/, where);
        }
      }
      assert.match(first.name, /never a re-run/, `${where}: the step name says it`);
      checked += 1;
    }
  }
  assert.equal(checked, 10, 'gate, build, build-rollback, deploy, release and baseline; pick, build, rollback and mark');
  // Re-runs are refused, so no comment may still talk about a re-run as allowed; comments stay
  // within 100 columns.
  for (const name of ['deploy-production', 'rollback', 'deploy-staging']) {
    const text = readFileSync(path.join(root, 'skills', 'ship-safely', 'templates', 'workflows', `${name}.yml`), 'utf8');
    assert.doesNotMatch(text, /re-ran/, `${name}: stale re-run comment`);
    for (const [i, line] of text.split('\n').entries()) {
      if (/^\s*#/.test(line)) assert.ok(line.length <= 100, `${name}.yml line ${i + 1} is ${line.length} columns`);
    }
  }
  // The gate and every script in the gate job come from the run's own default-branch commit.
  const gate = wf['deploy-production'].data.jobs.gate.steps;
  const checkout = gate.find((s) => /^actions\/checkout@/.test(s.uses ?? ''));
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['fetch-depth'], 0, 'every branch and tag, so the hotfix commit is there');
  const pickCheckout = wf.rollback.data.jobs.pick.steps.find((s) => /^actions\/checkout@/.test(s.uses ?? ''));
  assert.equal(pickCheckout.with.ref, '${{ github.sha }}');
  assert.equal(pickCheckout.with['fetch-depth'], 0);
});

test('deploy-production inputs and deploy-staging triggers', () => {
  const { wf } = renderFixture('netlify-vite');
  const inputs = wf['deploy-production'].data.on.workflow_dispatch.inputs;
  assert.equal(inputs.sha, undefined, 'single and batch release the default branch as the run started');
  assert.equal(inputs.hotfix_sha.required, false);
  assert.equal(inputs.hotfix_sha.type, 'string');
  assert.deepEqual(inputs.rollout.options, ['full', 'canary']);
  assert.deepEqual(inputs.mode.options, ['single', 'batch', 'hotfix', 'baseline']);
  for (const k of ['percent', 'flag', 'version', 'canary_id']) assert.ok(inputs[k], `input ${k}`);
  assert.deepEqual(triggers(wf['deploy-production'].data), ['workflow_dispatch']);
  const staging = wf['deploy-staging'].data.on;
  assert.deepEqual(staging.push.branches, ['main']);
  assert.equal(staging.workflow_dispatch?.inputs, undefined, 'no ref input: staging always deploys the commit it runs on');
  assert.ok(wf.rollback.data.on.workflow_dispatch.inputs.tag);
});

test('every rendered deploy-staging.yml passes the release gate hand-run check', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    assert.equal(stagingWorkflowProblem(wf['deploy-staging'].text), null, fixture);
    // control: the same file with a ref input under workflow_dispatch is refused
    const withRef = wf['deploy-staging'].text.replace(/^ {2}workflow_dispatch:[ \t]*$/m, '  workflow_dispatch:\n    inputs:\n      ref:\n        type: string');
    assert.notEqual(withRef, wf['deploy-staging'].text, `${fixture}: control variant applied`);
    assert.match(String(stagingWorkflowProblem(withRef)), /inputs/, fixture);
  }
});

test('deploy-staging deploys github.sha and only hand-runs on hotfix branches', { skip: !bash && 'bash not found' }, () => {
  const { dir, wf } = renderFixture('netlify-vite');
  const steps = stepsOf(wf['deploy-staging'].data);
  assert.match(steps[0].name, /hotfix/i, 'the branch guard is the first step');
  assert.equal(steps[0].uses, undefined);
  const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout'));
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.ok(steps.indexOf(checkout) > 0);
  assert.doesNotMatch(JSON.stringify(wf['deploy-staging'].data), /inputs.ref/);
  const guard = (event, ref) => runStep(steps[0].run, { cwd: dir, env: { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_SHA: 'a'.repeat(40) } });
  assert.equal(guard('push', 'refs/heads/main').status, 0);
  assert.equal(guard('workflow_dispatch', 'refs/heads/hotfix/fix-login').status, 0);
  for (const ref of ['refs/heads/main', 'refs/heads/feature/x', 'refs/heads/hotfix/', 'refs/tags/v1.0.0', 'refs/heads/xhotfix/a']) {
    const r = guard('workflow_dispatch', ref);
    assert.equal(r.status, 1, ref + ' ' + r.out);
    assert.match(r.out, /only on a hotfix branch/);
  }
});

test('stress refuses the production URL', { skip: !bash && 'bash not found' }, () => {
  const { wf, config } = renderFixture('netlify-vite');
  const refusals = [
    wf.stress.data.jobs.stress.steps.find((s) => s.name === 'refuse-production'),
    stepsOf(wf['deploy-staging'].data).find((s) => s.name === 'refuse-production'),
  ];
  for (const step of refusals) {
    assert.ok(step, 'refuse-production step');
    assert.equal(step.env.PRODUCTION_URL, config.urls.production);
    assert.ok(step.run.includes('[ "$target" = "$production" ]'), 'literal comparison');
    const at = (url) => runStep(step.run, { cwd: tmp(), env: { TARGET_URL: url, PRODUCTION_URL: step.env.PRODUCTION_URL } });
    for (const url of ['https://www.example.com', 'https://www.example.com/', 'HTTPS://WWW.EXAMPLE.COM']) {
      const r = at(url);
      assert.equal(r.status, 1, `${url} must be refused: ${r.out}`);
      assert.match(r.out, /[Rr]efusing to stress-test production/);
    }
    assert.equal(at('https://staging.example.com').status, 0);
    assert.equal(at('').status, 1, 'an empty target is refused too');
  }
  // Stress targets must come from qa's target step or staging, never production.
  const k6 = wf.stress.data.jobs.stress.steps.find((s) => /run-k6-action/.test(s.uses ?? ''));
  assert.equal(k6.env.BASE_URL, '${{ steps.target.outputs.url }}');
  assert.equal(String(k6.env.STRESS_VUS), String(config.stress.vus));
  assert.equal(String(k6.env.STRESS_P95_MS), String(config.stress.p95Ms));
  assert.equal(String(k6.env.STRESS_MAX_ERROR_RATE), String(config.stress.maxErrorRate));
});

test('generic recipe leaves FILL_ME markers and they are listed in unfilled', () => {
  for (const fixture of ['unknown-node', 'no-tests', 'supabase-app']) {
    const { result, wf } = renderFixture(fixture);
    for (const key of ['commands.deployStaging', 'commands.deployProduction', 'commands.rollback', 'commands.setEnv']) {
      assert.ok(result.unfilled.includes(key), `${fixture}: ${key} not listed in ${result.unfilled}`);
    }
    assert.match(wf['deploy-production'].text, /__FILL_ME__commands\.deployProduction__/);
    assert.match(wf['deploy-staging'].text, /__FILL_ME__commands\.deployStaging__/);
    const found = new Set();
    for (const name of WORKFLOWS) for (const m of wf[name].text.matchAll(/__FILL_ME__([A-Za-z][A-Za-z0-9_.]*?)__/g)) found.add(m[1]);
    for (const f of found) assert.ok(result.unfilled.includes(f), `${fixture}: marker ${f} not in unfilled`);
  }
});

test('every recipe secret reaches the deploy steps and nothing else', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf, recipe } = renderFixture(fixture);
    const deploySteps = [
      ['staging', wf['deploy-staging'].data.jobs.deploy.steps.find((s) => s.id === 'deploy')],
      ['production', wf['deploy-production'].data.jobs.deploy.steps.find((s) => s.id === 'full')],
      ['production', wf['deploy-production'].data.jobs.deploy.steps.find((s) => s.id === 'canary')],
      ['production', wf['deploy-production'].data.jobs.deploy.steps.find((s) => s.id === 'rollback')],
      ['production', wf.rollback.data.jobs.rollback.steps.find((s) => s.id === 'rollback')],
    ];
    for (const [where, step] of deploySteps) {
      assert.ok(step, `${fixture}: deploy step missing`);
      // Each environment gets its own names and the shared ones; never the other environment's.
      const other = where === 'staging' ? '_PRODUCTION' : '_STAGING';
      for (const name of recipe.secrets) {
        if (name.endsWith(other)) assert.equal(step.env?.[name], undefined, `${fixture}: ${name} kept off ${where} (${step.name})`);
        else assert.equal(step.env?.[name], `\${{ secrets.${name} }}`, `${fixture}: ${name} on ${step.name}`);
      }
    }
    // Secrets are never exposed workflow-wide or job-wide.
    for (const name of WORKFLOWS) {
      const { data } = wf[name];
      for (const env of [data.env, ...jobsOf(data).map(([, j]) => j.env)]) {
        for (const v of Object.values(env ?? {})) assert.doesNotMatch(String(v), /secrets\./, `${fixture} ${name}: secret in a shared env`);
      }
    }
  }
  const docker = renderFixture('docker-vps').wf;
  assert.equal(docker['deploy-production'].data.jobs.deploy.steps.find((s) => s.id === 'full').env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  assert.equal(renderFixture('netlify-vite').wf['deploy-production'].data.jobs.deploy.steps.find((s) => s.id === 'full').env.GITHUB_TOKEN, undefined);
});

test('canary step follows the canary method', () => {
  const canaryRun = (r) => r.wf['deploy-production'].data.jobs.deploy.steps.find((s) => s.id === 'canary').run;
  const rollbackSteps = (r) => r.wf['deploy-production'].data.jobs.deploy.steps.filter((s) => ROLLBACK_IDS.includes(s.id));

  const native = renderFixture('vercel-next');
  assert.match(canaryRun(native), /vercel rolling-release/);
  assert.doesNotMatch(canaryRun(native), /vercel env add/);
  assert.ok(!rollbackSteps(native).some((s) => s.id === 'flag-off'));

  const flag = renderFixture('netlify-vite');
  assert.match(canaryRun(flag), /netlify env:set/);
  assert.match(canaryRun(flag), /export NAME="\$FLAG_NAME" VALUE="\$PERCENT"/);
  const flagOff = rollbackSteps(flag).find((s) => s.id === 'flag-off');
  assert.ok(flagOff, 'flag canary rollback sets the flag to 0');
  assert.match(flagOff.run, /VALUE=0/);
  assert.match(flagOff.run, /netlify env:set/);
  // A failed first flag step shipped new code to everyone: switch the flag off AND put the old release back.
  assert.equal(flagOff.if, `${STARTED_AND_FAILED} && steps.rollback-compose.outcome == 'success' && (env.ROLLBACK_KIND == 'flag' || env.ROLLBACK_KIND == 'flag-and-release')`);
  assert.match(flagOff.run, /if \[ "\$ROLLBACK_KIND" = "flag-and-release" \]; then export DEPLOY_SHA="\$ROLLBACK_SHA"; fi/);
  const release = rollbackSteps(flag).find((s) => s.id === 'rollback');
  // The old release goes back whether or not switching the flag off worked: the two are tried
  // on their own, and the summary reports each.
  assert.equal(release.if, `${STARTED_AND_FAILED} && steps.rollback-compose.outcome == 'success' && (env.ROLLBACK_KIND == 'release' || env.ROLLBACK_KIND == 'flag-and-release')`);
  assert.doesNotMatch(release.if, /flag-off/, 'putting the old build back does not wait for the flag switch-off');
  assert.ok(rollbackSteps(flag).indexOf(flagOff) < rollbackSteps(flag).indexOf(release), 'flag off first, then the old code');

  const ota = renderFixture('expo-eas');
  assert.match(canaryRun(ota), /--rollout-percentage/);

  const none = renderFixture('netlify-vite', { canary: { method: 'none' } });
  assert.match(canaryRun(none), /canary refused/);
  assert.doesNotMatch(canaryRun(none), /netlify/);
});

test('every Netlify flag write overwrites without asking (--force)', () => {
  // netlify env:set on a key that exists already asks before overwriting it unless --force is
  // given, and nobody answers in a workflow: every flag step after the first would hang or fail.
  const envSets = (text) => text.split(/\r?\n/).filter((l) => /netlify env:set/.test(l));
  const recipe = loadRecipe('netlify');
  const fromRecipe = Object.values(recipe.commands).filter((c) => typeof c === 'string').flatMap((c) => c.split(/&&|\n/)).filter((c) => /netlify env:set/.test(c));
  assert.ok(fromRecipe.length >= 1, 'the recipe writes the flag with env:set');
  for (const c of fromRecipe) assert.match(c, /\s--force(\s|$)/, `recipe: ${c.trim()}`);
  const { wf } = renderFixture('netlify-vite');
  let seen = 0;
  for (const name of ['deploy-production', 'rollback']) {
    const lines = envSets(wf[name].text);
    assert.ok(lines.length >= 1, `${name} writes the flag`);
    for (const l of lines) {
      for (const part of l.split('&&').filter((p) => /netlify env:set/.test(p))) {
        assert.match(part, /\s--force(\s|$)/, `${name}: ${part.trim()}`);
        seen += 1;
      }
    }
  }
  // The canary step, the automatic flag switch-off, and rollback.yml's switch-off.
  assert.ok(seen >= 3, `only ${seen} env:set commands found`);
});

test('every action is pinned to a commit SHA with a version comment', () => {
  // Every action, GitHub's own included, is pinned to the full commit SHA of a release, with that
  // release's tag as a comment. Code scanning (Semgrep) blocks a mutable tag such as @v4.
  const templates = path.join(root, 'skills', 'ship-safely', 'templates', 'workflows');
  let thirdParty = 0;
  let github = 0;
  for (const file of readdirSync(templates)) {
    // Split on CRLF too: `.` stops at a stray \r, and the match below would then skip the line.
    const lines = readFileSync(path.join(templates, file), 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*(?:-\s+)?uses:\s*([^@\s]+)@(\S+)(.*)$/);
      if (!m) continue;
      const [, action, ref, rest] = m;
      if (/^(actions|github)\//.test(action)) github++;
      else thirdParty++;
      assert.match(ref, /^[0-9a-f]{40}$/, `${file}: ${action} must be pinned to a full commit SHA`);
      assert.match(rest, /^\s+# v\d+\.\d+\.\d+$/, `${file}: ${action} needs a "# vX.Y.Z" comment`);
    }
    assert.match(lines.join('\n'), /commit SHA/, `${file} explains pinning`);
  }
  assert.ok(thirdParty >= 4, 'bun, gitleaks and both k6 actions were checked');
  assert.ok(github >= 10, "GitHub's own actions were checked too");
  // Same rule after rendering (the parsed `uses` keeps only the SHA).
  const { wf } = renderFixture('netlify-vite', { github: { visibility: 'public' } });
  for (const name of WORKFLOWS) {
    for (const s of stepsOf(wf[name].data)) {
      if (!s.uses) continue;
      assert.match(s.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${s.uses}`);
    }
  }
});

test('dependabot keeps the pinned actions up to date', () => {
  const { dir } = renderFixture('netlify-vite');
  const doc = parseDocument(readFileSync(path.join(dir, '.github', 'dependabot.yml'), 'utf8'));
  assert.deepEqual(doc.errors, []);
  const data = doc.toJS();
  assert.equal(data.version, 2);
  const actions = data.updates.find((u) => u['package-ecosystem'] === 'github-actions');
  assert.ok(actions, 'github-actions ecosystem');
  assert.equal(actions.directory, '/');
  assert.equal(actions.schedule.interval, 'weekly');
  // Code scanning asks for a cooldown, so a brand-new (possibly hijacked) release is not picked up at once.
  assert.equal(actions.cooldown?.['default-days'], 7);
});

test('permissions are minimal', () => {
  for (const fixture of ['netlify-vite', 'docker-vps', 'expo-eas']) {
    const { wf } = renderFixture(fixture, { github: { visibility: 'public' } });
    for (const name of WORKFLOWS) {
      const { data } = wf[name];
      assert.deepEqual(data.permissions, { contents: 'read' }, `${fixture} ${name}: top-level permissions`);
      for (const [id, job] of jobsOf(data)) {
        const p = job.permissions ?? {};
        const where = `${fixture} ${name} job ${id}`;
        const tagging = (name === 'deploy-production' && ['release', 'baseline'].includes(id)) || (name === 'rollback' && id === 'mark');
        assert.equal(p.contents === 'write', tagging, `${where}: contents`);
        // Only the comment job, which runs no code from the branch, writes to the pull request.
        assert.equal(p['pull-requests'] === 'write', name === 'deploy-staging' && id === 'comment', `${where}: pull-requests`);
        const gateJob = (name === 'deploy-production' && id === 'gate') || (name === 'rollback' && id === 'pick');
        assert.equal(p.issues === 'read', gateJob, `${where}: issues`);
        // The gate-running jobs find the staging deploy of the released commit.
        if (gateJob) assert.equal(p.actions, 'read', `${where}: actions`);
        assert.equal(p.packages === 'write', fixture === 'docker-vps' && ['deploy-staging', 'deploy-production'].includes(name) && id === 'deploy', `${where}: packages`);
      }
    }
    // gitleaks-action lists the pull request's commits, which a private repository only allows with this.
    assert.equal(wf.security.data.jobs.security.permissions['pull-requests'], 'read', `${fixture}: security can read PRs`);
  }
});

test('deploys never overlap', () => {
  const { wf } = renderFixture('netlify-vite');
  // Staging runs queue in order (queue: max keeps every pending run) instead of a newer pending
  // run cancelling an older one, so every merge gets its staging deploy and its checks.
  assert.deepEqual(wf['deploy-staging'].data.concurrency, { group: 'staging', 'cancel-in-progress': false, queue: 'max' });
  assert.deepEqual(wf['deploy-production'].data.concurrency, { group: 'production', 'cancel-in-progress': false });
  assert.deepEqual(wf.rollback.data.concurrency, { group: 'production', 'cancel-in-progress': false });
});

/**
 * A repo on branch main with two commits; `tags` sit on the first one. `marked` get a
 * rolled-back/<tag> marker; `offMain` are tags on a side-branch commit that main does not contain.
 */
function gitRepo(tags, { marked = [], offMain = [] } = {}) {
  const dir = tmp();
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (m) => git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', m);
  git('init', '-q', '-b', 'main');
  // The plan and pick steps run the default branch's release-gate.mjs to list the releases.
  mkdirSync(path.join(dir, '.github', 'ship-safely'), { recursive: true });
  writeFileSync(path.join(dir, '.github', 'ship-safely', 'release-gate.mjs'), LIST_STUB);
  commit('one');
  for (const t of tags) git('tag', t);
  for (const t of marked) git('tag', `rolled-back/${t}`, t);
  commit('two');
  let side = null;
  if (offMain.length) {
    git('checkout', '-q', '-b', 'side');
    commit('side');
    side = git('rev-parse', 'HEAD');
    for (const t of offMain) git('tag', t);
    git('checkout', '-q', 'main');
  }
  return { dir, head: git('rev-parse', 'HEAD'), first: git('rev-parse', 'HEAD~1'), side };
}

test('release plan picks the tag, canary step and flag name', { skip: !bash && 'bash not found' }, () => {
  const planOf = (r) => r.wf['deploy-production'].data.jobs.gate.steps.find((s) => s.id === 'plan');
  const plan = (r, repo, env) => runStep(planOf(r).run, { cwd: repo.dir, env: { ...planOf(r).env, ...planBase(repo), ROLLOUT: 'full', INPUT_PERCENT: '', INPUT_FLAG: '', INPUT_VERSION: '', INPUT_CANARY_ID: '', ...env } });
  const flagHost = renderFixture('netlify-vite');

  const tagged = gitRepo(['v1.2.3', 'v1.10.0', 'not-a-release']);
  let r = plan(flagHost, tagged, {});
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.sha, tagged.head);
  assert.equal(r.outputs.last_tag, 'v1.10.0');
  assert.equal(r.outputs.previous_sha, tagged.first);
  assert.equal(r.outputs.next_tag, 'v1.10.1');
  assert.equal(r.outputs.percent, '100');
  assert.equal(r.outputs.final, 'true');
  assert.equal(r.outputs.rollback_kind, 'release');
  assert.equal(r.outputs.rollback_ref, 'v1.10.0');

  r = plan(flagHost, gitRepo([]), {});
  assert.equal(r.outputs.next_tag, 'v0.1.0');
  assert.equal(r.outputs.last_tag, '');
  assert.equal(r.outputs.rollback_kind, 'none');

  assert.equal(plan(flagHost, tagged, { INPUT_VERSION: '2.0.0' }).outputs.next_tag, 'v2.0.0');
  assert.equal(plan(flagHost, tagged, { INPUT_VERSION: 'v1.10.0' }).status, 1, 'an existing tag is refused');
  // single and batch release the commit the run started on; hotfix_sha is for hotfix only.
  r = plan(flagHost, tagged, { GITHUB_SHA: tagged.first });
  assert.equal(r.outputs.sha, tagged.first, 'the run commit (github.sha) is released');
  r = plan(flagHost, tagged, { INPUT_HOTFIX_SHA: tagged.first });
  assert.equal(r.status, 1, 'hotfix_sha outside hotfix mode is refused');
  assert.match(r.out, /hotfix_sha is only for mode=hotfix/);
  // hotfix: the 40-character hotfix_sha is released, not the run commit.
  r = plan(flagHost, tagged, { MODE: 'hotfix', INPUT_HOTFIX_SHA: tagged.first });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.sha, tagged.first);
  // Uppercase is refused too: the run's title carries hotfix_sha as typed, and the release list
  // compares it with the tag's commit.
  for (const bad of ['', 'zzz', tagged.first.slice(0, 7), `${tagged.first}\nx`, 'f'.repeat(40), tagged.first.toUpperCase()]) {
    assert.equal(plan(flagHost, tagged, { MODE: 'hotfix', INPUT_HOTFIX_SHA: bad }).status, 1, `hotfix_sha ${JSON.stringify(bad)} is refused`);
  }

  // The version input: a release tag of the configured style, above every release tag.
  for (const bad of ['1.10', 'v1.10.0-rc1', 'v1.10.0', 'v1.9.9', '1.2.4', 'x1.11.0']) {
    r = plan(flagHost, tagged, { INPUT_VERSION: bad });
    assert.equal(r.status, 1, `version ${bad} is refused: ${r.out}`);
  }
  assert.match(plan(flagHost, tagged, { INPUT_VERSION: '1.10' }).out, /version must be a release tag/);
  assert.match(plan(flagHost, tagged, { INPUT_VERSION: '1.9.9' }).out, /must be above the newest release v1\.10\.0/);
  assert.equal(plan(flagHost, tagged, { INPUT_VERSION: '1.10.1' }).outputs.next_tag, 'v1.10.1');

  // The live release is the newest tag release-gate.mjs --list-releases trusts; the others are
  // skipped (never the rollback target).
  const listLog = path.join(tmp(), 'list-args.json');
  r = plan(flagHost, tagged, { FAKE_RELEASES: 'v1.2.3', FAKE_LIST_LOG: listLog });
  assert.deepEqual(JSON.parse(readFileSync(listLog, 'utf8')), ['--list-releases', '--tag-style', 'semver', '--default-branch', 'main']);
  assert.equal(planOf(flagHost).env.GITHUB_TOKEN, '${{ github.token }}', 'the list reads Releases, runs and permissions through the API');
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.last_tag, 'v1.2.3', 'v1.10.0 is not trusted');
  assert.equal(r.outputs.rollback_ref, 'v1.2.3');
  assert.equal(r.outputs.rollback_sha, tagged.first, 'the rollback target is a resolved commit');
  assert.equal(r.outputs.next_tag, 'v1.10.1', 'versions still go above every release tag');
  r = plan(flagHost, tagged, { FAKE_RELEASES: '' });
  assert.equal(r.outputs.last_tag, '', 'no trusted release at all: no live release');
  assert.equal(r.outputs.rollback_kind, 'none');
  r = plan(flagHost, tagged, { FAKE_RELEASES_FAIL: '1' });
  assert.equal(r.status, 1, 'cannot list releases: refused');
  assert.match(r.out, /could not work out which tags are releases/);
  // A released hotfix that is not on main is the live release when the list trusts it.
  const hot = gitRepo(['v1.0.0'], { offMain: ['v1.0.1'] });
  r = plan(flagHost, hot, {});
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.last_tag, 'v1.0.1', 'live even though not merged back');
  assert.equal(r.outputs.rollback_sha, hot.side);
  r = plan(flagHost, hot, { FAKE_RELEASES: 'v1.0.0' });
  assert.equal(r.outputs.last_tag, 'v1.0.0', 'a tag the list does not trust is never live');
  assert.equal(r.outputs.rollback_sha, hot.first);
  assert.match(r.out, /Not counted as a release: v1\.0\.1/);
  assert.equal(r.outputs.next_tag, 'v1.0.2', 'versions still go above every release-shaped tag');

  r = plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '25', INPUT_FLAG: 'newCheckout-v2' });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.step_index, '1');
  assert.equal(r.outputs.percent, '25');
  assert.equal(r.outputs.next_percent, '100');
  assert.equal(r.outputs.final, 'false');
  assert.equal(r.outputs.flag_name, 'ROLLOUT_NEW_CHECKOUT_V2');
  assert.equal(r.outputs.rollback_kind, 'flag');
  assert.equal(r.outputs.rollback_ref, tagged.head);
  assert.equal(plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '' , INPUT_FLAG: 'x' }).outputs.percent, '5');
  r = plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '100', INPUT_FLAG: 'x' });
  assert.equal(r.outputs.final, 'true');
  assert.equal(plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '30', INPUT_FLAG: 'x' }).status, 1, 'not a canary step');
  r = plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '5' });
  assert.equal(r.status, 1, 'flag canary without a flag');
  assert.match(r.out, /flag/);

  // A later step asks the gate whether production still runs this commit; the first step does not.
  const canaryLog = path.join(tmp(), 'canary-args.json');
  r = plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '25', INPUT_FLAG: 'x', FAKE_CANARY_LOG: canaryLog });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(JSON.parse(readFileSync(canaryLog, 'utf8')), ['--canary-live', '--sha', tagged.head, '--default-branch', 'main']);
  r = plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '100', INPUT_FLAG: 'x', FAKE_CANARY_EXIT: '1' });
  assert.equal(r.status, 1, 'the 100% step is refused when production does not run this commit');
  assert.match(r.out, /canary step 100% refused: production may not be running .* Start the canary again from its first step \(percent=5\)/);
  assert.equal(r.outputs.final, undefined, 'nothing planned');
  const firstLog = path.join(tmp(), 'canary-first.json');
  r = plan(flagHost, tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '5', INPUT_FLAG: 'x', FAKE_CANARY_EXIT: '1', FAKE_CANARY_LOG: firstLog });
  assert.equal(r.status, 0, 'the first step deploys, so it has nothing to check');
  assert.ok(!existsSync(firstLog));
  assert.equal(plan(flagHost, tagged, { FAKE_CANARY_EXIT: '1' }).status, 0, 'a full release never asks');
  const nativeStep = (exit) => plan(renderFixture('vercel-next'), tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '25', INPUT_CANARY_ID: 'https://x.vercel.app', FAKE_CANARY_EXIT: exit });
  assert.equal(nativeStep('0').status, 0, nativeStep('0').out);
  r = nativeStep('1');
  assert.equal(r.status, 1, 'a native canary is checked too');
  assert.match(r.out, /canary step 25% refused/);

  const native = plan(renderFixture('vercel-next'), tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '5' });
  assert.equal(native.status, 0, native.out);
  assert.equal(native.outputs.flag_name, '');
  assert.equal(native.outputs.rollback_kind, 'release');

  const none = plan(renderFixture('netlify-vite', { canary: { method: 'none' } }), tagged, { ROLLOUT: 'canary', INPUT_PERCENT: '5', INPUT_FLAG: 'x' });
  assert.equal(none.status, 1);
  assert.match(none.out, /canary refused/);

  const dated = renderFixture('netlify-vite', { release: { tagStyle: 'date' } });
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
  const dateRepo = gitRepo([`v${today}`, `v${today}-2`, 'v2020.01.01']);
  r = plan(dated, dateRepo, {});
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.last_tag, `v${today}-2`);
  assert.equal(r.outputs.next_tag, `v${today}-3`);
  assert.equal(plan(dated, gitRepo(['v2020.01.01']), {}).outputs.next_tag, `v${today}`);
  // A version for the date style must be date-shaped and above the newest.
  assert.equal(plan(dated, dateRepo, { INPUT_VERSION: '1.2.3' }).status, 1, 'semver under the date style');
  assert.equal(plan(dated, dateRepo, { INPUT_VERSION: 'v2020.01.02' }).status, 1, 'below the newest');
  assert.equal(plan(dated, dateRepo, { INPUT_VERSION: `v${today}-9` }).outputs.next_tag, `v${today}-9`);
});

test('every Release deploy-production publishes carries the evidence the release list checks', { skip: !bash && 'bash not found' }, () => {
  const { wf } = renderFixture('netlify-vite');
  const data = wf['deploy-production'].data;
  // The title and the job name the release list expects (release-gate.mjs selectReleases).
  assert.equal(data['run-name'], "deploy-production ${{ inputs.version || 'auto' }} ${{ inputs.hotfix_sha || github.sha }}");
  assert.equal(data.jobs.release.name, 'release ${{ needs.gate.outputs.next_tag }} ${{ needs.gate.outputs.sha }}');
  // The run id goes into the Release on a line of its own, in the form the list reads back.
  const step = data.jobs.release.steps.find((x) => /Tag the release/.test(x.name));
  const dir = tmp();
  const log = path.join(dir, 'gh-args.json').split(path.sep).join('/');
  writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${log}" "$@"\n`, { mode: 0o755 });
  for (const mode of ['single', 'hotfix']) {
    const r = runStep(step.run, { cwd: dir, env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH}`, TAG: 'v1.2.0', SHA: 'a'.repeat(40), LAST_TAG: 'v1.1.0', MODE: mode, ROLLOUT: 'full',
      GITHUB_RUN_ID: '123456789', GITHUB_REPOSITORY: 'example-org/example-app',
    } });
    assert.equal(r.status, 0, r.out);
    const args = JSON.parse(readFileSync(log, 'utf8'));
    const notes = args[args.indexOf('--notes') + 1];
    assert.equal(RUN_LINE.exec(notes)?.[1], '123456789', `${mode}: ${notes}`);
  }
});

test('baseline mode: the plan refuses while any release tag or marker exists', { skip: !bash && 'bash not found' }, () => {
  const r0 = renderFixture('netlify-vite');
  const { jobs } = r0.wf['deploy-production'].data;
  const planStep = jobs.gate.steps.find((s) => s.id === 'plan');
  const plan = (repo, env) => runStep(planStep.run, { cwd: repo.dir, env: { ...planStep.env, ...planBase(repo), MODE: 'baseline', ROLLOUT: 'full', INPUT_PERCENT: '', INPUT_FLAG: '', INPUT_VERSION: '', INPUT_CANARY_ID: '', FAKE_RELEASES: '', ...env } });

  // No tag at all: the default branch's head becomes the first release.
  const empty = gitRepo(['not-a-release']);
  let r = plan(empty, {});
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.sha, empty.head);
  assert.equal(r.outputs.next_tag, 'v0.1.0');
  assert.equal(r.outputs.final, 'true');
  assert.equal(r.outputs.rollback_kind, 'none');
  assert.match(r.out, /Nothing is deployed/);
  assert.equal(plan(gitRepo([]), { INPUT_VERSION: '2.0.0' }).outputs.next_tag, 'v2.0.0');

  // Any release tag refuses, trusted or not, and so does a marker.
  for (const [repo, pattern, what] of [
    [gitRepo(['v1.2.3']), /baseline refused: release tags already exist \(v1\.2\.3\)/, 'a stray tag nobody trusts'],
    [gitRepo(['v2026.01.02']), /baseline refused: release tags already exist/, 'a tag of the other style'],
  ]) {
    r = plan(repo, {});
    assert.equal(r.status, 1, `${what}: ${r.out}`);
    assert.match(r.out, pattern, what);
    assert.match(r.out, /find out who deleted them/, what);
  }
  const marked = gitRepo([]);
  assert.equal(spawnSync('git', ['tag', 'rolled-back/v1.0.0'], { cwd: marked.dir }).status, 0);
  r = plan(marked, {});
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /baseline refused: rolled-back\/ markers exist/);
  r = plan(gitRepo([]), { ROLLOUT: 'canary', INPUT_PERCENT: '5', INPUT_FLAG: 'x' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /baseline deploys nothing; run it with rollout=full/);
  r = plan(empty, { INPUT_HOTFIX_SHA: empty.first });
  assert.equal(r.status, 1, 'a baseline tags the default branch as the run started, nothing else');
});

// A gh stand-in for the baseline job: answers from FAKE_GH (JSON) and logs every call to FAKE_GH_LOG.
const FAKE_GH_BASELINE = String.raw`const fs = require('fs');
const st = JSON.parse(process.env.FAKE_GH || '{}');
const a = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + '\n');
if (a[0] === 'release') process.exit(0);
const p = a.find((x) => x.startsWith('repos/')) || '';
if (st.fail && p.includes(st.fail)) { console.error('HTTP 500'); process.exit(1); }
let m;
if ((m = /collaborators\/([^/]+)\/permission$/.exec(p))) console.log((st.perms || {})[m[1]] || 'write');
else if (p.endsWith('/git/matching-refs/tags/v')) for (const x of st.tags || []) console.log(x);
else if (p.endsWith('/git/matching-refs/tags/rolled-back/')) for (const x of st.markers || []) console.log(x);
else if (/\/releases\?per_page=100$/.test(p)) for (const x of st.releases || []) console.log(x);
else { console.error('unexpected call ' + JSON.stringify(a)); process.exit(1); }
`;

test('baseline mode: only an admin, only before any tag, marker or Release, in the production environment', { skip: !bash && 'bash not found' }, () => {
  const { wf } = renderFixture('netlify-vite');
  const { jobs } = wf['deploy-production'].data;
  const job = jobs.baseline;
  // The same name as the release job, so its Release is trusted the same way; production approval.
  assert.equal(job.name, jobs.release.name);
  assert.equal(job.environment, 'production');
  assert.deepEqual(needsOf(job), ['gate']);
  assert.equal(job.if, "inputs.mode == 'baseline' && needs.gate.result == 'success'");
  // The other jobs leave a baseline alone: no gate, no build, no deploy, no release job.
  assert.equal(jobs.gate.steps.find((s) => s.name === 'Release gate').if, "inputs.mode != 'baseline'");
  assert.equal(jobs.deploy.if, "${{ !cancelled() && needs.gate.result == 'success' && inputs.mode != 'baseline' && needs.build.result == 'success' }}");
  assert.equal(jobs.build.if, "inputs.mode != 'baseline'", 'nothing is built either');
  const inDeploy = renderFixture('vercel-next').wf['deploy-production'].data.jobs;
  assert.equal(inDeploy.deploy.if, "${{ !cancelled() && needs.gate.result == 'success' && inputs.mode != 'baseline' }}", 'a host that builds in the deploy job');
  assert.equal(jobs.release.if, "${{ !cancelled() && needs.gate.result == 'success' && needs.gate.outputs.final == 'true' && needs.deploy.result == 'success' }}");

  const check = job.steps.find((s) => /Only an admin/.test(s.name));
  const publish = job.steps.find((s) => /Tag the baseline/.test(s.name));
  assert.equal(check.env.ACTOR, '${{ github.actor }}');
  assert.equal(check.env.TRIGGERING_ACTOR, '${{ github.triggering_actor }}');
  assert.ok(job.steps.indexOf(check) < job.steps.indexOf(publish), 'checked before anything is tagged');
  const dir = tmp();
  const js = path.join(dir, 'fake-gh.js');
  writeFileSync(js, FAKE_GH_BASELINE);
  writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\nexec node "${js.split(path.sep).join('/')}" "$@"\n`, { mode: 0o755 });
  const log = path.join(dir, 'gh.log');
  const run = (step, state, env = {}) => {
    writeFileSync(log, '');
    return runStep(step.run, { cwd: dir, env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'example-org/example-app', GITHUB_RUN_ID: '987654321',
      ACTOR: 'alice', TRIGGERING_ACTOR: 'alice', FAKE_GH: JSON.stringify({ perms: { alice: 'admin' }, ...state }), FAKE_GH_LOG: log,
      TAG: 'v0.1.0', SHA: 'a'.repeat(40), ...env,
    } });
  };

  let r = run(check, {});
  assert.equal(r.status, 0, r.out);
  for (const [state, env, pattern, what] of [
    [{}, { ACTOR: 'bob' }, /bob is not an admin of this repository \(permission: write\)/, 'a writer starts it'],
    [{}, { TRIGGERING_ACTOR: 'bob' }, /bob is not an admin/, 'a writer re-runs an admin\'s run'],
    [{ perms: { alice: 'maintain' } }, {}, /alice is not an admin/, 'maintain is not admin'],
    [{}, { ACTOR: '' }, /did not say who started this run/, 'no actor'],
    [{ fail: '/permission' }, {}, /could not read the permission of alice/, 'the permission cannot be read'],
    [{ tags: ['refs/tags/v1.2.3'] }, {}, /release tags already exist \(refs\/tags\/v1\.2\.3\)/, 'a stray v tag'],
    [{ fail: 'matching-refs/tags/v' }, {}, /could not list the tags/, 'the tags cannot be listed'],
    [{ markers: ['refs/tags/rolled-back/v1.0.0'] }, {}, /rolled-back\/ markers exist/, 'a marker'],
    [{ fail: 'matching-refs/tags/rolled-back' }, {}, /could not list the rolled-back/, 'the markers cannot be listed'],
    [{ releases: ['12345'] }, {}, /already has GitHub Releases \(drafts count too\)/, 'a Release whose tag does not exist (a draft)'],
    [{ fail: '/releases' }, {}, /could not list the Releases/, 'the Releases cannot be listed'],
  ]) {
    r = run(check, state, env);
    assert.equal(r.status, 1, `${what}: ${r.out}`);
    assert.match(r.out, pattern, what);
  }
  // Tags that are not release tags do not block it.
  r = run(check, { tags: ['refs/tags/vendor-sync'] });
  assert.equal(r.status, 0, r.out);

  // The baseline Release carries the run line, like every Release this workflow publishes.
  r = run(publish, {});
  assert.equal(r.status, 0, r.out);
  const args = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.deepEqual(args.slice(0, 3), ['release', 'create', 'v0.1.0']);
  assert.equal(args[args.indexOf('--target') + 1], 'a'.repeat(40));
  const notes = args[args.indexOf('--notes') + 1];
  assert.equal(RUN_LINE.exec(notes)?.[1], '987654321', notes);
  assert.match(notes, /^Baseline made at setup/);
});

test('a failed first flag step rolls the code back too', { skip: !bash && 'bash not found' }, () => {
  const step = renderFixture('netlify-vite').wf['deploy-production'].data.jobs.gate.steps.find((s) => s.id === 'plan');
  const plan = (repo, env) => runStep(step.run, { cwd: repo.dir, env: { ...step.env, ...planBase(repo), ROLLOUT: 'canary', INPUT_FLAG: 'x', INPUT_VERSION: '', INPUT_CANARY_ID: '', ...env } });
  const tagged = gitRepo(['v1.0.0']);
  let r = plan(tagged, { INPUT_PERCENT: '5' });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.rollback_kind, 'flag-and-release', 'step 0 shipped new code to everyone');
  assert.equal(r.outputs.rollback_ref, 'v1.0.0');
  r = plan(tagged, { INPUT_PERCENT: '25' });
  assert.equal(r.outputs.rollback_kind, 'flag', 'later steps only change the flag');
  assert.equal(r.outputs.rollback_ref, tagged.head);
  r = plan(gitRepo([]), { INPUT_PERCENT: '5' });
  assert.equal(r.outputs.rollback_kind, 'flag', 'first release: no older code, the flag still goes off');
});

test('widening a canary never deploys new code', { skip: !bash && 'bash not found' }, () => {
  const planOf = (fixture) => renderFixture(fixture).wf['deploy-production'].data.jobs.gate.steps.find((s) => s.id === 'plan');
  const plan = (fixture, repo, env) => runStep(planOf(fixture).run, { cwd: repo.dir, env: { ...planOf(fixture).env, ...planBase(repo), ROLLOUT: 'canary', INPUT_FLAG: '', INPUT_VERSION: '', INPUT_CANARY_ID: '', ...env } });
  const tagged = gitRepo(['v1.0.0']);
  for (const fixture of ['vercel-next', 'expo-eas']) {
    assert.equal(planOf(fixture).env.CANARY_NEEDS_ID, 'true', fixture);
    assert.equal(plan(fixture, tagged, { INPUT_PERCENT: '5' }).status, 0, `${fixture}: the first step needs no id`);
    const r = plan(fixture, tagged, { INPUT_PERCENT: '25' });
    assert.equal(r.status, 1, `${fixture}: a later step without canary_id would start a second canary`);
    assert.match(r.out, /canary_id/);
    assert.equal(plan(fixture, tagged, { INPUT_PERCENT: '25', INPUT_CANARY_ID: 'abc' }).status, 0, fixture);
  }
  // Cloudflare splits traffic with the previous release, so a first release cannot be a canary.
  assert.equal(planOf('cloudflare-worker').env.CANARY_NEEDS_PREVIOUS, 'true');
  const first = plan('cloudflare-worker', gitRepo([]), { INPUT_PERCENT: '5' });
  assert.equal(first.status, 1);
  assert.match(first.out, /no earlier release/);
  assert.match(first.out, /rollout=full/);
  assert.equal(plan('cloudflare-worker', tagged, { INPUT_PERCENT: '5' }).status, 0);
  assert.equal(plan('cloudflare-worker', gitRepo([]), { ROLLOUT: 'full', INPUT_PERCENT: '' }).status, 0, 'a full first release is fine');
  // A flag canary needs neither.
  assert.equal(planOf('netlify-vite').env.CANARY_NEEDS_ID, 'false');
  assert.equal(plan('netlify-vite', gitRepo([]), { INPUT_PERCENT: '25', INPUT_FLAG: 'x' }).status, 0);
});

test('rolled-back releases are skipped when picking the last release', { skip: !bash && 'bash not found' }, () => {
  const step = renderFixture('netlify-vite').wf['deploy-production'].data.jobs.gate.steps.find((s) => s.id === 'plan');
  const repo = gitRepo(['v1.1.0', 'v1.2.0'], { marked: ['v1.2.0'] });
  const r = runStep(step.run, { cwd: repo.dir, env: { ...step.env, ...planBase(repo), ROLLOUT: 'full', INPUT_PERCENT: '', INPUT_FLAG: '', INPUT_VERSION: '', INPUT_CANARY_ID: '' } });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.last_tag, 'v1.1.0', 'production runs v1.1.0 again');
  assert.equal(r.outputs.rollback_ref, 'v1.1.0');
  assert.equal(r.outputs.next_tag, 'v1.2.1', 'versions never go backwards or collide with the bad release');
});

test('values written to GITHUB_OUTPUT cannot carry a line break', { skip: !bash && 'bash not found' }, () => {
  const step = renderFixture('netlify-vite').wf['deploy-production'].data.jobs.gate.steps.find((s) => s.id === 'plan');
  const repo = gitRepo(['v1.0.0']);
  for (const version of ['1.2.3\nfinal=true', '1.2.3\rx', 'v1.2.3\n']) {
    const r = runStep(step.run, { cwd: repo.dir, env: { ...step.env, ...planBase(repo), ROLLOUT: 'full', INPUT_PERCENT: '', INPUT_FLAG: '', INPUT_VERSION: version, INPUT_CANARY_ID: '' } });
    assert.equal(r.status, 1, JSON.stringify(version));
    assert.equal(r.outputs.final, undefined, 'nothing was written');
  }
  const pick = renderFixture('netlify-vite').wf.rollback.data.jobs.pick.steps.find((s) => s.id === 'pick');
  const r = runStep(pick.run, { cwd: repo.dir, env: { ...pick.env, INPUT_TAG: 'v1.0.0\nmode=flag-only', INPUT_FLAG: '', INPUT_FLAG_ONLY: 'false', INPUT_SHA: '', PATH: `${fakeGh()}${path.delimiter}${process.env.PATH}`, FAKE_RELEASES: 'v1.0.0', GITHUB_REPOSITORY: 'example-org/example-app', GITHUB_SHA: repo.head, DEFAULT_BRANCH: 'main' } });
  assert.equal(r.status, 1, r.out);
  assert.equal(r.outputs.mode, undefined);
});

test('rollback.yml picks the release before the current one and only real releases', { skip: !bash && 'bash not found' }, () => {
  const pickOf = (fixture) => renderFixture(fixture).wf.rollback.data.jobs.pick.steps.find((s) => s.id === 'pick');
  const gh = fakeGh();
  const pick = (repo, env, fixture = 'netlify-vite') => runStep(pickOf(fixture).run, { cwd: repo.dir, env: {
    ...pickOf(fixture).env, INPUT_TAG: '', INPUT_FLAG: '', INPUT_FLAG_ONLY: 'false', INPUT_SHA: '',
    PATH: `${gh}${path.delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'example-org/example-app',
    GITHUB_SHA: repo.head, DEFAULT_BRANCH: 'main', ...env,
  } });
  const all = { FAKE_RELEASES: 'v1.0.0 v1.1.0 v1.2.0 v1.2.3 v1.9.0 v1.10.0 v2.0.0' };

  const repo = gitRepo(['v1.2.3', 'v1.10.0', 'v1.9.0']);
  let r = pick(repo, all);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.mode, 'release');
  assert.equal(r.outputs.tag, 'v1.9.0', 'live is v1.10.0, so the one before it');
  assert.equal(r.outputs.ref, 'v1.9.0');
  assert.equal(r.outputs.sha, repo.first);
  assert.equal(r.outputs.replaced, `v1.10.0=${repo.first}`, 'tag=commit, resolved in the pick step');
  r = pick(repo, { ...all, INPUT_TAG: 'v1.2.3' });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.tag, 'v1.2.3');
  assert.equal(r.outputs.replaced, `v1.9.0=${repo.first} v1.10.0=${repo.first}`, 'every release newer than the target is marked');
  assert.equal(pick(repo, { ...all, INPUT_TAG: 'v9.9.9' }).status, 1, 'no such tag');
  assert.equal(pick(gitRepo(['v1.0.0']), all).status, 1, 'nothing earlier to go back to');

  // Earlier rollbacks: marked releases are neither live nor a target.
  const marked = gitRepo(['v1.0.0', 'v1.1.0', 'v1.2.0'], { marked: ['v1.2.0'] });
  r = pick(marked, all);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.tag, 'v1.0.0');
  assert.equal(r.outputs.replaced, `v1.1.0=${marked.first}`);
  assert.match(pick(marked, { ...all, INPUT_TAG: 'v1.2.0' }).out, /rolled back/);
  assert.equal(pick(marked, { ...all, INPUT_TAG: 'v1.2.0' }).status, 1);

  // Only a release the list trusts can be live, a target or marked; a hotfix off main counts too.
  const odd = gitRepo(['v1.0.0', 'v1.1.0', 'v1.2.3-evil'], { offMain: ['v2.0.0'] });
  assert.equal(pick(odd, { ...all, INPUT_TAG: 'v1.2.3-evil', FAKE_RELEASES: 'v1.2.3-evil' }).status, 1, 'not a release tag');
  r = pick(odd, { ...all, INPUT_TAG: 'v2.0.0' });
  assert.equal(r.status, 0, `a released hotfix off main can be put back: ${r.out}`);
  assert.equal(r.outputs.sha, odd.side);
  r = pick(odd, all);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.tag, 'v1.1.0', 'the live release is the unmerged hotfix v2.0.0, so the one before it');
  assert.equal(r.outputs.replaced, `v2.0.0=${odd.side}`);
  // The same tag when the list does not trust it (a forged tag): never a target, never live, never marked.
  const forged = { FAKE_RELEASES: 'v1.0.0 v1.1.0' };
  r = pick(odd, { ...forged, INPUT_TAG: 'v2.0.0' });
  assert.equal(r.status, 1, 'forged v2.0.0 refused');
  assert.match(r.out, /Not counted as a release: v2\.0\.0/);
  assert.match(r.out, /not a release production can trust/);
  r = pick(odd, forged);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.tag, 'v1.0.0', 'v1.1.0 is live, so the one before it');
  assert.equal(r.outputs.replaced, `v1.1.0=${odd.first}`, 'the forged tag is never marked either');
  r = pick(odd, { ...all, FAKE_RELEASES_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.match(r.out, /could not work out which tags are releases/);
  r = pick(odd, { INPUT_TAG: 'v1.0.0', FAKE_RELEASES: 'v1.1.0' });
  assert.equal(r.status, 1, 'not trusted');
  assert.match(r.out, /not a release production can trust/);
  assert.equal(pick(odd, { ...all, INPUT_TAG: 'v1.0.0' }).status, 0);

  // Flag only: switch the flag off on the code that is live now, nothing redeployed, nothing marked.
  r = pick(repo, { ...all, INPUT_FLAG: 'newCheckout', INPUT_FLAG_ONLY: 'true', INPUT_SHA: repo.head });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.mode, 'flag-only');
  assert.equal(r.outputs.ref, repo.head);
  assert.equal(r.outputs.flag_name, 'ROLLOUT_NEW_CHECKOUT');
  assert.equal(r.outputs.replaced, '');
  assert.equal(r.outputs.fallback_tag, 'v1.10.0', 'not the live release: the live release is the fallback');
  assert.equal(pick(repo, { ...all, INPUT_FLAG: 'x', INPUT_FLAG_ONLY: 'true' }).status, 1, 'flag_only needs the live sha');
  assert.equal(pick(repo, { ...all, INPUT_FLAG_ONLY: 'true', INPUT_SHA: repo.head }).status, 1, 'flag_only needs a flag');
  r = pick(odd, { ...all, INPUT_FLAG: 'x', INPUT_FLAG_ONLY: 'true', INPUT_SHA: odd.side });
  assert.equal(r.status, 0, `flag_only on the live release, merged back or not: ${r.out}`);
  r = pick(repo, { ...all, INPUT_FLAG: 'x', INPUT_FLAG_ONLY: 'true', INPUT_SHA: repo.first });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.fallback_tag, 'v1.9.0', 'the live release itself: the one before it is the fallback');
  r = pick(repo, { ...all, INPUT_FLAG: 'x' });
  assert.equal(r.outputs.mode, 'release');
  assert.equal(r.outputs.fallback_tag, '', 'a release rollback has no flag_only fallback');
  assert.equal(r.outputs.flag_name, 'ROLLOUT_X', 'flag plus code rollback');
  r = pick(repo, { ...all, INPUT_FLAG: 'x' }, 'vercel-next');
  assert.equal(r.status, 1, 'no flag canary on this app');
});

test('flag_only only redeploys the live release or a commit that passes the release gate', { skip: !bash && 'bash not found' }, () => {
  const step = renderFixture('netlify-vite').wf.rollback.data.jobs.pick.steps.find((s) => s.id === 'pick');
  const gh = fakeGh();
  const log = path.join(tmp(), 'gate-args.json');
  // The release gate is the default branch's release-gate.mjs (the stand-in in gitRepo).
  const pick = (repo, sha, env = {}) => {
    rmSync(log, { force: true });
    return runStep(step.run, { cwd: repo.dir, env: {
      ...step.env, INPUT_TAG: '', INPUT_FLAG: 'x', INPUT_FLAG_ONLY: 'true', INPUT_SHA: sha,
      PATH: `${gh}${path.delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'example-org/example-app',
      FAKE_GATE_LOG: log, FAKE_GATE_EXIT: '0', FAKE_RELEASES: 'ALL',
      GITHUB_SHA: repo.head, DEFAULT_BRANCH: 'main', ...env,
    } });
  };
  const gateArgs = () => (existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : null);
  const repo = gitRepo(['v1.0.0', 'v1.1.0']);

  // An arbitrary commit on main (here: main's tip, not a release) that the gate refuses.
  let r = pick(repo, repo.head, { FAKE_GATE_EXIT: '1' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /release gate/);
  assert.equal(r.outputs.mode, undefined, 'nothing was picked');
  // The gate passes it (a canary in progress): called with the gate's contract and the live release.
  r = pick(repo, repo.head);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(gateArgs(), ['--sha', repo.head, '--mode', 'single', '--last-tag', 'v1.1.0']);
  assert.equal(r.outputs.sha, repo.head);
  // The live release itself needs no gate (one that would refuse is never asked).
  r = pick(repo, repo.first, { FAKE_GATE_EXIT: '1' });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.sha, repo.first);
  assert.equal(gateArgs(), null, 'the gate was not run');
  // A commit of an older (not live) release still has to pass the gate.
  const older = gitRepo(['v1.0.0']);
  assert.equal(spawnSync('git', ['tag', 'v1.1.0', older.head], { cwd: older.dir }).status, 0);
  assert.equal(pick(older, older.first, { FAKE_GATE_EXIT: '1' }).status, 1, 'v1.0.0 is not live; v1.1.0 is');
  // No release yet: the gate runs without --last-tag.
  const empty = gitRepo([]);
  r = pick(empty, empty.head);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.outputs.fallback_tag, '', 'no release, nothing to fall back to');
  assert.deepEqual(gateArgs(), ['--sha', empty.head, '--mode', 'single']);
  // No gate script on the default branch: refused, nothing picked.
  rmSync(path.join(empty.dir, '.github', 'ship-safely', 'release-gate.mjs'));
  r = pick(empty, empty.head);
  assert.equal(r.status, 1, r.out);
  assert.equal(r.outputs.mode, undefined);
});

test('rollback.yml needs the production environment and marks what it replaced', () => {
  for (const fixture of ['netlify-vite', 'vercel-next']) {
    const { jobs } = renderFixture(fixture).wf.rollback.data;
    const inDeploy = loadRecipe(FIXTURES[fixture]).buildsInDeploy === true;
    assert.equal(jobs.rollback.environment, 'production');
    assert.equal(jobs.pick.environment, undefined, `${fixture}: picking needs no production secrets`);
    assert.deepEqual(needsOf(jobs.rollback), inDeploy ? ['pick'] : ['pick', 'build'], fixture);
    assert.deepEqual(needsOf(jobs.mark), ['rollback']);
    assert.match(jobs.mark.if, /needs\.rollback\.outputs\.replaced != ''/);
    // Marks once the release is back, even when a flag switch-off in the same run failed.
    assert.equal(jobs.mark.if, "${{ !cancelled() && needs.rollback.outputs.restored == 'true' && needs.rollback.outputs.replaced != '' }}", fixture);
    assert.equal(jobs.rollback.outputs.restored, '${{ steps.restored.outputs.restored }}', fixture);
    const restored = jobs.rollback.steps.find((s) => s.id === 'restored');
    assert.equal(restored.if, "${{ !cancelled() && steps.rollback.outcome == 'success' && steps.health.outcome == 'success' }}", `${fixture}: back and healthy`);
    assert.equal(restored.run.trim(), 'echo "restored=true" >> "$GITHUB_OUTPUT"', fixture);
    assert.deepEqual(jobs.mark.permissions, { contents: 'write' });
    assert.match(jobs.mark.steps.find((s) => /Mark the replaced/.test(s.name)).run, /refs\/tags\/rolled-back\//);
    assert.equal(jobs.rollback.outputs.replaced, '${{ needs.pick.outputs.replaced }}');
    assert.equal(jobs.pick.outputs.replaced, '${{ steps.pick.outputs.replaced }}');
    // The verified commit is checked out (to build it), never the tag name (a tag can move after the checks).
    const builder = inDeploy ? jobs.rollback : jobs.build;
    const checkouts = builder.steps.filter((s) => /^actions\/checkout@/.test(s.uses ?? '') && s.with?.path !== 'trusted');
    assert.equal(checkouts.length, 1, fixture);
    assert.equal(checkouts[0].with.ref, '${{ needs.pick.outputs.sha }}', fixture);
  }
  const flagHost = renderFixture('netlify-vite').wf.rollback.data.jobs.rollback.steps;
  const off = flagHost.find((s) => s.id === 'flag-off');
  assert.ok(off, 'flag hosts can switch the flag off');
  assert.match(off.run, /VALUE=0/);
  // The release goes back whether or not the flag switch-off worked; only the steps before the
  // flag step (all done once the CLI is installed) must have succeeded.
  const putBack = flagHost.find((s) => s.id === 'rollback');
  assert.equal(putBack.if, "${{ !cancelled() && steps.cli.outcome == 'success' && needs.pick.outputs.mode == 'release' }}");
  assert.doesNotMatch(putBack.if, /flag-off/);
  assert.ok(flagHost.indexOf(flagHost.find((s) => s.id === 'cli')) < flagHost.indexOf(off), 'the CLI step comes before the flag step');
  assert.ok(flagHost.indexOf(off) < flagHost.indexOf(putBack), 'flag off first, then the release');
  const health = flagHost.find((s) => s.id === 'health');
  assert.equal(health.if, "${{ !cancelled() && steps.cli.outcome == 'success' && (steps.rollback.outcome == 'success' || (needs.pick.outputs.mode == 'flag-only' && job.status == 'success')) }}");
  assert.ok(!renderFixture('vercel-next').wf.rollback.data.jobs.rollback.steps.some((s) => s.id === 'flag-off'));
});

test('the rollback.yml summary reports the flag switch-off and the release put back separately', { skip: !bash && 'bash not found' }, () => {
  const summary = renderFixture('netlify-vite').wf.rollback.data.jobs.rollback.steps.find((s) => s.name === 'Summary');
  assert.equal(summary.env.FLAG_OFF, '${{ steps.flag-off.outcome }}');
  assert.equal(summary.env.PUT_BACK, '${{ steps.rollback.outcome }}');
  // "Back and healthy" is the restored step's output, the same one the mark job reads.
  assert.equal(summary.env.RESTORED, '${{ steps.restored.outputs.restored }}');
  assert.equal(summary.env.FLAG, '${{ inputs.flag }}');
  assert.equal(summary.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}');
  assert.equal(summary.env.HEALTH, '${{ steps.health.outcome }}');
  const rbJobs = renderFixture('netlify-vite').wf.rollback.data.jobs;
  assert.equal(rbJobs.pick.outputs.fallback_tag, '${{ steps.pick.outputs.fallback_tag }}');
  assert.equal(rbJobs.rollback.env.FALLBACK_TAG, '${{ needs.pick.outputs.fallback_tag }}');
  const NOT_FINISHED = 'The rollback did not finish:';
  const FLAG_ONLY = `gh workflow run rollback.yml --ref trunk -f flag_only=true -f flag=x -f sha=${'a'.repeat(40)}`;
  const run = (env) => {
    const file = path.join(tmp(), 'summary.md');
    writeFileSync(file, '');
    const r = runStep(summary.run, { cwd: tmp(), env: { OUTCOME: 'failure', MODE: 'release', TAG: 'v1.2.0', SHA: 'a'.repeat(40), FLAG_NAME: 'ROLLOUT_X', FLAG: 'x', DEFAULT_BRANCH: 'trunk', REPLACED: '', RESTORED: '', GITHUB_STEP_SUMMARY: file.split(path.sep).join('/'), ...env } });
    assert.equal(r.status, 0, r.out);
    return readFileSync(file, 'utf8');
  };
  // Put back and healthy, flag still on: the exact flag_only command on the live release.
  let text = run({ FLAG_OFF: 'failure', PUT_BACK: 'success', RESTORED: 'true' });
  assert.match(text, /Switching ROLLOUT_X off: failure\./, text);
  assert.match(text, /Putting v1\.2\.0 back: success\./, text);
  assert.match(text, /v1\.2\.0 is back and healthy, but ROLLOUT_X is still on/, text);
  assert.ok(text.includes(FLAG_ONLY), text);
  assert.ok(!text.includes(NOT_FINISHED), text);
  // Put back, but its health check failed: no flag_only advice (it would be refused); the
  // rollback did not finish, and the summary says what to do.
  text = run({ FLAG_OFF: 'failure', PUT_BACK: 'success', RESTORED: '' });
  assert.ok(text.includes(NOT_FINISHED), text);
  assert.ok(!text.includes('flag_only=true'), text);
  assert.doesNotMatch(text, /still on/, text);
  assert.match(text, /run rollback\.yml again with tag=v1\.2\.0 and flag=x/, text);
  // The flag went off but the release did not go back.
  text = run({ FLAG_OFF: 'success', PUT_BACK: 'failure' });
  assert.match(text, /Switching ROLLOUT_X off: success\./, text);
  assert.match(text, /Putting v1\.2\.0 back: failure\./, text);
  assert.ok(text.includes(NOT_FINISHED), text);
  assert.doesNotMatch(text, /still on/, text);
  // No flag, all well.
  text = run({ FLAG_NAME: '', FLAG: '', FLAG_OFF: '', PUT_BACK: 'success', RESTORED: 'true', OUTCOME: 'success' });
  assert.doesNotMatch(text, /Switching/, 'no flag, no flag line');
  assert.ok(!text.includes(NOT_FINISHED), text);
  // No flag, put back but unhealthy: did not finish, with no flag in the advice.
  text = run({ FLAG_NAME: '', FLAG: '', FLAG_OFF: '', PUT_BACK: 'success', RESTORED: '' });
  assert.ok(text.includes(NOT_FINISHED), text);
  assert.match(text, /run rollback\.yml again with tag=v1\.2\.0,/, text);
  text = run({ MODE: 'flag-only', TAG: '', FLAG_OFF: 'success', PUT_BACK: 'skipped', OUTCOME: 'success' });
  assert.doesNotMatch(text, /Putting/, 'flag_only puts no release back');
  assert.ok(!text.includes(NOT_FINISHED), 'flag_only restores no release');
  assert.doesNotMatch(text, /was not switched off/, text);
  // flag_only whose switch-off failed: nothing was put back, so no "is back and healthy"; it
  // says the flag is still on and gives the same command to try again.
  for (const flagOff of ['failure', 'skipped']) {
    text = run({ MODE: 'flag-only', TAG: '', FLAG_OFF: flagOff, PUT_BACK: 'skipped', RESTORED: '' });
    assert.doesNotMatch(text, /is back and healthy/, text);
    assert.ok(!text.includes(NOT_FINISHED), text);
    assert.match(text, new RegExp(`ROLLOUT_X was not switched off\\*\\* \\(the flag step: ${flagOff}\\)\\. No code was deployed, so production still runs a{40} with the flag on`), text);
    assert.ok(text.includes(`run the same command again: \`${FLAG_ONLY}\``), text);
    assert.match(text, /^## Rollback: switch ROLLOUT_X off on a{40}$/m, text);
  }
  // flag_only switched the flag off, but the health check after it failed: say so, and give
  // the next step (check the app, or put back the release pick named, by tag).
  const UNHEALTHY = 'ROLLOUT_X is off, but the health check after it failed:** production runs';
  text = run({ MODE: 'flag-only', TAG: '', FLAG_OFF: 'success', HEALTH: 'failure', PUT_BACK: 'skipped', FALLBACK_TAG: 'v1.1.0' });
  assert.ok(text.includes(UNHEALTHY), text);
  assert.match(text, /Check the app first/, text);
  assert.ok(text.includes('If it is still broken, put back the release v1.1.0: `gh workflow run rollback.yml --ref trunk -f tag=v1.1.0`.'), text);
  assert.doesNotMatch(text, /was not switched off/, text);
  text = run({ MODE: 'flag-only', TAG: '', FLAG_OFF: 'success', HEALTH: 'failure', PUT_BACK: 'skipped', FALLBACK_TAG: '' });
  assert.ok(text.includes(UNHEALTHY), text);
  assert.match(text, /there is no earlier release to put back/, text);
  assert.doesNotMatch(text, /-f tag=/, text);
  text = run({ MODE: 'flag-only', TAG: '', FLAG_OFF: 'success', HEALTH: 'success', PUT_BACK: 'skipped', FALLBACK_TAG: 'v1.1.0', OUTCOME: 'success' });
  assert.ok(!text.includes(UNHEALTHY), text);
  // A release rollback with a failed health check keeps its own advice.
  text = run({ FLAG_OFF: 'success', HEALTH: 'failure', PUT_BACK: 'success', RESTORED: '', FALLBACK_TAG: 'v1.1.0' });
  assert.ok(!text.includes(UNHEALTHY), text);
});

test('the mark job tags each replaced release on the commit the rollback job resolved', { skip: !bash && 'bash not found' }, () => {
  const mark = renderFixture('netlify-vite').wf.rollback.data.jobs.mark.steps.find((s) => /Mark the replaced/.test(s.name));
  const dir = tmp();
  const log = path.join(dir, 'gh.log').split(path.sep).join('/');
  // A gh that has no marker tags yet and records every marker it is asked to create.
  writeFileSync(path.join(dir, 'gh'), [
    '#!/bin/sh',
    'case "$*" in',
    '  *git/ref/tags/*) exit 1 ;;',
    `  *git/refs*) echo "$*" >> "${log}"; exit 0 ;;`,
    'esac',
    'echo "unexpected gh call: $*" >&2; exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const run = (replaced) => runStep(mark.run, { cwd: dir, env: {
    REPLACED: replaced, GITHUB_REPOSITORY: 'example-org/example-app', PATH: `${dir}${path.delimiter}${process.env.PATH}`,
  } });
  let r = run(`v1.9.0=${a} v1.10.0=${b}`);
  assert.equal(r.status, 0, r.out);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2);
  assert.match(calls[0], new RegExp(`ref=refs/tags/rolled-back/v1\\.9\\.0 -f sha=${a}`));
  assert.match(calls[1], new RegExp(`ref=refs/tags/rolled-back/v1\\.10\\.0 -f sha=${b}`));
  for (const bad of ['v1.9.0', `v1.9.0=${a.slice(1)}`, `rolled-back/v1=${a}`, `v1.9.0=${a};x`]) {
    r = run(bad);
    assert.equal(r.status, 1, `refused: ${bad}`);
    assert.match(r.out, /unexpected entry/);
  }
});

test('local qa and stress start the app with commands.start', () => {
  // A start command no template could contain by accident, so a hard-coded command cannot pass.
  const { wf, config } = renderFixture('netlify-vite', { commands: { start: 'node serve-it.mjs --example' } });
  for (const name of ['qa', 'stress']) {
    const start = wf[name].data.jobs[name].steps.find((s) => s.id === 'target');
    assert.ok(start.run.includes(config.commands.start), name);
    assert.equal(start.env.PORT, '3000');
  }
  const noStart = renderFixture('netlify-vite', { commands: { start: null } });
  assert.ok(noStart.result.unfilled.includes('commands.start'), 'a local start without commands.start is a loud marker');
  for (const name of ['qa', 'stress']) {
    const start = noStart.wf[name].data.jobs[name].steps.find((s) => s.id === 'target');
    assert.match(start.run, /__FILL_ME__commands\.start__/, `${name}: the marker sits in the start step`);
  }
  // Every host, Vercel included, tests pull requests against the app started on the runner.
  const vercel = renderFixture('vercel-next', { commands: { start: 'node serve-it.mjs --vercel' } });
  for (const name of ['qa', 'stress']) {
    const start = vercel.wf[name].data.jobs[name].steps.find((s) => s.id === 'target');
    assert.ok(start.run.includes('node serve-it.mjs --vercel'), `vercel ${name} starts the app locally`);
  }
  const vercelNoStart = renderFixture('vercel-next', { commands: { start: null } });
  assert.ok(vercelNoStart.result.unfilled.includes('commands.start'), 'vercel needs commands.start too');
});

test('pull request checks use no deploy secrets and deploy nothing', () => {
  // GITLEAKS_LICENSE is the gitleaks action's own licence key (needed on organization repos), not a
  // deploy credential. Anything else would hand a host token to every branch push.
  const ALLOWED = new Set(['GITHUB_TOKEN', 'GITLEAKS_LICENSE']);
  let prJobs = 0;
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf, recipe } = renderFixture(fixture);
    for (const name of ['ci', 'qa', 'stress', 'security']) {
      if (!triggers(wf[name].data).includes('pull_request')) continue;
      prJobs += 1;
      const used = [...wf[name].text.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
      assert.deepEqual(used.filter((n) => !ALLOWED.has(n)), [], `${fixture} ${name}.yml reads deploy secrets`);
      for (const secret of recipe.secrets) assert.ok(!wf[name].text.includes(secret), `${fixture} ${name}.yml names ${secret}`);
      for (const [, job] of jobsOf(wf[name].data)) assert.equal(job.environment, undefined, `${fixture} ${name}.yml uses an environment`);
      assert.doesNotMatch(wf[name].text, /preview/i, `${fixture} ${name}.yml still deploys a preview`);
    }
  }
  assert.ok(prJobs >= 30, `only ${prJobs} pull request workflows were checked`);
});

test('no workflow uses a separate rollback environment; rollback.yml keeps production', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    for (const name of WORKFLOWS) {
      assert.doesNotMatch(wf[name].text, /production-rollback/, `${fixture} ${name}.yml`);
      for (const [id, job] of jobsOf(wf[name].data)) {
        if (job.environment !== undefined) assert.ok(['staging', 'production'].includes(job.environment), `${fixture} ${name} ${id}: ${job.environment}`);
      }
    }
    assert.equal(wf['deploy-production'].data.jobs.deploy.environment, 'production', fixture);
    assert.equal(wf.rollback.data.jobs.rollback.environment, 'production', fixture);
  }
});

// Default test-file patterns of common unit runners, transcribed from their docs:
//   Vitest include: **/*.{test,spec}.?(c|m)[jt]s?(x)
//   Jest testMatch: **/__tests__/**/*.?([mc])[jt]s?(x) and **/?(*.)+(spec|test).?([mc])[jt]s?(x)
//   Bun: *.test.*, *_test.*, *.spec.*, *_spec.* with js|jsx|ts|tsx|mjs|cjs|mts|cts
//   node --test: **/*.test.*, **/*-test.*, **/*_test.*, **/test-*.*, **/test.*, **/test/**/* (cjs|mjs|js|cts|mts|ts)
//   Playwright (its own default, so a project's own Playwright does not pick the starter up either):
//   **/*.@(spec|test).?(c|m)[jt]s?(x)
const UNIT_RUNNER_DEFAULTS = {
  vitest: [/(^|\/)[^/]*\.(test|spec)\.[cm]?[jt]sx?$/],
  jest: [/(^|\/)__tests__\/(.*\/)?[^/]*\.[mc]?[jt]sx?$/, /(^|\/)([^/]*\.)?(spec|test)\.[mc]?[jt]sx?$/],
  bun: [/[._](test|spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/],
  node: [/(^|\/)[^/]*[._-]test\.[cm]?[jt]s$/, /(^|\/)test-[^/]*\.[cm]?[jt]s$/, /(^|\/)test\.[cm]?[jt]s$/, /(^|\/)test\/(.*\/)?[^/]*\.[cm]?[jt]s$/],
  playwright: [/(^|\/)[^/]*\.(spec|test)\.[cm]?[jt]sx?$/],
};

test('the runner patterns above recognise the files they should (guards the next test)', () => {
  const hits = (file) => Object.entries(UNIT_RUNNER_DEFAULTS).filter(([, res]) => res.some((re) => re.test(file))).map(([n]) => n);
  assert.deepEqual(hits('tests/smoke/smoke.spec.js'), ['vitest', 'jest', 'bun', 'playwright']);
  assert.deepEqual(hits('src/app.test.ts'), ['vitest', 'jest', 'bun', 'node', 'playwright']);
  assert.deepEqual(hits('test/unit.mjs'), ['node']);
  assert.deepEqual(hits('src/__tests__/a.js'), ['jest']);
  assert.deepEqual(hits('src/util_test.js'), ['bun', 'node']);
});

test('no starter test file matches a unit runner default, and Playwright finds the smoke test by its config', () => {
  const { dir, wf } = renderFixture('netlify-vite');
  const starters = [];
  const walkTests = (rel) => {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walkTests(r); else starters.push(r);
    }
  };
  walkTests('tests');
  assert.ok(starters.includes('tests/smoke/smoke.e2e.js'), starters.join(', '));
  assert.ok(starters.includes('tests/smoke/playwright.config.mjs'), starters.join(', '));
  for (const file of starters) {
    for (const [runner, res] of Object.entries(UNIT_RUNNER_DEFAULTS)) {
      assert.ok(!res.some((re) => re.test(file)), `${file} matches the default ${runner} pattern`);
    }
  }
  const config = readFileSync(path.join(dir, 'tests', 'smoke', 'playwright.config.mjs'), 'utf8');
  assert.match(config, /testMatch:\s*\[?\s*'\*\*\/\*\.e2e\.js'/);
  for (const [name, job] of [['qa', 'qa'], ['deploy-staging', 'verify']]) {
    const step = wf[name].data.jobs[job].steps.find((s) => /playwright test/.test(s.run ?? ''));
    assert.match(step.run, /npx playwright test --config smoke\/playwright\.config\.mjs --reporter=junit,list/, name);
  }
});

test('starter tests read BASE_URL and the stress thresholds from env', () => {
  const dir = renderFixture('netlify-vite').dir;
  const smoke = readFileSync(path.join(dir, 'tests', 'smoke', 'smoke.e2e.js'), 'utf8');
  assert.match(smoke, /process\.env\.BASE_URL/);
  assert.match(smoke, /HEALTH_PATH/);
  assert.match(smoke, /toBeLessThan\(400\)/);
  assert.match(smoke, /console/);
  const load = readFileSync(path.join(dir, 'tests', 'load', 'smoke.js'), 'utf8');
  for (const v of ['BASE_URL', 'STRESS_VUS', 'STRESS_DURATION', 'STRESS_P95_MS', 'STRESS_MAX_ERROR_RATE', 'PRODUCTION_URL']) {
    assert.match(load, new RegExp(`__ENV\\.${v}`), v);
  }
  // k6 (and its GitHub Action) first loads the script without env to validate it, so the settings
  // checks must run in setup(), never at the top of the file.
  const setupAt = load.indexOf('export function setup(');
  assert.ok(setupAt > 0, 'load test has a setup()');
  const throws = [...load.matchAll(/\bthrow\b/g)].map((m) => m.index);
  assert.ok(throws.length >= 2, 'load test refuses a missing BASE_URL and a production URL');
  for (const at of throws) assert.ok(at > setupAt, `a throw at ${at} sits outside setup()`);
  const scripts = readdirSync(path.join(dir, '.github', 'ship-safely'));
  for (const s of ['assert-tests-ran.mjs', 'synthetic-check.mjs', 'render-deploy.mjs', 'release-gate.mjs']) assert.ok(scripts.includes(s), s);
});

// Every step id an expression reads must exist in the same job (actionlint rejects the rest).
function expressionStepRefs(job) {
  const refs = [];
  const fromText = (text, whole) => {
    const exprs = whole ? [text] : [...String(text).matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
    for (const e of exprs) for (const m of String(e).matchAll(/\bsteps\.([A-Za-z_][A-Za-z0-9_-]*)\./g)) refs.push(m[1]);
  };
  const walk = (v) => {
    if (typeof v === 'string') fromText(v, false);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(job.outputs);
  walk(job.env);
  for (const step of job.steps ?? []) {
    if (typeof step.if === 'string') fromText(step.if, !step.if.includes('${{'));
    walk(step.env);
    walk(step.with);
    walk(step.run);
  }
  return refs;
}

test('every steps.<id> an expression reads exists in the same job', () => {
  // Guard: the finder sees an if, an env value and a job output.
  assert.deepEqual(expressionStepRefs({
    outputs: { a: '${{ steps.one.outputs.x }}' },
    steps: [{ id: 'one', if: "steps.two.outcome == 'success'", env: { B: '${{ steps.three.outcome }}' }, run: 'echo steps.not.an.expression' }],
  }), ['one', 'two', 'three']);
  let checked = 0;
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    for (const name of WORKFLOWS) {
      for (const [id, job] of jobsOf(wf[name].data)) {
        const defined = new Set((job.steps ?? []).map((s) => s.id).filter(Boolean));
        for (const ref of expressionStepRefs(job)) {
          checked += 1;
          assert.ok(defined.has(ref), `${fixture} ${name} job ${id} reads steps.${ref}, which it does not define`);
        }
      }
    }
  }
  assert.ok(checked >= 200, `only ${checked} step references checked`);
});

test('unpacking a build refuses symlinks that lead out of it', { skip: !bash && 'bash not found' }, () => {
  const { wf } = renderFixture('netlify-vite');
  const cases = [
    ['deploy-production', wf['deploy-production'].data.jobs.deploy.steps.find((s) => s.name === 'Unpack the builds'), 'release-build/release.tgz', 'release'],
    ['deploy-staging', wf['deploy-staging'].data.jobs.deploy.steps.find((s) => s.name === 'Unpack the build'), 'build/release.tgz', 'release'],
    ['rollback', wf.rollback.data.jobs.rollback.steps.find((s) => s.name === 'Unpack the build'), 'rollback-build/rollback.tgz', 'rollback'],
  ];
  // A find that reports the symlinks named in FAKE_LINKS (relative to the folder it searches), so
  // the check can be exercised where the file system cannot make symlinks. It is a shell function
  // loaded through BASH_ENV: Git Bash on Windows puts its own /usr/bin first on PATH.
  const fakeFind = path.join(tmp(), 'fake-find.sh');
  writeFileSync(fakeFind, 'find() { for l in $FAKE_LINKS; do printf "%s\\0" "$1/$l"; done; }\n');
  const src = tmp();
  writeFileSync(path.join(src, 'index.html'), '<p>built</p>');
  // Real symlinks too, where this machine can make them (Linux and macOS runners).
  let realLinks = true;
  try { symlinkSync('../../outside', path.join(src, 'escape')); } catch { realLinks = false; }
  // tar reads "C:/x" as a remote host, so Windows paths are given the way Git Bash writes them.
  const slash = (p) => p.split(path.sep).join('/').replace(/^([A-Za-z]):\//, (m, d) => `/${d.toLowerCase()}/`);
  for (const [name, step, tgz, folder] of cases) {
    assert.ok(step, name);
    const run = (env, withEscape) => {
      const cwd = tmp();
      const temp = tmp();
      mkdirSync(path.join(temp, path.dirname(tgz)), { recursive: true });
      const r0 = spawnSync(bash, ['-c', `tar -czf "${slash(path.join(temp, tgz))}" -C "${slash(src)}" ${withEscape ? '.' : './index.html'}`], { encoding: 'utf8' });
      assert.equal(r0.status, 0, r0.stderr);
      const r = runStep(step.run, { cwd, env: { RUNNER_TEMP: slash(temp), ...env } });
      return { ...r, unpacked: existsSync(path.join(cwd, folder, 'index.html')) };
    };
    const faked = (links) => run({ BASH_ENV: slash(fakeFind), FAKE_LINKS: links }, false);
    let r = faked('');
    assert.equal(r.status, 0, `${name}: ${r.out}`);
    assert.ok(r.unpacked, `${name}: the build is unpacked into ${folder}/`);
    r = faked('assets/current');
    assert.equal(r.status, 0, `${name}: a link inside the build is fine: ${r.out}`);
    r = faked('assets/../../outside');
    assert.equal(r.status, 1, `${name}: ${r.out}`);
    assert.match(r.out, /symlinks that point outside it/, name);
    if (realLinks) {
      r = run({}, true);
      assert.equal(r.status, 1, `${name}: a real symlink out of the build: ${r.out}`);
      assert.match(r.out, /symlinks that point outside it: escape/, name);
    }
  }
});

test('the automatic rollback starts only when there is an earlier release, built before the deploy', { skip: !bash && 'bash not found' }, () => {
  const stepOf = (fixture) => renderFixture(fixture).wf['deploy-production'].data.jobs.deploy.steps.find((st) => st.id === 'rollback-target');
  const run = (step, { built, folder, kind = 'release', ref = 'v1.0.0' }) => {
    const cwd = tmp();
    if (folder) mkdirSync(path.join(cwd, 'rollback'));
    return { ...runStep(step.run, { cwd, env: { ...step.env, ROLLBACK_KIND: kind, ROLLBACK_REF: ref, ...(built === undefined ? {} : { ROLLBACK_BUILT: built }) } }), cwd };
  };
  // Prebuilt hosts put back the build the build-rollback job made, never a build of their own.
  const prebuilt = stepOf('netlify-vite');
  assert.equal(prebuilt.env.ROLLBACK_BUILT, '${{ needs.build-rollback.result }}');
  assert.equal(run(prebuilt, { built: 'success', folder: true }).status, 0);
  for (const [why, opts] of [
    ['the build-rollback job failed', { built: 'failure', folder: true }],
    ['the build-rollback job was skipped', { built: 'skipped', folder: true }],
    ['the build never reached the rollback folder', { built: 'success', folder: false }],
  ]) {
    const r = run(prebuilt, opts);
    assert.equal(r.status, 1, `${why}: ${r.out}`);
    assert.match(r.out, /could not be built before it/, why);
  }
  const first = run(prebuilt, { built: 'success', folder: true, kind: 'none', ref: '' });
  assert.equal(first.status, 1, first.out);
  assert.match(first.out, /no earlier release to go back to/);
  // A host whose deploy hook rebuilds the old release from git needs no GitHub build of it: the
  // step only makes the empty folder the rollback commands run in.
  const fromGit = stepOf('render-python');
  assert.equal(fromGit.env?.ROLLBACK_BUILT, undefined);
  const fg = run(fromGit, {});
  assert.equal(fg.status, 0, fg.out);
  assert.ok(existsSync(path.join(fg.cwd, 'rollback')), 'the rollback commands get a folder to run in');
  assert.equal(run(fromGit, { kind: 'none', ref: '' }).status, 1);
  // Hosts that build in the deploy job build the old release in the steps after this one.
  const inDeploy = stepOf('vercel-next');
  assert.equal(inDeploy.env?.ROLLBACK_BUILT, undefined);
  assert.equal(run(inDeploy, {}).status, 0);
  assert.equal(run(inDeploy, { kind: 'none', ref: '' }).status, 1);
});

test('Render production waits for each deploy to be live, with the trusted script; staging does not wait', () => {
  const { wf } = renderFixture('render-python', { canary: { method: 'flag' } });
  const WAIT = /^\s*node "\$GITHUB_WORKSPACE\/trusted\/\.github\/ship-safely\/render-deploy\.mjs" --hook-env RENDER_DEPLOY_HOOK_PRODUCTION --ref "\$(DEPLOY_SHA|ROLLBACK_SHA)" --wait$/m;
  const waits = (step) => (step.run.match(new RegExp(WAIT.source, 'gm')) ?? []).length;
  const jobs = [
    ['deploy-production', wf['deploy-production'].data.jobs.deploy, { full: 1, canary: 2, 'flag-off': 1, rollback: 1 }],
    ['rollback', wf.rollback.data.jobs.rollback, { 'flag-off': 1, rollback: 1 }],
  ];
  for (const [name, job, expected] of jobs) {
    const trusted = job.steps.findIndex((st) => st.with?.path === 'trusted');
    assert.ok(trusted >= 0, `${name}: checks out the trusted scripts`);
    assert.equal(job.steps[trusted].with.ref, '${{ github.sha }}', name);
    assert.equal(job.steps[trusted].with['sparse-checkout'], '.github/ship-safely', name);
    for (const [id, n] of Object.entries(expected)) {
      const i = job.steps.findIndex((st) => st.id === id);
      assert.ok(i > trusted, `${name} ${id}: runs after the trusted checkout`);
      const step = job.steps[i];
      assert.equal(waits(step), n, `${name} ${id}: ${step.run}`);
      assert.equal(step.env.RENDER_API_KEY_PRODUCTION, '${{ secrets.RENDER_API_KEY_PRODUCTION }}', `${name} ${id}`);
      // Each wait may take 13 minutes; the step must outlast all of them.
      if (step['timeout-minutes'] !== undefined) assert.ok(step['timeout-minutes'] >= 13 * n + 1, `${name} ${id}: ${step['timeout-minutes']} minutes for ${n} wait(s)`);
    }
  }
  const staging = wf['deploy-staging'];
  assert.doesNotMatch(staging.text, /RENDER_API_KEY/, 'staging never gets the Render API key');
  assert.doesNotMatch(staging.text, /render-deploy\.mjs|--wait/, 'staging does not wait');
  assert.match(staging.data.jobs.deploy.steps.find((st) => st.id === 'deploy').run, /curl -fsS "\$\{RENDER_DEPLOY_HOOK_STAGING\}&ref=\$\{DEPLOY_SHA\}"/);
});

test('a release refuses before production changes when what it would roll back to was not built', { skip: !bash && 'bash not found' }, () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { jobs } = renderFixture(fixture).wf['deploy-production'].data;
    const steps = jobs.deploy.steps;
    const i = steps.findIndex((st) => st.id === 'rollback-built');
    if (!rollbackBuilt(fixture)) { assert.equal(i, -1, `${fixture}: no GitHub build of the rollback target to wait for`); continue; }
    const step = steps[i];
    assert.ok(i === 1, `${fixture}: right after the branch guard, before anything else`);
    assert.ok(i < steps.findIndex((st) => st.id === 'started'), `${fixture}: before production changes`);
    assert.equal(step.if, undefined, `${fixture}: never skipped`);
    assert.equal(step.env.ROLLBACK_BUILT, '${{ needs.build-rollback.result }}', fixture);
    // The deploy job still starts after a failed build-rollback, so this step can say why it stops.
    assert.doesNotMatch(jobs.deploy.if, /build-rollback/, fixture);
    if (fixture !== 'netlify-vite') continue;
    const check = (sha, built) => runStep(step.run, { cwd: tmp(), env: { ROLLBACK_SHA: sha, ROLLBACK_REF: sha ? 'v1.0.0' : '', ROLLBACK_BUILT: built } });
    const SHA = 'b'.repeat(40);
    assert.equal(check(SHA, 'success').status, 0, 'built');
    assert.equal(check('', 'skipped').status, 0, 'nothing to go back to, so nothing to build');
    for (const [sha, built] of [[SHA, 'failure'], [SHA, 'cancelled'], [SHA, 'skipped'], [SHA, ''], ['', 'failure'], ['', 'success']]) {
      const r = check(sha, built);
      assert.equal(r.status, 1, `${sha ? 'target' : 'no target'}, build-rollback ${built || '(empty)'}: ${r.out}`);
      assert.match(r.out, /Nothing was deployed/, built);
    }
    assert.match(check(SHA, 'failure').out, /v1\.0\.0, which a failed deploy would put back, could not be built \(build-rollback: failure\)/);
  }
});

// Step timeouts: a hung deploy or health check becomes a step failure while the job still has
// time left to roll back. Every step has one, and together they fit inside the job's timeout.
test('every production deploy step has a timeout, and they all fit in the job timeout', () => {
  for (const fixture of Object.keys(FIXTURES)) {
    const { jobs } = renderFixture(fixture).wf['deploy-production'].data;
    const steps = jobs.deploy.steps;
    for (const s of steps) assert.ok(Number.isInteger(s['timeout-minutes']) && s['timeout-minutes'] > 0, `${fixture}: ${s.id ?? s.name} has no timeout`);
    for (const id of ['full', 'canary']) assert.ok(steps.find((s) => s.id === id)['timeout-minutes'] <= 30, `${fixture}: ${id}`);
    // Counts both full and canary although only one runs: a safe upper bound.
    const total = steps.reduce((n, s) => n + s['timeout-minutes'], 0);
    const rollback = steps.filter((s) => ROLLBACK_IDS.includes(s.id)).reduce((n, s) => n + s['timeout-minutes'], 0);
    assert.ok(steps.find((s) => s.id === 'rollback')['timeout-minutes'] >= 30, `${fixture}: putting the release back gets 30 minutes`);
    assert.ok(rollback >= 35, `${fixture}: rollback allowance only ${rollback} minutes`);
    assert.ok(total <= jobs.deploy['timeout-minutes'], `${fixture}: steps add up to ${total} minutes, job timeout ${jobs.deploy['timeout-minutes']}`);
  }
});

test('the production summary says plainly when the rollback did not finish', { skip: !bash && 'bash not found' }, () => {
  const NOT_FINISHED = 'The rollback did not finish: run rollback.yml now';
  const RETRY = {
    release: 'gh workflow run rollback.yml --ref trunk -f tag=v1.0.0',
    'flag-and-release': 'gh workflow run rollback.yml --ref trunk -f tag=v1.0.0 -f flag=newCheckout',
    flag: `gh workflow run rollback.yml --ref trunk -f flag_only=true -f flag=newCheckout -f sha=${'c'.repeat(40)}`,
  };
  let scenarios = 0;
  for (const [fixture, kinds] of [['netlify-vite', ['release', 'flag', 'flag-and-release']], ['vercel-next', ['release']], ['expo-eas', ['release']], ['docker-vps', ['release']]]) {
    const { jobs } = renderFixture(fixture).wf['deploy-production'].data;
    const summary = jobs.deploy.steps.find((s) => s.name === 'Summary');
    assert.equal(summary.if, '${{ always() }}', `${fixture}: a cancelled run that rolled back still gets a summary`);
    // The flag_only command is built from these, so each must reach the step.
    assert.equal(summary.env.FLAG, '${{ inputs.flag }}', fixture);
    assert.equal(summary.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}', fixture);
    assert.equal(jobs.deploy.env.ROLLBACK_SHA, '${{ needs.gate.outputs.rollback_sha }}', fixture);
    assert.equal(summary.env.LAST_TAG, '${{ needs.gate.outputs.last_tag }}', fixture);
    // Which env var carries each rollback step's outcome.
    const varOf = {};
    for (const [k, v] of Object.entries(summary.env)) {
      const m = /^\$\{\{ steps\.([A-Za-z0-9_-]+)\.outcome \}\}$/.exec(String(v));
      if (m) varOf[m[1]] = k;
    }
    const chain = jobs.deploy.steps.filter((s) => ROLLBACK_IDS.includes(s.id)).map((s) => s.id);
    for (const id of chain) assert.ok(varOf[id], `${fixture}: the summary does not read ${id}`);
    const run = (kind, outcomes, outcome = 'failure', extra = {}) => {
      const file = path.join(tmp(), 'summary.md');
      writeFileSync(file, '');
      const env = { OUTCOME: outcome, ROLLBACK_KIND: kind, ROLLBACK_REF: 'v1.0.0', ROLLBACK_SHA: 'c'.repeat(40), DEPLOY_SHA: 'abc', ROLLOUT: 'full', MODE: 'single', LAST_TAG: 'v1.0.0', FLAG: 'newCheckout', DEFAULT_BRANCH: 'trunk', GITHUB_STEP_SUMMARY: file.split(path.sep).join('/'), ...extra };
      for (const [k, v] of Object.entries(varOf)) env[v] = outcomes[k] ?? '';
      const r = runStep(summary.run, { cwd: tmp(), env });
      assert.equal(r.status, 0, r.out);
      return readFileSync(file, 'utf8');
    };
    for (const kind of kinds) {
      // Which rollback steps run when nothing fails, for this kind.
      const runs = (id) => !(id === 'flag-off' && kind === 'release') && !(id === 'rollback' && kind === 'flag');
      const ok = Object.fromEntries(chain.map((id) => [id, runs(id) ? 'success' : 'skipped']));
      ok.started = 'success';
      const fine = run(kind, ok);
      assert.doesNotMatch(fine, /did not finish/, `${fixture} ${kind}: a finished rollback`);
      assert.match(fine, /rolled back/i, `${fixture} ${kind}`);
      // Each step that runs for this kind, failing in turn: the steps after it are skipped.
      for (const [i, id] of chain.entries()) {
        if (!runs(id)) continue;
        const out = { started: 'success' };
        chain.forEach((other, j) => { out[other] = j < i ? ok[other] : j === i ? 'failure' : 'skipped'; });
        const text = run(kind, out);
        assert.ok(text.includes(NOT_FINISHED), `${fixture} ${kind}: ${id} failed but the summary says:\n${text}`);
        assert.ok(text.includes(id), `${fixture} ${kind}: the summary names the failed step ${id}`);
        // The failed deploy was never tagged, so the advice must name what goes back: an
        // empty-tag rollback.yml would go one release too far and mark v1.0.0.
        assert.ok(text.includes(`with exactly this command: \`${RETRY[kind]}\``), `${fixture} ${kind}: ${id} failed, the exact command:\n${text}`);
        if (kind === 'flag') assert.match(text, /switches the flag off on c{40}, the commit this canary runs/, `${fixture}:\n${text}`);
        else assert.match(text, /It names v1\.0\.0 on purpose\. This deploy was never tagged, so rollback\.yml with an empty tag would put back the release before v1\.0\.0 and mark v1\.0\.0 as rolled back/, `${fixture}:\n${text}`);
        scenarios += 1;
      }
    }
    if (varOf['flag-off'] && varOf['rollback-health']) {
      // A failed flag-off no longer stops the put-back: the old build goes back and passes its
      // health check. The summary must then NOT send the operator to an empty-tag rollback.yml
      // (it would put back the release before v1.0.0 and mark v1.0.0): only the flag is left.
      const FLAG_ONLY = `gh workflow run rollback.yml --ref trunk -f flag_only=true -f flag=newCheckout -f sha=${'c'.repeat(40)}`;
      const out = Object.fromEntries(chain.map((id) => [id, 'success']));
      Object.assign(out, { started: 'success', 'flag-off': 'failure', rollback: 'success', 'rollback-health': 'success' });
      const text = run('flag-and-release', out);
      assert.ok(!text.includes(NOT_FINISHED), `${fixture}: the old build is back and healthy, so no "run rollback.yml now":\n${text}`);
      assert.match(text, /The previous release \(v1\.0\.0\) is back and healthy; only switching the flag off failed/, `${fixture}:\n${text}`);
      assert.match(text, /Do not run rollback\.yml with an empty tag/, `${fixture}:\n${text}`);
      assert.ok(text.includes(FLAG_ONLY), `${fixture}: the exact flag_only command on the live release:\n${text}`);
      assert.match(text, /Switching the flag off: failure\./, `${fixture}: the flag outcome on its own line:\n${text}`);
      assert.match(text, /Putting the previous release \(v1\.0\.0\) back: success\./, `${fixture}: the restore outcome on its own line:\n${text}`);
      // Put back but not healthy: the rollback did not finish, and flag_only is not offered.
      Object.assign(out, { 'flag-off': 'failure', rollback: 'success', 'rollback-health': 'failure' });
      const unhealthy = run('flag-and-release', out);
      assert.ok(unhealthy.includes(NOT_FINISHED), `${fixture}: put back but unhealthy:\n${unhealthy}`);
      assert.ok(!unhealthy.includes('flag_only=true'), `${fixture}: no flag_only advice while production is not healthy:\n${unhealthy}`);
      // The put-back itself failed after a failed flag-off: did not finish.
      Object.assign(out, { 'flag-off': 'failure', rollback: 'failure', 'rollback-health': 'skipped' });
      const both = run('flag-and-release', out);
      assert.ok(both.includes(NOT_FINISHED), `${fixture}: both failed:\n${both}`);
      assert.ok(!both.includes('flag_only=true'), fixture);
      // And the other way round: the flag went off but the old build did not go back.
      Object.assign(out, { 'flag-off': 'success', rollback: 'failure', 'rollback-health': 'skipped' });
      const text2 = run('flag-and-release', out);
      assert.match(text2, /Switching the flag off: success\./, `${fixture}:\n${text2}`);
      assert.match(text2, /Putting the previous release \(v1\.0\.0\) back: failure\./, `${fixture}:\n${text2}`);
      assert.ok(text2.includes(NOT_FINISHED), fixture);
      assert.ok(!text2.includes('flag_only=true'), fixture);
      // A later flag step (kind flag) whose flag-off failed: nothing was put back, so did not finish.
      // The health step still runs after a skipped put-back and can pass (the release never left),
      // so only the put-back outcome tells this apart from a partial flag-and-release.
      const flagKind = run('flag', { ...out, 'flag-off': 'failure', rollback: 'skipped', 'rollback-health': 'success' });
      assert.ok(flagKind.includes(NOT_FINISHED), `${fixture}: kind flag:\n${flagKind}`);
      assert.ok(!flagKind.includes('is back and healthy'), fixture);
      // A plain release rollback has no flag lines.
      assert.doesNotMatch(run('release', { ...out, 'flag-off': 'skipped', rollback: 'success', 'rollback-health': 'success' }), /Switching the flag off/, fixture);
      scenarios += 2;
    }
    // No earlier release at all: say so, and print no rollback.yml command with an empty tag.
    const none = run('none', { started: 'success', 'rollback-target': 'failure' }, 'failure', { ROLLBACK_REF: '', ROLLBACK_SHA: '' });
    assert.match(none, /The rollback did not finish: there is no earlier release to go back to/, `${fixture}:\n${none}`);
    assert.ok(!none.includes('gh workflow run rollback.yml'), `${fixture}: no command without a target:\n${none}`);
    assert.ok(!none.includes('run rollback.yml now'), `${fixture}:\n${none}`);
    assert.match(none, /`rollback-target`/, `${fixture}: still names the failed step`);
    if (kinds.includes('flag')) {
      // A later flag step: flag_only is checked by the release gate as one change on the default
      // branch, so it is offered only in single mode (with the tag form as the way out once the
      // branch has moved); a hotfix or batch run gets the last release with the flag off.
      const TAGGED = 'gh workflow run rollback.yml --ref trunk -f tag=v1.0.0 -f flag=newCheckout';
      const failedFlag = { started: 'success', 'flag-off': 'failure' };
      // For kind flag the gate's rollback_ref is the canary commit, never a tag.
      const canaryRef = { ROLLBACK_REF: 'c'.repeat(40) };
      const single = run('flag', failedFlag, 'failure', canaryRef);
      assert.ok(single.includes(`with exactly this command: \`${RETRY.flag}\``), `${fixture} single:\n${single}`);
      assert.match(single, /refused once the default branch has moved on since the canary started/, `${fixture} single:\n${single}`);
      assert.ok(single.includes(`If it is refused, run this instead; it puts back v1.0.0, the last release, and switches the flag off: \`${TAGGED}\``), `${fixture} single:\n${single}`);
      for (const mode of ['hotfix', 'batch']) {
        const text = run('flag', failedFlag, 'failure', { ...canaryRef, MODE: mode });
        assert.ok(text.includes(`with exactly this command: \`${TAGGED}\``), `${fixture} ${mode}:\n${text}`);
        assert.ok(!text.includes('flag_only=true'), `${fixture} ${mode}: flag_only would be refused:\n${text}`);
        assert.ok(text.includes(`flag_only would be refused here: rollback.yml checks the canary commit as one change on the default branch, and this was a ${mode} run`), `${fixture} ${mode}:\n${text}`);
        assert.match(text, /with an empty tag would put back the release before v1\.0\.0 and mark v1\.0\.0 as rolled back/, `${fixture} ${mode}:\n${text}`);
        // No release before this canary: nothing to put back, and flag_only is refused too.
        const bare = run('flag', failedFlag, 'failure', { ...canaryRef, MODE: mode, LAST_TAG: '' });
        assert.match(bare, /The rollback did not finish: there is no earlier release to go back to/, `${fixture} ${mode}:\n${bare}`);
        assert.ok(!bare.includes('gh workflow run rollback.yml'), `${fixture} ${mode}: no command:\n${bare}`);
        assert.ok(bare.includes(`flag_only cannot switch the flag off either: rollback.yml checks the canary commit as one change on the default branch, and this was a ${mode} run`), `${fixture} ${mode}:\n${bare}`);
      }
      // Single mode with no release yet: flag_only is still the command; no tag to fall back to.
      const singleBare = run('flag', failedFlag, 'failure', { ...canaryRef, LAST_TAG: '' });
      assert.ok(singleBare.includes(`with exactly this command: \`${RETRY.flag}\``), `${fixture}:\n${singleBare}`);
      assert.match(singleBare, /If it is refused, there is no earlier release to put back/, `${fixture}:\n${singleBare}`);
      assert.doesNotMatch(singleBare, /-f tag=/, `${fixture}:\n${singleBare}`);
      // A release kind never gets the flag step's fallback lines.
      assert.doesNotMatch(run('release', { started: 'success', rollback: 'failure' }), /If it is refused/, fixture);
      scenarios += 4;
    }
    // Whatever the kind, an empty target never becomes a command with an empty tag.
    const noRef = run('release', { started: 'success', rollback: 'failure' }, 'failure', { ROLLBACK_REF: '' });
    assert.match(noRef, /there is no earlier release to go back to/, `${fixture}:\n${noRef}`);
    assert.doesNotMatch(noRef, /-f tag=/, `${fixture}:\n${noRef}`);
    // The target exists but could not be built: that is not "no earlier release".
    const unbuilt = run('release', { started: 'success', 'rollback-target': 'failure' });
    assert.ok(unbuilt.includes(`\`${RETRY.release}\``), `${fixture}:\n${unbuilt}`);
    assert.doesNotMatch(unbuilt, /no earlier release/, `${fixture}:\n${unbuilt}`);
    // A canary step that failed with its id known: a native canary (Vercel) must abort that
    // canary, so the command carries canary_id; other canary methods ignore it.
    const canaryOut = { started: 'success', rollback: 'failure' };
    const canary = run('release', canaryOut, 'failure', { ROLLOUT: 'canary', CANARY_ID: 'https://app-abc.vercel.app' });
    if (fixture === 'vercel-next') {
      assert.ok(canary.includes(`\`${RETRY.release} -f canary_id=https://app-abc.vercel.app\``), `${fixture}:\n${canary}`);
      const full = run('release', canaryOut, 'failure', { CANARY_ID: 'https://app-abc.vercel.app' });
      assert.ok(full.includes(`\`${RETRY.release}\``), `${fixture}: a full rollout has no canary to abort:\n${full}`);
    } else {
      assert.ok(canary.includes(`\`${RETRY.release}\``), `${fixture}:\n${canary}`);
    }
    const untouched = run('release', { started: 'skipped' });
    assert.match(untouched, /not changed/, `${fixture}: failure before the deploy`);
    assert.doesNotMatch(untouched, /did not finish/, fixture);
    assert.doesNotMatch(run('release', { started: 'success' }, 'success'), /did not finish|rolled back/i, `${fixture}: a successful release`);
  }
  assert.ok(scenarios >= 30, `only ${scenarios} failing-step scenarios`);
});

test('the canary check looks for the deploy job by the name every rendered deploy-production gives it', () => {
  const gate = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'ship-safely', 'templates', 'ci-scripts', 'release-gate.mjs'), 'utf8');
  const named = gate.match(/j\.name === '([^']+)' && j\.conclusion !== 'skipped'/);
  assert.ok(named, 'release-gate.mjs still checks a job by name');
  for (const fixture of Object.keys(FIXTURES)) {
    const { wf } = renderFixture(fixture);
    const jobs = wf['deploy-production'].data.jobs;
    if (!jobs.deploy) continue; // a switched-off workflow
    assert.equal(jobs.deploy.name, named[1], `${fixture}: the deploy job's name`);
  }
});
