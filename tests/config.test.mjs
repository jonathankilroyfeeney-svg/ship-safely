import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, loadConfig, validateConfig, ConfigError } from '../skills/ship-safely/scripts/lib/config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function withFile(text, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ship-safely-config-'));
  const file = join(dir, 'ship-safely.json');
  writeFileSync(file, text);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function problemsOf(text) {
  return withFile(text, (file) => {
    try {
      loadConfig(file);
    } catch (e) {
      assert.ok(e instanceof ConfigError, 'expected a ConfigError, got ' + e);
      return e.problems;
    }
    assert.fail('expected loadConfig to throw');
  });
}

test('applies defaults to a minimal file', () => {
  const cfg = withFile('{"version":1,"app":{"name":"example-app"}}', loadConfig);
  assert.equal(cfg.app.name, 'example-app');
  assert.equal(cfg.app.kind, null);
  assert.deepEqual(cfg.canary.steps, [5, 25, 100]);
  assert.equal(cfg.stress.vus, 10);
  assert.equal(cfg.verification, 'ask');
  assert.equal(cfg.urls.healthPath, '/');
  assert.deepEqual(cfg.secrets, []);
});

test('reads a CRLF file with a BOM', () => {
  const text = '\uFEFF{\r\n  "version": 1,\r\n  "verification": "claude"\r\n}\r\n';
  const cfg = withFile(text, loadConfig);
  assert.equal(cfg.verification, 'claude');
});

test('reports every invalid field at once', () => {
  const problems = problemsOf('{"verification":"maybe","canary":{"steps":[25,5]}}');
  assert.equal(problems.length, 2, problems.join(' | '));
  assert.ok(problems.some((p) => p.startsWith('verification: must be one of ask|claude|developer (got "maybe")')));
  assert.ok(problems.some((p) => p.startsWith('canary.steps')));
});

test('rejects steps not ending at 100', () => {
  const problems = problemsOf('{"canary":{"steps":[5,25,50]}}');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /canary\.steps.*100/);
});

test('rejects unknown top-level keys', () => {
  const problems = problemsOf('{"verifcation":"ask"}');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /verifcation: unknown key/);
});

test('rejects unknown nested keys at every object level', () => {
  const problems = problemsOf('{"canary":{"stepz":[5,100]},"urls":{"stagin":"x"}}');
  assert.equal(problems.length, 2, problems.join(' | '));
  assert.ok(problems.some((p) => p.startsWith('canary.stepz: unknown key')));
  assert.ok(problems.some((p) => p.startsWith('urls.stagin: unknown key')));
});

test('allows null fields', () => {
  const cfg = withFile(
    '{"app":{"name":null,"kind":null},"host":null,"canary":{"method":null,"steps":null},"stress":{"vus":null},"github":{"plan":null}}',
    loadConfig,
  );
  assert.equal(cfg.host, null);
  assert.equal(cfg.canary.method, null);
  assert.equal(cfg.stress.vus, null);
});

test('validates every enum', () => {
  const bad = {
    app: { kind: 'desktop' },
    canary: { method: 'bluegreen' },
    verification: 'x',
    release: { tagStyle: 'calver' },
    github: { plan: 'gold', enforcement: 'hope' },
  };
  const problems = validateConfig(bad);
  assert.equal(problems.length, 6, problems.join(' | '));
  for (const path of ['app.kind', 'canary.method', 'verification', 'release.tagStyle', 'github.plan', 'github.enforcement']) {
    assert.ok(problems.some((p) => p.startsWith(path + ':')), 'missing problem for ' + path);
  }
});

test('stress.enabled must be true or false, never null', () => {
  // null would render no stress workflow while the gate and the rules still require the stress check.
  const problems = validateConfig({ stress: { enabled: null } });
  assert.equal(problems.length, 1, problems.join(' | '));
  assert.match(problems[0], /^stress\.enabled: must be true or false/);
  assert.deepEqual(validateConfig({ stress: { enabled: false } }), []);
  assert.deepEqual(validateConfig({ stress: { enabled: true, vus: null } }), [], 'other stress values may still be null');
});

test('app.name is a plain lowercase name: it becomes a folder and a Compose project name', () => {
  for (const ok of ['example-app', 'shop2', 'a', 'my_app-v2', '0day']) assert.deepEqual(validateConfig({ app: { name: ok } }), [], ok);
  for (const bad of ['Example App', 'MyApp', 'my app', '-app', '_app', 'app;rm -rf ~', 'app$(id)', '../app', 'app.name', '']) {
    const problems = validateConfig({ app: { name: bad } });
    assert.ok(problems.some((p) => p.startsWith('app.name: ')), `${JSON.stringify(bad)}: ${problems.join(' | ')}`);
  }
  assert.match(validateConfig({ app: { name: 'My App' } })[0], /lowercase letters, digits, - and _/);
  assert.deepEqual(validateConfig({ app: { name: null } }), [], 'null is still "to fill"');
});

test('validates scalar types and ranges', () => {
  const problems = validateConfig({
    commands: { lint: 5 },
    urls: { staging: false },
    stress: { enabled: 'yes', vus: 'ten', duration: '1 minute', p95Ms: '800', maxErrorRate: 2 },
    canary: { timed: 'no' },
    release: { batching: 1 },
    secrets: ['OK', 3],
    gaps: 'none',
    risk: { highPaths: 'x', mediumPaths: [1] },
    version: 2,
  });
  for (const path of [
    'commands.lint', 'urls.staging', 'stress.enabled', 'stress.vus', 'stress.duration', 'stress.p95Ms',
    'stress.maxErrorRate', 'canary.timed', 'release.batching', 'secrets', 'gaps', 'risk.highPaths',
    'risk.mediumPaths', 'version',
  ]) {
    assert.ok(problems.some((p) => p.startsWith(path)), 'missing problem for ' + path + ': ' + problems.join(' | '));
  }
});

test('accepts compound durations and valid steps', () => {
  for (const d of ['30s', '1m', '2m30s']) {
    assert.deepEqual(validateConfig({ stress: { duration: d } }), [], d);
  }
  assert.deepEqual(validateConfig({ canary: { steps: [1, 100] } }), []);
  assert.deepEqual(validateConfig({ canary: { steps: [100] } }), []);
  assert.notDeepEqual(validateConfig({ canary: { steps: [5, 5, 100] } }), []);
  assert.notDeepEqual(validateConfig({ canary: { steps: [0, 100] } }), []);
  assert.notDeepEqual(validateConfig({ canary: { steps: [] } }), []);
  assert.notDeepEqual(validateConfig({ canary: { steps: [2.5, 100] } }), []);
});

test('ignores _comments at any level', () => {
  const cfg = withFile('{"_comments":{"a":"b"},"canary":{"_comments":"x","timed":true}}', loadConfig);
  assert.equal(cfg.canary.timed, true);
  assert.equal('_comments' in cfg, false);
  assert.equal('_comments' in cfg.canary, false);
});

test('names the file for invalid JSON and for a missing file', () => {
  const bad = problemsOf('{not json');
  assert.equal(bad.length, 1);
  assert.match(bad[0], /ship-safely\.json/);
  const missing = join(tmpdir(), 'ship-safely-does-not-exist', 'ship-safely.json');
  assert.throws(() => loadConfig(missing), (e) => e instanceof ConfigError && /does-not-exist/.test(e.problems[0]));
});

test('rejects a non-object root', () => {
  assert.equal(problemsOf('[1]').length, 1);
});

test('returns a deep copy and never mutates DEFAULTS', () => {
  const before = JSON.stringify(DEFAULTS);
  const cfg = withFile('{}', loadConfig);
  cfg.canary.steps.push(999);
  cfg.risk.highPaths.length = 0;
  cfg.secrets.push('X');
  assert.equal(JSON.stringify(DEFAULTS), before);
  const again = withFile('{}', loadConfig);
  assert.deepEqual(again.canary.steps, [5, 25, 100]);
});

test('DEFAULTS is itself valid', () => {
  assert.deepEqual(validateConfig(DEFAULTS), []);
});

test('the annotated example config loads cleanly', () => {
  const example = join(HERE, '..', 'skills', 'ship-safely', 'templates', 'ship-safely.json');
  const cfg = loadConfig(example);
  assert.equal(cfg.version, 1);
  assert.equal('_comments' in cfg, false);
  assert.equal(cfg.commands.start, 'npm run start');
});

test('rejects null for object sections', () => {
  for (const section of ['canary', 'app', 'stress']) {
    const problems = problemsOf(`{"${section}":null}`);
    assert.equal(problems.length, 1, problems.join(' | '));
    assert.match(problems[0], new RegExp(`^${section}: must be an object`));
  }
});

test('commands.start: defaults to null, accepts a string, rejects other types', () => {
  assert.equal(DEFAULTS.commands.start, null);
  const cfg = withFile('{"version":1,"commands":{"start":"npm run start"}}', loadConfig);
  assert.equal(cfg.commands.start, 'npm run start');
  assert.equal(withFile('{"version":1}', loadConfig).commands.start, null);
  assert.ok(validateConfig({ commands: { start: 3000 } }).some((p) => p.startsWith('commands.start:')));
});

test('the example config explains host, canary.timed and the Expo recipe id correctly', () => {
  const example = JSON.parse(readFileSync(join(HERE, '..', 'skills', 'ship-safely', 'templates', 'ship-safely.json'), 'utf8'));
  const c = example._comments;
  assert.match(c.host, /null[^.]*generic/i, 'host null falls back to the generic recipe');
  assert.doesNotMatch(c.host, /detect/i, 'nothing detects the host when it is null');
  assert.match(c.host, /expo-eas/);
  assert.doesNotMatch(JSON.stringify(c), /(?<![\w-])eas(?![\w-])/, 'the Expo recipe id is expo-eas, never eas');
  assert.match(c.canary, /timed[^.]*(reserved|not used)/i);
  assert.match(c.commands, /reports\/junit/);
  assert.doesNotMatch(c.packageManager, /detected from the lockfile/i);
  assert.doesNotMatch(c.github, /null = detected/i);
  assert.doesNotMatch(c.stress, /preview/i);
});
