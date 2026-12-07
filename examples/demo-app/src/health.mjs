// The answer /api/health gives. Kept free of Netlify code so it can be unit tested
// and served the same way by the local server (scripts/serve.mjs).
// "commit" is included only when the app knows it: ship-safely's health check fails a placeholder
// such as "local", and without the field it checks the status only.
// A prebuilt deploy (netlify deploy --no-build) has no COMMIT_REF or DEPLOY_SHA when the function
// runs, so the commit the build wrote into build-info.mjs comes first; the variables are a fallback
// for a deploy that Netlify built itself.
import { commit as builtCommit } from './build-info.mjs';

const FULL_SHA = /^[0-9a-f]{40}$/;

export function health(env = process.env, built = builtCommit) {
  const commit = (FULL_SHA.test(built) ? built : '') || env.COMMIT_REF || env.DEPLOY_SHA;
  return commit ? { ok: true, commit } : { ok: true };
}
