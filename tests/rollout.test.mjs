import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { inRollout, percentFromEnv, flagEnvName } from '../skills/ship-safely/templates/flags/rollout.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflows = path.join(root, 'skills', 'ship-safely', 'templates', 'workflows');
const ids = (n) => Array.from({ length: n }, (_, i) => `user-${i}`);
const count = (flag, percent, n = 10000) => ids(n).filter((id) => inRollout(flag, id, percent)).length;

test('0 is never on and 100 is always on', () => {
  assert.equal(count('f', 0, 2000), 0);
  assert.equal(count('f', 100, 2000), 2000);
  assert.equal(inRollout('f', 'x', -5), false);
  assert.equal(inRollout('f', 'x', 250), true);
  assert.equal(inRollout('f', 'x', NaN), false);
});

test('same id is stable across calls', () => {
  for (const id of ids(200)) {
    assert.equal(inRollout('f', id, 37), inRollout('f', id, 37));
  }
});

test('raising the percent never turns anyone off', () => {
  for (const id of ids(500)) {
    if (inRollout('f', id, 20)) assert.equal(inRollout('f', id, 40), true);
  }
});

test('10,000 ids at 25 percent land within 23-27 percent', () => {
  const on = count('new-checkout', 25);
  assert.ok(on >= 2300 && on <= 2700, `got ${on}`);
});

test('different flags bucket independently', () => {
  const all = ids(10000);
  const a = new Set(all.filter((id) => inRollout('flagA', id, 50)));
  const both = all.filter((id) => a.has(id) && inRollout('flagB', id, 50)).length;
  assert.ok(both >= 2000 && both <= 3000, `overlap ${both} of 10000 (expected ~2500, not ~5000)`);
});

test('missing id is off below 100', () => {
  for (const id of [undefined, null, '']) {
    assert.equal(inRollout('f', id, 99), false);
    assert.equal(inRollout('f', id, 0), false);
    assert.equal(inRollout('f', id, 100), true);
  }
});

test('percentFromEnv clamps and rejects junk', () => {
  const read = (v) => percentFromEnv('newCheckout', { ROLLOUT_NEW_CHECKOUT: v });
  assert.equal(read('25'), 25);
  assert.equal(read(' 40 '), 40);
  assert.equal(read('0'), 0);
  assert.equal(read('100'), 100);
  assert.equal(read('-5'), 0);
  assert.equal(read('250'), 100);
  assert.equal(read('abc'), 0);
  assert.equal(read('25%'), 0);
  assert.equal(read(''), 0);
  assert.equal(read('   '), 0);
  assert.equal(read('NaN'), 0);
  assert.equal(read('Infinity'), 0);
  assert.equal(read(undefined), 0);
  assert.equal(percentFromEnv('newCheckout', {}), 0);
});

test('percentFromEnv keeps fractional percents (12.5 is 12.5)', () => {
  assert.equal(percentFromEnv('f', { ROLLOUT_F: '12.5' }), 12.5);
  assert.equal(percentFromEnv('f', { ROLLOUT_F: '100.5' }), 100);
  // a fraction really does shift the bucket cut: bucket < 12.5 means buckets 0..12
  const on = count('f', 12.5);
  assert.ok(on >= 1150 && on <= 1350, `got ${on}`);
});

test('percentFromEnv works with the default env and with no process at all', () => {
  process.env.ROLLOUT_ZZ_DEFAULT_ENV = '30';
  try {
    assert.equal(percentFromEnv('zz-default-env'), 30);
  } finally {
    delete process.env.ROLLOUT_ZZ_DEFAULT_ENV;
  }
  const saved = globalThis.process;
  try {
    Object.defineProperty(globalThis, 'process', { value: undefined, configurable: true, writable: true });
    assert.equal(percentFromEnv('f'), 0);
    assert.equal(percentFromEnv('f', { ROLLOUT_F: '5' }), 5);
  } finally {
    Object.defineProperty(globalThis, 'process', { value: saved, configurable: true, writable: true });
  }
});

const NAMES = [
  ['newCheckout', 'ROLLOUT_NEW_CHECKOUT'],
  ['newCheckout-v2', 'ROLLOUT_NEW_CHECKOUT_V2'],
  ['new-checkout', 'ROLLOUT_NEW_CHECKOUT'],
  ['new_checkout', 'ROLLOUT_NEW_CHECKOUT'],
  ['checkout2Go', 'ROLLOUT_CHECKOUT2_GO'],
  ['v2', 'ROLLOUT_V2'],
  ['a--b__c  d', 'ROLLOUT_A_B_C_D'],
  ['a.b/c', 'ROLLOUT_A_B_C'],
  ['ALREADY_UPPER', 'ROLLOUT_ALREADY_UPPER'],
  ['HTMLParser', 'ROLLOUT_HTMLPARSER'],
  ['aBC', 'ROLLOUT_A_BC'],
  ['-lead-and-trail-', 'ROLLOUT__LEAD_AND_TRAIL_'],
  ['plain', 'ROLLOUT_PLAIN'],
];

test('flagEnvName table', () => {
  for (const [flag, want] of NAMES) assert.equal(flagEnvName(flag), want, flag);
});

test('percentFromEnv reads the variable flagEnvName names', () => {
  for (const [flag, name] of NAMES) {
    assert.equal(percentFromEnv(flag, { [name]: '7' }), 7, flag);
  }
});

function bashAvailable() {
  try {
    execFileSync('bash', ['-c', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('flagEnvName matches the real workflow pipeline run through bash', (t) => {
  if (!bashAvailable()) {
    t.skip('bash is not available here, so the workflow sed/tr pipeline was not compared');
    return;
  }
  for (const file of ['deploy-production.yml', 'rollback.yml']) {
    const text = readFileSync(path.join(workflows, file), 'utf8');
    const line = text.split(/\r?\n/).find((l) => l.includes('flag_name="ROLLOUT_$(printf'));
    assert.ok(line, `${file}: could not find the flag_name line`);
    const script = line.trim();
    for (const [flag] of NAMES) {
      const out = execFileSync('bash', ['-c', `${script}\nprintf '%s' "$flag_name"`], {
        env: { ...process.env, INPUT_FLAG: flag },
        encoding: 'utf8',
      });
      assert.equal(flagEnvName(flag), out, `${file}: ${JSON.stringify(flag)}`);
    }
  }
});
