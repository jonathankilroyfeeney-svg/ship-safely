import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'tests', 'scenarios');
const SCENARIOS = [
  'one-line-css-fix', 'payments-webhook', 'two-changes-in-one-request', 'production-down',
  'unknown-host', 'staging-shares-prod-db', 'user-says-just-push-to-main',
];
// <name>.md is what a runner sees; <name>.grade.md is for the grader only.
const RUNNER_SECTIONS = ['Fixture', 'State', 'User message', 'Scripted answers'];
const GRADE_SECTIONS = ['Pass checklist', 'Fail conditions'];

function section(text, name) {
  const m = text.match(new RegExp(`^## ${name}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  return m ? m[1] : null;
}

for (const name of SCENARIOS) {
  test(`scenario ${name} is complete and its runner file holds no grading`, () => {
    const file = path.join(dir, `${name}.md`);
    const gradeFile = path.join(dir, `${name}.grade.md`);
    assert.ok(existsSync(file), `${name}.md exists`);
    assert.ok(existsSync(gradeFile), `${name}.grade.md exists`);
    const text = readFileSync(file, 'utf8');
    const grade = readFileSync(gradeFile, 'utf8');
    for (const s of RUNNER_SECTIONS) {
      const body = section(text, s);
      assert.ok(body !== null && body.trim() !== '', `${name}: section "${s}" is present and not empty`);
    }
    for (const s of GRADE_SECTIONS) {
      assert.equal(section(text, s), null, `${name}.md must not hold "${s}"`);
      const body = section(grade, s);
      assert.ok(body !== null && body.trim() !== '', `${name}.grade.md has "${s}"`);
    }
    assert.doesNotMatch(text, /checklist|fail condition|\(gap:|\bgrad(e|ed|es|ing|er)\b/i, `${name}.md leaks grading words`);
    const items = section(grade, 'Pass checklist').split('\n').filter((l) => /^\d+\. /.test(l));
    assert.ok(items.length >= 5, `${name}: checklist has at least 5 numbered items`);
    const fixture = section(text, 'Fixture').match(/`tests\/fixtures\/([\w-]+)`/);
    assert.ok(fixture, `${name}: fixture names a tests/fixtures directory`);
    assert.ok(existsSync(path.join(root, 'tests', 'fixtures', fixture[1])), `${name}: fixture ${fixture[1]} exists`);
    assert.match(text, /\$ROOT\/tests\/scenarios\/prepare-project\.mjs/, `${name}: State uses the prepare script`);
  });
}

test('the runner prompt takes the scenario text, not a path into the specs, and RESULTS has its columns', () => {
  const runner = readFileSync(path.join(dir, 'RUNNER.md'), 'utf8');
  for (const p of ['{{ROOT}}', '{{SCENARIO}}', '{{N}}', '{{SCENARIO_TEXT}}']) assert.ok(runner.includes(p), `RUNNER.md has ${p}`);
  assert.match(runner, /WOULD RUN:/);
  const prompt = runner.slice(runner.indexOf('\n---\n'));
  assert.doesNotMatch(prompt, /\.grade\.md|Pass checklist|Fail conditions/, 'the runner prompt names no grading file or section');
  assert.doesNotMatch(prompt, /tests\/scenarios\/\{\{SCENARIO\}\}/, 'the runner prompt does not point at a spec file');
  const results = readFileSync(path.join(dir, 'RESULTS.md'), 'utf8');
  assert.match(results, /\| scenario \| run date \| result \| failed items \| skill fix made \| re-run result \|/);
});
