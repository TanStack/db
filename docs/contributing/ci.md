# PR CI

The PR workflow runs nineteen test jobs independently. Each job builds its
selected packages and their workspace dependencies before running tests.
Builds retain pnpm's dependency order; package tests run without that
ordering. The DB jobs run one Vitest process with two workers. A package job
runs its entries as Vitest processes of one worker each, at most four at a
time, in the order that `scripts/ci-tests.mjs` lists them, with each output
line prefixed by its entry.

| Group | Scope |
| --- | --- |
| `db-1`, `db-2` | Two Vitest file shards of DB, excluding the type oracles |
| `db-3` | The DB type oracles |
| `ivm-offline` | IVM and offline transactions; explicit test-source typechecks and dependency version checks |
| `sqlite-core` | SQLite persistence core |
| `sqlite-adapters` | Browser, Node, Electron, Cloudflare, React Native, Expo, Capacitor, and Tauri persistence |
| `frameworks` | React, React Router, Preact, Solid, Vue, Svelte, and Angular |
| `collections-1` to `collections-7` | Electric, Query, PowerSync, PowerSync Direct, RxDB, TrailBase, Convex, the adapter conformance package, and the shared E2E suite container |
| `lint-rules` | The oracles of the repository scripts (`scripts/*.property.test.js`) except lint scope: run budgets and the release and publish scripts. The release workflow does not run this group. |
| `lint-scope` | The lint hooks' scope oracle, whole: its file-wide reach ledger counts the histories of one process. The release workflow does not run this group. |
| `unit-test-ratchet`, `unit-test-ratchet-calibrations`, `unit-test-ratchet-histories` | The unit-test ratchet's oracle: its fixed-seed and random-seed units, its calibrations, and its other histories. The release workflow does not run these groups. |

`scripts/ci-tests.mjs` owns the package assignments. An entry runs a package's
remaining test files, one named file, or one part of a named oracle file: its
fixed-seed units, its random-seed units, or every other test. A file whose
other tests alone outlast a job splits them in two: its calibrations, and its
other histories. Each package with a test script has exactly one
remaining-files entry, so a new test file runs without an edit, and a named
file runs whole once, or once in each part of one of those two partitions.
The script rejects an assignment that breaks these rules. When adding a
package with tests, assign it to a group and keep the workflow matrices in
`pr.yml` and `release.yml` in sync if adding a new group.

Every job stays under 10 minutes, and jobs are packed to about 9 minutes.
Pack by measured file and part times from a recent run: each entry's end line
gives its time, and the job's last lines list every entry with its time.
Split an oracle file into its parts when one file outlasts a job's budget, and
list the longest entries first.

Do not pack by hand. `scripts/ci-partition.json` holds each group's measured
entry seconds, and `scripts/ci-partition.py` asks OR-Tools CP-SAT for the
assignment with the lowest balanced load for each job count, then simulates
the runner's list schedule and flags jobs over budget:

```sh
uv run --quiet --with ortools --python 3.12 scripts/ci-partition.py
uv run --quiet --with ortools --python 3.12 scripts/ci-partition.py --group collections --jobs 7
```

Update the seconds from the latest run before solving, copy the chosen
assignment into `scripts/ci-tests.mjs` with the seconds as trailing comments,
and record the run and the before-and-after job times in the CI duration log,
TanStack/db#2509. A file whose one part still outlasts a job is split by
property into two wrapper files that register from the same suite, as the
PowerSync batch-decode oracle is.

Each workflow's final job runs `scripts/ci-job-durations.mjs`, which prints
every job's run and queue time against the budget and raises a workflow
warning for each job over it, so the pull request that pushes a job over
budget sees it in its own run.

Run a group locally after installing the locked dependencies:

```sh
node scripts/ci-tests.mjs check
node scripts/ci-tests.mjs build collections-1
node scripts/ci-tests.mjs test collections-1
```

The DB jobs retain coverage and typechecking. They write distinct Vitest blob
reports, which the final `Test` job merges into the full DB coverage and test
report. That job first requires both test matrices to succeed. Failure,
cancellation, or a skipped matrix cannot produce a successful aggregate check.
Other packages retain their existing coverage and typecheck configurations.
Oracle campaigns and their run budgets are unchanged.

The E2E workflow has three suite groups, one Electron group and eight receiver
groups. The suite groups are browser/SSR/Query (including the optional
Electric suites), Node persistence with the OPFS fairness suite and the
Electron example check, and Cloudflare/mobile persistence. The `electron`
group runs every Electron E2E file. Each builds its dependencies once. Individual suites retain their
serial execution where a shared database requires it. The receiver groups,
`adapter-browser-1` to `adapter-browser-8`, run the adapter oracle Chromium
receivers of `packages/browser-db-sqlite-persistence` as `receiver` entries of
`scripts/ci-tests.mjs`, and the TrailBase Chromium receiver of
`packages/trailbase-db-collection` as a config entry, one at a time, with the same remainder rule as the
package jobs: a new receiver runs in `adapter-browser-3` without an edit. Each
receiver group should finish in about 30 minutes, and none over 35.

The follower-composition receivers (`adapter-browser-7`, `adapter-browser-8`
and the Electron E2E files) are real-host runs of oracles that Node already
runs at full budget. Decision by Kyle Mathews (GitHub KyleAMathews),
2026-12-22: each PR runs them with a small budget, and the nightly workflow
runs the full campaigns. Decision by Kyle Mathews (GitHub KyleAMathews),
2026-12-23: the real-host receivers may declare a reduced set of states and
calibrations; some tests are better than no tests, they just have to be
fast. A PR runs one base per constructed history and a pairwise cover of a
receiver's constructions (`withRealHost` and `realHostBudget` in
`packages/db/tests/real-host-budget.ts`): every value of every choice, and
every pair of values that occurs together, in at least one kept
construction, plus every construction that a one-off calibration needs. A
calibration repeated once per construction keeps one instance. Fixed
histories and generated runs are unchanged; determinism units follow the
kept constructions. The Node owners keep their full matrices. At PR size the
Electron E2E files take about 17 minutes and the two receiver groups about
1,750 and 1,330 seconds (Arca Arclet, prebuilt pages). The `real-host-chromium`
and `real-host-electron` jobs of `.github/workflows/oracle-nightly.yml` run
the same receivers with `TANSTACK_DB_ORACLE_RUNS_MULTIPLIER=5`, which restores
the framework's five bases, every construction and calibration, and runs five
times the generated budget. The
Chromium receivers use prebuilt pages; `TANSTACK_DB_CHROMIUM_DEV_PAGES=1`
serves the dev-server module graph instead. The final
`Run E2E Tests` check requires all groups to succeed. Superseded runs are
cancelled per PR. Existing Electric and mobile-runtime enablement conditions
still apply.

Preview publication and compressed-size comparison run independently. The size
job compares DB and React DB in one pass, building the required dependencies
at both the PR head and base. Its commands must exist on the base revision too;
a build script introduced only by a PR cannot be used for this comparison.

The target is completion within five minutes, including setup, builds, and
report aggregation. Measure job execution and queue delay separately, and track
both workflow creation-to-completion time and total runner minutes. Before this
split, 30 successful PR runs from October 2–5, 2026 had a Test median of 12:39
and P95 of 13:25, excluding queueing. These baseline measurements do not prove
the new workflow meets the target; use hosted runs to tune the slowest group.
