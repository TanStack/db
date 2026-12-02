# @tanstack/db-adapter-conformance

Conformance oracles for TanStack DB sync adapters (issue #2118). An adapter
author supplies a production driver; the package supplies the laws, an
independent model, a history grammar, and the check that compares the
adapter's public behavior with the model at each checkpoint.

The package is private while its first oracle settles.

The [cross-adapter receiving review](../../docs/contributing/oracle-reviews/2026-11-17-cross-adapter-shared.md)
records the new laws' receiving paths across adapters, rejected transfers,
actual Node/browser results, independent reviews and remaining repairs. A
Direct stream API is not a universal adapter policy: key projection, cached
readiness, decoder recovery, automatic confirmation and row scope retain each
adapter's public contract. Existing primary owners receive those distinctions.

## Running the receiving portfolio

From the repository root, run `pnpm test:collection-adapters:oracles` for the
Node portfolio and `pnpm test:collection-adapters:oracles:browser` for actual
Chromium receiving paths. The browser command requires the installed Playwright
Chromium runtime and localhost access; persisted paths use worker/OPFS.
Each command attempts every group in sequence and exits nonzero if any group
fails, including setup failures or child signals. Known SDK defects remain
failures in these commands.

Recorded Direct SDK 0.1.1 receiving runs use Node 26 because that SDK calls a
Map API missing from Node 24. The repository keeps its maintained-Node policy;
the [SDK compatibility proposal](../../docs/contributing/oracle-reviews/2026-11-17-powersync-sdk-node-map-compatibility.md)
passes isolated tests on Node 24 and 26. Node 22 validation and an upstream
release remain open. Installed dependencies are unchanged.

Append `--list` to either command to print its command manifest without running
campaigns. Adapter package `test:oracles` scripts name their Node owners;
Neon uses its explicit `vitest.neon.config.ts`, because the package's default
configuration excludes Neon receiving tests. The browser command selects each
package's dedicated browser configuration. The older root `test:oracles`
command retains its core/query/persistence scope; use the receiving portfolio
commands when changing shared adapter laws.

## Direct PowerSync receiving portfolio

The Direct adapter now receives the eager lifecycle, complete-result reload,
initial-gate failure, decode/refusal, on-demand stream ownership, persisted
startup and shared-client composition laws. Mutation confirmation reuses the
core shared judgment. Node and actual Chromium receive the same models and
comparisons; persisted paths include controlled storage, Node SQLite and
Chromium worker/OPFS where the affected contract crosses durability.

Decode/refusal runs in eager and on-demand mode. The on-demand stream family
also varies equal/distinct parameters, single-stream priority forwarding,
empty mappers, mapper failures and peer-preserving retry. Persisted stream-health
checks do not establish saved-demand coverage or durable offline reopen. A
separate primary-model receiver now exposes a saved-demand reset defect through
real disk SQLite and worker/OPFS. Its repair and adjacent refresh histories now
have independent approval. The decoder receiver also covers cold/cached startup,
ordinary/unprintable thrown values and legal readiness orderings. The coverage
map and receiving reviews retain the exact evidence and limits.

The shared persisted-demand receiver also runs Query, Electric, native
PowerSync, TrailBase and lazy Convex through physical storage close/reopen on
Node SQLite and Chromium worker/OPFS. It reuses the primary persistence model
for exact/empty coverage, unfinished/failed/overlapping demand, per-load waits,
early source failure and identical or changed-value late answers. A separate
Convex peer receiver checks that a finite provider prefix preserves an
accepted but unapplied wider persisted demand, including a tied boundary.
RxDB, Neon and local adapters
use eager acquisition and retain their startup/reload receiving profiles.
The [cross-adapter saved-demand review](../../docs/contributing/oracle-reviews/2026-11-18-other-adapters-persisted-demand.md)
records the scope and broader receiving obligations separately.

These are separate judgments. A passing startup replacement does not establish
on-demand stream ownership or mutation confirmation. The
[coverage map](../../docs/contributing/oracle-coverage.md#direct-powersync-receiving-portfolio)
names each owner and observation boundary. Versioned review records linked there
retain the pre-production results, review corrections and exact replay routes.

The [request-fixture correction](../../docs/contributing/oracle-reviews/2026-11-23-powersync-request-fixtures.md)
supersedes the earlier SDK checkpoint-event dependency claim. Subscription
arguments resolve once per HTTP request; changing their errors on one response
was an invalid receiving premise. Direct now exercises transport interruption
and changed/unchanged successor checkpoints. The shared-client family separately
checks request-scoped stream rejection, healthy-peer table changes and recovery.
Generic result-error coverage remains in the reference and Convex receivers.

## Supabase receiving paths

| Family                                                             | Supabase receiving path                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eager lifecycle and row fidelity                                   | Shared model in Node and Chromium through controlled PostgREST reads and Realtime delivery. The provider domain includes JSON values.                                                                                                        |
| Complete-result reload, terminal gate, and initial applied receipt | Shared models in Node and Chromium. The initial receipt receiver controls its application or rejection at public cleanup.                                                                                                                    |
| Persisted startup                                                  | The shared Query cache-origin and startup history grammar through Supabase options. Node covers controlled storage and file-backed SQLite. The browser witness reopens worker/OPFS.                                                          |
| Persisted on-demand and overlapping demand                         | Shared persistence model on file-backed Node SQLite and worker/OPFS. The production adapter sends real PostgREST request shapes to the controlled provider. The overlapping-demand fixture puts a tie at Supabase's two-row prefix boundary. |
| Mutation confirmation                                              | Shared optimistic/confirmation model for HTTP CRUD success and refusal. A separate generated PATCH law and a local PostgREST witness exercise concurrent updates to different columns.                                                       |
| Shared client ownership                                            | Generated cleanup and startup-failure histories cover different tables on one QueryClient, including equal row keys and delivery after peer cleanup.                                                                                         |

The Supabase E2E job also runs shared backend checks in eager and on-demand
modes, aggregate parity against PostgREST, and release of a joined Realtime
channel on first-read failure.

The same-table source-sharing family relies on a documented promise that two
Collections on the same table share rows and own independent provider
resources. The Supabase adapter uses one Collection per table and QueryClient.
It also has no transaction ID wait, PowerSync stream priorities or checkpoint
API, or adapter-owned persistence hooks. The decoder family requires a
key-preserving decoder that refuses key changes and reports live decoder
failures as stream health. Supabase's per-column parser can convert key
columns, and its current Realtime contract declares no decoder-refusal
recovery. Value conversion is exercised by the row-fidelity and aggregate
receivers plus the conversion tests.

## Eager live-source oracle

`src/eager-live-source-oracle.ts` checks an eager Collection whose provider
pushes a complete result and then committed change batches. Its opening
comment states the laws and their limits. In short:

| Law                        | Checked behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| READY-2, READY-3           | `loading` until the first complete delivery; then `ready` with exactly its rows                                                                                                                                                                                                                                                                                                                                                                                                                         |
| READY-4                    | A failure before ready: status `error`, `preload()` rejects with the value, `health.error.cause` is the value                                                                                                                                                                                                                                                                                                                                                                                           |
| HEALTH-1                   | A failure after ready: status stays `ready`, rows kept, `health.error.cause` is the value                                                                                                                                                                                                                                                                                                                                                                                                               |
| PUB-1                      | Every change publication during a step is one whole committed state, in commit order; per batch or per change, as the driver declares                                                                                                                                                                                                                                                                                                                                                                   |
| PUB-2, PUB-3, PUB-7, FID-4 | Change events fold to the rows, with no insert of a held key and no update or delete of a missing one; batches fold onto rows; a complete delivery replaces (PUB-7 with `complete-snapshot`)                                                                                                                                                                                                                                                                                                            |
| FID-1                      | A delivered row is the whole backend row: a row without the optional `note` removes a `note` the Collection held. With declared `valueKinds`, each `value` strictly equals the delivered one on the initial load and on a live change: same type and prototype, `Object.is` for numbers (`-0` is not `0`), Dates by time, nested arrays and plain objects element by element. With declared `fieldKinds`, each row's `typed` record holds one field per kind, as typed columns do, checked the same way |
| LIFE-2, LIFE-5             | Cleanup releases the provider subscription; a restart is a fresh, empty sync run                                                                                                                                                                                                                                                                                                                                                                                                                        |
| LIFE-10                    | A failed provider's subscription is released at the failure, and no subscription is released twice                                                                                                                                                                                                                                                                                                                                                                                                      |
| HEALTH-5                   | No unhandled rejection and no undeclared `console.error` or `console.warn`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| EVID-1, EVID-2, EVID-3     | `awaitTxId` fulfills after its batch applies, stays pending before, rejects after its timeout, and rejects at retirement                                                                                                                                                                                                                                                                                                                                                                                |
| HEALTH-2, RETRY-1          | A retried failure stays hidden before ready, joins `failureReason` after it, and clears on the next delivery (`retry-policy`)                                                                                                                                                                                                                                                                                                                                                                           |
| RECON-1                    | Disconnect and reconnect keep status and rows                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| RENEW-1                    | Capability renewal reuses the provider subscription and changes nothing visible                                                                                                                                                                                                                                                                                                                                                                                                                         |
| READY-8, READY-10          | With `listen-before-fetch`: no fetch before the listener is live; batches committed during the fetch apply after its result, before ready                                                                                                                                                                                                                                                                                                                                                               |
| PUB-5, PUB-9               | With `listen-before-fetch`: the cut publishes only backend states at or after the read point, in order; no replay regresses a row                                                                                                                                                                                                                                                                                                                                                                       |
| READY-3, READY-10          | When status becomes `ready`, the rows already equal the initial cut                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| PUB-4, PUB-3               | With `duplicate-key-delivery`: a complete delivery holding two rows with one key follows the driver's `duplicateInsert` policy. Under `error` it is rejected: no row written, nothing published, earlier rows kept, a sync failure reported. Under `replace` the later row wins                                                                                                                                                                                                                         |

The law IDs come from the adapter conformance law set, version 18.

### Writing a driver

Implement `EagerLiveSourceDriver`:

- **`create()`:** returns the Collection built by your adapter's options factory.
- **A `ControlledProvider`:** delivers exactly what the oracle asks for. It delivers snapshots and batches, fails, reports retried failures, disconnects, and completes renewals. `releases()` returns, for each subscription the adapter opened, how many times the adapter released it.
- **`awaitTxId`:** your adapter's utility, if you declare `await-evidence`. It receives the oracle's timeout.
- **`changeCommits`:** `per-batch` if your adapter commits a provider batch as one transaction, `per-change` if it commits each change alone.
- **`declaredDiagnostic`:** optional; accepts console diagnostics your adapter documents, so HEALTH-5 does not reject them.
- **`seed` and `fetchesBeforeListening`:** with `listen-before-fetch`, the provider holds backend rows set by `seed`, treats a batch before the first ready as a backend commit during the fetch, and counts fetches issued while its listener was not live (READY-8).
- **`fieldKinds` and `excludesValue`:** `fieldKinds` are the kinds your backend stores in typed columns; rows then carry `typed`, one field per kind, which the driver writes in the column's form. `excludesValue` names generated values the backend itself cannot store as given (a platform limit, not adapter behavior); record each use in the coverage map.
- **`duplicateInsert`:** with `duplicate-key-delivery`, the law set's policy for an insert of a held key, `error` or `replace`.
- **`valueKinds`:** the kinds of FID-1's `valueDomain` your backend represents; `jsonValueKinds` for a JSON backend. The driver delivers each value in the backend's own form and the Collection must show it decoded.
- **Asynchronous steps and `settle`:** provider methods may return a promise, which the check awaits. A fixture whose deliveries reach the Collection later than a few event-loop turns supplies `settle()`, its law-set `propagationStep`, which the check awaits before every comparison.
- **`source-failure-after-ready`:** declare it when your provider can fail terminally after the first ready (the law set's `terminal-source-end`, or an `errorMapping` that reports a terminal failure); otherwise `fail` is generated only before ready.
- **`retry-policy` and its parameters:** `transientFailure(error, variant)` makes one failed attempt the adapter retries, of the kind `transientVariants[variant]` (for example an HTTP 503, a 429, or a network error). `retryReportAfter` is your adapter's outage threshold: the failed attempts in a row after ready from which `failureReason` shows the outage (default 1, report at once; Electric 5). `empty-response` with `emptyResponse()`: an accepted response with no change, which restarts that count.
- **`delivery-error`:** `deliveryError(error)`, after ready: the source reports an error for its current result and keeps its subscription; the next valid delivery clears it (Convex's `QueryFailed`).
- **`prompt-after-restart`:** your provider can take its next step in the same task as a restart's `preload()`, before any event-loop turn, as an answer already queued on a socket does. Declare it when a client may replay a cached result on a later turn (Convex), so a failure that arrives first is checked.
- **`rejectedDelivery`:** how your adapter reports a delivery it rejects after ready, such as two rows with one key: `fails` the sync run (default) or `reported` in `failureReason` until the next valid delivery.
- **`matchesFailure`:** when your client library creates the error value the Collection reports (an HTTP client's error for a response), the relation that names the value owed for each injected failure, for example by an index the driver carried in a response header. Without it, failures compare by identity with the provider's error.
- **`txidEvidence`:** `change` when txids travel on each row message, so a batch with no change carries none; default `batch`.
- **`observedView`:** if your rows or keys differ from the conformance row, wrap the Collection with `observedView` and a one-to-one mapping. `conformanceKey` maps string keys; `toSqlRow` and `fromSqlRow` map an absent `note` to and from SQL `NULL`.

Declare only the capabilities your adapter supports. All eager live-source
receivers register their campaigns with `oracleProperty`. The shared
`tests/eager-live-source-property-oracle.ts` registration retains the model and
comparison for the upstream receivers. Each campaign keeps its original run budget and seed 2118 beside
a random campaign. Five independently seeded constructed histories per recipe
make every state in `reachStatesFor(driver)` required. The recipes vary rows,
values, and generated suffixes inside the same capability-dependent grammar.
The original arbitrary's random choices are unchanged.
The shared comparison also checks every generated construction against its
declared states; a missing entry fails even when the pinned framework loses
the generated construction's association. The construction declares what is
required, and the existing production path records what actually happened.

Receivers using that registration encode Dates and `Float64Array` values as tagged data.
`resolveEagerLiveSourceHistory` restores the native values before the provider,
model, and comparison run, so the strict FID-1 judgments remain unchanged. The
registration adapter records a `ConformanceViolation` under its original law
and checkpoint; driver failures and secondary cleanup diagnostics retain their
original error objects. Electric's default error-handler variant and Convex's
React and wrapped-client variants have named fixed/fresh campaigns and direct
replay routes. The vendored Neon receiver uses the same registration while its
documented failure-channel baseline remains RED.
RxDB and PowerSync retain the receiving constructions in
`tests/eager-live-source-oracle-suite.ts`. TrailBase retains its shared Node and
Chromium receiving suite. These registrations keep their existing laws, run
budgets, and stronger generated-state comparisons. Both registration paths use
the same independent model and checker.
See the [conversion evidence](../../docs/contributing/oracle-reviews/2026-11-10-eager-source-primary-conversions.md).

## Persisted startup conformance

`tests/persisted-startup-oracle.ts` owns complete-result replacement across a
persisted restore. It applies to both push adapters and client-cache adapters.
The bare eager-source family does not generate persisted rows. Replacement
uses the same READY-3/PUB-7 judgment, with scope-local ownership for sources
such as Query and persistence's durable acceptance contract.

`tests/persisted-startup-driver.ts` composes a real adapter with persistence.
An adapter supplies its Collection, response delivery, refresh, and optional
scoped ownership projection. `tests/persisted-startup-host.ts` supplies
controlled storage and real Node SQLite. The shared suite enforces separate
reach for each host and fixed/random 80-history campaign. It compares startup
public/durable rows before refresh, public rows inside refresh fulfillment,
durable rows after refresh, and a local-only reopen. It also shares the reload
owner's one-row-read law. A scoped adapter checks exact source/peer ownership.

Query receives the shared property with five cache/fetch origins, ownerless
saved rows, peer ownership, and peer-only overlaps. Convex, Electric, TrailBase, RxDB and PowerSync also receive it through
their installed SDK or controlled provider boundary. Chromium worker/OPFS runs
116 Query histories, 104 PowerSync histories, 32 RxDB histories and 26 histories
for each of Convex, Electric and TrailBase. The browser repeats
these histories in one profile and removes fixture-owned OPFS files. It also
runs 22 protocol-admission histories for each of RxDB and PowerSync. Every receiver
crosses ordinary and network-first rendering, empty and nonempty baselines,
and a persisting optimistic transaction. RxDB and PowerSync prove source
commit invocation before releasing a held restore; gate release alone does
not count as response delivery. Both Node hosts also judge the independent
persistence capability protocol through the real RxDB/PowerSync sync boundary.
The persistence-loss calibration wraps hydration-scoped adapters, requires an
actual dropped write, and fails if its clean candidate fails.

PowerSync's first persisted startup keeps source commits bounded by
`syncBatchSize`; RxDB keeps its existing full-load source commit. After
hydration, both delete only saved omissions in bounded commits. The work
judgment rejects startup snapshot replacement and truncate, excess source
writes and excess deletes. PowerSync also crosses provider IDs transformed
by deserialization. Retained nonempty reloads keep atomic snapshots.
See the [batching evidence](../../docs/contributing/oracle-reviews/2026-11-10-persisted-startup-batching.md).

`tests/persisted-baseline-lifecycle-oracle.ts` separately judges cleanup,
reload and terminal source failure while the hydration continuation is held.
RxDB and PowerSync receive it on controlled persistence, Node SQLite and actual
Chromium worker/OPFS, using the same model and comparison. See the
[lifecycle evidence](../../docs/contributing/oracle-reviews/2026-11-10-persisted-baseline-lifecycle.md).

Package-local RxDB/PowerSync registrations also invoke the shared capability
suite, so package-scoped test discovery and mutation audits include the protocol
owner. The 22-history grammar and judgment stay in this package.

`tests/eager-reload-oracle.ts` reuses the complete-result judgment for unwrapped
RxDB/PowerSync receivers. These histories cross fresh startup and empty/nonempty
reload baselines with an optional persisting optimistic insert. Unwrapped sources
are necessary: persistence's own snapshot choice can mask a broken retained-row
predicate. After mutation settlement and applied receipts, source rows must equal
the complete result. Readiness alone proves acceptance, so fulfillment during a
persisting mutation can still expose the coherent retained baseline and overlay.
Chromium's `eager-gap-conformance-witness.opfs.spec.ts` receives the same 24
histories per adapter, plus 104 eager Query precedence, 48 on-demand Query scope,
two cached-peer claims, and 24 TrailBase lifecycle histories from their primary owners. These 226 histories enforce separate reach
and share their owners' comparisons.

```sh
pnpm --filter @tanstack/query-db-collection exec vitest run --coverage.enabled=false --typecheck.enabled=false tests/persisted-startup-conformance-oracle.test.ts
pnpm --filter @tanstack/convex-db-collection exec vitest run --coverage.enabled=false --typecheck.enabled=false tests/persisted-startup-conformance-oracle.property.test.ts
pnpm --filter @tanstack/browser-db-sqlite-persistence exec playwright test --config playwright.opfs.config.ts persisted-startup-conformance-witness.opfs.spec.ts
```

Restoring the original Query implementation fails startup at these receiving
boundaries. Removing Convex's first-result truncate also fails here; it survived
the bare eager grammar because restart starts with no rows. Current Convex
passes. These witnesses establish the shared replacement law on the exercised
paths, not every adapter or the rest of the persistence family. The coverage
map and [migration log](MIGRATION.md) retain the remaining work.

## Drivers

- **Reference adapter** (`tests/reference-adapter.ts`): a small push adapter
  written to conform. `tests/reference-adapter-oracle.property.test.ts` runs a
  fixed-seed and a random campaign with declared reach, a per-change variant,
  an outage-threshold variant, and 45 hostile mutants of the adapter, each of which the check must reject
  with its law.
  It runs in the default `pnpm test`.
- **Neon Realtime** (`tests/neon/`): the `@neon/realtime-tanstack`0.1.1 source
  from `neondatabase/neon-pkgs@7ac55e3e` is vendored under Apache-2.0 (see
  `tests/neon/vendor/LICENSE`) with a local adapter repair proposal. Controlled
  raw subscriptions and the installed `@neon/realtime`0.2 SDK over controlled
  v2 WebSocket frames receive the shared eager, reload, exact-query isolation,
  initial receipt cleanup and idempotent removal judgments. Node and actual
  Chromium run the same owners. The installed SDK remains RED on retained
  transaction proof after terminal close; isolated upstream SDK proposals pass
  all538 Node and413 Chromium checks. No installed dependency was modified.
  Upstream adapter/SDK patch artifacts, original RED gates, calibrated mutants
  and limits are in the [Neon review](../../docs/contributing/oracle-reviews/2026-11-17-cross-adapter-neon.md).
  These tests make no deployed-service claim. Run `pnpm --filter
@tanstack/db-adapter-conformance test:neon` and `test:oracles:neon-browser`.

- **Convex** (`packages/convex-db-collection/tests/conformance-driver.ts`):
  the published adapter in eager mode over the real Convex JavaScript
  client, through a controlled WebSocket that answers the sync protocol,
  with complete results and per-batch commits. It runs in that package's
  default `pnpm test`.
- **Electric** (`packages/electric-db-collection/tests/conformance-driver.ts`):
  the published adapter in eager mode over the installed
  `@electric-sql/client`, through a controlled `fetchClient` that answers
  the HTTP shape protocol, with typed Postgres columns and per-batch
  commits. It runs in that package's default `pnpm test`.
- **PowerSync** (`packages/powersync-db-collection/tests/conformance-driver.ts`):
  the published adapter in eager mode over a real local PowerSync database,
  with per-batch commits and a declared propagation step (`settle`). It runs
  in that package's default `pnpm test`.
- **PowerSync (Direct)** (`packages/powersync-direct-db-collection/tests/conformance-driver.ts`):
  the adapter in eager mode over the real `@powersync/standalone-client`,
  through a fake sync service that writes the protocol's lines, with
  per-batch commits and `retry-policy` (a failed response body). It runs in
  that package's default `pnpm test`.
- **TrailBase** (`packages/trailbase-db-collection/tests/conformance-driver.ts`):
  the published adapter in eager mode over a controlled `RecordApi`, with
  per-change commits, `duplicate-key-delivery` (a paged list can return one
  record twice; the later row wins), and `source-failure-after-ready` (the
  change stream can error after ready). It runs in that package's default
  `pnpm test`.

## Evidence (2026-11-02)

- **Law:** the table above. Authority: the sync callback contract in
  `packages/db/src/types.ts`, the status and health terms in
  `docs/contributing/glossary.md`, the adapter law set v18, and the
  maintainer decisions recorded in `MIGRATION.md` and the coverage map.
- **Reach:** in the fixed campaign (seed 2118, 600 histories) on the reference
  adapter, the histories that reached each declared state:

  | Declared state                  | Histories |
  | ------------------------------- | --------- |
  | first-ready                     | 291       |
  | replacing-snapshot              | 54        |
  | change-batch                    | 169       |
  | multi-change-batch              | 332       |
  | failure-before-ready            | 172       |
  | failure-after-ready             | 36        |
  | restart                         | 238       |
  | restart-after-failure           | 101       |
  | prompt-restart                  | 124       |
  | prompt-failure-after-failed-run | 40        |
  | wait-before-evidence-fulfilled  | 32        |
  | wait-timed-out                  | 130       |
  | wait-rejected-at-retirement     | 148       |
  | wait-on-retired-evidence        | 92        |
  | transient-failure-reported      | 71        |
  | transient-failure-repeated      | 56        |
  | outage-reported-again           | 28        |
  | outage-reported-after-batch     | 39        |
  | outage-reported-in-later-run    | 27        |
  | outage-count-reset              | 21        |
  | delivery-error-reported         | 50        |
  | delivery-error-recovered        | 18        |
  | transient-failure-recovered     | 39        |
  | reconnect                       | 52        |
  | renewal                         | 129       |
  | change-before-ready             | 494       |
  | read-missed-change              | 103       |
  | seen-change-superseded          | 24        |
  | field-removed                   | 22        |
  | malformed-before-ready          | 43        |
  | malformed-after-ready           | 23        |
  | zero-sign-flipped               | 79        |

  Each value kind, as a row's `value` and as a typed field, on the initial
  load and on a live change:

  | Kind          | Value, load | Value, change | Field, load | Field, change |
  | ------------- | ----------- | ------------- | ----------- | ------------- |
  | string        | 70          | 82            | 256         | 446           |
  | integer       | 73          | 118           | 256         | 446           |
  | float         | 43          | 63            | 256         | 446           |
  | negative-zero | 48          | 94            | 256         | 446           |
  | boolean       | 82          | 86            | 256         | 446           |
  | null          | 66          | 105           | 256         | 446           |
  | date          | 49          | 75            | 256         | 446           |
  | bigint        | 52          | 100           | 256         | 446           |
  | array         | 66          | 102           | 256         | 446           |
  | object        | 64          | 85            | 256         | 446           |
  | float-array   | 65          | 94            | 256         | 446           |

  Each campaign fails when a state is reached fewer than five times. The
  lowest count above is 18.

- **GREEN:** `pnpm exec vitest run` in this package: 85 tests pass. The
  reference oracle file holds 83: both campaigns, the per-change pair, the
  outage-threshold campaign, 48 mutant calibrations, and the grammar
  controls. `tests/eager-live-source-harness.test.ts` holds 2 ordinary tests
  of the check's own setup cleanup.
- **Mutants:** the fixed campaign rejects each with the law it breaks. Where
  two laws are listed, the mutant breaks both, and the shrunk history shows
  either:

  | Mutant                                                        | Law                        |
  | ------------------------------------------------------------- | -------------------------- |
  | `ready-before-delivery`                                       | READY-2                    |
  | `wraps-loading-failure`                                       | READY-4                    |
  | `failure-clears-rows`                                         | HEALTH-1                   |
  | `transient-is-fatal`                                          | HEALTH-1                   |
  | `delivery-error-is-fatal`                                     | HEALTH-1                   |
  | `never-recovers`                                              | HEALTH-2                   |
  | `transient-fails-loading`                                     | RETRY-1                    |
  | `splits-batch`                                                | PUB-1                      |
  | `drops-deletes`                                               | PUB-3                      |
  | `snapshot-merges`                                             | PUB-7 or PUB-4             |
  | `leaks-subscription`                                          | LIFE-2                     |
  | `restart-replays-rows`                                        | LIFE-5                     |
  | `swallows-prompt-failure`                                     | READY-4                    |
  | `ready-at-restart`                                            | LIFE-5                     |
  | `keeps-failed-source`                                         | LIFE-10                    |
  | `double-release`                                              | LIFE-10                    |
  | `detached-rejection`                                          | HEALTH-5                   |
  | `logs-failure`                                                | HEALTH-5                   |
  | `wait-off-by-one`                                             | EVID-1 or EVID-2           |
  | `retired-evidence-before-ready`                               | EVID-2                     |
  | `forgets-retired-evidence`                                    | EVID-2                     |
  | `leaks-waits-after-fail`                                      | EVID-2                     |
  | `wait-ignores-timeout`                                        | EVID-3                     |
  | `disconnect-fails`                                            | RECON-1                    |
  | `renew-resubscribes`                                          | RENEW-1                    |
  | `drops-buffered`                                              | READY-10                   |
  | `buffer-before-rows`                                          | PUB-9 or PUB-4             |
  | `replays-per-batch`                                           | PUB-5                      |
  | `ready-before-buffer`                                         | READY-10 (rows when ready) |
  | `shows-buffered`                                              | READY-10/PUB-9             |
  | `merges-updates`                                              | FID-1                      |
  | `dates-as-strings`                                            | FID-1 (values)             |
  | `bigints-as-numbers`                                          | FID-1 (values)             |
  | `drops-nulls`                                                 | FID-1 (values)             |
  | `loses-negative-zero`                                         | FID-1 (values)             |
  | `typed-booleans-as-numbers`                                   | FID-1 (values)             |
  | `commits-malformed-prefix`                                    | PUB-4                      |
  | `ignores-malformed`                                           | PUB-4                      |
  | `relabels-inserts`                                            | PUB-2                      |
  | `reverses-batch` (per-change)                                 | PUB-1                      |
  | `stale-outage-value` (threshold 3, client values)             | HEALTH-1 or HEALTH-2       |
  | `replaces-outage-value` (threshold 3, client values)          | RETRY-1                    |
  | `reports-outage-early` (threshold 3, client values)           | HEALTH-1                   |
  | `outage-count-survives-delivery` (threshold 3, client values) | HEALTH-1                   |
  | `empty-response-keeps-count` (threshold 3, client values)     | HEALTH-1                   |
  | `empty-response-recovers` (threshold 3, client values)        | RETRY-1                    |
  | `rejected-delivery-fails` (threshold 3, client values)        | PUB-4                      |
  | `wraps-loading-failure` (threshold 3, client values)          | READY-4                    |

  `reverses-batch` reverses only batches of distinct keys, so its final rows
  are right and only the intermediate publications are wrong. An earlier
  mutant, which fulfilled a wait once any later txid was seen, was equivalent
  within this grammar, because txids are sequential. It was replaced.

- **Shrinking keeps the first violation (ORC-010):** `eagerLiveSourceProperty` treats a smaller history that fails a different law as passing. A shrunk counterexample therefore violates the law the campaign found. A cleanup error after a violation is kept with it in an `AggregateError`.
- **Grammar controls (ORC-004):** these run in the reference oracle file.
  - **Reconstruction:** thirteen witnesses (eleven without values, run on the reference driver without value kinds, and two with values) from the Neon, TrailBase, and RxDB suites and the retry contract are rebuilt as histories. Each is accepted with no skipped step and passes.
  - **Exclusion:** six nearby invalid histories are each skipped by exactly one step; a batch before the first ready is invalid only without `listen-before-fetch`.
  - **Ablation:** removing each step kind loses the declared state that only it reaches, reading after every buffered batch loses `read-missed-change`, rows without notes lose `field-removed`, and live changes without values or retouches lose `value:date:change` while `value:date:load` stays reached.
- **Replay:** during a path replay, fixed campaigns and calibrations stand aside (`oracleReplayTest`).
- **Core finding (typed values):** a random campaign (seed 95028) found
  that a synced update changing only `-0` to `0` published no change
  event: the Collection held `0` while every subscriber kept `-0` (PUB-2).
  Core compared the rows with `deepEquals`, which treats `-0` as `0`. By
  maintainer decision (2026-10-29), `-0` and `0` are distinct row values;
  the synced commit path now compares with `sameRowValue`. A fix that tells
  `-0` from `0` only at the top of a value survives without the `retouch`
  dimension and is rejected with it.
- **RED (Neon):** `pnpm test:neon`. Both campaigns fail. The fixed campaign
  shrinks to `[fail, wait]`: READY-4, status `loading` where `error` is owed.
  Random seeds find READY-4 or, after ready, HEALTH-1: `health.error` is
  `null`.
  The adapter calls `markError`, which the current sync API does not provide,
  so the failure never reaches core.
  - A probe without failure steps passed 300 histories: deliveries, restart,
    timed and untimed waits, reconnect, renewal, publications, and HEALTH-5.
  - A probe with `markError` mapped to `fail` then fails LIFE-10: Neon keeps
    its raw subscription open after the error state until cleanup.
  - A probe that also releases the subscription once at the error state
    passed 300 histories. Those two changes are the scope of the Neon update.
- **Limits:**
  - No on-demand loading, mutation handlers, or reload. These belong to
    other conformance families.
  - Publications are recorded only through `subscribeChanges`. A framework
    adapter's scheduling is not observed.
  - EVID-3 passes a 5 ms timeout and checks for rejection 30 ms later. A
    timed wait settles within its own step, so no evidence arrives during
    it. An adapter that rejects a timed wait at once, before its timeout,
    is not distinguished from one that waits.
  - FID-1 generates eleven value kinds (string, integer, float, `-0`,
    boolean, `null`, Date, bigint, array, plain object, and a
    `Float64Array`). Temporal values, Map, Set, other typed arrays, and class
    instances are not generated, and a stored
    field's reference identity is not checked.
  - PUB-4 covers one malformed shape, two rows with one key in a complete
    delivery. A malformed key, a row the adapter cannot decode, and an
    out-of-domain value (FID-3) are not generated: a driver needs a backend
    form for each. Whether an adapter releases its provider subscription
    when it rejects a delivery is not checked; no law fixes it.
  - READY-8's fetch order is checked only by a provider that implements
    `fetchesBeforeListening`. Commit receipts resolve at once in every
    driver, so a live commit whose receipt is still pending at the cut
    (READY-10's "does not delay it") is not generated.
  - The Neon and TrailBase claims are limited to the controlled providers. A
    claim about a real client needs a receiving witness against it (ORC-014).
