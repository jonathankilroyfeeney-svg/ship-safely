import { readFileSync } from 'node:fs';

export const DEFAULTS = Object.freeze({
  version: 1,
  app: { name: null, kind: null },
  host: null,
  packageManager: null,
  commands: {
    install: null,
    lint: null,
    typecheck: null,
    test: null,
    build: null,
    start: null,
    deployStaging: null,
    deployProduction: null,
    rollback: null,
  },
  urls: { staging: null, production: null, healthPath: '/' },
  canary: { method: null, steps: [5, 25, 100], timed: false },
  risk: {
    highPaths: ['**/migrations/**', '**/auth/**', '**/payments/**', '**/*.env*', '.github/**', '**/supabase/**'],
    mediumPaths: ['**/api/**', '**/routes/**'],
  },
  stress: { enabled: true, vus: 10, duration: '1m', p95Ms: 800, maxErrorRate: 0.01 },
  verification: 'ask',
  release: { batching: false, tagStyle: 'semver' },
  github: { visibility: null, plan: null, enforcement: null },
  secrets: [],
  gaps: [],
});

export class ConfigError extends Error {
  constructor(problems) {
    super('Invalid ship-safely config:\n- ' + problems.join('\n- '));
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const describe = (v) => (typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? String(v));
const clone = (v) => JSON.parse(JSON.stringify(v));

const string = (path, v) => (typeof v === 'string' ? null : `${path}: must be a string or null (got ${describe(v)})`);
const boolean = (path, v) => (typeof v === 'boolean' ? null : `${path}: must be true or false or null (got ${describe(v)})`);
const positive = (path, v) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? null : `${path}: must be a positive number or null (got ${describe(v)})`;
const oneOf = (...allowed) => (path, v) =>
  allowed.includes(v) ? null : `${path}: must be one of ${allowed.join('|')} (got ${describe(v)})`;
const stringArray = (path, v) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? null : `${path}: must be an array of strings (got ${describe(v)})`;

// app.name becomes part of folder names and the Compose project name on docker-vps, unquoted.
const appName = (path, v) =>
  typeof v === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(v)
    ? null
    : `${path}: must be a plain name of lowercase letters, digits, - and _, starting with a letter or digit, like my-app (got ${describe(v)})`;
// A leaf that is wrapped in notNull may not be null: null there would not mean "to fill".
const notNull = (validate, why) => Object.assign((path, v) => validate(path, v), { notNull: why });

const duration = (path, v) =>
  typeof v === 'string' && /^(\d+h)?(\d+m)?(\d+s)?$/.test(v) && v !== ''
    ? null
    : `${path}: must be a duration like 30s, 1m or 2m30s (got ${describe(v)})`;

const rate = (path, v) =>
  typeof v === 'number' && v >= 0 && v <= 1 ? null : `${path}: must be a number from 0 to 1 or null (got ${describe(v)})`;

function steps(path, v) {
  if (!Array.isArray(v) || v.length === 0 || !v.every((n) => Number.isInteger(n) && n >= 1 && n <= 100)) {
    return `${path}: must be a non-empty array of whole numbers from 1 to 100 (got ${describe(v)})`;
  }
  for (let i = 1; i < v.length; i++) {
    if (v[i] <= v[i - 1]) return `${path}: must be strictly increasing (got ${describe(v)})`;
  }
  if (v[v.length - 1] !== 100) return `${path}: must end at 100 (got ${describe(v)})`;
  return null;
}

// A schema node is either a validator function (leaf) or an object of nested nodes.
const SCHEMA = {
  version: (path, v) => (v === 1 ? null : `${path}: must be 1 (got ${describe(v)})`),
  app: { name: appName, kind: oneOf('web', 'server', 'mobile-ota', 'mobile-store') },
  host: string,
  packageManager: string,
  commands: {
    install: string, lint: string, typecheck: string, test: string,
    build: string, start: string, deployStaging: string, deployProduction: string, rollback: string,
  },
  urls: { staging: string, production: string, healthPath: string },
  canary: { method: oneOf('native', 'flag', 'ota', 'none'), steps, timed: boolean },
  risk: { highPaths: stringArray, mediumPaths: stringArray },
  // null would turn the stress workflow off while the release gate and the branch rules still
  // require the stress check, so no pull request could merge.
  stress: { enabled: notNull(boolean, 'true or false'), vus: positive, duration, p95Ms: positive, maxErrorRate: rate },
  verification: oneOf('ask', 'claude', 'developer'),
  release: { batching: boolean, tagStyle: oneOf('semver', 'date') },
  github: { visibility: string, plan: oneOf('free', 'pro', 'team', 'enterprise'), enforcement: oneOf('protection', 'gate') },
  secrets: stringArray,
  gaps: stringArray,
};

function check(schema, value, prefix, problems) {
  for (const key of Object.keys(value)) {
    if (key === '_comments') continue;
    const path = prefix + key;
    if (!Object.hasOwn(schema, key)) {
      problems.push(`${path}: unknown key (check the spelling)`);
      continue;
    }
    const node = schema[key];
    const v = value[key];
    if (typeof node === 'function') {
      if (v === null) {
        // null means "to fill", except where a value is required.
        if (node.notNull) problems.push(`${path}: must be ${node.notNull}; null is not allowed here`);
        continue;
      }
      const problem = node(path, v);
      if (problem) problems.push(problem);
    } else if (!isPlainObject(v)) {
      problems.push(`${path}: must be an object (got ${describe(v)})`);
    } else {
      check(node, v, path + '.', problems);
    }
  }
}

/** Pure check of an in-memory config. Returns a list of problems (empty when valid). */
export function validateConfig(obj) {
  if (!isPlainObject(obj)) return [`config: must be a JSON object (got ${describe(obj)})`];
  const problems = [];
  check(SCHEMA, obj, '', problems);
  return problems;
}

function merge(base, over) {
  const out = clone(base);
  for (const key of Object.keys(over)) {
    if (key === '_comments') continue;
    const o = over[key];
    if (isPlainObject(o) && isPlainObject(out[key])) out[key] = merge(out[key], o);
    else out[key] = clone(o);
  }
  return out;
}

export function loadConfig(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (e) {
    throw new ConfigError([`${filePath}: cannot read file (${e.code ?? e.message})`]);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ConfigError([`${filePath}: invalid JSON (${e.message})`]);
  }
  const problems = validateConfig(parsed);
  if (problems.length) throw new ConfigError(problems);
  return merge(DEFAULTS, parsed);
}
