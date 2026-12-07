import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const RECIPES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'recipes');
// Pull request checks never deploy (they test the app started on the runner), so a recipe has
// no preview command; an unknown command key is rejected rather than silently ignored.
const COMMAND_KEYS = ['deployStaging', 'deployProduction', 'rollback', 'canary', 'setEnv'];
const METHODS = ['native', 'flag', 'ota', 'none'];

export function listRecipes() {
  return readdirSync(RECIPES_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

export function validateRecipe(id, r) {
  const bad = [];
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const strOrNull = (v) => v === null || typeof v === 'string';
  if (!isObj(r)) throw new Error(`Recipe "${id}" is not a JSON object.`);
  if (r.id !== id) bad.push(`id must equal "${id}"`);
  if (typeof r.displayName !== 'string') bad.push('displayName must be a string');
  if (!Array.isArray(r.detectFiles)) bad.push('detectFiles must be an array');
  if (!strOrNull(r.cliInstall) || r.cliInstall === undefined) bad.push('cliInstall must be a string or null');
  // true only when the host's deploy command must build the project itself with the token present
  // (it then builds in the deploy job); every other host gets a separate build job with no secrets.
  if (typeof r.buildsInDeploy !== 'boolean') bad.push('buildsInDeploy must be a boolean');
  // true when the host builds each deploy from the git commit itself (a deploy hook with a ref):
  // the automatic rollback then needs no GitHub build of the release it puts back.
  if (typeof r.deploysFromGit !== 'boolean') bad.push('deploysFromGit must be a boolean');
  if (!isObj(r.commands)) bad.push('commands must be an object');
  else {
    for (const k of COMMAND_KEYS) if (!strOrNull(r.commands[k]) || r.commands[k] === undefined) bad.push(`commands.${k} must be a string or null`);
    for (const k of Object.keys(r.commands)) if (!COMMAND_KEYS.includes(k)) bad.push(`commands.${k} is not a recipe command (known: ${COMMAND_KEYS.join(', ')})`);
  }
  if (!Array.isArray(r.secrets)) bad.push('secrets must be an array');
  if (!isObj(r.canary) || !METHODS.includes(r.canary.method) || !strOrNull(r.canary.planRequired) || r.canary.planRequired === undefined || typeof r.canary.howTo !== 'string') {
    bad.push('canary must be { method: native|flag|ota|none, planRequired: string|null, howTo: string }');
  }
  if (!isObj(r.autoDeploy) || typeof r.autoDeploy.howToDisable !== 'string') bad.push('autoDeploy.howToDisable must be a string');
  if (!Array.isArray(r.appKinds)) bad.push('appKinds must be an array');
  if (typeof r.testedLive !== 'boolean') bad.push('testedLive must be a boolean');
  if (typeof r.docsCheckedOn !== 'string') bad.push('docsCheckedOn must be a date string');
  if (!Array.isArray(r.sources)) bad.push('sources must be an array');
  if (bad.length) throw new Error(`Recipe "${id}" is invalid:\n- ${bad.join('\n- ')}`);
}

export function loadRecipe(id) {
  const valid = listRecipes();
  if (typeof id !== 'string' || !valid.includes(id)) {
    throw new Error(`Unknown recipe "${id}". Valid ids: ${valid.join(', ')}`);
  }
  const recipe = JSON.parse(readFileSync(path.join(RECIPES_DIR, `${id}.json`), 'utf8'));
  validateRecipe(id, recipe);
  return recipe;
}
