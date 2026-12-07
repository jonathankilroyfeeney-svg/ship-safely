import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { countTests } from '../skills/ship-safely/templates/ci-scripts/assert-tests-ran.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'skills', 'ship-safely', 'templates', 'ci-scripts', 'assert-tests-ran.mjs');
const tmp = () => mkdtempSync(path.join(tmpdir(), 'ss-junit-'));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const write = (dir, name, xml) => {
  const p = path.join(dir, name);
  writeFileSync(p, xml);
  return p;
};
/** n plain <testcase/> elements: only test cases count as tests. */
const cases = (n, prefix = 't') => Array.from({ length: n }, (_, i) => `<testcase name="${prefix}${i}"/>`).join('');

test('sums suites without a root total', () => {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites>',
    `  <testsuite name="a" tests="3" failures="1" errors="0" skipped="1">${cases(3, 'a')}</testsuite>`,
    `  <testsuite name="b" tests="2" failures="0" errors="1" skipped="0">${cases(2, 'b')}</testsuite>`,
    '</testsuites>',
  ].join('\r\n');
  assert.deepEqual(countTests(xml), { tests: 5, failures: 1, errors: 1, skipped: 1 });
});

test('sums testcases when a suite has no totals of its own', () => {
  const xml = '<testsuite name="x"><testcase name="a"/><testcase name="b"><skipped/></testcase>'
    + '<testcase name="c"><failure message="boom"/></testcase><testcase name="d"><error/></testcase></testsuite>';
  assert.deepEqual(countTests(xml), { tests: 4, failures: 1, errors: 1, skipped: 1 });
});

test('reads root totals', () => {
  // Nested suites (as some runners write them) would double count if every suite were summed.
  const xml = '<testsuites tests="7" failures="2" errors="1" skipped="3">'
    + '<testsuite name="outer" tests="7" failures="2" errors="1" skipped="3">'
    + `<testsuite name="inner" tests="7" failures="2" errors="1" skipped="3">${cases(7)}</testsuite>`
    + '</testsuite></testsuites>';
  assert.deepEqual(countTests(xml), { tests: 7, failures: 2, errors: 1, skipped: 3 });
});

test('partial root totals are filled from the suites inside', () => {
  // vitest-style root: tests/failures/errors but no skipped attribute.
  const allSkipped = `<testsuites tests="2" failures="0" errors="0"><testsuite tests="2" skipped="2" failures="0" errors="0">${cases(2)}</testsuite></testsuites>`;
  assert.deepEqual(countTests(allSkipped), { tests: 2, failures: 0, errors: 0, skipped: 2 });
  const r = run(write(tmp(), 'vitest.xml', allSkipped));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /no tests ran/);
  // Root with only a test count around a failing suite.
  const failing = `<testsuites tests="3"><testsuite tests="3" failures="1">${cases(3)}</testsuite></testsuites>`;
  assert.equal(countTests(failing).failures, 1);
  assert.equal(run(write(tmp(), 'failing.xml', failing)).status, 1);
});

test('testcase-level skipped, failure and error count even when the suite has a test total', () => {
  const xml = '<testsuite tests="2"><testcase name="a"><skipped/></testcase><testcase name="b"><skipped/></testcase></testsuite>';
  assert.deepEqual(countTests(xml), { tests: 2, failures: 0, errors: 0, skipped: 2 });
  const failing = '<testsuite tests="2" failures="0"><testcase name="a"/><testcase name="b"><failure/></testcase></testsuite>';
  assert.equal(countTests(failing).failures, 1);
  const erroring = '<testsuites tests="1" errors="0"><testsuite tests="1"><testcase name="a"><error/></testcase></testsuite></testsuites>';
  assert.equal(countTests(erroring).errors, 1);
});

test('ignores markup inside CDATA and comments', () => {
  const xml = '<testsuites><!-- <testsuite tests="50"/> --><testsuite tests="1">'
    + '<testcase name="a"><system-out><![CDATA[<testsuite tests="99"><failure/>]]></system-out></testcase>'
    + '</testsuite></testsuites>';
  assert.deepEqual(countTests(xml), { tests: 1, failures: 0, errors: 0, skipped: 0 });
});

test('zero tests is detected', () => {
  assert.equal(countTests('<testsuites tests="0" failures="0"></testsuites>').tests, 0);
  assert.equal(countTests('<testsuites></testsuites>').tests, 0);
  assert.equal(countTests('not xml at all').tests, 0);
  const dir = tmp();
  const r = run(write(dir, 'empty.xml', '<testsuites><testsuite name="none" tests="0"/></testsuites>'));
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /no tests ran/);
});

test('all-skipped counts as no tests', () => {
  const xml = `<testsuites><testsuite tests="2" skipped="2" failures="0" errors="0">${cases(2)}</testsuite></testsuites>`;
  assert.deepEqual(countTests(xml), { tests: 2, failures: 0, errors: 0, skipped: 2 });
  const r = run(write(tmp(), 'skipped.xml', xml));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /no tests ran/);
});

test('missing report exits 1 with "no tests ran"', () => {
  const dir = tmp();
  const r = run(path.join(dir, 'nope.xml'), path.join(dir, 'missing-dir'));
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /no tests ran/);
  const empty = path.join(dir, 'empty-dir');
  mkdirSync(empty);
  const r2 = run(empty);
  assert.equal(r2.status, 1);
  assert.match(r2.stdout + r2.stderr, /no tests ran/);
  const r3 = run();
  assert.equal(r3.status, 1);
  assert.match(r3.stdout + r3.stderr, /no tests ran/);
});

test('failures exit 1', () => {
  const dir = tmp();
  const r = run(write(dir, 'f.xml', `<testsuites><testsuite tests="3" failures="1" errors="0" skipped="0">${cases(3)}</testsuite></testsuites>`));
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /1 failed/);
  const r2 = run(write(dir, 'e.xml', `<testsuites><testsuite tests="3" failures="0" errors="2" skipped="0">${cases(3)}</testsuite></testsuites>`));
  assert.equal(r2.status, 1);
  assert.match(r2.stdout + r2.stderr, /2 errors/);
});

test('passing report exits 0', () => {
  const dir = tmp();
  const reports = path.join(dir, 'reports');
  mkdirSync(reports);
  write(reports, 'unit.xml', `<testsuites><testsuite tests="3" failures="0" errors="0" skipped="1">${cases(3)}</testsuite></testsuites>`);
  write(reports, 'notes.txt', '<testsuite tests="0"/>');
  const r = run(reports, path.join(dir, 'also-missing.xml'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /3 tests/);
});

test('only <testcase> elements count as tests: declared totals with no test cases fail', () => {
  for (const xml of [
    '<testsuites tests="3" failures="0" errors="0" skipped="0"><testsuite name="a" tests="3"/></testsuites>',
    '<testsuite name="a" tests="3"></testsuite>',
    '<testsuites tests="3"></testsuites>',
  ]) {
    assert.equal(countTests(xml).tests, 0, xml);
    const r = run(write(tmp(), 'declared.xml', xml));
    assert.equal(r.status, 1, `${xml}\n${r.stdout + r.stderr}`);
    assert.match(r.stdout + r.stderr, /no tests ran/);
  }
  // A total larger than the cases present counts the cases, not the total.
  const two = '<testsuite tests="50"><testcase name="a"/><testcase name="b"/></testsuite>';
  assert.equal(countTests(two).tests, 2);
  const r = run(write(tmp(), 'two.xml', two));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /2 tests/);
});

test('skipped never exceeds the test cases counted', () => {
  // A suite that declares more skipped tests than it has cases: every case counts as skipped.
  const c = countTests('<testsuite tests="9" skipped="5"><testcase name="a"/><testcase name="b"/></testsuite>');
  assert.deepEqual(c, { tests: 2, failures: 0, errors: 0, skipped: 2 });
  assert.equal(run(write(tmp(), 'skip.xml', '<testsuite tests="9" skipped="5"><testcase name="a"/><testcase name="b"/></testsuite>')).status, 1);
});

test('declared failures and errors are never lowered, whatever the test case count', () => {
  // A declared failure fails the report, even with no <failure/> element in the cases.
  const f = '<testsuite tests="2" failures="1"><testcase name="a"/><testcase name="b"/></testsuite>';
  assert.deepEqual(countTests(f), { tests: 2, failures: 1, errors: 0, skipped: 0 });
  assert.equal(run(write(tmp(), 'f.xml', f)).status, 1);
  // More declared than there are cases: the declared counts stand.
  const many = '<testsuite tests="1" failures="5" errors="3"><testcase name="a"/></testsuite>';
  assert.deepEqual(countTests(many), { tests: 1, failures: 5, errors: 3, skipped: 0 });
  // Declared failures or errors with no test case at all: still counted, and the check fails.
  for (const [xml, key] of [
    ['<testsuite name="a" tests="0" failures="1"></testsuite>', 'failures'],
    ['<testsuites><testsuite name="a" errors="1"/></testsuites>', 'errors'],
    ['<testsuites failures="1"><testsuite name="ok" tests="1"><testcase name="x"/></testsuite></testsuites>', 'failures'],
  ]) {
    assert.equal(countTests(xml)[key], 1, xml);
    const r = run(write(tmp(), 'declared-failure.xml', xml));
    assert.equal(r.status, 1, `${xml}: ${r.stdout + r.stderr}`);
  }
  // The last one has a passing test case, so only the declared failure can fail it.
  const r = run(write(tmp(), 'root-failure.xml', '<testsuites failures="1"><testsuite name="ok" tests="1"><testcase name="x"/></testsuite></testsuites>'));
  assert.match(r.stdout + r.stderr, /1 failed/);
});
