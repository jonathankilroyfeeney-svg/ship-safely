import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { deploy, deployIdFrom } from '../skills/ship-safely/templates/ci-scripts/render-deploy.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'ship-safely', 'templates', 'ci-scripts', 'render-deploy.mjs');
const SHA = 'a'.repeat(40);
const HOOK = 'https://api.render.com/deploy/srv-abc?key=SECRETKEY';
const KEY = 'rnd_SECRETAPIKEY';

/**
 * A fake Render: the hook answers `hook` (a body string, or a status number), and each read of the
 * deploy answers the next of `statuses`. Records every request and log line.
 */
function fakeRender({ hook = '{"deploy":{"id":"dep-1"}}', statuses = ['build_in_progress', 'live'], list = null } = {}) {
  const calls = [];
  const logs = [];
  let clock = 1_000_000;
  let i = 0;
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => body, json: async () => JSON.parse(body) });
  const fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? 'GET', auth: init.headers?.authorization ?? null });
    if (u.startsWith('https://api.render.com/deploy/')) return typeof hook === 'number' ? reply(hook, 'no') : reply(200, hook);
    if (u.endsWith('/deploys?limit=20')) return reply(200, JSON.stringify(list ?? []));
    const s = statuses[Math.min(i++, statuses.length - 1)];
    return typeof s === 'number' ? reply(s, '{}') : reply(200, JSON.stringify({ id: 'dep-1', status: s }));
  };
  const opts = {
    hookUrl: HOOK, ref: SHA, wait: true, serviceId: 'srv-abc', apiKey: KEY, fetch,
    sleep: async (ms) => { clock += ms; }, now: () => clock, log: (l) => logs.push(l),
  };
  return { calls, logs, opts, at: () => clock };
}

test('the deploy hook gets the exact commit, and the wait ends when Render says live', async () => {
  const f = fakeRender();
  const r = await deploy(f.opts);
  assert.equal(r.ok, true, r.message);
  assert.equal(f.calls[0].url, `${HOOK}&ref=${SHA}`);
  const reads = f.calls.slice(1);
  assert.equal(reads.length, 2, 'polled until live, then stopped');
  for (const c of reads) {
    assert.equal(c.url, 'https://api.render.com/v1/services/srv-abc/deploys/dep-1');
    assert.equal(c.auth, `Bearer ${KEY}`);
  }
  assert.ok(f.logs.some((l) => /build_in_progress/.test(l)) && f.logs.some((l) => /live/.test(l)));
  assert.doesNotMatch(f.logs.join('\n') + r.message, /SECRET/, 'never prints the hook key or the API key');
});

test('a failed, cancelled or replaced deploy fails the step at once', async () => {
  for (const end of ['build_failed', 'update_failed', 'pre_deploy_failed', 'canceled', 'deactivated']) {
    const f = fakeRender({ statuses: ['build_in_progress', end, 'live'] });
    const r = await deploy(f.opts);
    assert.equal(r.ok, false, end);
    assert.match(r.message, new RegExp(`ended as ${end}`), end);
    assert.equal(f.calls.length, 3, `${end}: no more polling after it`);
  }
});

test('a deploy that is never live fails within the time allowed', async () => {
  const f = fakeRender({ statuses: ['build_in_progress'] });
  const r = await deploy({ ...f.opts, timeoutMs: 5 * 60_000, pollMs: 10_000 });
  assert.equal(r.ok, false);
  assert.match(r.message, /not live after 5 minutes \(last status: build_in_progress\)/);
  assert.ok(f.at() - 1_000_000 <= 5 * 60_000 + 10_000, 'stops at the limit');
  assert.ok(f.calls.length > 20, 'kept polling until then');
});

test('without --wait the hook is called once and nothing else', async () => {
  const f = fakeRender();
  const r = await deploy({ ...f.opts, wait: false, serviceId: undefined, apiKey: undefined });
  assert.equal(r.ok, true);
  assert.equal(f.calls.length, 1);
});

test('the hook refusing, a bad ref or missing wait settings fail before any wait', async () => {
  let f = fakeRender({ hook: 404 });
  let r = await deploy(f.opts);
  assert.equal(r.ok, false);
  assert.match(r.message, /deploy hook answered HTTP 404/);
  assert.equal(f.calls.length, 1);
  for (const ref of ['main', 'a'.repeat(39), `${SHA}&ref=main`, undefined]) {
    f = fakeRender();
    r = await deploy({ ...f.opts, ref });
    assert.equal(r.ok, false, String(ref));
    assert.equal(f.calls.length, 0, `${ref}: nothing deployed`);
  }
  f = fakeRender();
  r = await deploy({ ...f.opts, apiKey: '' });
  assert.equal(r.ok, false);
  assert.match(r.message, /RENDER_API_KEY_PRODUCTION/);
});

test('with no deploy id in the hook answer, the deploy of this commit is found in the list', async () => {
  const f = fakeRender({
    hook: '',
    list: [
      { deploy: { id: 'dep-old', commit: { id: SHA }, createdAt: new Date(1_000_000 - 3_600_000).toISOString() } },
      { deploy: { id: 'dep-other', commit: { id: 'b'.repeat(40) }, createdAt: new Date(1_000_000).toISOString() } },
      { deploy: { id: 'dep-1', commit: { id: SHA }, createdAt: new Date(1_000_000 + 1000).toISOString() } },
    ],
    statuses: ['live'],
  });
  const r = await deploy(f.opts);
  assert.equal(r.ok, true, r.message);
  assert.equal(f.calls[1].url, 'https://api.render.com/v1/services/srv-abc/deploys?limit=20');
  assert.equal(f.calls[2].url, 'https://api.render.com/v1/services/srv-abc/deploys/dep-1', 'not an older deploy of the same commit');
});

test('an API error while polling is retried, not fatal', async () => {
  const f = fakeRender({ statuses: [503, 'live'] });
  const r = await deploy(f.opts);
  assert.equal(r.ok, true, r.message);
  assert.ok(f.logs.some((l) => /HTTP 503/.test(l)));
});

test('deployIdFrom reads only a Render deploy id', () => {
  assert.equal(deployIdFrom('{"deploy":{"id":"dep-abc123"}}'), 'dep-abc123');
  assert.equal(deployIdFrom('{"id":"dep-x"}'), 'dep-x');
  for (const t of ['', 'ok', '{"deploy":{"id":"../../x"}}', '{"deploy":{}}', '{"id":3}']) assert.equal(deployIdFrom(t), null, t);
});

test('the command line reads the hook from the named variable and fails with exit 1', () => {
  const run = (args, env) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } });
  let r = run(['--ref', SHA]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--hook-env/);
  r = run(['--hook-env', 'RENDER_DEPLOY_HOOK_PRODUCTION', '--ref', SHA, '--wait'], { RENDER_DEPLOY_HOOK_PRODUCTION: '' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::render-deploy: the deploy hook URL is missing/);
  r = run(['--hook-env', 'X', '--ref', SHA, '--timeout-minutes', '0']);
  assert.equal(r.status, 2);
});

test('the command line calls the hook URL held in the named variable', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); res.statusCode = 500; res.end('no'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const hook = `http://127.0.0.1:${server.address().port}/deploy/srv-abc?key=SECRETKEY`;
  const { status, out } = await new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, '--hook-env', 'RENDER_DEPLOY_HOOK_PRODUCTION', '--ref', SHA], { env: { ...process.env, RENDER_DEPLOY_HOOK_PRODUCTION: hook } });
    let o = '';
    child.stdout.on('data', (d) => { o += d; });
    child.stderr.on('data', (d) => { o += d; });
    child.on('close', (code) => resolve({ status: code, out: o }));
  });
  assert.equal(status, 1, out);
  assert.match(out, /deploy hook answered HTTP 500/);
  assert.deepEqual(seen, [`/deploy/srv-abc?key=SECRETKEY&ref=${SHA}`]);
  assert.doesNotMatch(out, /SECRET/);
});
