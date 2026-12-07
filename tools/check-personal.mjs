#!/usr/bin/env node
// Fails if any file in the repo contains one of the maintainer's personal strings.
// Patterns live in an untracked `.personal-patterns` file (one per line, `#` comments).
// The check refuses to pass vacuously: a missing or empty patterns file exits 2.
// A tracked `.personal-allow` file (same format) lists exact public strings that may appear in
// file contents, such as this repository's own owner/name in the install commands. Only those
// exact strings are allowed: any other use of a pattern on the same line still fails, and file
// names are never allowed.
import { readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules']);

export function parsePatterns(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

function scanText(text, patterns, file, allow = []) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  const lowered = patterns.map((p) => p.toLowerCase());
  const allowed = allow.map((a) => a.toLowerCase()).filter(Boolean);
  lines.forEach((line, i) => {
    let l = line.toLowerCase();
    // Cut each allowed string out, leaving a separator so its two sides cannot join into a match.
    for (const a of allowed) l = l.split(a).join('\n');
    lowered.forEach((p, j) => {
      if (l.includes(p)) hits.push({ file, line: i + 1, pattern: patterns[j] });
    });
  });
  return hits;
}

// Scan an explicit list of files (paths relative to dir).
export function scanFiles(dir, files, patterns, allow = []) {
  const hits = [];
  const lowered = patterns.map((p) => p.toLowerCase());
  for (const file of files) {
    const rel = file.split(sep).join('/');
    const relLower = rel.toLowerCase();
    lowered.forEach((p, j) => {
      if (relLower.includes(p)) hits.push({ file: rel, line: 0, pattern: patterns[j], kind: 'name' });
    });
    let buf;
    try {
      buf = readFileSync(join(dir, file));
    } catch {
      continue; // listed but deleted/unreadable
    }
    if (buf.includes(0)) continue; // binary
    hits.push(...scanText(buf.toString('utf8'), patterns, file.split(sep).join('/'), allow));
  }
  return hits;
}

function walk(dir, root, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), root, out);
    } else if (entry.isFile()) {
      out.push(relative(root, join(dir, entry.name)));
    }
  }
  return out;
}

// Walk a directory tree (skips .git and node_modules) and scan every file.
export function scanTree(dir, patterns, allow = []) {
  return scanFiles(dir, walk(dir, dir, []), patterns, allow);
}

// tracked + untracked-but-not-ignored files, or null when dir is not a git work tree.
export function gitFiles(dir) {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean);
}

function parseArgs(argv) {
  const opts = { root: process.cwd(), patterns: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') opts.root = resolve(argv[++i] ?? '');
    else if (argv[i] === '--patterns') opts.patterns = resolve(argv[++i] ?? '');
  }
  opts.patterns ??= join(opts.root, '.personal-patterns');
  return opts;
}

function main() {
  const { root, patterns: patternsFile } = parseArgs(process.argv.slice(2));
  if (!existsSync(patternsFile)) {
    console.error('check-personal: patterns file not found; refusing to pass vacuously.');
    return 2;
  }
  const patterns = parsePatterns(readFileSync(patternsFile, 'utf8'));
  if (patterns.length === 0) {
    console.error('check-personal: patterns file has no patterns; refusing to pass vacuously.');
    return 2;
  }
  let files = gitFiles(root) ?? walk(root, root, []);
  const self = relative(root, patternsFile).split(sep).join('/');
  files = files.filter((f) => f.split(sep).join('/') !== self);
  const allowFile = join(root, '.personal-allow');
  const allow = existsSync(allowFile) ? parsePatterns(readFileSync(allowFile, 'utf8')) : [];
  const hits = scanFiles(root, files, patterns, allow);
  // Never print the matched pattern: CI logs of a public repo must not reveal it.
  for (const h of hits) {
    console.log(
      h.kind === 'name'
        ? `${h.file}: file name matched a personal pattern`
        : `${h.file}:${h.line}: matched a personal pattern`,
    );
  }
  if (hits.length > 0) return 1;
  console.log(`check-personal: ${files.length} files clean.`);
  return 0;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const a = real(process.argv[1]);
  const b = real(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isEntryPoint()) {
  process.exitCode = main();
}
