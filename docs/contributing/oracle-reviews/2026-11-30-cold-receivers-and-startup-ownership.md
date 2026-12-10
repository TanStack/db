# Cold receivers and startup ownership review

Reviewed head: `2b9ec749a61cf21cbe8970722ffc86f0e930fbb3`.
Validated implementation: `8d22497c18a8fd1400f96371ce8b60a193752df2`.

The user requested Fable at high effort with Claude Code's built-in
`code-review` skill, followed by `evaluate-review`. The provider reported
`system.ai.claude-fable-5-1`. The skill ran with
`high 2500 --max-findings all`. Its twelve findings became F1–F12 below.
Fable's verification added F13–F15 and refined several original claims.
CodeRabbit review [6120825846](https://github.com/TanStack/db/pull/2500#pullrequestreview-6120825846)
contributed R1–R4, including its body-only cache finding.

## Laws, experiments, and enforcement

No product-law change needs a decision. The repairs enforce existing receiving,
ownership, and invariant contracts. Internal optimization records and `_sync`
members remain implementation details.

| Law and authority | Missing distinction | Original experiment | Repair and enforced boundary |
| --- | --- | --- | --- |
| Supported function IR has the same meaning at public receivers before a builder runs. Authority: public IR/evaluator APIs, `SubscribeChangesOptions.whereExpression`, `currentStateAsChanges`, and Query DB subset options. | The cold owner compiled received IR before trying subscriptions. It never started with a received subscription, snapshot, or Query DB request. | Extended `evaluators.cold-public-ir` failed 313 of 615 checks on unchanged production: 162 new core receiver histories and 151 adapter histories. The latter reached scoped direct-row reconciliation and ordered-page compilation. | One complete, private table resolves every built-in opcode. Mutable registration, per-expression provenance, public constructor proxies, and duplicate adapter registration are removed. The expanded comparison checks direct values and received rows at each receiver's settlement. |
| Parent-route input needs its compiler capability before a graph can execute. Authority: architecture, Route-context transport, and AGENTS invariant admission rule. | Only valid public routing was exercised. | Four internal missing-capability histories failed the extended owner. Public and complete internal controls passed. | Compile admission rejects the contradiction. Public legacy parent streams still receive their capability through the public wrapper. |
| An ordered boundary reaches acquisition as a cursor, or fails before local delivery and acquisition. Installed indexes have metadata and events. Authority: snapshot/index APIs, architecture Ordered requests, and invariant admission. | Missing reader and constructor capabilities had no witness. | Missing constructor capability failed two histories. A corrected cursor history, using boundary 2, rejects cursor loss while its native-reader control passes. | A missing cursor capability rejects before publication. Index capability and metadata are checked before build/installation. No-boundary readers remain supported. |
| A failed startup releases its own partial resources and preserves existing/adopted Queries. Authority: Collection sync-run ownership and Query DB readiness/refetch contracts. | No constructor refusal after physical Query creation; deferred admission observed error reporting but not observers/cache before teardown. | The two extended startup owners failed 13 histories on unchanged production: five constructor cache leaks and eight deferred admission violations. All constructor-time peer-adoption controls passed. | Default/build/track the physical Query before observer construction. The deferred failure reuses admission rollback and removes installed listeners before reporting. Comparisons retain original error identity, caller settlement, observers, cache data, mounts, watchers, and direct-write admission at their existing cuts. |
| Fractional keys lie strictly between valid bounds; equal/reversed bounds contradict the request. Authority: replaced `fractional-indexing` contract and helper promise. | No equal/reversed input dimension. | All 78 invalid bound pairs failed on unchanged production. The other 91 pairs matched the former library. | The helper throws for `a >= b`. The former dependency remains a development-only compatibility reference. |
| Cold unindexed ordered startup may cross a turn; warm literal-true startup retains its synchronous cut. Authority: 2026-11-28 architecture decision. | The broad owner read production's loaded-module flag without guaranteeing a cold history. | Four controlled delivery histories pass independently of test order. Two corrupt observations are rejected. | `ordered-runtime.initial-cut` holds/releases actual module delivery and observes immediate and settled public rows/status. Existing authorized broad comparisons remain intact. |

The first temporary Query DB receiving attempt failed dependency resolution.
It is setup failure, not RED evidence. A package-local receiving driver fixed
the path before production changed. The first cursor model incorrectly treated
an inclusive tie boundary as exclusive. Boundary 2 makes the intended row 2
control valid. Removing the guard from the corrected receiver fails exactly its
bare-reader boundary history. These corrections preserve the product laws.

The startup grammar crosses ordinary eager, cold advanced, warm advanced,
constructor/subscription refusal, new/existing cache, and surviving owners.
Deferred refusals additionally cross memory and native Node SQLite maintenance.
An external Query Core observer can adopt a newly created Query during the
throwing constructor callback. Cleanup must preserve that actual observer/data.
Cancellation is generated only where a signal reaches an acquisition.


Original RED commands, before production edits:

```sh
pnpm --filter @tanstack/db test --coverage.enabled=false tests/query/compiler/cold-public-ir-oracle.test.ts
pnpm --filter @tanstack/query-db-collection test --coverage.enabled=false tests/ownership-settlement.oracle.test.ts tests/reload-housekeeping-oracle.test.ts -t 'sync-start-refusal|startup-scan-refusal'
pnpm --filter @tanstack/db test --coverage.enabled=false tests/query/subquery-user-value-oracle.test.ts -t public-parent-routing
pnpm --filter @tanstack/db test --coverage.enabled=false tests/collection-index-value-oracle.test.ts -t runtime-metadata
pnpm --filter @tanstack/db-ivm test --coverage.enabled=false tests/operators/fractional-index-oracle.test.ts
```

The same owners run for GREEN. The cursor receiver and all restoring mutants
also run as separate selected comparisons. The logs retain commands, counts,
and the intended checkpoint; runtime or setup errors are not counted as kills.

## Reach and sensitivity

All new properties are bounded enumerations. They execute every grammar member
and use the framework's required reach checks. No random run budget decreased.

| Oracle | Measured reach |
| --- | --- |
| `evaluators.cold-public-ir` | Three operands per opcode/first receiver, with two non-null divide operands in each Query DB receiver. Separate states name every opcode × receiver. The grammar contains 613 histories plus framework checks. |
| `subquery.public-parent-routing` | Four routed histories for each public, complete internal, and missing internal entry; one ordinary control per entry. |
| `collection-index.runtime-metadata` | Two each for direct constructor, factory, and missing runtime. |
| `collection-index.cursor-capability` | Two native and two bare readers, each with and without a boundary. |
| `ordered-runtime.initial-cut` | Two cold and two warm module-delivery histories. |
| `ivm.fractional-key-bounds` | 1 fully open, 12 open-left, 12 open-right, 12 equal, 66 reversed, and 66 strict intervals. |
| `query-db.ownership.sync-start-refusal` | 73 histories. Existing refusal states have two peer controls; five constructor-time adoption states each have one witness. Actual runtime entry determines warm/bootstrap reach. |
| `query-db.retention.startup-scan-refusal` | 40 histories. Every storage/mode/retirement/cancellation/refusal/path/cache state is reached once. Eager states explicitly say no acquisition. |

Production mutants reached the comparisons and failed as follows:

| Wrong design | Result |
| --- | --- |
| Remove the `gt` compiler from the complete table | 33 cold receiver comparisons fail. |
| Admit a parent stream without its runtime | Four routing admission comparisons fail. |
| Drop the cursor-capability guard | One bare-reader boundary comparison fails; five selected controls pass. |
| Restore optional metadata installation from the reviewed head | Two index admission comparisons fail. |
| Restore swapped/equal fractional bounds | 78 bound comparisons fail. |
| Omit deferred admission rollback | Eight resource comparisons fail across both storage hosts. |
| Track a constructor's Query only after successful construction | Five new-entry cache comparisons fail. |
| Delete new Queries even after an external observer adopts them | Five adoption comparisons fail before teardown. |
| Remove speculative on-demand runtime priming | The old owner accepts eight falsely warm histories. The improved phase observation rejects all eight. |
| Swap same-typed binding slots | The source wiring check rejects the different producer/receiver names. |
| Reinsert mangling for a property used by an imported distribution fixture | The mangle check rejects `valueExtractorForRawRow` and names `ordered-source-loader-support.ts`. |

The complete distribution run also detected a sibling of F4. Scanning only test
entry files omitted their imported fixtures. A newly generated map then passed
the scan while 84 distribution checks failed. The scanner now follows transitive
test imports. The same 1,176 distribution checks pass after regeneration.

## Lossless finding ledger

Each row preserves the original finding and its proposed cure. Technical
validity, PR action, and durable value are separate judgments. Severity reflects
the verified boundary, including deliberate invalid collaborator inputs.

| ID | Claim / proposed cure | Technical verdict | PR action | Durable value |
| --- | --- | --- | --- | --- |
| F1 | Cold Collection filtering rejects received IR. Register at public boundaries. Raw skill also named pooled residual/order compilation and subscription line 1733; Fable added Query DB WHERE/order paths. | Confirmed high for Collection and Query DB receivers. Line 1733 compiles only a PropRef. Pooled public input is a BaseQueryBuilder, whose reviewed constructor already registered all built-ins; the raw downstream warning was broader than its demonstrated trace. | `fixed-now`: one complete compiler covers internal/public evaluation. | Received-first dimensions protect each confirmed receiver. The broader pooled suite protects unchanged partition behavior without claiming the raw warning was reproduced. |
| F2 | Parent stream without `parentRuntime` silently becomes an ordinary join. Throw. | Confirmed invariant gap, not a demonstrated ordinary caller failure. | `fixed-now`: reject at compile admission. | Public/internal complete/missing capability grammar and route comparisons. The old cache unit fixture now uses the public legacy boundary, with unchanged assertions. |
| F3 | A bare IndexReader loses its cursor. Throw before work. A constructor can also install an index without metadata. | Confirmed cursor loss; constructor case is a collaborator contradiction. | `fixed-now`: validate each capability before publication/installation. | Independent cursor-conservation and index-admission comparisons, with valid native/no-boundary controls. |
| F4 | Mangler duplicates and omits a dist test list entry. Derive its inputs. | Confirmed source/config gap. | `fixed-now`: runner and scanner import one list; scanner also follows fixtures. | Future imported fixtures receive protection. See S1 below. |
| F5 | Cold shim duplicates retention parsing. Share the parser. | Confirmed duplication, no current semantic disagreement. Both reject string `expiresAt`; the proposed future divergence is hypothetical. | `fixed-now`: one small shared parser. | Both decisions consume the same immutable record without duplicate allocation or advanced-runtime imports. |
| F6 | Many positional bindings permit same-type swaps. Use a named object, allegedly already covered by mangling. | Confirmed wiring hazard. The existing mangler covers core DB, not Query DB objects, so its byte claim was unsupported. The repaired wire has 73 bindings; the review estimated about 95. | `fixed-now`: preserve the compact private wire authorized by issue #2492 and check producer/receiver names with the TypeScript parser. The deliberate same-type swap fails. | Structural wiring enforcement closes the stated silent-swap mechanism without shipped state. Prepared-observer and watcher input slots already have different types. |
| F7 | Three explicit evaluator registrations duplicate public registration; two compiler contracts are easy to confuse. Remove or document. | Confirmed. | `fixed-now`: all registration calls and both special internal exports are removed. | Adapters use the same complete compiler. Fresh persistence builds verify the removed export has no remaining consumer. |
| F8 | `fractional-indexing` is a dead runtime dependency. Remove it and the lock entry. | Confirmed production dependency is unused. | `fixed-now`: move it to development dependencies and update the importer lock record. | Keep the independent former-library reference used by the new oracle. |
| F9 | Ordered callbacks compare the generation read immediately before comparison. Capture earlier, or call the scheduler directly. | The generation equality was vacuous. The holder already fences retired subscriptions. The helper also checks active sync state, which a direct scheduler call would lose. | `fixed-now`: capture generation at subscription creation and retain the helper's active-state checks. | Clear ownership fencing, with existing retirement/startup laws and explicit cold/warm receiving histories. No newly reproduced stale-publication bug is claimed. |
| F10 | Fractional helper swaps reversed bounds and accepts equal ones despite its compatibility promise. Throw or revise the comment. | Confirmed invalid-bound behavior. | `fixed-now`: reject contradictions, preserve every valid reference key. | All 169 bounded pairs and an independently corrupted-key calibration. No claim that TopK legally produces contradictory bounds. |
| F11 | `devBuild` has three identical definitions. Share it. | Confirmed duplication. | `fixed-now`: one internal core export, a Query DB re-export, and a direct React import. | Existing production/development error checks validate the shared gate. |
| F12 | Eager unindexed queries omit OrderByOptimizationInfo. Raw review suggested missing window information/tests; Fable found no result/work contract violation. Cite authority. | Internal optimization changes, while the graph still owns the window. Architecture explicitly permits eager unindexed sources without a loader. Existing row tests cross auto-index modes; eager full-source laws preserve the synchronous cut. | `accepted-design`: no new performance or loader-object promise. | Record the distinction between public rows/window behavior and internal optimization metadata. No expectation was weakened for this review. |
| F13 | Cold IR grammar omits received subscription-first histories and public wrapper ownership. | Confirmed enforcement/ownership gap explaining F1. | `fixed-now`: expand the primary owner and its `owns` paths. | Same model checks all new receiving paths. |
| F14 | Broad ordered comparison reads production's runtime cache, with cold reach dependent on test order. Declare/drive cold startup. | Confirmed reach gap under an already approved asynchronous cold cut. | `fixed-now`: explicit held/released delivery owner with cold/warm states and two calibration kills. | Preserve the existing law while proving both sides at immediate and settled observations. |
| F15 | Mangled `_sync` members retain original names in declarations. Warn about out-of-repo internal calls. | Declaration/runtime names differ on unsupported internal managers. This is not a supported public-member compatibility claim. | `accepted-design`: mark `_sync` explicitly `@internal` and retain public-member protection. | The PR states the internal API limit. Public distribution/minified checks remain required. |
| R1 | Deferred eager refusal can retain an attached observer. Release it before reporting. | Confirmed by post-maintenance constructor/subscription resource observations. | `fixed-now`: reuse admission rollback. | Cached/shared/adopted controls preserve neighboring ownership laws. |
| R2 | Warm reach is only an input label. Measure runtime entry. | Confirmed false-green instrument: eight cold histories passed the old warm claim. | `fixed-now`: observe actual entry and compare the refusal phase. | The no-priming mutant now fails all eight histories. |
| R3 | Eager cancellation labels describe no acquisition. Remove the false reach. | Confirmed grammar/classification error. | `fixed-now`: cancellation varies only on on-demand requests and uses the actual signal. | Eager scan/retirement controls remain; eager duplicates do not inflate cancellation evidence. |
| R4 | A throwing QueryObserver constructor can leave a new empty Query forever. Track/remove only unowned new entries. | Confirmed with infinite cache retention and constructor-time external adoption controls. | `fixed-now`: record physical identity before construction, preserve observers and pre-existing entries on rollback. | Five startup receivers and independent Query Core adoption close the exposed ownership gap. |
| S1 | Imported dist fixtures escape the scanner even when entry lists agree. | Newly exposed build-integrity sibling of F4. | `fixed-now`: transitive scan and regenerated map. | An unsafe-map mutant fails the scanner before build; full distribution comparisons pass. |

Raw accounting: **19 = 17 fixed-now + 2 accepted-design**. The separately found
S1 is also fixed. No finding is deferred or left confirmed-open. These totals
describe the review audit, not a general proof of PR readiness.

## Oracle audit and limits

ORC-001/002: laws come from the cited APIs/architecture and mathematical bound
relation. Direct scalar calculations, prior-library compatibility, resource
ownership, and permitted observations supply judgments independently of the
implementation. No production semantic helper computes expected rows.

ORC-003/009/016: the owners explain their laws, grammar, observations and cuts
beside code. Fixed cases use the same comparisons. Query DB entry-phase facts
are host observations of runtime entry, not replacement model semantics.
The binding wiring test is an ordinary source-configuration check.

ORC-004/008/013: each grammar reconstructs the reported counterexample. Removing
receiver-first, constructor/subscription phase, cache-owner, or capability
dimensions loses its distinguishing witness. Native/no-boundary, no-parent,
cached/peer/adopted, and strict/open-bound neighbors prevent narrow cures.
The enumerations reject unrelated invalid combinations: eager cancellation has
no acquisition, constructor peer adoption requires constructor refusal, and the
adapter's WHERE histories use non-null expressions satisfied by its provider.
Model distinctions persist because changing the next admission/release changes
the owed observation. No accepted model policy changed to match production.

ORC-005/010/014: the cold driver resets modules and invokes actual public
receivers. Query DB uses one package instance and a real QueryClient. Native
SQLite supplies maintenance/storage while controlled callbacks supply refusal.
Observations precede teardown where ownership matters. Cleanup retains primary
failures. No browser network delivery or arbitrary cross-process index claim is
made. The earlier Chromium evidence remains historical, not a rerun here.

ORC-006/015: measured states and assertion-producing mutants appear above.
Two cold/warm corrupted traces also test the observation cuts. ORC-007's random
campaign requirement does not apply to these finite enumerations. Existing
generated campaigns and budgets remain. ORC-011 has no named shared semantic
fault requiring another model; valid fractional bounds already use a separate
implementation. ORC-012 evidence is this record plus the executable owners.

The bounds are finite: one startup refusal, one retained entry, bounded peers,
27 scalar opcodes with three operand cases, and thirteen fractional bounds.
The claim excludes arbitrary user callback programs, browser chunk transport,
multi-process persistence, malformed fractional strings and custom alphabets.
It does not infer source completeness, network cancellation, or elapsed-work
guarantees from successful rows. No known reachable in-scope counterexample
remains in these boundaries.

## Reviewer assessment

**Hire Fable as a reviewer.** It supplied an executed public counterexample,
identified the oracle history that hid it, and distinguished invariant failures
from ordinary-path bugs. Its follow-up correctly reduced confidence in F12.
Its best findings were cold receiver compilation and fail-fast boundaries.

Some proposed cures needed correction. Named Query DB properties do not use the
core mangler. Calling the scheduler directly would discard active-state checks.
Some raw paths were PropRef-only or already admitted by a public builder.
The review did not verify size, all startup resources, the full refactor, or
browser delivery. Those limits prevent using the review alone as a release gate.

CodeRabbit's four comments were accurate. R1/R4 exposed different construction
cuts of one ownership law, and R2/R3 identified false-green test evidence.
The combined oracle plan found the failures before production repairs.

## Final verification and size

Commands and results for the final implementation:

- `pnpm --filter @tanstack/query-db-collection test --coverage.enabled=false --maxWorkers=2`: **7,772 pass, two expected failures**, 93 files, after fresh persistence builds.
- `pnpm --filter @tanstack/db-ivm test --coverage.enabled=false --maxWorkers=2`: **1,460 pass**, 59 files.
- `pnpm --filter @tanstack/db test:dist --maxWorkers=2`: **1,176 pass**, seven files, with transitive fixture protection.
- Broad core `tests/query`: **25,217 pass and one fixture failure**. After changing that fixture to the public compiler, its containing file passes in the **169-check** cache/replay/index/startup rerun. The final changed cold/index/startup instruments pass **651 checks**.
- Broad React: **7,715 pass and three standalone-transform failures**. The direct-import adjustment is verified by all **five** development/production-bundle checks. The other React assertions remain unchanged.
- SQLite cold received-predicate owner: **20 pass**, seven unrelated tests filtered.
- Core test-program and Query DB `tsc --noEmit`: exit 0.
- Typed ESLint: no errors, with existing/style warnings. `pnpm lint:changed`, the staged oracle hook, and mangle check pass with no oracle reports or lowered budgets.
- `pnpm test:minified-db`: 113 error names, index metadata, query rows and live updates pass. `pnpm test:production-errors`: 265 literals, including 22 shared values, retain development messages and erase production text in ESM/CommonJS.
- Exact checkpoint size comparison: `pnpm size:compare --base e265879e4 --exact-base --packages db,react-db,query-db-collection --files`. Measured build fingerprints match all four contributing packages at the implementation revision.

The reported full runs are distinguished from their targeted successful reruns.
The full workspace test command was not run.


The React suite also found that the standalone warning-module transform tried
executing a newly added, unused re-export without a module loader. React's actual
consumer now imports the shared gate directly. The warning module stays focused
on its standalone warning policy, and the existing assertions remain unchanged.

The first full Query DB run exposed a stale persistence distribution that still
called the removed registration export. Fresh persistence builds precede the
final run. The broad core query run exposed one old cache fixture that passed a
parent stream directly to the internal compiler without its capability. That
fixture now uses the public legacy compiler; its assertions remain unchanged.

The final common eager app is **256,613 raw / 83,197 gzip / 73,703 Brotli bytes**.
Against normalized checkpoint `e265879e4`, it saves **4,125 / 1,051 / 349 bytes**.
Lazy output is **37,806 / 13,722 / 12,604 bytes**. Measurements use the static
closure and separate compression streams for every output file.

The initial correctness repair restored all built-ins and reduced the checkpoint
saving to 1,294 raw bytes. Removing registration/provenance machinery recovered
the cost. Sharing scalar argument capture, sharing retention parsing and the
development gate, and regenerating only safe property mappings complete the
reduction. Transitive fixture protection increases bytes but preserves the
4,096-byte minimum. Tests and review documents are not shipped in these totals.

## Readiness

**Readiness unproven:** the final pushed-head CI run is pending.

The review accounting and authorized repairs are complete at the validated
implementation above. The finite local checks establish the listed behavior.
Final pushed-head CI and any subsequent review are separate checks. This record
does not mark an unreviewed later semantic revision ready.

Compared with the reviewed head, test source grows by 27,270 bytes. This is repository test data/code, separate from shipped production bytes.
