#!/usr/bin/env node
// Proves the security auditor can actually FAIL.
//
// A guard that only ever passes is theatre: it looks like protection in CI
// while catching nothing. Each fixture below violates exactly one invariant,
// and this asserts the auditor reports THAT invariant. The real workflows are
// asserted clean by the same run, so the suite fails in both directions —
// a broken auditor (catches nothing) and a broken repo (has a violation).

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { auditDir, auditFile } from './audit-workflows.mts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const EXPECT: Record<string, string> = {
  'inv1-pr-target.yml': 'INV-1',
  'inv2-unpinned.yml': 'INV-2',
  'inv3-secret-in-run.yml': 'INV-3',
  // Evasion fixtures (adversarial review, 2026-08-16): context lookups are
  // case-insensitive and bracket-indexable, so `SECRETS.X` and `secrets['X']`
  // execute identically — the lowercase-dot-only matcher was a verified full
  // bypass of INV-3/INV-4, `toJson(SECRETS)` of INV-5, and `github.head_ref`
  // (a top-level context, not under github.event.) of INV-7.
  'inv3-bracket-case.yml': 'INV-3',
  'inv4-undeclared.yml': 'INV-4',
  'inv4-bracket.yml': 'INV-4',
  'inv5-env-dump.yml': 'INV-5',
  'inv5-tojson-case.yml': 'INV-5',
  'inv6-no-permissions.yml': 'INV-6',
  'inv7-untrusted.yml': 'INV-7',
  'inv7-headref.yml': 'INV-7',
  'inv8-wrangler-missing.yml': 'INV-8',
  'inv8-wrangler-range.yml': 'INV-8',
  // Codex round 1 on #36: the pin counts only as a direct child of the wrangler step's own `with:`.
  'inv8-wrangler-env.yml': 'INV-8',
  'inv8-wrangler-other-step.yml': 'INV-8',
  'inv8-wrangler-comment.yml': 'INV-8',
  'inv8-wrangler-block-scalar.yml': 'INV-8',
  // Codex round 2 on #36: comments and blank lines inside a step must not end it, and every wrangler-action reference must be accounted for.
  'inv8-comment-before-uses.yml': 'INV-8',
  'inv8-uses-first-comment-in-with.yml': 'INV-8',
  'inv8-two-steps-one-pinned.yml': 'INV-8',
  // Shapes the step reader cannot attribute: only the fail-closed reference count catches them.
  'inv8-flow-step.yml': 'INV-8',
  'inv8-quoted-uses.yml': 'INV-8',
};

let failed = 0;
const fail = (msg: string): void => {
  console.error(`  ✗ ${msg}`);
  failed += 1;
};
const ok = (msg: string): void => console.log(`  ✓ ${msg}`);

console.log('negative fixtures — the auditor must CATCH each violation:');
const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.yml'));
for (const file of files.filter((f) => !f.startsWith('ok-'))) {
  const expected = EXPECT[file];
  if (!expected) {
    fail(`${file} has no expectation registered — add it to EXPECT`);
    continue;
  }
  const findings = auditFile(file, readFileSync(join(FIXTURES, file), 'utf8'));
  const hit = findings.some((f) => f.rule.startsWith(expected));
  if (hit) ok(`${file} → ${expected} caught`);
  else fail(`${file} → expected ${expected}, got ${JSON.stringify(findings.map((f) => f.rule))}`);
}

// `ok-` fixtures hold spellings a rule must accept, so a rule cannot pass by flagging everything.
console.log('positive fixtures — the auditor must ACCEPT each:');
for (const file of files.filter((f) => f.startsWith('ok-'))) {
  const findings = auditFile(file, readFileSync(join(FIXTURES, file), 'utf8'));
  if (findings.length === 0) ok(`${file} clean`);
  else fail(`${file} → expected no findings, got ${JSON.stringify(findings.map((f) => f.rule))}`);
}

// Every invariant must be exercised by some fixture: a rule with no negative
// test can silently rot into a no-op.
console.log('coverage — every invariant has a negative fixture:');
const covered = new Set(Object.values(EXPECT));
for (const inv of ['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5', 'INV-6', 'INV-7', 'INV-8']) {
  if (covered.has(inv)) ok(`${inv} exercised`);
  else fail(`${inv} has no negative fixture`);
}

console.log('the real workflows must be CLEAN:');
const real = auditDir(join(import.meta.dirname, '..', '.github', 'workflows'));
if (real.length === 0) ok('.github/workflows has no violations');
else for (const f of real) fail(`${f.file}:${f.line} ${f.rule} — ${f.detail}`);

console.log(failed === 0 ? '\nselftest passed' : `\nselftest FAILED (${failed})`);
process.exit(failed === 0 ? 0 : 1);
