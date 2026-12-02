# Query startup refusal review

This is a self-review of CodeRabbit review `6120274894` on PR #2500.
The reviewed commit is `830a7a1280070abf02d9b6aecf351d1c72765b54`.
The repair starts from `c260e11dea602ccd52fec1306602e58d650f17af`, whose
production tree equals that reviewed commit. The final validated production revision
is `4c09d36777d2f2bfdbf6ec9f61273212410b7163`. The following evidence-only commit records this revision
without changing production or oracle code.

## Laws and repair location

A failed startup must preserve its original error, release partially admitted
resources and preserve pre-existing cache data. A cancelled source acquisition
retains its abort outcome when maintenance fails. Active eager admission
failure fails the initial Collection load and a waiting refetch. Successful
observer admission releases the startup barrier before the first fetch.

The Collection sync-run lifecycle and initial readiness contract authorize
resource ownership and failure reporting. The Query guide's explicit refetch
contract authorizes waiting for an observer and then the call's own result.
The reference rules do not derive expectations from production branches.

The repair-location judgment is production enforcement for N1–N4 and S1.
The separate CI failure is a production-driver seam, CI1. No model or product
law changes are required.

## Lossless finding ledger

| ID | Review claim | Diagnosis and missing oracle dimension | Repair |
| --- | --- | --- | --- |
| N1, `r4745272196`, minor | Cancellation during a rejecting startup scan receives the scan error. | The source continuation's rejection did not check acquisition ownership or its signal. The owner previously judged run reporting without directly judging source load settlement. | Both maintenance outcomes retire the request and check cancellation at the handoff. Live callers retain the original error. |
| N2, `r4745272203`, major | Eager admission failure after expiry disappears. | Maintenance completion was mistaken for observer admission. The owner lacked key factory and subscription refusals after a successful scan and a waiting public refetch. | Admit synchronously in the maintenance continuation, reject the barrier on admission failure and report it through initial-load failure. Do not wait for the first fetch. |
| N3, `r4745272217`, minor | Cold rollback removes pre-existing unobserved Query data. | The owner distinguished sharing peers but not a cached Query without an observer. | Snapshot existing Query objects and exclude them from failed-bootstrap cache removal. Still destroy the failed observer. |
| N4, `r4745272230`, major | A failed synchronous installation leaves a Collection listener. | The driver observed cache watchers and observers but omitted Collection listener registrations and install-time refusal. | Register the listener only after synchronous setup succeeds. The shared rollback destroys partial observers and releases cache ownership. |
| S1, discovered while challenging N4 | Ordinary eager and warm advanced startup retain observers after the same refusal. | The cold-only driver did not exercise these receiving paths. Twelve additional histories fail before repair. Some refusals also orphan a readiness rejection. | Apply the existing rollback to every synchronous startup path. Admit the main subscription before constructing its readiness wait. |
| CI1, core db-1 | Nineteen IR identity tests fail with unknown built-ins. | Their driver called the internal evaluator after cold registration moved to public entries. | Invoke public `compileExpression`. Preserve the independent denotation model, histories and all comparisons. |

All four raw review items are actionable and repaired. The review body repeats
the same four items and adds no capped or minor finding list. S1 and CI1 remain
separate from those raw items. No item is deferred or treated as a design change.

The reviewer found four real enforcement gaps at precise await and admission
boundaries. Its suggestions preserve successful startup semantics. Its proposed
N4 cleanup handoff would add machinery that moving listener registration avoids.
The review did not cross the same law with ordinary eager and warm advanced
startup. Hire recommendation: yes, with a broader receiving-path challenge.

## Independent judgments and grammar

`query-db.ownership.sync-start-refusal` enumerates 48 histories. Four exercise
validation refusal. The other 44 cross ordinary eager, cold advanced and warm
advanced startup, new or cached Queries, memory or Node SQLite where persistence
applies, and the presence of a peer sharing the actual Query. Refusal occurs at
key generation, bootstrap subscription, installation subscription or import.
Its 24 declared states each have two witnesses, with and without a peer.

The model computes the resources that belong to the refused start from these
history facts. A failure before sync returns leaves no mount or write context.
An import or installation failure after sync returns retains its returned run's
mount until cleanup. Both release partial listeners and observers immediately.
Existing cached data and peer observers survive. Observations include cache
entry existence, so a leftover empty Query cannot look like complete cleanup.

`query-db.retention.startup-scan-refusal` enumerates 32 histories with one witness
per declared state. It crosses storage host, eager or on-demand startup, active
or retired run, live or aborted request, source or persisted-wrapper entry point,
and scan or post-scan admission refusal. The scan reads through the actual
storage host. The driver supplies identical expired retention metadata at the
source boundary, then holds the actual scan. Source load outcomes are observed
directly because persisted restore has its own fallback settlement policy.

The smallest distinguishing histories retain a peer, cached data without a
peer, a live caller receiving a scan error and an aborted caller receiving an
abort. Removing those dimensions would admit broad cache deletion, blanket
abort errors or blanket original errors. Removing warm and ordinary eager
receivers would admit a cold-only rollback. A refusal after successful
maintenance distinguishes admission failure from a scan failure. A retired run
must not report a later failure. These are legal histories. Negative subscriber
counts and malformed observer interfaces are outside the grammar.

## RED, GREEN and mutant evidence

Before production edits, both extended owners ran on unchanged `c260e11de`:

```sh
pnpm --filter @tanstack/query-db-collection test \
  tests/ownership-settlement.oracle.test.ts \
  tests/reload-housekeeping-oracle.test.ts \
  --coverage.enabled=false -t 'sync-start-refusal|startup-scan-refusal'
```

The ownership histories expose twelve failures for lost cached data and leaked
Collection listeners. The final source-path scan run exposes ten failures:
four eager admission refusals and six cancelled or retired source loads.
Logs: `/tmp/db2492-830-startup-red2.log` for ownership and
`/tmp/db2492-830-scan-red-final.log` for the final scan driver.

Before broadening production rollback, the additional ordinary eager and warm
advanced histories expose twelve retained-observer failures. They also record
three unhandled readiness errors. Those errors corroborate partial admission
failure but are not counted as oracle kills. Log:
`/tmp/db2492-830-warm-eager-red3.log`.

The two repaired owner files pass 170 tests. The wider Query DB suite and final
production mutations are recorded with the final revision below. The core IR
identity driver reproduces all 19 CI failures locally before its import change.
Its existing 41 checks then pass, including corrupted-trace calibrations.
The identity, ordinary identity and replay files together pass 216 checks.

## Guide audit and limits

- ORC-001–003: the accepted lifecycle, cancellation and refetch contracts drive
  small independent history-to-observation models. Prose beside each model
  explains its resources, production path and observation cuts.
- ORC-004–005: the finite grammar reconstructs each review trace and nearby
  sharing, cache, cancellation, retirement and admission controls. Both real
  persistence hosts reach the relevant source boundary before comparison.
  Inputs supply the needed signal, ownership and error identity at that cut.
- ORC-006: production mutations and the existing identity corrupted-trace
  controls challenge the same comparisons. Results appear below.
- ORC-007: these changed owners use bounded enumeration. Seed and shrink-path
  campaigns do not apply. The unchanged generated identity laws continue their
  fixed and random campaigns and replay interface.
- ORC-008–009: the model retains only history facts that change a promised
  observation. Async installation refusal retains a returned sync run, unlike
  synchronous refusal before return. The prose explicitly maps that distinction.
- ORC-010: observations precede final driver teardown. The driver disarms the
  injected refusal and retires recorded observers during teardown. RED evidence
  distinguishes resource assertions from secondary readiness errors.
- ORC-011: no concrete shared semantic classifier is used by model and driver.
  Native storage is another receiving path for the same judgment, not another
  model. No additional independent formulation is claimed.
- ORC-012–015: this record identifies the exact repair revision, finite scope,
  distinguishing adjacent histories, observations, mutations and per-path reach.
  All enumerated declared states meet the framework's enforced reach minimum.
- ORC-016: every history uses the shared model, driver and comparison. No
  separate unit expectations were added to oracle files. The CI driver repair
  changes neither the identity model nor its comparisons.

These are finite startup claims with one failed run, one retained entry and
controlled provider results. The SQLite receiver proves real storage scans and
source adapter handoff under injected refusal. It does not establish arbitrary
SQLite failures, cross-process ordering, browser transport retry or arbitrary
user callback programs. The source continuation comparison does not redefine
persisted-wrapper fallback. Successful startup, disabled refetch, application,
retention expiry and cleanup remain covered by the neighboring owners.

## Final validation

The final Query DB suite passes 7,737 tests with two expected failures across
91 files. The two expanded owner files pass 170 tests. Identity and replay
coverage passes 216 checks, distribution coverage passes 854 checks, and Query
DB TypeScript passes. Changed-file lint and whitespace validation pass.

| Production mutant | Intended comparison result |
| --- | --- |
| Omit cancellation retirement on rejecting maintenance | Six source load outcome violations |
| Discard eager admission failure reporting | Four Collection status/refetch outcome violations |
| Remove the existing-Query rollback exclusion | Nine cache-preservation violations |
| Register the Collection listener before admission | Twenty listener-resource violations |
| Roll back only cold startup | Twelve observer/cache-resource violations |

Each mutant produces comparison failures without setup failures, timeouts or
unhandled errors. Each uses the normal source driver and model through these
commands, with only its described semantic mutation:

```sh
pnpm --filter @tanstack/query-db-collection test \
  tests/ownership-settlement.oracle.test.ts \
  tests/reload-housekeeping-oracle.test.ts \
  --coverage.enabled=false -t 'sync-start-refusal'
pnpm --filter @tanstack/query-db-collection test \
  tests/ownership-settlement.oracle.test.ts \
  tests/reload-housekeeping-oracle.test.ts \
  --coverage.enabled=false -t 'startup-scan-refusal'
```

The first command judges cache, listener and rollback mutations. The second
judges cancellation and admission reporting. Logs are the corresponding
`/tmp/db2492-830-mutant-*.log` files. Restoring production returns both owners
to GREEN. These experiments reject the reported errors and a cold-only repair.
They do not prove every possible callback schedule.

The final size command is:

```sh
pnpm size:compare --base e265879e4 --exact-base \
  --packages db,react-db,query-db-collection --files
```

The eager app is 256,639 raw bytes, 83,165 gzip bytes and 73,105 Brotli bytes.
It saves 4,099 raw bytes against the checkpoint, preserving the 4 KiB target.
Lazy chunks total 38,103 raw, 13,762 gzip and 12,645 Brotli bytes. The eager raw
size equals the parent even after these repairs: normal variables replace
array wrappers around the cache sets, and subscription admission no longer
needs a temporary readiness promise. Tests and contract documentation account
for the added proof machinery. Package and lazy totals remain separate from
the common app's eager transfer cost.

Loss audit: four raw items = four fixed-now, zero deferred or confirmed-open.
S1 and CI1 are also repaired. The latest external review covers `830a7a128`.
It does not review this repair. This record establishes bounded local evidence,
not a green-CI or whole-PR readiness verdict.

Validated source blobs: `query.ts` is
`f9d634395f19b63aa74e111eb66e5ee6cc354b13` and `query-sync.ts` is
`148a2b677531f3851a7fd095793d6f43f02906f6`.
