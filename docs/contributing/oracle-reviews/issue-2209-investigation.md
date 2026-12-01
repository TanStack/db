# Shared Electric source publication

## Contract and scope

The November 25, 2026 maintainer decision applies to one eager Electric shape
with untagged source changes and a certified shared SQLite source position.
Once a source result is established, re-delivery of an earlier prefix cannot
replace it in SQLite or in a Collection that already exposed it. This includes
an initial snapshot whose delivery was delayed. A genuinely new write in an
overlapping delivery must still apply. An established result may advance by
certified resumption or by a coherent authoritative replacement. Evidence that
the entire callback is already covered permits acknowledging its stream
evidence and continuing on the same stream without a full snapshot.

The [glossary](../glossary.md) defines source progress token identity and
idempotence. [Live-query architecture](../../../packages/db/src/query/live/ARCHITECTURE.md)
states batch partition and the applied order of accepted sync transactions.
Those rules place the decision before accepting rows for publication. The
`#2281` continuity rule still governs inconsistent or legacy persisted source
evidence at startup. Its fallback is a separate obligation.
[Issue #2209](https://github.com/TanStack/db/issues/2209) ·
[Earlier continuity investigation](issue-2281-investigation.md)

The same predecessor mismatch occurs in two legal deliveries. The peer has
applied through position Q. An older callback starting at P may end entirely
inside that prefix. Another callback starting at P may include the first new
write after Q. Dropping the second callback loses that write. Applying changes
from the first callback can roll back a value or reverse row membership. A
retained journal can prove exact endpoints. The currently installed Electric
SDK does not expose a comparator for provider positions and real bootstrap
positions include `0_inf`. A new request from the certified position can ask
the provider for the suffix without ordering opaque tokens in persistence.
[Electric HTTP API](https://github.com/electric-sql/electric/blob/main/website/electric-api.yaml)

## November 25 decision on partial updates

The October 30 survey separates #2209 ordering from #2267 unknown-partial
policy. The November 24 decision authorizes a same-stream skip when the
applied peer prefix proves supersession. The [Electric contract](../../collections/electric-collection.md#cleanup-and-resume-safety)
previously required stop and reset when that proof was unavailable. The
November 25 decision moves the failure cut to the established source
position. A valid overlap keeps its established rows and applies new writes
without an application reload. An invalid partial update at an established
source position still reports a terminal error and publishes none of its
batch. Provider requests, session replacement, and the number of attempts
are implementation choices.
[Survey assignment](https://gist.github.com/KyleAMathews/75bbadfbc449d798c9f0b9691a540406#file-misfits-survey-session-prompts-2026-10-30-md) ·
[Follower decision record](2026-11-24-follower-rotation.md)

The authored forward history starts with a known row at P0. Its first
write partially updates that row, its second deletes it, and its third
reinserts it. A peer applies the first two writes. The only callback with
the reinsertion also contains the earlier partial update. The current
implementation stops at the missing row and loses the reinsertion. Continuing
from the certified deletion would let the provider supply the suffix. The
control presents an invalid partial update at the established deletion
position. That position supplies the authority to surface the unknown-row
error and reject the entire batch.

## Oracle before production changes

The [Node owner](../../../packages/browser-db-sqlite-persistence/tests/multi-tab-electric-oracle.test.ts)
folds one authored provider log. It varies both coordinator roles, restored
and newly started streams, values and membership, close and drain, and
overlap containing either a changed key or a disjoint key. It distinguishes
a separately applied endpoint from an endpoint absent from the journal. It
also presents a provider page without `up-to-date` before completion. Each
tab's raw subscriber fold and callback-time authoritative base are compared in
publication order. The SQLite observer reads one atomic tuple after writer
transactions and compares rows, continuation, and compatibility together.
One construction holds the real writer lock, queues the newer callback, and
delivers the older callback before the writer proceeds. A neighbor delivers
its first page before the writer proceeds and completes that page afterward.
A later write through one stream and actual startup of a new tab exercise
continued progress after stale delivery.

The [Chromium receiving witness](../../../packages/browser-db-sqlite-persistence/e2e/electric-source-prefix-witness.opfs.spec.ts)
uses real PostgreSQL, the Electric SDK, Browser coordination, and OPFS. It
establishes the newer result before releasing the older held response or
snapshot. A provider read waits for the relevant WAL to arrive before the
driver releases an overlapping fetch. The witness verifies the actual
changes, completion control, and journal premise.

On Arca, `run-live-ordering.sh` against the unchanged follower composition
baseline rejected each stale delivery at the source-publication comparison.
Split and coalesced histories exposed `v1` after `v2`. A delayed initial
snapshot exposed `initial` after `v2`. Forward overlap reached the new write
but left incompatible resume evidence (`live-ordering-red-v10.log`).

All seven fixed histories in `ordering-node-v13.log` reported their intended
semantic REDs. In addition to row regression, the queued-writer cases reject
the same rollback when the callback arrives before the write turn or begins
before the newer write and completes afterward. A covered partial page after
deletion stopped before the completing control. A forward overlap across that
deletion lost the new row. Ordinary forward overlap left unusable source
evidence despite matching rows. The same selection included the independent
#2281 startup fixture and #2267 controls. Package TypeScript checks passed.

The latest Node gap-report baseline selected 144 tests in the #2209 property.
Of those, 81 failed and 63 passed (`ordering-red-v15.log`). The baseline
failure blocks the mutation phase. The real Chromium suite completed 35
histories. All 30 #2281 recovery histories and the cold initial forward
overlap passed. The three stale histories and the incompatible resumed
forward result failed at their intended comparisons
(`live-ordering-v14.log`).

The #2281 witnesses initialize a prior incompatible durable cache after
provider advancement. This decouples the startup obligation from #2209's
live rollback. The direct SQLite oracle retains the sticky incompatibility
check when a matching write follows an earlier source discontinuity.

After the November 25 approval, reviewers checked both the valid and invalid
partial-update paths. The Node property uses provider positions independently
of callback partition and peer journal retention. It observes source errors,
raw subscriber messages, durable commits, and pending and subsequent
`awaitMatch` and `awaitTxId` results. The Chromium witness follows the actual
partial update, delete, and reinsertion with every column retained. A separate
fault injects an unknown row into a complete response at the established
deletion position. On unchanged production the legal overlap lost the
reinsertion. The invalid control kept the rows and recorded a reset, but its
pending waits received a generic abort instead of the terminal source error.
Arca logs `law-final-node.log` and `law-final-live.log` record those comparisons.

This investigation currently covers one live shape handle, two racing Browser
tabs followed by a fresh opener, and no optimism. Native Node exercises the
actual writer lock and paged completion race. The Chromium witness exercises
real provider delivery and OPFS without controlling the writer lock. Changes
of shape authority, tagged delivery, and other sync modes need their own
premises. The follower composition sources were unchanged through these runs.

## Production verification

- **Law.** A complete delivery preserves the already-established rows and
  applies the new source writes it carries. An invalid update at its
  established position surfaces the source error and publishes none of the
  invalid batch. The November 25 maintainer decision leaves the provider
  request count and continuation method free. The #2226 reservation law
  still applies to an incomplete stream batch.
- **Reach.** The Node owner records what subscribers receive, what the
  Collection exposes at that callback, and the SQLite rows and source evidence
  read together after each changed commit. The queued-writer construction
  puts both deliveries at the actual writer-lock boundary. The recovery
  construction delays a real committed notice and makes the peer insert a
  row when the recovering tab's SQLite read completes. It then delivers a
  partial update that omits a column from that row. Each of the fixed and
  random seeded campaigns reached this notice cut in five constructed and
  eight generated histories. The Chromium schedules reach the authored
  overlapping log and the invalid completed response through the real SDK.
- **RED.** The selected native run on unchanged production reported 19
  semantic failures and 80 passes (`law-final-node.log`). The real SDK run
  reported six semantic failures and one passing cold-forward control
  (`law-final-live.log`). The first repair candidate read recovery rows and
  their continuation separately. All four refined recovery comparisons
  reached a peer insert between the reads and reported an unseen-row error
  for the valid update (`atomic-red2.log`). The broader campaign also exposed
  a reset-abandoned transaction escaping the new buffering path.
- **GREEN.** Run `pnpm --dir packages/browser-db-sqlite-persistence exec vitest
  run tests/multi-tab-electric-oracle.test.ts --coverage.enabled=false
  --typecheck.enabled=false`. The focused run passed all 87 selected cases,
  including recovery, queued commits, valid and invalid overlap, and
  reset-abandoned transactions (`fix4-node.log`). The Chromium receiver and
  30 independent #2281 startup controls passed all 37 selected cases
  (`fix4-live.log`). The receiving command is `playwright test --config
  playwright.opfs-electric.config.ts electric-source-prefix-witness.opfs.spec.ts`
  with the selection `keeps interleaved Electric publication ordered|recovers
  .*after (empty|disjoint) advancement` and the Electric/PostgreSQL fixture.
  The full native suite passed all 500 tests (`fix4-broad.log`). After adding
  the public reopening check and the retained-field and missing-reach
  calibrations, all 154 selected tests passed (`final-node.log`). The
  repository replay runner passed seed 2209, path `0:0:0:0:0`, unit
  `random seed: peer inserts before the partial update with its notice held`
  (`final-replay.log`). The adjacent SQLite and Electric selections passed
  195 and 111 tests respectively. All seven Chromium histories passed
  again with the public reopening comparison
  (`final-live-serial.log`). The fixture started both OPFS connections
  before releasing the first provider response, after an earlier run
  timed out opening a connection during startup.
- **Mutants.** The clean selection passed 19 tests. Removing the SQLite
  writer fence rewound a durable row and cursor. Dropping overlap lost
  the reinsertion. Aborting before reporting the source error replaced it
  with a generic stream abort. Splitting the recovery rows from their token
  turned a valid patch into a terminal error. Removing the incomplete page's
  reservation let a reset-abandoned delivery change the result. Each failed
  at the public or durable comparison. Arca logs `mutant-*.log` record the
  in-memory Vite source transforms and their outcomes.
- **Limits.** Source admission is enabled for untagged eager deliveries
  using automatic startup and the built-in Browser coordinator. The native
  witness imposes the recovery read race and the SQLite writer queue.
  Chromium receives real SDK traffic without imposing those two exact
  timings. The explicit caller and legacy startup histories exercise the
  separate #2281 rule. Changes of provider handle, tagged delivery,
  on-demand source admission, overlapping client hydration seeds, and
  Electron have no new #2209 coverage.

The repair reuses the ordinary reserved sync transaction for incomplete
batches and the existing atomic resume snapshot for recovery. The broader
test initially folded a manually read baseline with the default subscriber
mode, which filters deletes of rows it has never sent. Its driver now
uses the public `includeInitialState: false` option to ask for every later
change. The invalid fixture now supplies its completing control, which
establishes the position at which the oracle expects rejection. The
reopening witness serves the requested legal provider continuation or a
complete snapshot and judges the fresh Collection's rows and health.

The final combined Browser run passed all 534 tests. It includes late
peer notices, failure during the completing SQLite read, reset-abandoned
page settlement, and retired HTTP or error-handler completion. The full
reach and mutant results are in the [combined-source closeout](2026-11-24-follower-rotation.md#combined-source-closeout-november-25).

The smaller candidate that reused the generic reload followed by a token
read failed the recovery oracle. The writer fence and coherently paired
restore are both exercised by the mutants. The final diff adds 1,101 gzip
bytes to Electric, 2,115 to SQLite persistence core, and 15 to Browser
persistence. The DB package drops 58 gzip bytes and the typical app drops
133. [Follower cluster size record](2026-11-24-follower-rotation.md#shipped-size)
