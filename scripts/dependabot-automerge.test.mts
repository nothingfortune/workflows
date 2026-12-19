import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const WORKFLOW = path.join(path.dirname(fileURLToPath(import.meta.url)), '../.github/workflows/dependabot-automerge.yml');
const LINES = readFileSync(WORKFLOW, 'utf8').split('\n');

const leadingSpaces = (l: string): number => l.length - l.trimStart().length;

// The lines of the step that starts at `start` (its `- ` line), up to the next step or the end of the job.
function stepAt(start: number): string[] {
  const indent = leadingSpaces(LINES[start] ?? '');
  const out = [LINES[start] ?? ''];
  for (const l of LINES.slice(start + 1)) {
    if (l.trim() !== '' && leadingSpaces(l) <= indent) break;
    out.push(l);
  }
  return out;
}

const steps = (): string[][] =>
  LINES.flatMap((l, i) => (/^\s+- (name|id|uses|run):/.test(l) ? [stepAt(i)] : []));

const stepWithId = (id: string): string[] => {
  const found = steps().find((s) => s.some((l) => new RegExp(`^\\s+(- )?id: ${id}$`).test(l)));
  assert.ok(found, `no step with id ${id}`);
  return found;
};

// The `run: |` block of a step, dedented: the exact script the job runs.
function runScript(step: string[]): string {
  const run = step.findIndex((l) => /^\s+run: \|$/.test(l));
  assert.notEqual(run, -1, 'step has no run: | block');
  const indent = leadingSpaces(step[run + 1] ?? '');
  const body = [];
  for (const l of step.slice(run + 1)) {
    if (l.trim() !== '' && leadingSpaces(l) < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

// A step's `if:`, with a folded (`>-`) or literal (`|`) condition joined onto one line.
function ifOf(step: string[]): string | undefined {
  const at = step.findIndex((l) => /^\s+if: /.test(l));
  if (at === -1) return undefined;
  const head = (step[at] ?? '').replace(/^\s+if: /, '');
  if (!/^[>|]-?$/.test(head)) return head;
  const indent = leadingSpaces(step[at] ?? '');
  const rest = [];
  for (const l of step.slice(at + 1)) {
    if (l.trim() !== '' && leadingSpaces(l) <= indent) break;
    rest.push(l.trim());
  }
  return rest.join(' ').trim();
}

type Case = {
  ecosystem: string;
  updateType: string;
  dependencyType?: string;
  files?: string[];
  ecosystems?: string;
};

// `shell: bash` runs a step as `bash --noprofile --norc -eo pipefail {0}`.
function decide(c: Case): { status: number | null; out: Record<string, string>; stdout: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'automerge-'));
  const outFile = path.join(dir, 'gh-output');
  const filesPath = path.join(dir, 'changed');
  writeFileSync(outFile, '');
  writeFileSync(filesPath, (c.files ?? ['package.json', 'package-lock.json']).map((f) => `${f}\n`).join(''));
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    GITHUB_OUTPUT: outFile,
    ECOSYSTEM: c.ecosystem,
    UPDATE_TYPE: c.updateType,
    DEPENDENCY_TYPE: c.dependencyType ?? 'direct:production',
    CHANGED_FILES: filesPath,
  };
  if (c.ecosystems !== undefined) env['ECOSYSTEMS'] = c.ecosystems;
  else env['ECOSYSTEMS'] = '["npm_and_yarn"]';
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', runScript(stepWithId('decide'))], {
    env,
    encoding: 'utf8',
  });
  const out = Object.fromEntries(
    readFileSync(outFile, 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  return { status: r.status, out, stdout: r.stdout };
}

const PATCH = 'version-update:semver-patch';
const MINOR = 'version-update:semver-minor';
const MAJOR = 'version-update:semver-major';

const CASES: Array<[string, Case, 'merge' | `hold:${string}`]> = [
  ['npm minor merges', { ecosystem: 'npm_and_yarn', updateType: MINOR }, 'merge'],
  ['npm patch merges', { ecosystem: 'npm_and_yarn', updateType: PATCH }, 'merge'],
  ['npm dev-dependency major merges', { ecosystem: 'npm_and_yarn', updateType: MAJOR, dependencyType: 'direct:development' }, 'merge'],
  ['npm production major is held', { ecosystem: 'npm_and_yarn', updateType: MAJOR }, 'hold:major-production'],
  ['npm indirect major is held', { ecosystem: 'npm_and_yarn', updateType: MAJOR, dependencyType: 'indirect' }, 'hold:major-production'],
  ['github_actions minor is held by default', { ecosystem: 'github_actions', updateType: MINOR, files: ['README.md'] }, 'hold:ecosystem'],
  ['docker patch is held by default', { ecosystem: 'docker', updateType: PATCH, files: ['Dockerfile'] }, 'hold:ecosystem'],
  ['an npm minor touching .github/ is held', { ecosystem: 'npm_and_yarn', updateType: MINOR, files: ['package.json', '.github/workflows/x.yml'] }, 'hold:github-dir'],
  [
    'an opted-in github_actions minor touching .github/ is still held',
    { ecosystem: 'github_actions', updateType: MINOR, files: ['.github/workflows/ci.yml'], ecosystems: '["npm_and_yarn","github_actions"]' },
    'hold:github-dir',
  ],
  [
    'an opted-in ecosystem with no .github/ change merges',
    { ecosystem: 'docker', updateType: PATCH, files: ['Dockerfile'], ecosystems: '["npm_and_yarn","docker"]' },
    'merge',
  ],
  ['an ecosystem matches exactly, never as a substring', { ecosystem: 'npm_and_yarn', updateType: MINOR, ecosystems: '["npm"]' }, 'hold:ecosystem'],
  ['an empty allow-list holds everything', { ecosystem: 'npm_and_yarn', updateType: MINOR, ecosystems: '[]' }, 'hold:ecosystem'],
  ['an unclassified update (SHA-to-SHA) is held', { ecosystem: 'npm_and_yarn', updateType: '' }, 'hold:update-type'],
  ['an empty changed-file list is held, never read as no .github/ change', { ecosystem: 'npm_and_yarn', updateType: MINOR, files: [] }, 'hold:no-files'],
  ['a .github/ path anywhere in the list holds', { ecosystem: 'npm_and_yarn', updateType: MINOR, files: ['a', '.github/dependabot.yml', 'b'] }, 'hold:github-dir'],
  ['a path merely containing .github is not under .github/', { ecosystem: 'npm_and_yarn', updateType: MINOR, files: ['docs/.github-notes.md', 'x/.github/y'] }, 'merge'],
];

for (const [name, c, expected] of CASES) {
  test(name, () => {
    const r = decide(c);
    assert.equal(r.status, 0, r.stdout);
    if (expected === 'merge') {
      assert.deepEqual({ decision: r.out['decision'], reason: r.out['reason'] }, { decision: 'merge', reason: '' });
    } else {
      assert.deepEqual({ decision: r.out['decision'], reason: r.out['reason'] }, { decision: 'hold', reason: expected.slice('hold:'.length) });
      assert.match(r.out['comment'] ?? '', /held for manual review/);
    }
  });
}

test('the default ecosystems input is npm only', () => {
  const block = LINES.slice(LINES.findIndex((l) => /^\s+ecosystems:$/.test(l)));
  const dflt = block.map((l) => /^\s+default: (.*)$/.exec(l)?.[1]).find((v) => v !== undefined);
  assert.equal(dflt, `'["npm_and_yarn"]'`);
});

test('each hold reason gets its own comment wording', () => {
  const comments = [
    decide({ ecosystem: 'docker', updateType: PATCH }),
    decide({ ecosystem: 'npm_and_yarn', updateType: MINOR, files: ['.github/x'] }),
    decide({ ecosystem: 'npm_and_yarn', updateType: MAJOR }),
  ].map((r) => r.out['comment']);
  assert.match(comments[0] ?? '', /docker.*not opted in/);
  assert.match(comments[1] ?? '', /\.github\//);
  assert.match(comments[2] ?? '', /Major PRODUCTION dependency bump/);
});

for (const [name, ecosystems] of [
  ['malformed JSON', '[npm_and_yarn'],
  ['a non-array', '"npm_and_yarn"'],
  ['an array with a non-string element', '["npm_and_yarn", 1]'],
  ['an empty value', ''],
] as const) {
  test(`ecosystems as ${name} is refused`, () => {
    const r = decide({ ecosystem: 'npm_and_yarn', updateType: MINOR, ecosystems });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::ecosystems must be a JSON array of strings/);
    assert.equal(r.out['decision'], undefined);
  });
}

test('exactly one step enables auto-merge, and only on a merge decision', () => {
  const merging = steps().filter((s) => s.some((l) => l.includes('gh pr merge --auto')));
  assert.equal(merging.length, 1);
  assert.equal(ifOf(merging[0] ?? []), "steps.decide.outputs.decision == 'merge'");
});

test('the hold step comments and disables an earlier auto-merge, only on a hold decision', () => {
  const holding = steps().filter((s) => s.some((l) => l.includes('gh pr comment')));
  assert.equal(holding.length, 1);
  assert.equal(ifOf(holding[0] ?? []), "steps.decide.outputs.decision == 'hold'");
  assert.ok(holding[0]?.some((l) => l.includes('gh pr merge --disable-auto')));
});

test('no step condition reads the Dependabot metadata directly; the decide step owns the policy', () => {
  const conditions = steps().map(ifOf).filter((v) => v !== undefined);
  assert.ok(conditions.length >= 2);
  for (const c of conditions) assert.doesNotMatch(c, /steps\.meta/);
});

test('the file listing and the decision run under pipefail', () => {
  const listing = stepWithId('files');
  assert.ok(listing.some((l) => /^\s+shell: bash$/.test(l)));
  assert.ok(stepWithId('decide').some((l) => /^\s+shell: bash$/.test(l)));
  assert.ok(listing.some((l) => l.includes('previous_filename')), 'a rename out of .github/ must list its old path');
});

// A fake `gh` on PATH that records each call and answers `pr view` with FAKE_ENABLED; FAKE_FAIL makes every call fail.
function withFakeGh(script: string, vars: Record<string, string>): { status: number | null; calls: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), 'automerge-gh-'));
  const log = path.join(dir, 'gh-calls');
  writeFileSync(log, '');
  writeFileSync(
    path.join(dir, 'gh'),
    '#!/bin/bash\necho "$*" >> "$GH_LOG"\n[ -z "${FAKE_FAIL:-}" ] || exit 1\ncase "$*" in "pr view"*) echo "${FAKE_ENABLED:-false}" ;; esac\n',
    { mode: 0o755 },
  );
  writeFileSync(path.join(dir, 'gh-output'), '');
  const base = { PATH: dir, GH_LOG: log, GITHUB_OUTPUT: path.join(dir, 'gh-output'), RUNNER_TEMP: dir, PR_URL: 'https://example.test/pr/1', REPO: 'o/r', PR_NUMBER: '1' };
  const r = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    env: Object.assign(base, vars),
    encoding: 'utf8',
  });
  return { status: r.status, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

const failSafeStep = (): string[] => {
  const found = steps().find((s) => ifOf(s)?.includes('failure()'));
  assert.ok(found, 'no step runs on failure()');
  return found;
};

test('the last step runs only after a failure, for Dependabot only', () => {
  assert.deepEqual(steps().at(-1), failSafeStep());
  assert.equal(ifOf(failSafeStep()), "failure() && github.actor == 'dependabot[bot]'");
});

test('a failed changed-file listing fails the job, and the failure step then disables an earlier auto-merge', () => {
  const listing = withFakeGh(runScript(stepWithId('files')), { FAKE_FAIL: '1' });
  assert.notEqual(listing.status, 0);
  const after = withFakeGh(runScript(failSafeStep()), { FAKE_ENABLED: 'true' });
  assert.equal(after.status, 0);
  assert.ok(after.calls.includes('pr merge --disable-auto https://example.test/pr/1'), after.calls.join('\n'));
  assert.ok(!after.calls.some((c) => c.startsWith('pr merge --auto')));
});

test('a missing jq fails the decide step, which the failure step covers', () => {
  const r = withFakeGh(runScript(stepWithId('decide')), {
    ECOSYSTEMS: '["npm_and_yarn"]',
    ECOSYSTEM: 'npm_and_yarn',
    UPDATE_TYPE: MINOR,
    DEPENDENCY_TYPE: 'direct:production',
  });
  assert.notEqual(r.status, 0);
});

test('the failure step tolerates a PR with no auto-merge enabled', () => {
  const r = withFakeGh(runScript(failSafeStep()), { FAKE_ENABLED: 'false' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('pr merge')), []);
});
