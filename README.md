# workflows

Reusable GitHub Actions workflows (`workflow_call`) — the CI patterns every
repo sources instead of re-porting. Battle-tested in
[dollyVision](https://github.com/nothingfortune/dollyVision); templated by
[base](https://github.com/nothingfortune/base).

**Versioning:** every release gets an immutable semver tag (`v1.1.1`) and a
GitHub release; `v1` moves to the newest `v1.x.y`. Callers pin the release's
commit SHA with its tag as a comment — `@<sha> # v1.1.1` — and Dependabot
bumps them. It reads the tag to title the PR ("from 1.1.0 to 1.1.1") and to
classify it as patch, minor or major; a commit with no semver tag gives an
untitled, unclassified SHA-to-SHA bump. These are GitHub Actions bumps, so
the shared auto-merge holds them for a human either way (see
[Dependabot auto-merge](#dependabot-auto-merge)).

## Choosing the runner

Every callable workflow takes a `runner` input: `runs-on` as JSON, either one
label or an array of labels. It defaults to `"ubuntu-latest"`, so existing
callers are unchanged. To use a self-hosted runner, pass the labels explicitly;
if that runner is unavailable the job then waits in the queue instead of
silently falling back to GitHub-hosted runners:

```yaml
jobs:
  check:
    uses: nothingfortune/workflows/.github/workflows/ci.yml@<sha> # v<X.Y.Z>
    with:
      runner: '["self-hosted","linux","x64","build-rig"]'
```

A single label is still JSON, so it needs its own quotes: `'"my-runner"'`.

## Fetching history in CI

`ci.yml` checks out only the tip by default (`fetch-depth: 1`). A caller whose
`npm run check` needs the commits a change adds, such as a secret scan over
the pushed range, passes `fetch-depth: 0`:

```yaml
jobs:
  check:
    uses: nothingfortune/workflows/.github/workflows/ci.yml@<sha> # v<X.Y.Z>
    with:
      fetch-depth: 0
```

## Releases

Releases are automatic. On every push to `main`, `release.yml` runs
`scripts/next-version.mts` over the commits since the last semver tag and,
when a release is due, tags it, moves the major tag and publishes the release
with generated notes.

A release is due only when a commit touches a releasable path: a **callable**
workflow (one with `workflow_call`) — the contract consumers pin — or the
integrity engine (`engine/src/**`, its committed build in `engine/dist/**`, and
the root `package.json`). Engine tests, the lockfile and this repo's own CI,
scripts or docs never release, so consumers get no Dependabot noise from them.
The commit type sets the level:

| Commit | Release |
| --- | --- |
| `type!:` or a `BREAKING CHANGE:` footer | major (`v2.0.0`; starts the `v2` tag) |
| `feat` | minor |
| `docs`, `chore`, `ci`, `test`, `style` | none |
| anything else (`fix`, `build(deps)`, `security`, no type, …) | patch |

An unrecognised type errs toward releasing; deleting a callable workflow
counts as touching it. The highest level among the commits wins. The rules
are tested in `scripts/next-version.test.mts`, which `npm run check` (via
`self.yml`) and `release.yml` both run.

Releases run one at a time. When merges land faster than releases finish,
GitHub drops all but the newest waiting run, and that run releases every merge
since the last tag as one version. The major tag only moves forward: re-running
an older release republishes it but leaves `v1` on the newest release.

## Fleet report

`node scripts/fleet-report.mts` reads every non-archived source repo in
`nothingfortune` and `hestiamediagroup` (or each `--owner` you pass) with your
`gh` login and prints a table. It shows each call to a shared workflow, the
release it pins, and whether that release is current, behind, unpinned
(`@v1`) or not a release at all. It also lists repos whose workflow file has
the same name as a shared workflow but never calls it, which is usually a
copy that has stopped getting fixes, and repos that call nothing.
`--strict` exits 1 when anything needs attention. It runs locally because
reading private repos in other orgs needs your token, not a workflow's.

## Integrity engine

`integrity check` finds broken references, dead code and import cycles in a
consumer repo. It runs the repo's own knip three times (default, `--production`,
and a dedicated `--include cycles --production` pass for import cycles) and adds
its own check for paths that do not exist.
It writes `build/integrity/report.json`. In GitHub Actions it also appends a
step summary and emits `::error`, `::warning` and `::notice` annotations. The
engine is built from `engine/src/` into the committed `engine/dist/`, and
`npm run build:check` fails when the two differ.

`integrity check --root <dir>` analyzes another directory. The engine needs
knip `>=6 <7` installed in the consumer (it is a peer dependency) and Node 22
or newer.

### Rules

| Rule | Finds | Severity |
| --- | --- | --- |
| REF-001 | A broken reference (an import that does not resolve) | error |
| REF-002 | An unlisted dependency | error |
| REF-003 | A path that does not exist, named in a `package.json` script, a `knip.json` `entry` or `project`, or a workflow `run:` or `uses: ./` line (`run:` paths in a callable workflow are not checked) | error |
| DEAD-001 | An orphaned file | warning |
| DEAD-002 | An unused export, or an unused `exports` or `imports` subpath in `package.json` (knip's `subpaths` type, new in knip 6.46) | warning |
| DEAD-003 | An unused dependency | warning |
| DEAD-004 | Code reachable only from tests (a file or an export) | warning |
| CYC-001 | A circular dependency | warning |

REF-003 skips git-ignored paths and does not check globs or negated
(`!`-prefixed) `knip.json` entries. In this release a REF-003 false positive has
no suppression yet (suppressions arrive in phase I2), so `observe` mode is the
only outlet. CYC-001 comes from knip's `cycles` issue type, which the engine
enables in its own pass.

Do not put `include` or `exclude` in `knip.json` to turn issue types on or off:
they change which types knip reports and can remove REF-001 and REF-002 from the
run. In particular, do not use `include` to enable cycles; the engine already
does. Confidence (high for every rule except
REF-003, which is medium) is reported but never decides whether a finding
blocks. In `enforce` mode errors and warnings block and info never does.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Pass, or `observe` mode |
| `1` | Blocking findings |
| `2` | Analysis failure, invalid config, an unknown knip issue type, a usage error, or an internal error |

### Adoption

1. Add the engine to `devDependencies` and a script. Pin the commit SHA:

   ```json
   {
     "scripts": { "integrity": "integrity check" },
     "devDependencies": { "@nothingfortune/workflows": "github:nothingfortune/workflows#<sha>" }
   }
   ```

2. Put `npm run integrity` in your `check` script in place of `knip`.
3. Keep `knip.json`. Mark production entries with `!` (for example
   `"src/main.ts!"`) so the `--production` pass sees them.
4. Git-ignore `build/`, where the report is written.

Dependabot should bump the pin like any other dependency. That is expected but
not yet confirmed: it is verified after the first release that carries the
engine.

### Modes

By default the engine runs in `enforce` mode. To report without failing, add
an `integrity.json` at the repo root:

```json
{ "mode": "observe" }
```

`observe` never blocks, so the exit code is `0`, except that the conditions
behind exit code `2` still exit `2`. The only keys allowed are `$schema` and
`mode`; anything else is an invalid config.

## The workflows

| Workflow                    | What it does                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`                    | The gate: `npm ci` + `npm run check`, least-privilege.                                                                |
| `scope.yml`                 | Doc-only classifier: outputs `doc_only` = `true`/`false`/`unknown`; callers gate jobs with `if:` and pick the fail direction.|
| `e2e.yml`                   | Playwright vs the BUILT app; draft-skipped; dormant (no-op) until the repo has a `playwright.config.*`.               |
| `deploy-design-preview.yml` | Static design suite → Cloudflare Pages; main = production, branches = previews; project auto-named `<repo>-design`. Refuses symbolic links and special files in the deploy path; wrangler pinned (see below). |
| `dependabot-automerge.yml` | Auto-merges Dependabot npm patches, minors and dev-dependency majors; holds everything else for a human (below).      |

## Deploying the design preview

`deploy-design-preview.yml` checks the deploy `path` before wrangler runs.
The job fails, with an error naming each path, when `path` is missing, is
not a directory, or has a symbolic link as itself or a parent, or when
anything under it is neither a regular file nor a directory. Wrangler
follows links when it uploads, so a committed link to a runner key or a
token file would otherwise publish the target to a public Pages URL.

Wrangler itself is pinned with the action's `wranglerVersion` input, and
`npm run audit` (INV-8) fails if a wrangler step loses the pin. Dependabot
bumps the action's SHA but cannot see a version inside `with:`. Whoever
reviews a Dependabot bump of `cloudflare/wrangler-action` sets both
`wranglerVersion` values to the output of `npm view wrangler version` in
that PR. A Cloudflare security advisory for wrangler is bumped the same
way, without waiting for Dependabot.

## Dependabot auto-merge

`dependabot-automerge.yml` turns on GitHub's auto-merge for a Dependabot PR
only when all of these hold:

- the PR's ecosystem is in the `ecosystems` input, which defaults to
  `'["npm_and_yarn"]'`;
- the update is a patch or minor, or a major of a development-only
  dependency;
- the PR changes nothing under `.github/`, whatever its ecosystem.

Anything else gets one comment saying why it is held, and an auto-merge
that an earlier run enabled is turned off. A run that fails, times out
or is cancelled before its decision completes (metadata, the file listing, or
`jq` missing on a self-hosted runner) turns auto-merge off too; a merge
decision is never undone. GitHub Actions and Docker bumps
change code that runs with the repo's own permissions, and the PR's required
checks run that new code, so a passing gate proves nothing about them.

**Breaking default change.** Before this policy, patches and minors
auto-merged in every ecosystem; now GitHub Actions and Docker bumps wait for
a person. It ships as a minor release: no caller has to change anything to
keep working, the change only holds more PRs, and a minor lets each caller's
current auto-merge take the fix. A caller that wants another ecosystem back
opts in with fetch-metadata's ecosystem name:

```yaml
jobs:
  auto-merge:
    uses: nothingfortune/workflows/.github/workflows/dependabot-automerge.yml@<sha> # v<X.Y.Z>
    with:
      ecosystems: '["npm_and_yarn","docker"]'
```

Opting in `github_actions` still holds every bump under `.github/`, which
covers workflow files; it would let through only an action bump outside
`.github/`, such as a composite `action.yml` elsewhere. A malformed `ecosystems` value fails the job. The
decision runs in the `decide` step, and `scripts/dependabot-automerge.test.mts`
runs that step's script over a table of cases.

## Caller snippets

Each workflow's header comment carries its full caller snippet — copy from
there (they stay current with the workflow). The shape:

```yaml
name: CI
on: { push: { branches: [main] }, pull_request: }
# PRs cancel their superseded runs; every push to main gets its own group.
concurrency: { group: "ci-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}", cancel-in-progress: true }
jobs:
  check:
    uses: nothingfortune/workflows/.github/workflows/ci.yml@<sha> # v<X.Y.Z>
```

Callers own **triggers** and **concurrency**; this repo owns the jobs.
The Cloudflare workflow additionally needs the two repo secrets named in its
header, passed explicitly: `secrets: inherit` is rejected for a required
secret when the caller is in another org.

## Conventions carried by these workflows

- Gates run against the **built artifact**, never dev servers or stale
  local state.
- The e2e job skips on drafts — run the reviews-done gate as
  `DRAFT_SKIPPED_CHECK=e2e` so a draft-era skip can't ride into a merge.
- Dormancy over deletion: workflows self-activate when a repo adopts the
  capability (Playwright config, design path) — fresh clones stay green.
- This repo's own PRs run the shared workflows through `self.yml`.

## Security invariants

These workflows run **with each consumer's secrets, inside each consumer's
repo**. One bad commit here would land on every project at once, so the repo
enforces eight structural invariants in CI (`npm run audit`, run by
`self.yml`). `actionlint` proves the YAML is *correct*; this proves
it is *safe*.

| Rule | Invariant | Why |
| --- | --- | --- |
| INV-1 | No `pull_request_target` | Runs with a write token against fork-authored code |
| INV-2 | Every action pinned to a 40-char SHA | A tag is mutable; whoever controls it controls what runs with your secrets |
| INV-3 | No `secrets.*` inside a `run:` block | In `with:`/`env:` a secret is handed to a process; in `run:` it is interpolated into a shell, where one added `curl` exfiltrates it and log masking can be defeated by encoding |
| INV-4 | Every stored secret referenced is **declared** in `workflow_call.secrets` | The guard that survives `secrets: inherit` — inherit hands over *all* of a caller's secrets, so the real limit is what this code may name, and adding a name becomes a reviewable diff |
| INV-5 | No environment dumps (`printenv`, bare `env`, `set -x`, `toJSON(secrets)`) | Spills every value the job holds into the log at once |
| INV-6 | Explicit top-level `permissions:` | Without it the job inherits the repo default, which can be write-all |
| INV-7 | No untrusted `github.event.*` interpolated into `run:` | Titles, branches and comment bodies can carry `$( )`; read them via `env:` so the shell never parses them |
| INV-8 | Every `cloudflare/wrangler-action` step sets `with.wranglerVersion` to an exact version | The SHA-pinned action otherwise installs whatever `wrangler@4` is newest, so the code holding the Cloudflare token changes under a fixed pin |

Run locally:

```bash
node scripts/audit-selftest.mts          # proves the auditor can fail
node scripts/audit-workflows.mts .github/workflows
```

`scripts/fixtures/` holds one deliberately-broken workflow per invariant. The
selftest asserts each is caught **and** that every invariant has a fixture, so
a rule cannot silently rot into a no-op — a guard that only ever passes is
indistinguishable from no guard. Fixtures named `ok-*.yml` hold spellings a rule must
accept, so a rule cannot pass by flagging everything. (Both bugs found while writing it were
false-negative/false-positive bugs in the auditor itself, caught by these
fixtures: INV-1 missed the inline `on: pull_request_target` spelling, and
INV-6 flagged `permissions: {}` — the *most* restrictive setting — as missing.)

### For consumers

Prefer passing secrets explicitly over `secrets: inherit`:

```yaml
secrets:
  CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
  CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

`inherit` forwards **every** secret the calling repo holds, so a repo that
later gains an unrelated token silently widens what it hands over. INV-4 means
this code can only ever *name* declared secrets, but explicit passing caps the
grant at the source. Always pin the `uses:` reference to a commit SHA.
