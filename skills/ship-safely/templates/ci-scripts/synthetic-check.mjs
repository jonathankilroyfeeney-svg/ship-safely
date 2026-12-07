#!/usr/bin/env node
// Written by ship-safely. Checks that a deployed site answers on its health path.
// Usage: node synthetic-check.mjs <baseUrl> <healthPath> [--attempts 3] [--delay-ms 5000] [--timeout-ms 10000]
//                                 [--expect-commit <sha>]
// With --expect-commit, a health answer whose body is JSON with a "commit" field must name that
// commit (a 7+ character prefix either way counts), so the check confirms which release answered.
// A body without that field passes on its status alone, with one notice saying so.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** True when two commit ids name the same commit: one is a prefix of the other, at least 7 characters. */
export function sameCommit(reported, expected) {
  if (typeof reported !== 'string' || typeof expected !== 'string') return false;
  const a = reported.trim().toLowerCase();
  const b = expected.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(a) || !/^[0-9a-f]{7,40}$/.test(b)) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/** The "commit" field of a JSON object body: { reported: false } when there is none. */
function commitOf(text) {
  let body;
  try { body = JSON.parse(text); } catch { return { reported: false }; }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'commit')) return { reported: false };
  return { reported: true, commit: body.commit };
}

/**
 * Request a URL once. ok is true only for the expected status and, with expectCommit, only when
 * a "commit" field in a JSON body (if there is one) names that commit. Never throws.
 */
export async function checkUrl(url, { timeoutMs = 10000, expectStatus = 200, expectCommit = null } = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'ship-safely-synthetic-check' },
    });
    const text = await res.text().catch(() => '');
    const ms = elapsed();
    if (res.status !== expectStatus) return { ok: false, status: res.status, ms, error: `expected HTTP ${expectStatus}, got HTTP ${res.status}` };
    if (!expectCommit) return { ok: true, status: res.status, ms };
    const found = commitOf(text);
    if (!found.reported) return { ok: true, status: res.status, ms, commitReported: false };
    if (sameCommit(found.commit, expectCommit)) return { ok: true, status: res.status, ms, commitReported: true, commit: found.commit };
    return {
      ok: false, status: res.status, ms, commitReported: true, commit: found.commit,
      error: `the health endpoint reports commit ${JSON.stringify(found.commit)}, but the release that should be live is ${expectCommit}`,
    };
  } catch (e) {
    const ms = elapsed();
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    const error = timedOut ? `timed out after ${timeoutMs} ms` : `${e?.message ?? e}${e?.cause?.code ? ` (${e.cause.code})` : ''}`;
    return { ok: false, status: null, ms, error };
  }
}

export function joinUrl(baseUrl, healthPath) {
  return `${baseUrl.replace(/\/+$/, '')}/${String(healthPath ?? '').replace(/^\/+/, '')}`;
}

const USAGE = 'usage: synthetic-check.mjs <baseUrl> <healthPath> [--attempts 3] [--delay-ms 5000] [--timeout-ms 10000] [--expect-commit <sha>]';

function parseArgs(argv) {
  const opts = { positional: [], attempts: 3, delayMs: 5000, timeoutMs: 10000, expectCommit: null };
  const flags = { '--attempts': 'attempts', '--delay-ms': 'delayMs', '--timeout-ms': 'timeoutMs' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--expect-commit') {
      const v = argv[++i];
      if (v === undefined || !/^[0-9a-f]{7,40}$/i.test(v)) throw new Error(`--expect-commit needs a commit hash (7 to 40 hex characters), got ${JSON.stringify(v ?? '')}`);
      opts.expectCommit = v.toLowerCase();
    } else if (Object.hasOwn(flags, a)) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error(`${a} needs a whole number`);
      opts[flags[a]] = n;
    } else if (a.startsWith('--')) {
      throw new Error(`unknown option ${a}`);
    } else {
      opts.positional.push(a);
    }
  }
  if (opts.positional.length !== 2) throw new Error('expected <baseUrl> <healthPath>');
  opts.attempts = Math.max(1, opts.attempts);
  return opts;
}

export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`synthetic-check: ${e.message}\n${USAGE}`);
    return 2;
  }
  const [baseUrl, healthPath] = opts.positional;
  if (baseUrl.includes('__FILL_ME__')) {
    console.error(`::error::ship-safely is not fully set up: the URL to check is ${baseUrl}`);
    return 2;
  }
  if (!/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
    console.error(`::error::the base URL must start with http:// or https:// (got ${JSON.stringify(baseUrl)})`);
    return 2;
  }
  const url = joinUrl(baseUrl, healthPath);
  let last = null;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    // A wrong commit is retried too: a host or CDN can take a moment to serve the new release.
    const r = await checkUrl(url, { timeoutMs: opts.timeoutMs, expectCommit: opts.expectCommit });
    last = r;
    const status = r.status === null ? 'no answer' : `HTTP ${r.status}`;
    console.log(`attempt ${attempt}/${opts.attempts}: ${url} -> ${status} in ${r.ms} ms${r.error ? ` (${r.error})` : ''}`);
    if (r.ok) {
      if (opts.expectCommit && r.commitReported) {
        console.log(`OK: ${url} is healthy and reports commit ${r.commit}, the expected release (${opts.expectCommit}).`);
      } else {
        if (opts.expectCommit) {
          console.log(`::notice::${url} does not report its commit (no "commit" field in a JSON body), so this check cannot confirm which release answered (expected ${opts.expectCommit}). A health endpoint that returns {"commit": "<sha>"} lets it; see RELEASING.md.`);
        }
        console.log(`OK: ${url} is healthy.`);
      }
      return 0;
    }
    if (attempt < opts.attempts && opts.delayMs > 0) await new Promise((res) => setTimeout(res, opts.delayMs));
  }
  const why = last?.commitReported ? `: ${last.error}` : '';
  console.error(`::error::synthetic check failed: ${url} was not healthy after ${opts.attempts} attempt(s)${why}.`);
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
