#!/usr/bin/env node
// Written by ship-safely. Fails the check when the test step ran no tests, so a green check
// always means tests really ran and passed.
// Usage: node assert-tests-ran.mjs <report.xml | directory of reports>...
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const TAG_RE = /<(\/?)(testsuites|testsuite|testcase|skipped|failure|error)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const KEYS = ['tests', 'failures', 'errors', 'skipped'];

function attrsOf(text) {
  const out = {};
  for (const m of text.matchAll(ATTR_RE)) out[m[1]] = m[2] ?? m[3];
  return out;
}

const num = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

function newNode(attrs) {
  return { attrs, suites: [], cases: [] };
}

/**
 * Totals for a suite. tests is the number of <testcase> elements inside it, whatever its `tests`
 * attribute declares: a report can claim tests="3" and hold none. Each other count is the larger
 * of the suite's own attribute (when it has one) and the sum of what is inside it (nested suites
 * and testcases). Taking the larger value means a runner that writes a total on every level is not
 * counted twice, and a missing or stale attribute (a root with no skipped count, a suite that says
 * failures="0" around a <failure/>) cannot hide skipped or failing tests. Failures and errors are
 * never lowered: a suite that declares one fails the check whatever its test cases say. Only
 * skipped is held to the test cases counted, so a suite declaring more skipped tests than it holds
 * reads as all of them skipped (and still fails as "no tests ran").
 */
function totalsOf(node) {
  const inside = childTotals(node);
  const declared = (k) => (node.attrs[k] === undefined ? inside[k] : Math.max(num(node.attrs[k]), inside[k]));
  return {
    tests: inside.tests,
    failures: declared('failures'),
    errors: declared('errors'),
    skipped: Math.min(declared('skipped'), inside.tests),
  };
}

function childTotals(node) {
  const t = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const s of node.suites) {
    const c = totalsOf(s);
    for (const k of KEYS) t[k] += c[k];
  }
  for (const c of node.cases) {
    t.tests += 1;
    if (c.skipped) t.skipped += 1;
    else if (c.error) t.errors += 1;
    else if (c.failure) t.failures += 1;
  }
  return t;
}

/**
 * Count the tests in a JUnit XML report. The root <testsuites> element (or a virtual root around
 * top-level <testsuite> elements) is counted with totalsOf, so every level is checked.
 */
export function countTests(junitXml) {
  const xml = String(junitXml)
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const top = newNode({});
  const stack = [top];
  let testcase = null;
  for (const m of xml.matchAll(TAG_RE)) {
    const [, closing, name, rest] = m;
    const selfClosing = /\/\s*$/.test(rest);
    const parent = stack[stack.length - 1];
    if (name === 'testsuites' || name === 'testsuite') {
      if (closing) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const node = newNode(attrsOf(rest));
      if (name === 'testsuites' && stack.length === 1 && top.suites.length === 0 && top.cases.length === 0) {
        top.attrs = node.attrs; // the root element: its totals (if any) describe the whole report
        top.isRoot = true;
        continue;
      }
      parent.suites.push(node);
      if (!selfClosing) stack.push(node);
    } else if (name === 'testcase') {
      if (closing) {
        testcase = null;
        continue;
      }
      const c = { skipped: false, failure: false, error: false };
      parent.cases.push(c);
      testcase = selfClosing ? null : c;
    } else if (!closing && testcase) {
      testcase[name] = true;
    }
  }
  return totalsOf(top);
}

function reportFiles(args) {
  const files = [];
  const missing = [];
  for (const a of args) {
    if (!existsSync(a)) {
      missing.push(a);
      continue;
    }
    if (statSync(a).isDirectory()) {
      for (const name of readdirSync(a, { recursive: true }).map(String).sort()) {
        const full = path.join(a, name);
        if (name.toLowerCase().endsWith('.xml') && statSync(full).isFile()) files.push(full);
      }
    } else {
      files.push(a);
    }
  }
  return { files, missing };
}

export function main(args) {
  const { files, missing } = reportFiles(args);
  for (const m of missing) console.log(`(not found: ${m})`);
  if (files.length === 0) {
    console.error(`::error::no tests ran: no JUnit XML report was found in ${args.length ? args.join(', ') : '(no paths given)'}. `
      + 'The test command must write a JUnit report there (see RELEASING.md).');
    return 1;
  }
  const t = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const f of files) {
    let text = readFileSync(f, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const c = countTests(text);
    console.log(`${f}: ${c.tests} tests, ${c.failures} failed, ${c.errors} errors, ${c.skipped} skipped`);
    for (const k of KEYS) t[k] += c[k];
  }
  const summary = `${t.tests} tests (${t.failures} failed, ${t.errors} errors, ${t.skipped} skipped) in ${files.length} report(s)`;
  if (t.tests - t.skipped <= 0) {
    console.error(`::error::no tests ran: ${summary}. A check that runs no tests is not a pass.`);
    return 1;
  }
  if (t.failures + t.errors > 0) {
    console.error(`::error::${summary}: ${t.failures} failed, ${t.errors} errors.`);
    return 1;
  }
  console.log(`OK: ${summary}.`);
  return 0;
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

if (isMain()) process.exitCode = main(process.argv.slice(2));
