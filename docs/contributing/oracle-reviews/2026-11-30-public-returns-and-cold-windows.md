# Public returns and cold window operations

## Reviewed revision and contract

This record evaluates CodeRabbit review `6122081418`, submitted against
`e606de8015339dff9e766e31b6fdf79cbb5de49f`. Evaluation started at
`a670d26334598772f84c7c89b8bda90fe618b6ad`, a formatting-only successor.
The implementation revision is `d66777f36c23ceaf69352f5c8896efe643665e26`. Earlier evidence
in `2026-11-30-cold-receivers-and-startup-ownership.md` remains historical.

Public inferred return types are part of the package surface. A minified
consumer must read their declared field and method names. The public compiler
signature supplies this authority. It includes nested result types, not only
the four fields named by the review.

A window operation joins every required acquisition through publication.
`getWindow()` describes the settled window. Import failure and cleanup cannot
follow a premature success. The live-query architecture's **Atomic window
publication**, **Cleanup**, and approved cold initial cut supply these laws.
Explicit window moves do not inherit the synchronous *initial* observation cut.

Refused Query startup releases its own resources and preserves peer ownership.
An oracle that claims this cut must observe resources before its final teardown.
The architecture's ownership law and Query Collection lifecycle supply authority.
Oracle harnesses retain primary failures, distinguish cleanup errors, and release
resources under ORC-010. ORC-013 and ORC-015 require distinguishing observations
and actual path reach.

## Experiments before production changes

The joint plan covered all ten review items before individual production repairs.
Only tests, history drivers, and registrations changed during this gate.

- `evaluators.cold-public-ir`: source passed **615** checks. The built receiving
  comparison failed **12** histories at `compilerSurface`. Four required result
  fields and the nested identity methods were absent under their declared names.
- `ordered-runtime.window-startup`: unchanged production failed **16** cold
  histories at the immediate cut. It returned literal success and advanced the
  reported window while the public rows remained empty. The warm controls passed.
- The expanded Query startup and maintenance owners passed the ordinary paths.
  They exercised real Query Core and memory/native SQLite before product edits.
- Five deliberate wrong implementations all passed the old tests: omitted WHERE
  reconciliation, omitted ordered-page evaluation, replacement of the prepared
  observer, omitted Collection-listener disposal, and a defaulted wire receiver.
  The improved comparisons rejected all five, as detailed below.

The draft window model initially demanded synchronous explicit warm moves.
The architecture excludes those moves from its initial synchronous cut. The
corrected model permits coherent synchronous or asynchronous completion. This
correction preceded production changes. It did not change a product law.

Representative commands, run from the worktree root:

```sh
pnpm --filter @tanstack/db test tests/query/compiler/cold-public-ir-oracle.test.ts --coverage.enabled=false
pnpm --filter @tanstack/db test:dist tests/query/compiler/cold-public-ir-oracle.test.ts
pnpm --filter @tanstack/db test tests/query/ordered-runtime-startup-oracle.test.ts tests/collection-index-value-oracle.test.ts --coverage.enabled=false
pnpm --filter @tanstack/query-db-collection test tests/ownership-settlement.oracle.test.ts tests/reload-housekeeping-oracle.test.ts tests/query-sync-bindings.test.ts --coverage.enabled=false -t 'sync-start-refusal|startup-scan-refusal|runtime dependency|runtime receiver|enabled property'
```

## Enforcement and measured reach

The cold receiver owner retains **613 enumerated histories** plus its calibration
and reach checks. Every opcode/Query DB receiving path has three operand
witnesses, except division's two non-null inputs. WHERE reconciliation removes a
matching direct row after an empty provider result and preserves a nonmatch.
Ordered loading separately records a nonenumerable leading-value getter read.
The public compiler receiver also inspects required result names and identity
methods through the built package. Row results remain separate observations.

The window owner enumerates **24 histories**, each reaching its declared state
once. They cross actual cold/warm module delivery, module success/refusal,
literal/Promise provider answers, cleanup, and one/two superseding moves.
At the immediate cut it compares the return kind, rows, and settled window.
A second cut holds provider delivery after successful import and checks that
operations remain pending. Each fulfillment observes its completed public rows
and settled window. Refusal and retirement compare their own outcomes. Two
corrupted traces reject early success at those two held cuts.

Startup refusal now has **81 histories**. Eight new `install options` histories
preserve the old failure timing. Separate `install subscribe` histories fault an
actual subscription on the prepared observer. Each ordinary declared state has
two peer variants. Constructor-adoption states each have one witness. Observer
identity establishes fixture path reach, not a new public reuse requirement.
Maintenance refusal retains **40 histories** and observes active deferred eager
listeners before cleanup. No eager history claims a cancelled acquisition.

The cursor capability owner has **eight histories**, four per native/bare reader.
Numeric boundaries are absent or 1/2/3. An independent expression interpreter
checks continuation and equality at the adjacent values around each bound.
A missing capability can still fail before local delivery or acquisition.

## Item audit

All eight inline findings, the outside-diff finding, and the nitpick remain
separate. Each technical claim is confirmed and each action is `fixed-now`.

| ID and source | Claim and repair | Durable evidence |
| --- | --- | --- |
| R1 `4746711730` | Public inferred compiler-result fields were renamed. Traverse checker-resolved inferred returns, nested generic arguments, and returned class surfaces. Preserve private-member and underscore-manager boundaries. | Twelve built public-result histories fail before the repair. Reinserting `childCompilationResult`, which the receiving test does not name, fails the scanner. |
| R2 `4746711745` | WHERE receiver rows did not distinguish skipped reconciliation. Return an empty provider result with matching/nonmatching direct rows. | The omitted-reconciliation mutant changes from survival to **80** `subsetRows` failures. |
| R3 `4746711756` | Ordered receiver IDs did not prove expression evaluation. Observe a leading-value read separately. | Omitted ordered-page recording changes from survival to **80** `orderedEvaluation` failures. |
| R4 `4746711764` | Cleanup could mask a load error and skip client clearing. Use `withOracleCleanup`. | A harness test injects both failures, checks the original cause and secondary error, and counts client clearing. The old driver fails it. |
| R5 `4746711769` | Warmup occurred outside teardown after storage/mock acquisition. Enclose the complete setup and preserve every cleanup diagnostic. | Four injected warmup failures retain the original import cause, remove the mock, and close actual memory/SQLite storage. These are harness-fidelity observations, not product mutant kills. |
| R6 `4746711777` | Installation refusal could occur before subscription. Distinguish option evaluation from an actual prepared-observer subscription attempt. | Replacing the prepared observer changes from survival to **eight** failures at the subscription observation. |
| R7 `4746711785` | The positional wire parser accepted defaults/rest/nonidentifier receivers. Require plain identifiers. | Four malformed syntax controls and the valid enabled alias pass. The enabled-default production mutant fails the wire check. |
| R8 `4746711791` | Final cleanup hid a deferred Collection-listener leak. Observe active disposers before cleanup. | Omitted deferred disposal changes from survival to **14** listener-count failures. |
| R9 outside diff, `collection-subscriber.ts:572-574` | Cold window moves ignored loader startup. Retain startup as an operation participant, then use existing acquisition/refinement tracking. | Original code fails **16** cold histories. All **24** repaired histories and both early-success calibrations pass. |
| R10 review nitpick | Cursor presence did not prove its bound or relation. Compare independent continuation/equality meaning at adjacent values. | `gt` changed to `gte` fails all **three** native boundary histories. The early-refusal and absent-boundary controls remain. |

**Sibling S1:** The inferred-return scan also found subscription methods and
subscription option names that the old map renamed. The same public-surface
repair protects them. It does not expand compatibility for `_sync` internals.

The optional removal of `trackLoadPromise`'s automatic operation attachment
survived the window histories: `loadMoreIfNeeded` independently attaches the
loader promise. This experiment is not counted as a kill or a general proof
that the automatic attachment is redundant. Production retains both paths.
The original window defect and both early-success corruptions fail their
intended comparisons.

## Production weight

Public protection initially left only **3,281 raw bytes** saved, below the
user's 4,096-byte requirement. The build now distinguishes actual property
spellings from local variable bindings when checking rename collisions.
Source-parser calibrations cover declarations, reads, quoted/computed keys,
constructor properties, enums, and destructuring. `check:mangle` runs them.
An explicit `--compact` refresh assigns the shortest private names by use in
the typical eager app, then by total use. It follows static chunk imports.
Ordinary cache updates preserve established assignments.

The complete scalar compiler table also removes one-use compiler bindings and
wrappers. Kernels, evaluation order, and the full cold opcode domain stay the
same. Existing scalar owners passed **741 checks before** this refactor and
**1,356 afterward**, including cold receiving histories. No new mutable
registration or provenance machinery was added.

```sh
pnpm size:compare --base e265879e4 --exact-base --packages db,react-db,query-db-collection --files
```

| App output | Raw | gzip | Brotli |
| --- | ---: | ---: | ---: |
| Exact checkpoint | 260,738 | 84,248 | 74,052 |
| Repaired eager app | 256,590 | 83,005 | 73,643 |
| Eager change | -4,148 | -1,243 | -409 |
| Repaired lazy files | 37,840 | 13,729 | 12,584 |

Tests, the rename cache, source-parser checks, and this contract record grow
separately from shipped app bytes. Source compiler code removes 115 lines and
adds 31. The window repair adds one pending-start reference and uses existing
operation tracking. Public names remain intact to meet the size target.

## Verification and guide audit

- Final distribution: **1,176** passing checks.
- Ordered lifecycle/work/readiness/pagination: **1,802** passing checks.
- Final ordered/index owners: **68** passing checks, including two new controls.
- Scalar/cold owners: **1,356** passing checks after the table refactor.
- Minified public API: **113** error names, metadata, rows, and live updates pass.
- Production errors: **265** literals, with 22 shared literals, checked in ESM
  and CommonJS production/development bundles.
- Core and Query DB TypeScript checks use `--noEmit --rootDir ../..` to include
  the existing cross-package receiving fixtures. Both pass.
- Typed changed-file ESLint passes with existing warnings and no errors.
  Mangle validation and its source-parser calibrations pass.
- Full Query DB: **7,789** passing checks and the same **two expected failures**,
  across 95 files, with no type errors.
- React window, infinite-query/conformance, and production-bundle receivers:
  **1,591** passing checks across five files, with no type errors.
- SSR bundle exclusion and positive transport controls pass for ordinary,
  Suspense, and infinite React hooks.
- `pnpm lint:changed`, final pre-commit oracle checks, and typed ESLint pass.
  No lowered or removed run budget is reported.

ORC-001/002: authorities appear above and beside the models. Expectations use
scalar calculations, legal lifetime facts, adjacent-point cursor semantics,
and complete-window publication, not production classifiers.
ORC-003/009: each owner keeps contract/model/grammar/driver/check prose together
and uses glossary terms. Observer identity is explicitly a path guard.
ORC-004/008/013: cold versus warm, held versus delivered provider, retirement,
supersession, cached/new/peer ownership, and adjacent numeric bounds distinguish
legal outcomes. Warm module refusal is excluded because warmup already succeeded.
No new lifecycle state machine or model transition copies production internals.
ORC-005/014/015: real core/Query Core/native SQLite and built-package receivers
run before the repair. Every enumerated declared state has measured reach.
The held host and provider cuts use actual delivery and acquisition events.
ORC-006: the original failures, five newly killed mutants, inclusive-cursor
mutant, unsafe nested rename, and corrupted traces supply separate sensitivity
checks. The automatic-attachment survivor is reported separately.
ORC-007: new sources are bounded enumerations. Existing scalar fixed/random
campaigns and their run budgets remain unchanged.
ORC-010: both receiving cleanup and complete startup setup retain primary errors
and run all registered teardown steps. Fault injections exercise those claims.
ORC-011: no new plausible shared semantic fault lacks an independent formulation.
The cursor interpreter, complete-window rule, and scalar references differ from
production's compiler/loader machinery. Browser network fidelity is unclaimed.
ORC-012/016: this versioned record preserves evidence and item accounting.
New harness/source-parser examples live in ordinary test files. Oracle controls
use the shared model, driver, comparison, and registration.

**Limits:** finite opcode values, numeric cursor bounds, bounded startup/peer
histories, one/two window moves, and controlled host/provider refusals. This is
not a browser network-delivery, multi-process persistence, arbitrary-callback,
or full-workspace verification claim. No oracle run budget or accepted product
law was narrowed. No raw review item remains deferred or confirmed-open.

**Reviewer assessment:** hire for this review. All ten claims were technically
accurate, and five concrete mutation ideas exposed old false greens. The two
product defects warrant priority over the harness maintainability findings.
Proposed fixes were useful without requiring a product-law change.

**Loss audit:** 10 raw items = 10 `fixed-now`; zero in every other disposition.
Sibling S1 is also repaired. Review completion and local checks do not establish
whole-PR readiness. CI must run on the new head before that separate verdict.


## Build identity

All four measured package source fingerprints match the final implementation
and the minified build stamps. Documentation-only follow-ups do not change them.

- `db`: `daa24be069b383486f134e5b3ae2cf365a516b544526f41626bc7ca1258366f2`
- `db-ivm`: `0e3d7570ae2ae8ecd50f39a8c4a2f3116978906ab574bf0b96d9ee1debf75dd2`
- `react-db`: `98e6a798753e92241dcb5a97637872cb75fe3b9a88899d99af5324e84312c065`
- `query-db-collection`: `39256b2c72c938a6574ee045dd24eda20cfaa490d46fcdf00a677465c9673cc6`
