import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanTree } from '../tools/check-personal.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'check-personal.mjs');

function tmp() {
  return mkdtempSync(join(tmpdir(), 'check-personal-'));
}
function write(dir, rel, text) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}
function cli(root, patternsFile) {
  const args = [CLI, '--root', root];
  if (patternsFile) args.push('--patterns', patternsFile);
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('finds a pattern case-insensitively with file and line', () => {
  const dir = tmp();
  try {
    write(dir, 'a.txt', 'one\ntwo\nHello ACME\nfour\n');
    const hits = scanTree(dir, ['acme']);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 3);
    assert.equal(hits[0].file, 'a.txt');
    assert.equal(hits[0].pattern, 'acme');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores .git and node_modules', () => {
  const dir = tmp();
  try {
    write(dir, '.git/config', 'acme');
    write(dir, 'node_modules/x/index.js', 'acme');
    write(dir, 'sub/node_modules/y.js', 'acme');
    assert.deepEqual(scanTree(dir, ['acme']), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 2 when patterns file is missing', () => {
  const dir = tmp();
  try {
    write(dir, 'a.txt', 'clean');
    const r = cli(dir, join(dir, 'nope'));
    assert.equal(r.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 2 when patterns file is empty (blank lines and comments only)', () => {
  const dir = tmp();
  try {
    write(dir, 'a.txt', 'clean');
    const p = write(dir, 'pats', '\n# a comment\n   \n');
    assert.equal(cli(dir, p).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 1 on a hit without echoing the pattern, 0 when clean', () => {
  const dir = tmp();
  try {
    const pats = write(dir, 'pats', '# comment\nzqxsecret\n');
    write(dir, 'a.txt', 'clean\n');
    assert.equal(cli(dir, pats).status, 0);
    write(dir, 'b.txt', 'x\nthe ZQXSECRET is here\n');
    const r = cli(dir, pats);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /b\.txt:2: matched a personal pattern/);
    assert.ok(!/zqxsecret/i.test(r.stdout + r.stderr), 'pattern text must not be printed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI never scans the patterns file itself', () => {
  const dir = tmp();
  try {
    const pats = write(dir, '.personal-patterns', 'zqxsecret\n');
    write(dir, 'a.txt', 'clean\n');
    assert.equal(cli(dir).status, 0);
    assert.ok(pats);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('in a git repo the CLI scans untracked files but skips gitignored ones', () => {
  const dir = tmp();
  try {
    const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(git('init', '-q').status, 0);
    const pats = write(dir, '.personal-patterns', 'zqxsecret\n');
    write(dir, '.gitignore', 'ignored.txt\n.personal-patterns\n');
    write(dir, 'ignored.txt', 'zqxsecret');
    assert.equal(cli(dir, pats).status, 0);
    write(dir, 'new.txt', 'zqxsecret');
    const r = cli(dir, pats);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /new\.txt:1:/);
    assert.ok(!/ignored\.txt/.test(r.stdout));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file and directory names are scanned too, without echoing the pattern', () => {
  const dir = tmp();
  try {
    const pats = write(dir, 'pats', 'zqxsecret\n');
    write(dir, 'clean.txt', 'clean\n');
    write(dir, 'zqxSecret-dir/inner.txt', 'clean\n');
    write(dir, 'notes-zqxsecret.txt', 'clean\n');
    const r = cli(dir, pats);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /zqx[^\n]*|notes-/); // paths are shown
    assert.match(r.stdout, /notes-zqxsecret\.txt: file name matched a personal pattern/);
    assert.match(r.stdout, /inner\.txt: file name matched a personal pattern/);
    assert.ok(!/matched a personal pattern[^\n]*zqxsecret/i.test(r.stdout));
    const hits = scanTree(dir, ['zqxsecret']);
    assert.ok(hits.some((h) => h.line === 0 && h.file === 'notes-zqxsecret.txt'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI still scans when invoked through a link (path differs from realpath)', (t) => {
  const dir = tmp();
  try {
    const link = join(dir, 'linked-tools');
    try {
      symlinkSync(dirname(CLI), link, 'junction');
    } catch {
      t.skip('OS refused to create a link');
      return;
    }
    const root = join(dir, 'repo');
    mkdirSync(root);
    const pats = write(root, 'pats', 'zqxsecret\n');
    write(root, 'a.txt', 'zqxsecret\n');
    const r = spawnSync(process.execPath, [join(link, 'check-personal.mjs'), '--root', root, '--patterns', pats], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /a\.txt:1:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an exact string in .personal-allow is allowed; the same pattern elsewhere still fails', () => {
  const dir = tmp();
  try {
    const pats = write(dir, 'pats', 'zqxsecret\n');
    write(dir, '.personal-allow', '# exact public strings\nzqxsecret-svg/tool\n');
    write(dir, 'readme.md', 'add ZQXSECRET-svg/tool here\n');
    assert.equal(cli(dir, pats).status, 0, 'the allowed string passes, any case');
    assert.deepEqual(scanTree(dir, ['zqxsecret'], ['zqxsecret-svg/tool']).filter((h) => h.file === 'readme.md'), []);
    write(dir, 'other.md', 'mail zqxsecret@example.com\n');
    const r = cli(dir, pats);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /other\.md:1:/);
    assert.ok(!/readme\.md/.test(r.stdout), 'the allowed line stays clean');
    write(dir, 'readme.md', 'add zqxsecret-svg/tool and zqxsecret again\n');
    assert.match(cli(dir, pats).stdout, /readme\.md:1:/, 'a second, unallowed use on the same line fails');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an allow entry never makes a file name pass', () => {
  const dir = tmp();
  try {
    const pats = write(dir, 'pats', 'zqxsecret\n');
    write(dir, '.personal-allow', 'zqxsecret\n');
    write(dir, 'zqxsecret.txt', 'clean\n');
    const r = cli(dir, pats);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /zqxsecret\.txt: file name matched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
