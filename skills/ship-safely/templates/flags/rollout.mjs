// Feature-flag canary helper. Copy this file into your app and import it.
// Plain ESM with no imports, so it runs unchanged in browsers and Node.
//
//   import { inRollout, percentFromEnv } from './rollout.mjs';
//   if (inRollout('newCheckout', user.id, percentFromEnv('newCheckout'))) { ... }
//
// The deploy workflow sets ROLLOUT_<FLAG> (for example newCheckout becomes
// ROLLOUT_NEW_CHECKOUT) to the percent of users who should see the feature.

// The same naming rule the deploy-production and rollback workflows use.
export function flagEnvName(flag) {
  return (
    'ROLLOUT_' +
    String(flag)
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .toUpperCase()
  );
}

// FNV-1a, 32-bit, over the UTF-8 bytes of the text.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

// True when this id falls in the first `percent` buckets (of 100) for this flag.
// The flag name is part of the hashed text, so two flags pick different users.
// Anyone with no id is only included once the rollout is complete (100).
export function inRollout(flag, id, percent) {
  const p = Number(percent);
  if (!(p > 0)) return false;
  if (p >= 100) return true;
  if (id === undefined || id === null || id === '') return false;
  return fnv1a(`${flag}:${id}`) % 100 < p;
}

// Reads ROLLOUT_<FLAG> from env. Missing, empty or non-numeric gives 0;
// below 0 gives 0 and above 100 gives 100. Fractions are kept (12.5 stays 12.5),
// though users land in whole buckets, so 12.5 behaves like 13 percent.
export function percentFromEnv(flag, env = typeof process !== 'undefined' ? process.env : undefined) {
  const raw = env ? env[flagEnvName(flag)] : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}
