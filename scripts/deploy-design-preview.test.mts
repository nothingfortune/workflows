import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const WORKFLOW = path.join(path.dirname(fileURLToPath(import.meta.url)), '../.github/workflows/deploy-design-preview.yml');
const LINES = readFileSync(WORKFLOW, 'utf8').split('\n');

const leadingSpaces = (l: string): number => l.length - l.trimStart().length;

function stepStart(id: string): number {
  const start = LINES.findIndex((l) => new RegExp(`^\\s+id: ${id}$`).test(l));
  assert.notEqual(start, -1, `no step with id ${id} in deploy-design-preview.yml`);
  return start;
}

// The `run: |` block of the step with id `refuse-links`, dedented: the exact script the job runs.
function refuseScript(): string {
  const start = stepStart('refuse-links');
  const run = LINES.findIndex((l, i) => i > start && /^\s+run: \|$/.test(l));
  assert.notEqual(run, -1, 'refuse-links has no run: | block');
  const indent = leadingSpaces(LINES[run + 1] ?? '');
  const body = [];
  for (const l of LINES.slice(run + 1)) {
    if (l.trim() !== '' && leadingSpaces(l) < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

function tree() {
  const root = mkdtempSync(path.join(tmpdir(), 'refuse-links-'));
  const at = (p: string): string => path.join(root, p);
  const file = (p: string, t = 'x'): void => {
    mkdirSync(path.dirname(at(p)), { recursive: true });
    writeFileSync(at(p), t);
  };
  const dir = (p: string): void => {
    mkdirSync(at(p), { recursive: true });
  };
  const link = (p: string, target: string): void => {
    mkdirSync(path.dirname(at(p)), { recursive: true });
    symlinkSync(target, at(p));
  };
  // GitHub's run shell for `shell: bash` steps.
  const refuse = (DEPLOY_PATH: string): { status: number | null; out: string } => {
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', refuseScript()], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', DEPLOY_PATH },
      encoding: 'utf8',
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return { root, at, file, dir, link, refuse };
}

const errors = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('::'));

test('a clean tree passes, including names with spaces and a leading dash', () => {
  const t = tree();
  t.file('suite/index.html');
  t.file('suite/assets/my page.html');
  t.file('suite/-rf');
  t.file('suite/--help');
  t.dir('suite/empty');
  assert.deepEqual(t.refuse('suite'), { status: 0, out: '' });
});

test('a deploy path that starts with a dash is not parsed as an option', () => {
  const t = tree();
  t.file('-suite/index.html');
  assert.deepEqual(t.refuse('-suite'), { status: 0, out: '' });
});

test('a link to a file inside the tree fails and names the path', () => {
  const t = tree();
  t.file('secret.txt', 'token');
  t.file('suite/index.html');
  t.link('suite/leak.txt', '../secret.txt');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::not a regular file or directory: suite/leak.txt']);
});

test('a link to a directory inside the tree fails', () => {
  const t = tree();
  t.file('suite/index.html');
  t.link('suite/assets/etc', '/etc');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::not a regular file or directory: suite/assets/etc']);
});

test('every offending path is named, not just the first', () => {
  const t = tree();
  t.file('suite/index.html');
  t.link('suite/a', '/etc/hosts');
  t.link('suite/b', '/etc');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out).sort(), [
    '::error::not a regular file or directory: suite/a',
    '::error::not a regular file or directory: suite/b',
  ]);
});

test('a link at the deploy path itself fails', () => {
  const t = tree();
  t.file('real/index.html');
  t.link('suite', 'real');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::deploy path contains a symbolic link: suite']);
});

test('a trailing slash does not hide a link at the deploy path', () => {
  const t = tree();
  t.file('real/index.html');
  t.link('suite', 'real');
  const r = t.refuse('suite/');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::deploy path contains a symbolic link: suite']);
});

test('a link in a parent directory of the deploy path fails', () => {
  const t = tree();
  t.file('elsewhere/handoff/index.html');
  t.link('docs/designs', '../elsewhere');
  const r = t.refuse('docs/designs/handoff');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::deploy path contains a symbolic link: docs/designs']);
});

test('a dangling link at the deploy path is reported as a link, not as missing', () => {
  const t = tree();
  t.link('suite', 'nowhere');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::deploy path contains a symbolic link: suite']);
});

test('a FIFO inside the tree fails', () => {
  const t = tree();
  t.file('suite/index.html');
  execFileSync('mkfifo', [t.at('suite/pipe')]);
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::not a regular file or directory: suite/pipe']);
});

test('a missing deploy path fails', () => {
  const t = tree();
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::deploy path is not a directory: suite']);
});

test('a deploy path that is a regular file fails', () => {
  const t = tree();
  t.file('suite');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::deploy path is not a directory: suite']);
});

test('an unreadable directory fails closed', { skip: process.getuid?.() === 0 && 'root reads everything' }, () => {
  const t = tree();
  t.file('suite/index.html');
  t.file('suite/locked/hidden.html');
  chmodSync(t.at('suite/locked'), 0o000);
  try {
    assert.notEqual(t.refuse('suite').status, 0);
  } finally {
    chmodSync(t.at('suite/locked'), 0o755);
  }
});

test('a newline in an offending name cannot start a new workflow command', () => {
  const t = tree();
  t.file('suite/index.html');
  t.link('suite/x\n::warning::injected%', '/etc');
  const r = t.refuse('suite');
  assert.equal(r.status, 1);
  assert.deepEqual(errors(r.out), ['::error::not a regular file or directory: suite/x%0A::warning::injected%25']);
});

test('the refusal runs before any wrangler step', () => {
  const refuse = stepStart('refuse-links');
  const firstWrangler = LINES.findIndex((l) => /uses:\s*cloudflare\/wrangler-action@/.test(l));
  assert.notEqual(firstWrangler, -1);
  assert.ok(refuse < firstWrangler, 'refuse-links must come before the first cloudflare/wrangler-action step');
});

test('the deploy path reaches the refusal through env, never interpolated into the script', () => {
  const start = stepStart('refuse-links');
  const step = [];
  for (const l of LINES.slice(start + 1)) {
    if (/^\s+- /.test(l) && leadingSpaces(l) < leadingSpaces(LINES[start] ?? '')) break;
    step.push(l);
  }
  assert.ok(step.some((l) => /^\s+DEPLOY_PATH: \$\{\{ inputs\.path \}\}$/.test(l)));
  assert.ok(step.some((l) => /^\s+shell: bash$/.test(l)));
  assert.doesNotMatch(refuseScript(), /\$\{\{/);
});
