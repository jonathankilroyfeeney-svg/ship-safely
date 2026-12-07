#!/usr/bin/env node
// Written by ship-safely. Starts a Render deploy of one commit through the service's deploy hook
// and, with --wait, waits until Render reports the deploy live. Render's deploy hook returns as
// soon as the deploy is queued, so without the wait the health check could reach the old version.
// Usage: node render-deploy.mjs --hook-env <NAME> --ref <commit sha> [--wait] [--timeout-minutes 13]
//   --hook-env names the environment variable that holds the deploy hook URL (a secret: it is
//   never passed on the command line or printed).
//   --wait reads the service id from RENDER_SERVICE_ID_PRODUCTION and an API key from
//   RENDER_API_KEY_PRODUCTION, and polls the deploy's status.
// Not yet tested against Render itself: the deploy hook's answer (the id of the deploy it started)
// and the deploy status values follow Render's API reference.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const API = 'https://api.render.com/v1';
const DONE = 'live';
const FAILED = new Set(['build_failed', 'update_failed', 'pre_deploy_failed', 'canceled', 'deactivated']);

/** The deploy id in the deploy hook's answer, or null when it has none. */
export function deployIdFrom(text) {
  try {
    const body = JSON.parse(text);
    const id = body?.deploy?.id ?? body?.id;
    return typeof id === 'string' && /^dep-[\w-]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Trigger the deploy hook for `ref`; with `wait`, poll until the deploy is live. Never prints a
 * secret. Returns { ok, message }.
 */
export async function deploy({ hookUrl, ref, wait = false, serviceId, apiKey, timeoutMs = 13 * 60_000, pollMs = 10_000, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), log = console.log }) {
  if (!/^[0-9a-f]{40}$/.test(ref ?? '')) return { ok: false, message: `--ref must be a full 40-character commit sha (got "${ref ?? ''}")` };
  let url;
  try {
    url = new URL(hookUrl);
  } catch {
    return { ok: false, message: 'the deploy hook URL is missing or not a URL' };
  }
  url.searchParams.set('ref', ref);
  const started = now();
  let res;
  try {
    res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    return { ok: false, message: `the deploy hook could not be reached (${e?.cause?.code ?? e?.name ?? 'error'})` };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) return { ok: false, message: `the deploy hook answered HTTP ${res.status}` };
  log(`Render accepted the deploy of ${ref.slice(0, 7)}.`);
  if (!wait) return { ok: true, message: 'deploy started (not waiting for it)' };

  if (!serviceId || !apiKey) return { ok: false, message: 'waiting needs RENDER_SERVICE_ID_PRODUCTION and RENDER_API_KEY_PRODUCTION' };
  const api = async (path) => {
    const r = await fetch(`${API}/services/${encodeURIComponent(serviceId)}${path}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`Render's API answered HTTP ${r.status}`);
    return r.json();
  };
  let id = deployIdFrom(text);
  let last = null;
  while (now() - started < timeoutMs) {
    try {
      if (!id) {
        // An answer with no deploy id: find the deploy of this commit that started after the hook call.
        const list = await api('/deploys?limit=20');
        const found = (Array.isArray(list) ? list : [])
          .map((e) => e?.deploy ?? e)
          .find((d) => d?.commit?.id === ref && Date.parse(d?.createdAt ?? '') >= started - 60_000);
        id = typeof found?.id === 'string' ? found.id : null;
      }
      if (id) {
        const d = await api(`/deploys/${encodeURIComponent(id)}`);
        const status = d?.status ?? d?.deploy?.status ?? null;
        if (status !== last) log(`Render deploy ${id}: ${status}`);
        last = status;
        if (status === DONE) return { ok: true, message: `deploy ${id} is live` };
        if (FAILED.has(status)) return { ok: false, message: `Render deploy ${id} ended as ${status}; see the Deploys page of the service` };
      }
    } catch (e) {
      log(`Could not read the deploy status yet: ${e.message}`);
    }
    await sleep(pollMs);
  }
  const minutes = Math.round(timeoutMs / 60_000);
  return { ok: false, message: `the deploy was not live after ${minutes} minutes (last status: ${last ?? (id ? 'unknown' : 'deploy not found')}); it may still finish on Render, so check its Deploys page` };
}

function parseArgs(argv) {
  const opts = { wait: false, timeoutMinutes: 13 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wait') opts.wait = true;
    else if (a === '--hook-env') opts.hookEnv = argv[++i];
    else if (a === '--ref') opts.ref = argv[++i];
    else if (a === '--timeout-minutes') {
      opts.timeoutMinutes = Number(argv[++i]);
      if (!Number.isInteger(opts.timeoutMinutes) || opts.timeoutMinutes < 1) throw new Error('--timeout-minutes needs a whole number of minutes');
    } else throw new Error(`unknown option ${a}`);
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(opts.hookEnv ?? '')) throw new Error('--hook-env needs the name of the variable that holds the deploy hook');
  return opts;
}

export async function main(argv, env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`render-deploy: ${e.message}\nusage: render-deploy.mjs --hook-env <NAME> --ref <commit sha> [--wait] [--timeout-minutes 13]`);
    return 2;
  }
  const r = await deploy({
    hookUrl: env[opts.hookEnv], ref: opts.ref, wait: opts.wait, timeoutMs: opts.timeoutMinutes * 60_000,
    serviceId: env.RENDER_SERVICE_ID_PRODUCTION, apiKey: env.RENDER_API_KEY_PRODUCTION,
  });
  if (r.ok) {
    console.log(`render-deploy: ${r.message}`);
    return 0;
  }
  console.log(`::error::render-deploy: ${r.message}`);
  return 1;
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    let a = realpathSync(process.argv[1]);
    let b = realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') { a = a.toLowerCase(); b = b.toLowerCase(); }
    return a === b;
  } catch { return false; }
}

if (isMain()) process.exitCode = await main(process.argv.slice(2));
