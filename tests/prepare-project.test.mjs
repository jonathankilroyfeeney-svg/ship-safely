import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'tests', 'scenarios', 'prepare-project.mjs');
const run = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: 'utf8' });

// A folder outside the repo holding a file that must survive, plus a sibling "-origin.git" folder.
function victim(sub = '') {
  const base = mkdtempSync(path.join(tmpdir(), 'prep-victim-'));
  const dest = path.join(base, sub, 'proj');
  mkdirSync(dest, { recursive: true });
  writeFileSync(path.join(dest, 'keep.txt'), 'keep');
  mkdirSync(`${dest}-origin.git`, { recursive: true });
  writeFileSync(path.join(`${dest}-origin.git`, 'keep.txt'), 'keep');
  return { base, dest };
}
const intact = (v) => existsSync(path.join(v.dest, 'keep.txt')) && existsSync(path.join(`${v.dest}-origin.git`, 'keep.txt'));

test('a dest outside tests/.tmp is refused in both modes and nothing is deleted', () => {
  const v = victim();
  try {
    for (const extra of [['--fixture', 'netlify-vite'], ['--origin-only']]) {
      const r = run('--dest', v.dest, ...extra);
      assert.notEqual(r.status, 0, `refused with ${extra[0]}`);
      assert.ok(intact(v), `nothing deleted with ${extra[0]}`);
    }
  } finally { rmSync(v.base, { recursive: true, force: true }); }
});

test('a lookalike path ending in tests/.tmp/x is refused', () => {
  const v = victim(path.join('tests', '.tmp'));
  try {
    for (const extra of [['--fixture', 'netlify-vite'], ['--origin-only']]) {
      const r = run('--dest', v.dest, ...extra);
      assert.notEqual(r.status, 0, `refused with ${extra[0]}`);
      assert.ok(intact(v), `nothing deleted with ${extra[0]}`);
    }
  } finally { rmSync(v.base, { recursive: true, force: true }); }
});

test('tests/.tmp itself, and a dest reached through .., are refused', () => {
  const tmpDir = path.join(root, 'tests', '.tmp');
  // tests/.tmp itself: --origin-only would only touch tests/.tmp-origin.git, so nothing real is at stake.
  assert.notEqual(run('--origin-only', '--dest', tmpDir).status, 0, 'tests/.tmp itself');
  // A throwaway folder outside the repo, reached by climbing out of tests/.tmp with ..
  const v = victim();
  try {
    const climb = tmpDir + path.sep + path.relative(tmpDir, v.dest);
    assert.match(climb, /\.\./, 'the dest really climbs out');
    for (const extra of [['--fixture', 'netlify-vite'], ['--origin-only']]) {
      assert.notEqual(run('--dest', climb, ...extra).status, 0, `refused with ${extra[0]}`);
      assert.ok(intact(v), `nothing deleted with ${extra[0]}`);
    }
  } finally { rmSync(v.base, { recursive: true, force: true }); }
});

// A link inside tests/.tmp that leads out of it: a junction on Windows, a symlink elsewhere.
function linkOut(name, target) {
  const link = path.join(root, 'tests', '.tmp', `${name}-${process.pid}`);
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(target, link, 'junction');
  return link;
}

test('a dest under a link in tests/.tmp that leads outside is refused, and nothing is deleted', () => {
  const v = victim();
  const link = linkOut('prep-link', path.dirname(v.dest));
  try {
    const dest = path.join(link, path.basename(v.dest));
    for (const extra of [['--fixture', 'netlify-vite'], ['--origin-only']]) {
      const r = run('--dest', dest, ...extra);
      assert.notEqual(r.status, 0, `refused with ${extra[0]}: ${r.stdout}`);
      assert.match(r.stderr, /inside tests\/\.tmp/, extra[0]);
      assert.ok(intact(v), `nothing deleted with ${extra[0]}`);
    }
  } finally {
    rmSync(link, { force: true, recursive: false });
    rmSync(v.base, { recursive: true, force: true });
  }
});

test('an -origin.git link in tests/.tmp that leads outside is refused, and nothing is deleted', () => {
  const v = victim();
  const dest = path.join(root, 'tests', '.tmp', `prep-origin-${process.pid}`);
  mkdirSync(dest, { recursive: true });
  writeFileSync(path.join(dest, 'keep.txt'), 'keep');
  // The bare clone's place is a link to the victim's -origin.git folder.
  symlinkSync(`${v.dest}-origin.git`, `${dest}-origin.git`, 'junction');
  try {
    for (const extra of [['--fixture', 'netlify-vite'], ['--origin-only']]) {
      const r = run('--dest', dest, ...extra);
      assert.notEqual(r.status, 0, `refused with ${extra[0]}: ${r.stdout}`);
      assert.ok(intact(v), `nothing deleted with ${extra[0]}`);
      assert.ok(existsSync(path.join(dest, 'keep.txt')), `${extra[0]}: refused before anything was replaced`);
    }
  } finally {
    // A link is removed as a link; a folder a failed run left behind, as a folder.
    const origin = `${dest}-origin.git`;
    if (existsSync(origin)) rmSync(origin, { force: true, recursive: !lstatSync(origin).isSymbolicLink() });
    rmSync(dest, { recursive: true, force: true });
    rmSync(v.base, { recursive: true, force: true });
  }
});

test('a fixture name with path characters is refused', () => {
  for (const f of ['../fixtures/netlify-vite', 'a/b', '..', '']) {
    const r = run('--fixture', f, '--dest', path.join(root, 'tests', '.tmp', 'prep-bad-fixture'));
    assert.notEqual(r.status, 0, `fixture "${f}"`);
  }
});

test('a dest under tests/.tmp works', () => {
  const dest = path.join(root, 'tests', '.tmp', 'prep-ok');
  try {
    const r = run('--fixture', 'netlify-vite', '--dest', dest, '--no-setup');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(path.join(dest, 'package.json')));
  } finally {
    rmSync(dest, { recursive: true, force: true });
    rmSync(`${dest}-origin.git`, { recursive: true, force: true });
  }
});
