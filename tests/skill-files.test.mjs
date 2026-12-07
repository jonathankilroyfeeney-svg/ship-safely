import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = path.join(root, 'skills', 'ship-safely');
const skillMd = path.join(skillDir, 'SKILL.md');
const referencesDir = path.join(skillDir, 'references');
const releasingMd = path.join(skillDir, 'templates', 'RELEASING.md');

const REQUIRED_REFERENCES = [
  'setup.md', 'ship.md', 'rollback-hotfix.md', 'risk-check.md', 'staging-data.md', 'github-plan-limits.md', 'plain-english.md',
];
const SCRIPTS = ['detect-stack.mjs', 'render.mjs', 'risk-check.mjs', 'apply-protection.mjs'];
// Files that a host's own tools create in the user's repo, so they are not ship-safely templates.
const FOREIGN_REPO_FILES = new Set(['.github/workflows/fly-deploy.yml']);

const read = (p) => readFileSync(p, 'utf8');

function markdownUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...markdownUnder(full));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

/** Every file Claude reads when the skill runs, plus the RELEASING.md it writes into the user's repo. */
function skillFiles() {
  return [skillMd, ...markdownUnder(referencesDir), releasingMd];
}

function frontmatter(text) {
  const m = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) fields[kv[1]] = kv[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return fields;
}

/**
 * Paths to files that ship with the skill, as the skill text names them. Returns
 * { mention, file } pairs; `file` is where that file must exist inside this repo.
 *   ${CLAUDE_SKILL_DIR}/x       -> skills/ship-safely/x
 *   scripts/..., templates/..., recipes/... (bare, relative to the skill folder)
 *   .github/ship-safely/x.mjs   -> templates/ci-scripts/x.mjs (render copies them there)
 *   .github/workflows/x.yml     -> templates/workflows/x.yml
 * Paths with placeholders (<id>, *, {..}) are skipped: they name a family, not a file.
 */
export function mentionedPaths(text) {
  const out = [];
  const seen = new Set();
  const add = (mention, rel) => {
    if (/[<>*{}]/.test(rel)) return;
    if (seen.has(mention)) return;
    seen.add(mention);
    out.push({ mention, file: path.join(skillDir, ...rel.split('/')) });
  };
  const FILE = String.raw`[A-Za-z0-9_.<>*{}/-]*[A-Za-z0-9_>*}]\.(?:mjs|json|js|md|yml)(?![\w])`;
  for (const m of text.matchAll(new RegExp(String.raw`\$\{CLAUDE_SKILL_DIR\}/(${FILE})`, 'g'))) add(m[0], m[1]);
  // A leading ../ chain is allowed (hosts/*.md write ../../recipes/x.json); any other prefix
  // (src/scripts/..., ci-scripts/...) is the user's own folder, not the skill's.
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w./}-])(?:\.\./)*((?:scripts|templates|recipes)/${FILE})`, 'g'))) add(m[1], m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w-])\.github/ship-safely/(${FILE})`, 'g'))) add(m[0], `templates/ci-scripts/${m[1]}`);
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w-])\.github/workflows/(${FILE})`, 'g'))) {
    if (!FOREIGN_REPO_FILES.has(m[0])) add(m[0], `templates/workflows/${m[1]}`);
  }
  return out;
}

/** Relative markdown links ([text](target)), without anchors; external links are skipped. */
function relativeLinks(text) {
  const out = [];
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1].split('#')[0];
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    out.push(target);
  }
  return out;
}

test('the path finder sees every form of path the skill uses (guards against a vacuous scan)', () => {
  const sample = [
    'Run `node "${CLAUDE_SKILL_DIR}/scripts/detect-stack.mjs" .` first.',
    'Then scripts/render.mjs writes .github/ship-safely/release-gate.mjs and .github/workflows/ci.yml.',
    'The recipe is in ../../recipes/netlify.json; hosts are references/hosts/<id>.md.',
    'Not a skill path: src/scripts/app.mjs or my-templates/x.yml.',
  ].join('\n');
  const found = mentionedPaths(sample).map((p) => p.mention);
  assert.deepEqual(found, [
    '${CLAUDE_SKILL_DIR}/scripts/detect-stack.mjs',
    'scripts/render.mjs',
    'recipes/netlify.json',
    '.github/ship-safely/release-gate.mjs',
    '.github/workflows/ci.yml',
  ]);
});

test('SKILL.md has name and description frontmatter', () => {
  assert.ok(existsSync(skillMd), 'skills/ship-safely/SKILL.md is missing');
  const fm = frontmatter(read(skillMd));
  assert.ok(fm, 'SKILL.md must start with a --- frontmatter block');
  assert.equal(fm.name, 'ship-safely');
  assert.ok(fm.description && fm.description.length >= 100, 'description must say when to use the skill');
  // The Agent Skills format caps the description at 1024 characters.
  assert.ok(fm.description.length <= 1024, `description is ${fm.description.length} characters (max 1024)`);
  for (const phrase of ['ship', 'release', 'deploy', 'launch', 'set up safe releases', 'roll back', 'production is broken']) {
    assert.ok(fm.description.toLowerCase().includes(phrase), `description should trigger on "${phrase}"`);
  }
});

test('SKILL.md is under 500 lines', () => {
  const lines = read(skillMd).split(/\r?\n/).length;
  assert.ok(lines < 500, `SKILL.md has ${lines} lines`);
});

test('every reference linked from SKILL.md exists', () => {
  const text = read(skillMd);
  const links = relativeLinks(text);
  for (const name of REQUIRED_REFERENCES) {
    assert.ok(links.includes(`references/${name}`), `SKILL.md does not link references/${name}`);
  }
  for (const file of skillFiles()) {
    for (const target of relativeLinks(read(file))) {
      const resolved = path.resolve(path.dirname(file), target);
      assert.ok(existsSync(resolved), `${path.relative(root, file)} links to ${target}, which does not exist`);
    }
  }
});

test('every script path mentioned in the skill exists', () => {
  let total = 0;
  const skillText = read(skillMd);
  for (const file of skillFiles()) {
    const found = mentionedPaths(read(file));
    total += found.length;
    for (const { mention, file: target } of found) {
      assert.ok(existsSync(target), `${path.relative(root, file)} mentions ${mention}, but ${path.relative(root, target)} does not exist`);
    }
  }
  // Not vacuous: the scan itself found each CLI in SKILL.md through the skill-folder variable,
  // and found plenty of paths overall.
  const inSkill = mentionedPaths(skillText).map((p) => p.mention);
  for (const script of SCRIPTS) {
    assert.ok(inSkill.includes(`\${CLAUDE_SKILL_DIR}/scripts/${script}`), `SKILL.md does not show how to run scripts/${script}`);
  }
  assert.ok(total >= 20, `only ${total} paths found across the skill files; is the scan broken?`);
  assert.ok(mentionedPaths(read(releasingMd)).length > 0, 'RELEASING.md names no workflow or script');
});

test('user-facing skill files carry no internal build notes', () => {
  for (const file of skillFiles()) {
    const text = read(file);
    const rel = path.relative(root, file);
    // R2 is Cloudflare's storage product, not a ruling.
    const rulings = [...text.matchAll(/\bR\d{1,2}\b/g)].map((m) => m[0]).filter((t) => t !== 'R2');
    assert.deepEqual(rulings, [], `${rel} mentions a ruling number`);
    assert.doesNotMatch(text, /\brulings?\b/i, `${rel} mentions a ruling`);
    assert.doesNotMatch(text, /\bTask \d+\b/i, `${rel} mentions a task number`);
    assert.doesNotMatch(text, /\bcontroller\b/i, `${rel} mentions the controller`);
  }
});

test('no skill file mentions a separate rollback environment', () => {
  // The automatic rollback runs inside the approved production job; a reviewer-less environment
  // holding production credentials would let a merged workflow skip the production reviewer.
  const templates = path.join(skillDir, 'templates');
  const extra = ['ship-safely.json', path.join('tests', 'smoke', 'smoke.e2e.js')].map((p) => path.join(templates, p));
  let files = 0;
  for (const file of [...skillFiles(), ...extra]) {
    files += 1;
    assert.doesNotMatch(read(file), /production-rollback|rollback environment/i, path.relative(root, file));
  }
  assert.ok(files >= 15, `only ${files} files checked`);
});

test('setup and ship say what to do when the app needs environment variables to build or start', () => {
  const setup = read(path.join(referencesDir, 'setup.md')).replace(/\r\n/g, '\n');
  const section = setup.split('\n### ').find((s) => /^Apps that need environment variables/.test(s));
  assert.ok(section, 'setup.md has a subsection "Apps that need environment variables ..."');
  const order = [/missing optional/i, /placeholder/i, /SQLite|in-memory|test mode/i, /\bgaps?\b/i];
  const at = order.map((re) => section.search(re));
  assert.ok(at.every((i) => i >= 0), `setup.md subsection covers each option: ${at}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'the options come in order of preference');
  assert.match(section, /never (put |add |use )?real (secrets|credentials)/i);
  assert.match(section, /postgres:\/\/ci:ci@localhost/);
  const row = setup.split('\n').find((l) => l.startsWith('| `commands.start`'));
  assert.match(row, /Apps that need environment variables/, 'the commands.start row points to the subsection');
  const ship = read(path.join(referencesDir, 'ship.md')).replace(/\r\n/g, '\n');
  const failure = ship.split('\n').find((l) => /^\| `qa`/.test(l) && /environment variable/i.test(l));
  assert.ok(failure, 'ship.md failure table has a qa row for a missing environment variable');
  assert.match(failure, /setup\.md/);
});

test('build-time placeholders are only for values the build throws away', () => {
  const setup = read(path.join(referencesDir, 'setup.md')).replace(/\r\n/g, '\n');
  const section = setup.split('\n### ').find((s) => /^Apps that need environment variables/.test(s));
  // The deploy builds get no app environment, so a "${VAR:-default}" default is always the placeholder there.
  assert.doesNotMatch(section, /\$\{[A-Z_]+:-/, 'no "keep a real value" form: in deploys there is no real value to keep');
  assert.match(section, /deploy[^.]*(no|without)[^.]*environment[^.]*always[^.]*placeholder/i, 'says deploy builds always get the placeholder');
  for (const re of [/\$env\/static\/private/, /import\.meta\.env/, /NEXT_PUBLIC_/, /VITE_/]) assert.match(section, re, `names ${re}`);
  assert.match(section, /prefer[^.]*`commands\.start`/i, 'prefers commands.start');
});

test('ship.md tells Claude what the production summary means when the rollback did not finish', () => {
  const ship = read(path.join(referencesDir, 'ship.md')).replace(/\r\n/g, '\n');
  const bullet = ship.split('\n- ').find((b) => b.startsWith('**The deploy failed.**'));
  assert.ok(bullet, 'ship.md has "The deploy failed" guidance');
  assert.match(bullet, /The rollback did not finish: run rollback\.yml now/);
  assert.match(bullet, /rollback-hotfix\.md/);
  // The failed deploy was never tagged, so an empty-tag rollback.yml goes one release too far.
  assert.match(bullet, /exactly the command the summary prints \(it names the release\s+tag/);
  assert.match(bullet, /Never offer it with an empty tag/);
  assert.match(bullet, /The rollback did not finish: there is no earlier release to go back to": rollback\.yml has\s+nothing to put back/);
});

test('the rollback docs send a failed automatic rollback to the printed, tagged command', () => {
  const hotfix = read(path.join(referencesDir, 'rollback-hotfix.md')).replace(/\r\n/g, '\n').replace(/\s+/g, ' ');
  const auto = hotfix.slice(hotfix.indexOf('**An automatic rollback failed.**'));
  assert.ok(hotfix.includes('**An automatic rollback failed.**'), 'rollback-hotfix.md has the section');
  assert.match(auto, /run exactly the command it prints/);
  assert.match(auto, /Never run it with an empty tag here: the failed deploy was never tagged/);
  assert.match(auto, /no earlier release to go back to, fix forward instead/);
  // flag_only is checked as one change on main: only a single-mode canary gets it.
  assert.match(auto, /For a later flag step of a single-mode canary it is `flag_only` with the flag and commit, and the summary also prints the tag command to run if that is refused/);
  assert.match(auto, /for a hotfix or batch canary it is the last release's tag with the flag, because `flag_only` refuses those commits/);
  assert.match(hotfix, /The same goes for a batch canary \(the gate checks one change\) and for a single-mode canary once `main` has moved on/);
  assert.match(hotfix, /When a `flag_only` run switches the flag off but its health check fails, its summary says to check the app and prints the tag command/);
  const releasing = read(releasingMd).replace(/\r\n/g, '\n').replace(/\s+/g, ' ');
  assert.match(releasing, /rollback did not finish, run exactly the command the summary prints\. It names the tag: the failed deploy was never tagged/);
});
