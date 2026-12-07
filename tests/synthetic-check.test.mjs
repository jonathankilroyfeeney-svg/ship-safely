import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { checkUrl } from '../skills/ship-safely/templates/ci-scripts/synthetic-check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'skills', 'ship-safely', 'templates', 'ci-scripts', 'synthetic-check.mjs');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args]);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out }));
  });
}

test('200 is ok', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(req.url === '/health' ? 200 : 404);
    res.end('ok');
  });
  const r = await checkUrl(`${base}/health`);
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(typeof r.ms, 'number');
  assert.equal(r.error, undefined);
});

test('500 is not ok', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(500);
    res.end('broken');
  });
  const r = await checkUrl(`${base}/health`);
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.match(r.error, /500/);
});

test('timeout is not ok and reports the error', async (t) => {
  const base = await serve(t, () => { /* never answers */ });
  const r = await checkUrl(`${base}/slow`, { timeoutMs: 150 });
  assert.equal(r.ok, false);
  assert.equal(r.status, null);
  assert.match(r.error, /timed out after 150 ms/);
  assert.ok(r.ms >= 100, `ms was ${r.ms}`);
});

test('expectStatus changes what counts as ok', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(204);
    res.end();
  });
  assert.equal((await checkUrl(base)).ok, false);
  assert.equal((await checkUrl(base, { expectStatus: 204 })).ok, true);
});

test('CLI joins base URL and health path, exits 0 on a healthy answer', async (t) => {
  const base = await serve(t, (req, res) => {
    res.writeHead(req.url === '/health' ? 200 : 404);
    res.end();
  });
  const r = await runCli([`${base}/`, '/health', '--attempts', '1']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /\/health/);
});

test('CLI exits 1 after every attempt fails', async (t) => {
  let hits = 0;
  const base = await serve(t, (req, res) => {
    hits++;
    res.writeHead(503);
    res.end();
  });
  const r = await runCli([base, 'health', '--attempts', '3', '--delay-ms', '0']);
  assert.equal(r.status, 1, r.out);
  assert.equal(hits, 3);
  assert.match(r.out, /503/);
});

test('CLI refuses an unfilled or non-http base URL', async () => {
  const r = await runCli(['__FILL_ME__urls.production__', '/']);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /not fully set up|http/);
  const r2 = await runCli(['ftp://example.com', '/']);
  assert.notEqual(r2.status, 0);
});

const FULL = '0123456789abcdef0123456789abcdef01234567';
const json = (body) => (req, res) => {
  res.writeHead(req.url === '/health' ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('--expect-commit passes when the health body reports that commit (full, or a 7+ character prefix either way)', async (t) => {
  for (const [reported, expected] of [[FULL, FULL], [FULL, FULL.slice(0, 7)], [FULL.slice(0, 7), FULL], [FULL.slice(0, 12), FULL.slice(0, 9)], [FULL.toUpperCase(), FULL]]) {
    const base = await serve(t, json({ status: 'ok', commit: reported }));
    const r = await runCli([base, '/health', '--attempts', '1', '--expect-commit', expected]);
    assert.equal(r.status, 0, `${reported} vs ${expected}: ${r.out}`);
    assert.match(r.out, /reports commit/, r.out);
    assert.doesNotMatch(r.out, /does not report its commit/, r.out);
  }
});

test('--expect-commit fails on another commit, a too-short prefix or a placeholder, naming both', async (t) => {
  const other = 'f'.repeat(40);
  for (const reported of [other, FULL.slice(0, 6), 'local', '', 'unknown', 12345, null]) {
    const base = await serve(t, json({ commit: reported }));
    const r = await runCli([base, '/health', '--attempts', '2', '--delay-ms', '0', '--expect-commit', FULL]);
    assert.equal(r.status, 1, `${JSON.stringify(reported)}: ${r.out}`);
    const error = r.out.split(/\r?\n/).find((l) => l.startsWith('::error::')) ?? '';
    assert.ok(error.includes(FULL), `the error names the expected commit: ${r.out}`);
    assert.ok(error.includes(`reports commit ${JSON.stringify(reported)}`), `the error names what it reported: ${r.out}`);
  }
});

test('--expect-commit with no commit field passes on status, with one notice that it cannot confirm the release', async (t) => {
  let hits = 0;
  const base = await serve(t, (req, res) => {
    hits += 1;
    // First answer fails, then healthy without any commit: the notice is printed once.
    if (hits === 1) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });
  const r = await runCli([base, '/health', '--attempts', '3', '--delay-ms', '0', '--expect-commit', FULL]);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out.match(/does not report its commit/g)?.length, 1, r.out);
  assert.match(r.out, /::notice::.*cannot confirm which release answered/, r.out);
  for (const body of ['ok', '<html>fine</html>', '["a"]', '{not json']) {
    const plain = await serve(t, (req, res) => { res.writeHead(200); res.end(body); });
    const p = await runCli([plain, '/health', '--attempts', '1', '--expect-commit', FULL]);
    assert.equal(p.status, 0, `${body}: ${p.out}`);
    assert.equal(p.out.match(/does not report its commit/g)?.length, 1, `${body}: ${p.out}`);
  }
});

test('without --expect-commit the body is not read for a commit, and no notice is printed', async (t) => {
  const base = await serve(t, json({ commit: 'local' }));
  const r = await runCli([base, '/health', '--attempts', '1']);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /commit/, r.out);
});

test('--expect-commit must be a commit hash', async () => {
  for (const bad of [['--expect-commit'], ['--expect-commit', 'abc123'], ['--expect-commit', 'local'], ['--expect-commit', ''], ['--expect-commit', 'g'.repeat(40)], ['--expect-commit', '--attempts']]) {
    const r = await runCli(['http://127.0.0.1:9', '/health', ...bad]);
    assert.equal(r.status, 2, `${bad.join(' ')}: ${r.out}`);
    assert.match(r.out, /expect-commit/, r.out);
  }
});

test('checkUrl reports the commit the body names', async (t) => {
  const base = await serve(t, json({ commit: FULL }));
  const ok = await checkUrl(`${base}/health`, { expectCommit: FULL.slice(0, 8) });
  assert.equal(ok.ok, true);
  assert.equal(ok.commit, FULL);
  const off = await checkUrl(`${base}/health`, { expectCommit: 'f'.repeat(40) });
  assert.equal(off.ok, false);
  assert.equal(off.status, 200);
  assert.match(off.error, /reports commit/);
  const plain = await serve(t, (req, res) => { res.writeHead(200); res.end('ok'); });
  const none = await checkUrl(plain, { expectCommit: FULL });
  assert.equal(none.ok, true);
  assert.equal(none.commitReported, false);
});
