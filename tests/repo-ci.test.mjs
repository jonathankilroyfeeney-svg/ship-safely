// This repository's own CI: what it lints and how it scans.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import YAML from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the gitleaks job reads pull requests and never comments on them', () => {
  const wf = YAML.parse(readFileSync(path.join(root, '.github', 'workflows', 'test.yml'), 'utf8'));
  const job = wf.jobs.gitleaks;
  assert.deepEqual(job.permissions, { contents: 'read', 'pull-requests': 'read' });
  const step = job.steps.find((s) => /^gitleaks\/gitleaks-action@/.test(s.uses ?? ''));
  assert.equal(step.env.GITLEAKS_ENABLE_COMMENTS, 'false');
});

test('the rendered samples for actionlint include a public repo and a repo with no canary', () => {
  const r = spawnSync(process.execPath, [path.join(root, 'tools', 'render-fixtures.mjs')], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = path.join(root, 'tests', '.tmp', 'rendered');
  const wf = (dir, name) => readFileSync(path.join(out, dir, '.github', 'workflows', `${name}.yml`), 'utf8');
  const dirs = readdirSync(out);
  for (const d of ['netlify-vite', 'render-python', 'expo-eas']) assert.ok(dirs.includes(d), d);
  const pub = dirs.filter((d) => /codeql-action/.test(wf(d, 'security')));
  assert.ok(pub.length >= 1, 'a public variant renders the CodeQL steps');
  assert.ok(pub.every((d) => YAML.parse(wf(d, 'security')).jobs.security.permissions['security-events'] === 'write'), pub.join(' '));
  // The canary step itself refuses only when canary.method is none (the plan step's check is in every render).
  const canaryStep = (d) => YAML.parse(wf(d, 'deploy-production')).jobs.deploy.steps.find((s) => s.id === 'canary').run;
  const none = dirs.filter((d) => /canary refused: this app has no canary method/.test(canaryStep(d)));
  assert.ok(none.length >= 1, 'a canary.method none variant renders its refusal');
});

test('actionlint ignores only its unknown-key message for concurrency queue, which the staging workflow uses', () => {
  const wf = YAML.parse(readFileSync(path.join(root, '.github', 'workflows', 'test.yml'), 'utf8'));
  const step = wf.jobs.actionlint.steps.find((s) => /^raven-actions\/actionlint@/.test(s.uses ?? ''));
  assert.equal(step.with.flags, '-ignore unexpected.key..queue..for..concurrency..section');
  const re = new RegExp(step.with.flags.split(' ')[1]);
  assert.ok(re.test('unexpected key "queue" for "concurrency" section. expected one of "cancel-in-progress", "group"'), 'matches the queue message');
  assert.ok(!re.test('unexpected key "queuex" for "concurrency" section. expected one of "cancel-in-progress", "group"'), 'not another key');
  assert.ok(!re.test('unexpected key "queue" for "jobs" section'), 'not another section');
});
