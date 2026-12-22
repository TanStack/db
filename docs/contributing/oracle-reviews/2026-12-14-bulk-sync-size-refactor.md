# Bulk-sync size refactor evidence

This record covers the follow-up to `d0512090b5c697daaf3ea279daa3bcfaea22df4a`
on PR #2582. The production changes preserve the adopted Collection, demand,
comparison and BTree laws. They remove redundant projected-row wrappers,
duplicate event enrichment, duplicated BTree paths and duplicate demand
dispatch machinery. A healthy sync drain returns progress as a boolean;
only failure needs an error wrapper.

## Shipped bytes

`pnpm size:compare --packages db --files`, Node 24 on Linux, compared with
merge base `e0825097fabd4752e73d9c78ce5bf6555cf0a604`:

| Build | Raw delta | Gzip delta | Brotli delta |
| --- | ---: | ---: | ---: |
| DB package | — | -82 B | -2 B |
| Eager app | -157 B | -36 B | +120 B |
| Eager app with Effect | -139 B | -45 B | +118 B |
| Eager app with includes | -164 B | +15 B | +111 B |

The package is below baseline in both compression formats, and the typical
app is below baseline in gzip. The app's Brotli output remains above baseline,
and not every scenario shrinks.
Tests and contract documentation are outside these shipped-byte measurements.

The measured production snapshot is `457dcf9b7`. Its production files and
mangle cache match the working production tree used for this record. A SHA-256
over each changed production path, NUL, its bytes, NUL, in Git path order is
`d607d1334c84b634556a8d39dc5f7e7addc6fb2bf23f75ffa5a951ea1d111201`.

## Speed

A quiet Linux host ran the pushed head, candidate, then the unchanged pushed
head as a control. Each run used the production build, 1,000 and 10,000 issues,
20 warmup writes, 100 measured writes and three independent fixture repetitions:

```sh
node scripts/bench/production.mjs scripts/bench/incremental-update.ts \
  --levels=1000,10000 --warmup=20 --iterations=100 --repetitions=3 \
  --outFile=<report.json>
```

Across 64 cases, candidate write geometric means were 0.97x and 0.98x the
controls. Cold-hydration means were 0.98x and 0.97x. Both comparisons passed
the existing regression gate, with no significant write or cold regressions.
These measurements do not
prove zero slowdown for every workload or runtime.

The generated scaling campaign (`--runs=40 --seed=42`, 35 admitted scenarios)
kept the same optimistic right-delete join cliff in all three runs. Its
2,000-row write time was 7.595 ms for the candidate, versus 7.880 and 7.894 ms
for the controls. This refactor does not close that larger scaling class.

## Oracle evidence and remaining work

- **Law:** Public membership and size agree with the independently modeled
  visible rows. Authority: Collection's keyed-container contract and the
  source/optimistic laws in `optimistic-history-oracle.ts`. The existing Map
  models, histories and run budgets are retained.
- **Reach:** The retention comparison reads present model keys, generated keys
  0–3 and absent key 9 at every cut. The optimistic comparison reads public
  size at every existing checkpoint, including optimistic deletions and
  settlement. This observation extension adds no claimed history dimension.
- **RED:** No product defect is claimed; these are refactors and stronger
  observations over correct production. A defect RED is not applicable.
- **GREEN:** The diagnostic owner set passed 4,282 checks before the BTree
  error-observation extension. Core typechecking with `--rootDir .` passes.
  The complete owner set and final mutation judgments remain pending.
- **Mutant:** The `CollectionStateManager.has` return-undefined mutant changed
  from a later production crash to a law rejection at `retained public
  membership` (run `6f63dbbeefa3`, one selected mutant, zero gaps). A bound
  wrong-size calibration changes only the initial public count and must fail
  the existing `rows` judgment. The next diagnostic run killed the three
  `calculateSize` guard mutants that had survived without the size observation.
- **Limits:** Diagnostic owner subsets and changed-line mutation selections
  are partial evidence. Run `a0394f24d4fa` judged 147 mutants: 107 law kills,
  nine production crashes and 40 gaps. It is not a completion gate. A further
  run uses every registered owner for the changed production lines. No gap is
  closed here by a coverage-map entry or by the speed measurements.

Legal BTree histories now reject a thrown production error as an outcome.
Existing assertion and framework failures retain their original checkpoint;
the independent Map and numeric ordering stay unchanged.

The framework pooling fixture also fixes a timing premise. A framework flush
does not guarantee that a replaced query's 1 ms GC timer fired. After a switch,
the fixture waits for the unobserved replaced Collection to retire, bounded by
the binding-retention owner's existing 500 ms allowance. It waits on that
Collection's status, never on the expected subscriber count, and keeps every
intervening row publication. Partition release timing remains with the
binding-retention and pooled-query owners.

## Rubric outcomes

ORC-001/002: adopted laws and independent Maps are unchanged. ORC-003/005:
prose and observations now name membership, size and the GC premise.
ORC-004/007: histories, fixed seeds, random campaigns, replay interfaces and
budgets are unchanged. ORC-006: membership mutant and bound size calibration
are recorded above; broader mutation closure remains pending. ORC-008/009:
no model state or domain vocabulary changed. ORC-010: BTree comparison errors
are preserved, and cleanup behavior is unchanged. ORC-011: no new shared-model
fault hypothesis is claimed. ORC-012: this record deliberately leaves the
readiness verdict open. ORC-013: present/absent membership and visible/deleted
row counts use the same model at neighboring cuts. ORC-014: no new real-provider
claim is made. ORC-015: no generated state or construction was removed, and
new aggregate reach is not claimed. ORC-016: changes extend shared comparisons
and a calibration; they add no ordinary example test.

## Minifier cache follow-up

CI on `0790ae076` rejected four stale cache entries for the removed BTree
methods. Commit `9181c71e7bb6e91164e9617508ec17b6fd5ac5b8` refreshes the
generated cache. It changes no TypeScript production code. The cache checker
passes with 660 names. The rebuilt consumer check passes 113 error names,
index metadata, query rows and live updates. The production-error check passes
266 literals, including 22 shared literals, in ESM and CommonJS builds.

The refreshed cache gives the following measured sizes against the same
merge base, with the same size command:

| Build | Raw delta | Gzip delta | Brotli delta |
| --- | ---: | ---: | ---: |
| DB package | — | -116 B | -41 B |
| Eager app | -192 B | -46 B | +39 B |
| Eager app with Effect | -184 B | -49 B | +44 B |
| Eager app with includes | -199 B | +1 B | +7 B |

The production-path-and-bytes fingerprint, including the refreshed cache, is
`e6be56a37431d468dd5d605b8daadc0251a6b5f880066c5a1508aeb0db336dd3`.
The benchmark above predates only this cache correction. It was not repeated
for the cache-only change. The consumer checks judge the renamed properties;
the broader source-level mutation runs remain separate and pending.

## Receiving size and deterministic comparison work

This follow-up changes tests over production head
`b46028d45988383c4d65ebc82e19697ad8116b1c`. Shipped bytes and benchmark inputs
remain unchanged.

The shared optimistic-history checker already requires public size to equal
visible-row cardinality. Its real RxDB receiving driver omitted that public
observation. CI and a local unchanged-driver run both rejected the initial cut
(`undefined`, owed `0`). Recording `collection.size` repairs the driver without
changing the model, histories or comparison. The complete receiving oracle
passes **107/107**; each of its 15 CRUD/outcome/source-order constructions
reaches five histories in each fixed/random campaign. The mutation-cleanup
comparison also passes its focused test. The complete cleanup file's separate
native-process test needs a built DB package, which this local checkout lacks.
A scoped TypeScript check of both changed test modules passes with workspace
source aliases; the whole RxDB project still reports unbuilt-package imports.

The older comparison-only mutation run `f1a3cb6d9df5` has completed:
**310 mutants, 205 law kills, six production crashes and 105 gaps**. It is
not evidence of gap closure. Nineteen gaps are in `ascComparator`; the rest
are in other comparison helpers. The array first-difference contract remains
an open authority question, with no new expectation adopted here.

Five extra-work gaps in `ascComparator` share the existing scalar reflexivity
campaign. Under the framework's 2026-11-12 decision that a speed shortcut owes
a cost law, the property now declares `work: { ratio: 1 }`. This compares
instrumented production site evaluations, never elapsed time. No history,
semantic judgment, seed or run budget changes. The design-grammar trigger
(three or more gaps in one function) was checked: values/options determine
the immediate return, with no added model state or mixed-kind policy.

Targeted run `e8ad561aee49`, seed `20261214`, passes both **205-test** baselines
with zero nondeterministic tests. It rejects all five selected mutants under
`work bound`: removal of the numeric shortcut, three changes to its type
guards, and widening the Temporal conjunction. This is a partial five-mutant
check, not a full-function closure claim. The other gaps and the two running
all-owner mutation jobs remain open.

## BTree neighbor outcomes and read work

The existing dense BTree history now runs through the same sorted-Map driver
as the generated histories. Its 64 puts, reverse deletes, reinsertion,
overwrites, clear and final put retain every after-action comparison. The
shared driver also checks point membership and records a thrown production
error as a failed legal-operation outcome. No production code changes.

The declared state `strict neighbor above a multi-leaf maximum` is entered
when the driver requests neighbors above every modeled key while more than
one leaf capacity remains. All five enumerated node-size histories (4–8)
reach it. A negative control removes only that reach observation: the six
history/determinism tests still pass, and the reach gate rejects count zero.
The independent Map, numeric order, payload observations, generated histories
and run budgets remain unchanged.

Linux run `2f406c6493ea`, seed `20261214`, passes both 33-test baselines and
kills all three selected mutants. Removing the first optional child access
in `BNodeInternal.getPairOrNext` now fails the existing Map law rather than
escaping as a production crash. Unconditional router refresh and merge work
in `BNodeInternal.forRange` fail the split-comparator property's deterministic
`work: { ratio: 1 }` bound. The full BTree file passes 33/33, and core
TypeScript checking passes. This is oracle strengthening over correct
production, so no product-defect RED is claimed.

Two other report anchors change `direction < 0` to `direction <= 0` in the
leaf and internal neighbor helpers. Both signatures admit only `1 | -1`;
public higher/lower callers supply those literals and recursion forwards
them. Exhausting both directions across seven negative/nonnegative search
indices gives the same pair index and fallback endpoint in all 14 cases.
The directive's equal-operands witness would require direction zero. These
anchored gaps remain open for the framework owner; no guard or law was changed
to force a kill. The broader mutation report and array-law question also
remain open.

## Accepted source rows and cached join work

The Collection-state retention owner now compares the adapter's accepted-source
baseline with a pure source Map while an unrelated optimistic insertion holds
publication. D11/D15's accepted-row validation law supplies the authority.
Four initial keys have generated values; the first source commit deletes a
present key, and up to 12 later commits upsert or delete generated keys. The
accepted baseline is checked before and during the optimistic insertion, after
every source commit, and after settlement. It includes committed source writes
and excludes optimistic intent. The first commit also records its pending
receipt and the row still present in public reads, establishing the intended
cut. Row snapshots retain wrong null/undefined yields as observations.

The declared state reaches five constructed and 25 generated histories per
fixed/random campaign. A calibration adds a null entry plus secondary cleanup
diagnostics; the baseline mismatch must win. A second calibration removes the
publication-hold premise. The recorder keeps copied observations through
teardown, and the check preserves the first mismatching source cut and separate
cleanup diagnostics. This adds no source behavior, so no product-defect RED is
claimed. The selected omitted-null-filter mutant supplies the sensitivity RED.
Full-row writes and one core hold bound this component witness; open
transactions, truncate, metadata and external provider delivery remain outside it.

The existing compiled-demand campaign also declares `work: { ratio: 1 }`
under the framework's speed-shortcut cost law. Its row batches, independent
Map, membership comparison, seeds and run budget are unchanged. Public Set
identity and iteration order remain free. Run `ff302a85c334`, seed `20261215`,
passes both eight-test baselines and kills all four selected cached-key/parity
mutants under `work bound`, without claiming a membership defect.

The final Boolean-drain check `0ce0b6e0299b`, seed `20261214`, has also
completed: all 11 selected changed-line mutants are law kills, with zero
production crashes or gaps. The 124-owner baseline passes. Its changed-line
selection does not judge the other 882 state mutants. The broad refactor check,
the original comparison gaps and the typed-direction framework anchors remain
separate obligations; these focused results are not a readiness verdict.

Final accepted-source run `a80ef77f79b1`, seed `20261215`, passes the complete
117-test owner and core TypeScript checking. Its selected omitted-null-filter
mutant is rejected under `accepted source baseline` at `source commit 0`.
A later callback parameter annotation admits invalid null observations to the recorder without changing its runtime code. Earlier receiving-only controls
passed on both the original and mutated implementation, showing why the
component baseline observation was needed; they are not credited as kills.

The six-source report `3ab7d2b343ca` is now complete. At seed `20261214`, it
judged 157 changed-line mutants out of 3,430: 137 law kills, one production
crash, 18 survivors and one unreached mutant, totaling 20 gaps. Both 124-owner
baselines pass, with 68,891 checks and zero nondeterministic tests. The later
BTree, accepted-source and cached-key checks supply targeted law rejections
for eight of those anchors. Twelve anchors remain open: the two typed BTree
direction predicates, the optional join callback access, five subset-demand
controller anchors, two initial-demand builder anchors and two Effect anchors.
The scalar-comparison report is separate and still has 14 open anchors in
`ascComparator` after its five work-bound kills. These are incomplete mutation
claims; no PR-readiness conclusion follows from the passing focused runs.


## Repeated covered demand and controller work

This follow-up adds no production changes. The temporal oracle now exercises
repeated demand through `SubsetDemandController` and a real Collection
subscription over a ready, empty on-demand source. Architecture law 10 says
growth loads only uncovered keys. A pure model therefore predicts one adapter
request, including when later calls use fresh Sets with equal membership.
The framework's 2026-11-12 cost-law decision supplies the deterministic
`work: { ratio: 1 }` bound. Set identity and iteration order remain free.

The grammar varies one to four distinct numeric keys, one to four repetitions,
and reused versus fresh equal Sets. Two constructions force both forms, while
100 generated histories per fixed/random campaign explore their product. Each
construction reaches its declared state in five histories. The local generated
campaigns reached reused/fresh states 51/49 and 45/55 times. A bound calibration
injects a duplicate acquisition into the same comparison. The recorder keeps
every request and captures production and cleanup errors as data.

Source startup reads the GC clock even with GC disabled, so a suite fixture
prepares the source before the campaign. The measured work begins on that ready
source. Each history still owns and releases its own subscription and controller;
the suite releases the empty source. This isolates controller work from source
startup without replacing the real subscription or changing a clock. Earlier
experiments with per-history startup, or the source-health driver's timer
flushes, could not judge a count-only law. Their surviving results are retained
as failed measurement experiments, not law kills.

Targeted Linux run `7b7513c756b9`, seed `20261215`, passes both 12-check
baselines with zero nondeterminism and rejects all five selected controller
mutants under `work bound`: removing the unchanged-demand return, changing its
key-set disjunction, omitting the content-equality check, widening the failed
segment conjunction, and reversing its failed-state test. This is oracle
strengthening over correct production. The mutants provide sensitivity RED;
no product-defect RED is claimed for this test-only change.

The complete temporal owner passes **983/983**, and core TypeScript checking
passes. Each of two missing-state controls suppresses only its named reach
observation. Both reject the intended construction with a zero count while
the remaining comparisons pass. The direct component witness covers
literal-true successful acquisitions. It establishes neither compiled/Effect forwarding nor failed,
asynchronous or replayed demand, source startup cost, or real-provider behavior.
Those paths retain their existing owners and limits. The targeted result
closes five reported anchors only; it is not a full-function mutation result.
Seven refactor anchors and fourteen `ascComparator` anchors remain open.


## Static child demand through Collection and Effect startup

The temporal owner's `includes-temporal.static-initial-demand` now receives
the architecture's static-filter demand rule through both public consumers.
An unwindowed literal parent filter seeds the named child's acquisition
before that parent arrives. An ordered zero limit seeds none. The pure model
derives the requested child-key set from the authored equality key and outer
extent; it does not call the compiler's static-key extractor.

The driver holds the parent's initial load without delivering rows. It records
every child adapter request, the empty parent Collection, the held-load
premise and startup errors before releasing anything. Two Promise turns allow
startup to run without delivering a parent. Cleanup retains the copied cut
and separate diagnostics. The grammar varies numeric keys 1–4, both consumers
and the zero-limit control. Four constructions guarantee each receiving cell,
with five bases per fixed/random campaign and 100 additional generated histories.
Missing and extra child acquisitions calibrate the same comparison.

The complete temporal owner passes **1,002/1,002**, and core TypeScript checking
passes. Targeted Linux run `a03a7fb377ba`, seed `20261215`, passes both
19-check baselines with zero nondeterminism. It rejects both selected
`lazyCallbacks.setDemand(plan, plan.initialKeys)` deletion mutants under
`static child demand`, through Collection and Effect startup respectively.
An earlier command selected only the Effect source because the CLI takes one
comma-separated source list; that one-mutant result is separate evidence.
No production behavior changes, and no product-defect RED is claimed for
this oracle extension. The two mutants supply sensitivity RED.

Four missing-state controls each suppress only one receiving cell's reach
observation. Every control rejects that cell's constructed history at count
zero. Bound calibrations also refuse a selected history missing its required
state. The native coverage comparisons remain unchanged. The witness covers
one equality key and one inline child relation over controlled core adapters. It does not establish child row values, findOne's static-demand
exception, nonzero windows, replay, asynchronous child fulfillment or actual
provider delivery. Five refactor anchors and fourteen `ascComparator`
anchors remain open. No full-function or readiness claim follows.


## Symbol equality and order in the index comparator

The comparison owner's separately named `comparison.symbol-index-order`
receives the architecture's existing symbol contract through
`makeComparator(options, 'index')`. An index comparator returns zero only
for the same symbol and gives distinct symbols stable opposite numeric
signs. The pure model uses only authored same/different identity. It accepts
either strict orientation and models no runtime reference sequence.

Each history creates two local symbols with one generated description,
including empty descriptions, in either direction. The driver records both
self-comparisons, both pair directions, a repeated pair and errors. The
comparison rejects nonnumeric or NaN results before sign reduction. Two
constructions force identical symbols and distinct symbols with equal
descriptions, with five bases each per fixed/random campaign and 100 extra
generated histories. A nonnumeric self-result and an incorrect distinct-symbol
tie calibrate the shared comparison. The runtime identity namespace is warmed
before the campaign, so the work claim excludes nonce creation.

The full comparison owner passes **218/218**, and core TypeScript checking
passes. Linux run `c8d2346f9134`, seed `20261215`, passes both 13-check
baselines with zero nondeterminism and rejects all five selected mutants.
Three fail `symbol index order`; the other two fail only the deterministic
`work bound`.
That run instruments both comparison code and its runtime reference helper.
The first, comparison-only run rejected three mutants and left two open
because it did not measure the helper's extra work. The broader instrumentation
adds no semantic restriction: allocating an ID earlier may change the permitted
strict orientation, and the value law still accepts that choice.

Two missing-state controls suppress only their selected identity form's reach
observation. Each rejects that construction at count zero, including its
bound calibration's selected-history premise. The numeric comparisons stay
unchanged. This is oracle strengthening over correct production, with mutant
sensitivity RED and no product-defect RED. The existing numbered properties, models, seeds
and budgets are unchanged. The new property covers immediate index-comparator
returns over two local symbols. It establishes neither registered-symbol
lifetime, mixed-kind order, array first-difference order, WHERE symbol ranges
nor actual Collection/index delivery. Five refactor anchors and nine
`ascComparator` anchors remain open. No full-function or readiness claim follows.


## Invalid comparator results remain observations

A self-generated authored mutant returns the original symbol from its
self-comparison. Before this recorder change, run `a7069785b503` classified it
as a crash: `OracleDataError` rejected the symbol before the numeric law
could judge it. That was an observation gap, not a value-law rejection or
a production defect on the baseline. The mutant was designed after inspecting
the oracle and is not an independent challenge.

The recorder now retains numeric results verbatim and records every nonnumeric
result by its `typeof` tag. A symbol, function or cyclic object can therefore
reach the existing numeric-validity check without trace serialization failing.
The independent model, histories, sign freedoms, seeds and budgets are unchanged.

Final Linux run `eb729c661f42`, seed `20261215`, passes both 13-check baselines
with zero nondeterminism. It rejects all five original symbol anchors and
the authored invalid-result control under registered laws. The full comparison
owner remains **218/218**, and core TypeScript checking passes. The original
symbol reach controls alter only identity-state observations; the normal
numeric returns and all required states remain unchanged by the new encoding.

A separate framework report records the reference-kind `>` to `>=` anchor.
The captured kinds admit only 0, 1 and 2, and the enclosing branch requires
different kinds. All six admitted unequal pairs produce the same signs under
both operators. Equal-kind pairs do not reach that return. The anchored gap
remains open, with no guard removal or new expectation. The two typed BTree
guards, other open anchors and array-law question also remain open.


## Mixed-index production failures reach the public-prefix law

The existing mixed-kind owner promises that a physical index supplies the same
public ordered prefix as a separate full-source scan. The authority remains the
`orderBy`/`limit` contract in `docs/guides/live-queries.md`. Its five finite
histories, both index types, both directions, source steps and exact direct/live
comparisons are unchanged. No global mixed-kind precedence law is added.

The production driver now records failures from physical index creation, initial
ordered-query preload and direct ordered reads. Each catch contains only the
production call. The original failure remains its cause. Setup, authored
comparisons, framework failures and cleanup retain their existing handling.
Four enumerated states require the first direct and live public-prefix
comparisons over actual object/string source rows, separately for BasicIndex
and BTreeIndex in ascending and descending order. Each state reaches one
history in the complete enumeration.

Linux run `658a7bb30d93`, seed `20261215`, passes both 22-check baselines with
zero nondeterminism. The full owner passes **24/24**, and core TypeScript
checking passes. Both selected comparator mutants now fail `mixed index public
order` on a reproducible BasicIndex ascending route: replacing the string-pair
`&&` guard with `||`, and removing the unequal-reference-kind guard. These
mutants previously crashed outside the registered judgment. This is sensitivity
RED for a tests-only observation repair over correct production, not
product-defect RED or the missing original parent-commit evidence.

An earlier experiment recorded only index-creation failures. Its native
baseline and core types passed, but both mutants still crashed after index
creation succeeded. That experiment establishes no rejection. Extending the
recording to preload and ordered reads supplies the final result. All earlier
reports remain retained. The unchanged independent scan still predicts the
prefix, and all existing prefix and route comparisons remain.

Four missing-state controls suppress only one receiving cell's reach event.
Each rejects that cell at count zero while the ordinary prefix comparisons
pass. The control wrapper restores the original source. The enumeration needs
no random campaign or constructions. No model state, legal-history filter, run
budget, product code or compression cache changes. The repair does not claim
completion coverage for every later mutation path, arbitrary mixed-kind pairs,
provider delivery or array first-difference order. Five refactor anchors and
seven `ascComparator` anchors remain open. No readiness claim follows.


## Date and number values cross the existing ordered-prefix boundary

The mixed-index owner's same public-prefix law now receives Date/number source
values through both indexes and directions. This reuses `orderBy`/`limit` on
fully loaded local queries. The homogeneous-source restriction for ordered
on-demand pagination does not apply here. No expected relative Date/number
order is authored: the independent scan still supplies each prefix.

Six additional finite histories vary three epoch origins (one day before zero,
zero and one day after zero) and two numeric placements (below or above the
Date epochs). Each history begins mixed, updates its numeric row to a Date,
inserts another number and deletes it. Existing checks require full-scan
routing while mixed and index routing while Date-only, with exact direct and
live IDs throughout. The original five histories and comparisons remain.

Four new receiving states require successful initial direct and live prefix
comparisons over actual Date/number rows. Each state reaches six histories.
The four original object/string states still reach one each. Eight missing-state
controls each suppress only one receiving event and reject its zero count.
All 45 other selected checks pass in each control, and the wrapper restores
the source. This is bounded enumeration, with no random campaign or new run
budget. It claims the stated finite histories, not every mixed-kind pair.

The complete owner passes **48/48**, and core TypeScript checking passes. Linux
run `f7d006e511d5`, seed `20261215`, passes both 46-check baselines with zero
nondeterminism. It rejects all three selected comparator mutants under
`mixed index public order`: the string-pair and reference-kind mutations from
the previous repair remain rejected, and changing the two-Date `&&` guard to
`||` now fails a reproducible Date/number BasicIndex ascending history. These
are sensitivity results over correct production, not product-defect RED.

The first remote admission lost its managed host before producing a result.
A fresh checkout then passed build, native tests and types, but its config
writer lacked a package scratch directory. Neither environment failure counts
as a mutation verdict. Creating that directory and resuming the unchanged
tested snapshot produced the final report and controls.

No product source or compression cache changes. The evidence does not prescribe
SQL coercion, global mixed-kind precedence, cross-type on-demand continuation,
array first-difference order or arbitrary later-mutation completion. Five
refactor anchors and six `ascComparator` anchors remain open.


## Compiled covered demand retains its work shortcut

The temporal owner's `includes-temporal.compiled-covered-demand-work` receives
architecture laws 9 and 10 through real compiled Collection and Effect left
joins. Updating non-join parent fields must publish their projection without
acquiring already covered child keys again. Its independent model derives
every projected numeric row and requested key from width and repetition inputs.
The driver records Collection rows or accumulated Effect events after each
committed source batch, together with every child acquisition. It observes no
callback Set identity and prescribes no internal representation.

The grammar varies one to four parent keys, one to four repeated updates and
both consumers. Two constructions force each consumer over five generated
bases per fixed/random campaign, followed by 100 generated histories. The
final generated reach was 55/45 for Collection/Effect at the fixed seed and
43/57 in the retained random run. Every history resets parent versions to zero
and ends nonzero, so resetting the shared fixture always changes a row. Reach
requires the actual source keys to remain unchanged and their versions to
reach the authored final version. Redundant acquisitions and missing Effect
projections calibrate the shared comparison.

Eight ready fixtures retain source and query startup outside the measured
history. They own real subscriptions and release all resources after the
campaign. No timer flush, clock patch or asynchronous operation runs inside
the measured update sequence. Work instrumentation includes the compiler and
controller as well as the two consumer modules, because the callback markers
are installed at startup while their saving occurs during later forwarding.
The already adopted speed-shortcut work bound is 1.

The complete temporal owner passes **1,015/1,015**, and core TypeScript checking
passes. Linux run `8fb7fba4b71a`, seed `20261215`, passes both 13-check baselines
with zero nondeterminism. Both selected callback-marker mutations fail the
registered `work bound`: Collection startup's marker on the Collection
construction, and Effect startup's marker on the Effect construction. Both
also fail reproducibly in the generated fixed-seed campaign. Removing these
markers still gives correct values; the new receiving path judges their extra
canonicalization work. These are sensitivity results over correct production,
not product-defect RED or an elapsed-speed claim.

Two missing-state controls suppress only their selected consumer's reach
observation. Each rejects that consumer's construction at count zero, and its
bound calibration also refuses the missing premise. Other comparisons pass.
The wrapper restores the exact tested source. The first native run passed,
but a fixture callback's inferred return type stopped core tsc before mutation
checking. An explicit void type fixed that setup error; the final file was
rerun in full. That earlier run supplies no mutation result.

This covers settled literal-true child acquisitions and synchronous same-key
source updates. It does not cover failed loads, replay, key churn, provider
delivery, arbitrary runtime latency or intermediate callback multiplicity.
No product source or compression cache changes. Three refactor anchors and
six `ascComparator` anchors remain open.


## Array self-comparison protects the loop end without choosing array order

The comparison owner's `comparison.array-reflexive-work` reuses comparator
reflexivity over its existing primitive-array grammar. The pure model expects
only numeric zero when one array compares with itself under default options.
This does not choose an order between different arrays or adopt an array
first-difference policy. That policy remains unresolved. The existing
comparative models and numbered property IDs are unchanged.

The grammar retains arrays of at most five existing comparable primitives.
Empty and nonempty constructions each enter their declared state over five
bases per fixed/random campaign, followed by 100 generated histories. The
final generated reach is 18 empty/82 nonempty at the fixed seed and 29/71 in
the retained random run. Numeric results remain raw, and nonnumeric results
are type tags so the numeric law can reject them. Wrong nonzero and nonnumeric
self returns calibrate the same comparison.

The full comparison owner passes **231/231**, and core TypeScript checking
passes. Linux run `dce0efa6d1e5`, seed `20261215`, passes both 13-check baselines
with zero nondeterminism. The inclusive-loop-end mutant fails the registered
`work bound` on both fixed constructions and the fixed generated campaign.
The bound is 1 under the existing speed-shortcut cost law. This measures
extra production evaluations, not elapsed latency. It provides sensitivity
over correct production, not product-defect RED. Two missing-state controls
each reject its selected construction at count zero and its bound
calibration's missing premise. The wrapper restores the tested source.

A separate experiment added two plain objects and their coercion text as a
string to the existing mixed-index receiving histories. It varied every
row-key assignment and both arrival orders, preserving the scan reference
and exact public-prefix comparisons. The combined native run passed 327
checks and core types passed, but the mixed-reference guard mutant still survived. Its
changed value comparisons were not rejected by that differential law. That
experiment establishes no closure or new mixed-kind semantics. Its draft and
raw report remain diagnostic artifacts; none of its oracle edits are in this
change. The existing mixed-index owner is unchanged.

No product source, compression cache, earlier campaign or budget changes.
The result covers one self-return and bounded work, not ordering between
different arrays, unsupported value classes, query delivery or general
runtime speed. Three refactor anchors and five `ascComparator` anchors remain
open, including the mixed-reference guard and three comparative-array anchors.


## Mixed-symbol prefix enforcement — 2026-12-15

The existing mixed-index public-prefix owner now includes symbols beside
numbers and strings. Its law remains that a physical index route supplies
the same exact public prefix as an independent unindexed Collection. It
chooses no global precedence among unlike values. The original two-object
and coercion-string experiment remains an unsuccessful diagnostic. These
new histories instead distinguish a reference-kind guard that falls through
to JavaScript relational coercion of a symbol.

Four finite histories vary numeric values -1 and 1, or strings empty and z.
Each begins with two distinct symbols sharing a description and one scalar.
An update makes the source symbol-only, preserving a nearby indexed read.
A scalar then re-enters and retires. Both index types and directions retain
every direct snapshot and live-prefix comparison. The model remains the
independent scan. Existing histories and all prior states remain unchanged.
Eight new receiving states inspect actual source content after successful
prefix comparisons. Each reaches two enumerated histories. Removing one
observation makes its intended zero-count reach check fail.

On unchanged production, the complete owner passes **64/64** checks and core
TypeScript passes. Targeted run `17052c561758`, seed `20261215`, rejects
**4/4** selected mutants under `mixed index public order`: the original
reference-kind `||` to `&&` mutant and the three prior string, Date and
unequal-reference-kind mutants. The new mutant fails the reproducible
BasicIndex ascending symbol/number history. Both 62-check selected baselines
pass, with two unrelated checks skipped and zero nondeterminism. Eight
missing-state controls reject their intended state. Their wrapper succeeds
and restores the exact tested source.

The tested owner SHA256 is
`f4568b878941a317b5ac5eeec030fff3a7bf4c72c54bef87b08370566cd97717`.
This is a tests-only enforcement improvement over correct production. It
does not provide product-defect RED, an array ordering policy, every mixed
value pair, or general runtime speed evidence. Three refactor anchors and
four `ascComparator` anchors remain open.


## NaN point deletion and final-source measurements (2026-12-15)

Review of production at `9aa4c1db379fcce28e8d08d1f6ec91db63d7e017` found
that absent `NaN` deletion could decrement size or remove an unrelated key.
`NaN === NaN` is false, so the optimized point-range path was bypassed. Both
leaf and internal range traversal now recognize identical bounds with
`Object.is`. No additional deletion state or recovery path is needed.

- **Law:** The existing supplied-comparator BTree Map contract removes only a
  matching key and returns whether it existed. Absent deletion preserves every
  entry and size. A caller may supply a consistent total order containing NaN.
- **Reach:** `btree-map.total-number-history` varies NaN first/middle/last and
  both directions. Each of its 24 empty, leaf, multi-leaf and present-key
  constructions reaches five histories per normal campaign. Every construction
  retains its generated action tail. All 24 missing-state controls reject
  the intended omitted state. A six-key descending regression uses the same
  model, production driver and check.
- **RED:** Before production edits, the extended owner fails on unchanged
  `9aa4c1db3` at registered `total-number Map refinement`. The empty ascending
  tree and split descending tree distinguish wrong size and lost live rows.
- **GREEN:** The complete local owner passes 114 tests after adding the fixed
  regression. The Arca snapshot before that additive regression passes both
  112-test mutation baselines, with zero nondeterministic tests, and core types.
- **Mutant:** Restoring the original production source against the same new
  oracle rejects the named Map law. Full BTree run `f8b4a188faf9` reports 244
  mutants, 220 law rejections, zero production crashes and 24 gaps. This is
  broader than the repaired point-range branches. Its extra-work directives
  prompted a deterministic bound of 1 on the same total-number property; the
  follow-up report is pending and no full-function closure is claimed here.
- **Limits:** Keys are the declared finite numeric universe, infinities, NaN
  and canonical zero; initial counts are 0–20, node sizes 4–8, and generated
  tails contain at most 24 actions. The independent Map filters the caller's
  declared order; it copies no tree search logic. Object-key identity remains
  with the existing comparator-equal owner. Open mutation anchors and the
  separate review's enforcement findings still prevent a readiness verdict.

The production BTree SHA-256 is
`9fd828e9337fd637396b62c1ac8f575e4c38fe4cb635438d673c3a3d882207ea`.
The unchanged mangle-cache SHA-256 is
`ffc23038856a77e766043c94305b747f723cb820d5ed95d2d5e7cbc87e4c3a05`.
The measured and working production files match.

A quiet three-run bracket compares unchanged `9aa4c1db3`, repaired production,
and unchanged `9aa4c1db3` again on one Linux host. The 64-case benchmark uses
20 warmups, 100 writes, three repetitions and the same 1,000/10,000-row scales.
Both regression gates pass. Write geometric means are 0.98x/1.00x the two
controls; cold means are 0.95x/0.99x. One cold case is a diagnostic regression
against the first control only; the second comparison reports none. This is
measured evidence for those workloads, not a universal no-slowdown guarantee.
The existing 40-run scaling command also completed in all three bracket runs.

A fresh `pnpm size:compare --packages db --files` against merge base
`e0825097fabd4752e73d9c78ce5bf6555cf0a604` gives DB **-104 B gzip / -119 B
Brotli**. Eager app remains **-46 B gzip / +39 B Brotli**. The repair adds
12 gzip bytes to the previous package measurement while retaining net-negative
package output in both formats. These numbers replace the earlier package
measurement for the repaired production. The typical app's Brotli increase
remains explicit. Tests, drivers and contract documentation do not ship.

Raw RED, GREEN, original-defect, missing-state, mutation, size and bracket
artifacts are retained in the task evidence ledger. The initial size attempt
failed during baseline dependency installation; the staged exact-release
installation and completed second measurement supply the numbers above.

Rubric outcomes: ORC-001/002 reuse the supplied-comparator Map contract and an
independent flat order/membership model. ORC-003/005 compare point returns,
full entries, endpoints, reads and size after every operation. ORC-004/007/015
retain reconstructible bounded histories, both campaign kinds, five bases per
construction and the 24 negative reach controls. Removing either direction or
NaN placement loses a declared boundary; out-of-universe keys are rejected by
the grammar. ORC-006/013 have wrong-size and omitted-entry calibrations plus
the original-defect rejection, present/absent and repeated-delete neighbors.
ORC-008 adds no tree state to the Map; ORC-009 maps tags to NaN/infinities and
zero explicitly. ORC-010 preserves framework errors outside production-error
observations and needs no asynchronous cleanup. ORC-011 has no identified
shared semantic fault requiring another formulation. ORC-014 has no external
provider premise. ORC-016 retains the regression as shared oracle input.
ORC-012 records these bounded results and leaves the mutation audit open.


The full follow-up run `1cb4965cea6d`, with the deterministic bound and fixed
regression, passes both **114-test** baselines with zero nondeterminism. It
reports **244 mutants, 231 law rejections, zero crashes and 13 gaps**. Every
mutant in the two repaired `forRange` functions is law-rejected, including the
extra internal search and delayed merge work. Remaining gaps concern node
capacity, native append cost, other split choices and the previously reported
typed-direction guards. Two split mutants were rejected only in the random
campaign and still need retained fixed histories. This report supplies no
blanket closure for the rest of BTree or the PR.
# Comparison and temporal observation fidelity (2026-12-15)

This tests-only follow-up preserves the existing product models and observation
cuts. It strengthens the comparison of equal prefixes, symbol direction,
indexed public prefixes and temporal demand observations. It makes no new
first-differing-element array-order promise.

- **Law:** the existing shorter-equal-prefix law, resolved comparator direction,
  index/scan public-prefix agreement, and the temporal laws cited by their
  existing properties. Oracle rubric ORC-010 requires failure preservation;
  cleanup and framework errors are instrument diagnostics, not product output.
- **Reach:** the new integer-prefix property forces empty/nonempty prefixes
  with nulls first/last: four states, five constructed histories each per
  campaign. The partial-child property forces both array and materialized
  pending prefixes: five constructed and twenty generated histories per form
  in each recorded campaign. All six missing-state controls reject their
  intended omission through the same drivers. Fixed regressions supply no
  constructed-reach credit.
- **Before repair:** two mixed-prefix calibrations and three partial-child
  calibrations fail as unregistered assertion errors. Controlled missing
  scheduled rows and a wrong release acquisition count likewise escape the
  registered law. Cleanup-only faults in static and direct covered demand are
  misclassified as product violations. Injected framework errors in those two
  drivers and the symbol driver are swallowed into product strings.
- **After repair:** the complete comparison, mixed-index and temporal owners
  pass **1,339/1,339**, and core TypeScript passes. The same two helper faults
  now fail the intended registered law at `scheduled current rows` and
  `release reentry acquisition`. The five bound calibrations pass. Paired
  product/cleanup faults retain the original product law and checkpoint plus
  secondary cleanup diagnostics; cleanup-only faults remain driver failures.
  The three injected framework failures retain `OracleDataError` identity.
- **Mutation evidence:** partial runs `e9d905a29707`, `b000448d7a67` and
  `32f8d5e929a4`, campaign seed 20261215, reject respectively **8/8**, **4/4**
  and **7/7** selected mutants; no production crashes or nondeterminism. The
  comparison run includes authored nonnumeric-symbol and wrong-direction
  returns. Its array loop-end mutant is also rejected by `shorter equal
  prefix`, independently of the retained self-comparison work law. Mixed
  comparisons preserve all four earlier scalar/Date/symbol receiving kills;
  temporal comparisons preserve the seven covered/static demand work kills.
- **Fixture control:** one injected observation failure immediately after
  version zero gives 228 subsequent reset observations. The original fixture
  has one no-op reset; conditional restoration has zero. Both runs retain the
  injected law failure. These are failure controls, not passing product runs.
- **Limits:** targeted mutants do not prove full-function closure. The broad
  lazy grammar, arbitrary comparator-equal BTree histories, remaining array
  policy and framework anchors, full merge-base source audit and original
  historical RED logs remain open. The pending PowerSync timing repair is
  separate. No production source or mangle cache changes in this follow-up,
  so the preceding measured byte and speed evidence still applies.

Reproduce the passing owners with dependency-verification flags exported:

```sh
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/comparison-oracle.property.test.ts tests/query/mixed-index-order-oracle.test.ts tests/query/includes-temporal-oracle.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
```

The tested owner SHA256 values, in the command's order followed by the temporal
checker module, are `35a4ae2f2e89180f2198967fffbb1ac99bee02075fffc4bcff11ed890fff0387`,
`8605b71e3a68388f07dc60cb21edc1d93a0f2cebe2b5c518a06525f61153ac16`,
`1ba7e04e370ee4907e13db208f6a51bf041faa71777ab4ee7aa00614ca17922b`, and
`c8449f684f394e6f39035f354088c36e4e0571b7fa91858e74dcd93ab4a21e0b`.
Local raw reports and exact control scripts are retained under
`/tmp/pr2582-enforcement-final-evidence`,
`/tmp/pr2582-enforcement-reach-controls`,
`/tmp/pr2582-oracle-fidelity-controls`,
`/tmp/pr2582-temporal-assertion-controls` and
`/tmp/pr2582-fixture-reset-controls2`. Every temporary source fault was restored.

## BTree grammar, capacity and compiled-demand reach (2026-12-15)

The object-key BTree property no longer prepends a multi-level setup to every
arbitrary history. Its input has an optional preparation flag and an independent
action tail. A construction enables preparation while preserving that tail.
Unprepared empty-tree and single-leaf fixed histories use the same model,
driver and comparisons as generated histories. Prior prepared histories remain
representable. Run budgets and every existing Map comparison are retained.

- **Law and authority:** exact comparator-equal key replacement comes from the
  BTree `set` contract. Its constructor separately documents a maximum number
  of items or children per node. The oracle now checks that input-derived
  maximum after every action. Expected key/value results still come only from
  a flat Map; neither the Map nor the bound prescribes a tree arrangement.
  Compiled demand retains its existing active-key and public mutable-Set laws.
- **Reach:** the construction forces maximum-key overwrite, blocked overwrite,
  and an actual interior-child overwrite that later becomes the public maximum,
  five histories each per normal campaign. Shape inspection supplies reach,
  not expected key/value results. The compiler's three existing states also
  each reach five constructed histories. All six missing-state controls reject
  their intended omission on the final snapshot.
- **Instrument defect:** the old compiler driver reported a same-key transition
  even with no prior row. Identical valid fixed inputs give three false reach
  events before the guard repair and zero after it; both product comparisons
  pass. The observation now requires `existing?.key === step.key`. Its limit
  explicitly names its existing a/b/c/null key domain.
- **Sensitivity:** a bound BTree calibration records equal copied key objects
  instead of exact objects. A bound compiler calibration drops an active
  callback key. Both reject through their existing shared judgments. A five-put
  capacity probe at requested maximum four retains identical rows but observes
  baseline node occupancies `[2, 2, 3]` versus mutant `[5]`.
- **Validation:** full BTree **119/119**, compiler **9/9**, and core TypeScript
  pass. Partial run `68af24343fab`, seed 20261215, rejects **12/16** selected
  BTree mutants, including the authored stale-key object. It has zero production
  crashes and nondeterminism. Run `74973981f432` rejects **4/4** compiler mutants,
  including the authored lost-callback-key mutant, with zero nondeterminism.
  Long-campaign and dense-cut work bounds retain three additional reproducible
  work rejections. Earlier runs remain separate evidence.
- **Remaining anchors:** BTree M72/M148 are the recorded typed-direction
  predicates; M89 is the append/native-splice work observation; M174 removes
  internal splitting without violating this history's observed capacity.
  They remain open. Prior run `e5b04937d293` labelled five missing-state errors
  as crashes after capacity/split mutations. Those were framework reach
  failures, not production crashes or law kills. The new capacity comparison
  rejects those cases under the sourced constructor constraint instead.
- **Limits:** this is a targeted follow-up, not a full BTree or whole-PR
  mutation-completion report. Constructor capacities outside integer 4–6,
  other object-key orders, native append allocation cost and optional callback
  registration remain separate work. Production source and shipped size are
  unchanged.

The final tested SHA256 values are
`454b2eb001e29afea41ba9e8ea8a642b9bef316813df7e60ddb7fae9a1853b30`
for `btree-map-oracle.test.ts` and
`5875a4589c0bc916409f5cbab5ff1944e41127103631d05194fa19cc024c5f01`
for `query/compiler/lazy-demand-oracle.test.ts`. Raw results and exact commands
are retained under `/tmp/pr2582-btree-capacity-final-evidence`,
`/tmp/pr2582-btree-lazy-reach-controls` and
`/tmp/pr2582-lazy-premise-control`. The complete owners run with:

```sh
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/btree-map-oracle.test.ts tests/query/compiler/lazy-demand-oracle.test.ts
```

## Accounting for the remaining scenario growth (2026-12-15)

The size work merged projected-row wrappers into row-or-null entries, combined
normal and optimistic event enrichment, removed duplicated virtual-field cache
metadata, consolidated BTree point/neighbor traversal, shared internal demand
callbacks and made the healthy sync-drain result a boolean. The measured source
candidate reduced minified state by 326 bytes, virtual fields by 162 bytes and
BTree by 89 bytes. Its DB package was -82 B gzip/-2 B Brotli; its eager app was
-36 B gzip/+120 B Brotli. Those measurements did not meet an all-scenarios,
all-formats reduction claim, so that claim was never made.

Refreshing the required minifier cache improved the DB result to -116 B gzip/
-41 B Brotli and the eager app to -46 B gzip/+39 B Brotli. It also reduced the
Effect scenario to -49 B gzip/+44 B Brotli, and includes to +1 B gzip/+7 B
Brotli. The earlier candidate therefore supplies no better compression result;
its stale cache also failed CI. The later NaN deletion repair is required by
the Map counterexample and leaves the final package at -104 B gzip/-119 B
Brotli, with the eager app unchanged.

The eager app imports the join, comparison and demand changes without importing
all of the package's BTree savings; the per-file scenario report records that
difference. Its raw output still shrinks by 192 bytes. Compression operates on
the combined output, so that raw reduction does not establish a Brotli
reduction. The remaining +39 B is disclosed, rather than offset with test-file
changes or removed checks. These experiments establish the reported candidates,
not a minimum possible bundle size. The raw before/cache/final reports remain
in `/tmp/pr2582-netnegative-evidence/size-baseline.txt`,
`/tmp/pr2582-mangle-evidence/size/size-baseline.txt` and
`/tmp/pr2582-nan-size-evidence/pr2582-nan-size/size.txt`.

## PowerSync settled-load observation (2026-12-15)

The native decoding receiver recorded its settled observation after eight timer
turns. Actual SQLite work could reject while the public requested load still
awaited that rejection. The old observation then accused production of losing
both the rejection and its cause. The repair releases the controlled native
return and joins the existing public load before recording it. A two-second
instrument bound leaves an unfinished load visible as pending to the original
comparison. It does not grant production a new deadline or a successful result.

- **Law and authority:** the existing native fatal-deserialization contract
  requires the refused initial request to reject with its cause while preserving
  previously accepted pages. The model, production code and refinement check
  are unchanged.
- **Reach:** the grammar optionally holds an initial on-demand refusal after
  real SQL/schema work rejects. Five constructions over five bases require
  25 held-return histories per normal campaign on each host. Removing the
  construction's hold fails the intended reach on both Node and Chromium.
  The original two-row CI history remains a fixed input to the shared judgment.
- **RED:** the extended receiver without the public-load join reproduces
  `refusal crossed the wrong loading boundary; loading refusal lost its cause`.
  The controlled native-return experiment reproduces those exact differences
  with unchanged production, model and check.
- **GREEN:** the final receiver passes **705/705 native** and **705/705 real
  Chromium** checks, plus the PowerSync package typecheck. Tested before/after
  hashes and both missing-state controls match the committed three-file source.
- **Sensitivity:** bound calibrations reject pending loads, wrong fulfillment
  and lost causes under the native decoding law. A hold beyond the join bound
  preserves both original violations; missing accepted rows remain rejected.
- **Limits:** this repairs the initial requested-load observation. Later subset
  and restart timer cuts remain separate unproven timing risks. The first full
  attempt held eager startup too early and produced 113 fixture-premise
  timeouts; these are preserved as instrument failures, not production failures
  or law rejections. No whole-PowerSync mutation closure is claimed.

The final tested SHA256 values are
`3c05c8914d6848c090ba4c4f025dd8db7a52c1dc5f18c2687f4879a922b5dd89`
for `batch-decode-driver.ts`,
`9ec9d5169f2719f0646a64c033504f160dc8cda547bd8499330f14d1faac5428`
for `batch-decode-oracle.ts`, and
`ab2fd3f42234b67b5deb5276974cb9b500480dfe9dd810f4c9382479b77c39e2`
for `batch-decode-oracle-suite.ts`. Raw logs and exact scripts are retained in
`/tmp/pr2582-powersync-held-red-evidence`,
`/tmp/pr2582-powersync-held-green2-final-evidence`,
`/tmp/pr2582-powersync-held-state-controls-evidence` and
`/tmp/pr2582-powersync-review`. The full receiving commands are:

```sh
pnpm --filter @tanstack/powersync-db-collection exec vitest run --maxWorkers=1 --coverage.enabled=false tests/batch-decode-conformance-oracle.property.test.ts
pnpm --filter @tanstack/powersync-db-collection exec tsc --noEmit
pnpm --filter @tanstack/browser-db-sqlite-persistence exec vitest run --config vitest.adapter-oracles.config.ts --maxWorkers=1 e2e/native-powersync-batch-decode-oracle.browser.test.ts
```

## Full BTree source enforcement (2026-12-15)

The object-key grammar extends numeric labels from 0–15 to 0–63. Its optional
preparation first preserves every earlier endpoint/interior cut, then inserts
through `nodeSize² + nodeSize + 1` labels. The generated tail is unchanged.
Actual internal-child reach distinguishes this growth from the smaller setup.
The independent Map still supplies every expected key, payload and endpoint;
the constructor's documented capacity remains the only structural constraint.

The empty-leaf append records temporary native splice-result arrays under the
existing speed-shortcut cost authority (maintainer decision 2026-11-12). The
recorder observes only the two preexisting empty-leaf arrays during the real
`set` call and restores the exact native descriptor in `finally`. It excludes
other arrays and retained split arrays. A bound wrong-cost calibration checks
the same judgment. This supplies no total-heap or elapsed-time claim.

- **GREEN:** full owner **120/120**, core TypeScript and lint pass. The final
  owner SHA256 is
  `bbf85a5155738f52eb8c0afbf0f9940e4c32e79e6c44e44f10ba66d5ba07036e`.
- **Reach:** endpoint overwrite, blocked overwrite, interior overwrite becoming
  public maximum, internal child after bounded growth, and empty-leaf append
  each require five constructed histories per normal campaign. All five
  missing-state controls reject their intended omissions on this snapshot.
- **Mutation evidence:** full source run `d4b1b42469c8`, seed 20261215, uses the
  BTree/Map owner without mutant selection and includes the authored stale-key
  mutant. Both 120-check baselines pass. It rejects **243/245** mutants on
  reproducible registered routes, with zero production crashes, excluded tests
  or nondeterminism. M89 rejects at empty-append work and M174 at the configured
  node capacity in the fixed construction. These replace their prior open
  classifications; neither relies on a random-only rejection.
- **Open anchors:** M72 and M148 change `direction < 0` to `direction <= 0`
  in leaf/internal neighbor traversal. The typed direction domain and previous
  operand probes remain recorded. These two framework questions stay open;
  guards were not removed or weakened.
- **Limits:** one owner judges the complete BTree source. This is not the
  whole-PR report, and it does not resolve comparative-array authority, optional
  callback records, or other source files' anchors. Production and measured
  shipped bytes are unchanged.

Exact commands, compact reports, hashes and controls are retained in
`/tmp/pr2582-btree-complete-evidence`,
`/tmp/pr2582-btree-native-reach-controls.log` and
`/tmp/pr2582-btree-native-reach-controls.py`. The full command is:

```sh
pnpm exec oracle-gaps --package packages/db --source src/utils/btree.ts --config .tmp/pr2582-btree-complete.config.ts --seed 20261215 --contexts 2 --mutants .tmp/pr2582-btree-complete/mutants --out .tmp/pr2582-btree-complete/gaps --daemon
```

## Metadata cache after facade rollback (2026-12-15)

A legal facade history exposed retention that ordinary delete tests missed.
Start an active empty bucket, insert a fresh row, prepare its flush, then roll
back as for a failed root commit. Retract that row before the next successful
flush. Public rows return to empty, but the old previous-row enrichment cached
its deleted key before rollback discarded the event. Repeating four fresh keys
left all four cached after successful cancellation.

The existing facade rollback owner now generates this family alongside ordinary
published insert/delete rounds. A simple input-derived baseline supplies the
expected rows and allowed retained keys. It uses zero to three baseline rows,
one to six rounds and varied payloads. The constructed mixed schedule preserves
each base's other inputs. A second construction retains current rows and reads
them repeatedly at the same completed cut. Expected values do not use cache or
adapter internals.

- **Law and authority:** architecture law 13 bounds state by retained rows and
  unfinished publication work. Its coherent-publication contract supplies the
  rollback/retry history. The existing speed-shortcut cost decision protects
  current-row enrichment reuse without requiring wrapper identity.
- **RED:** unchanged `ac806e3b8` fails `facade retained-state space` at
  `settled facade`, with `metadata retained retracted keys`. The smallest
  reduced history has no baseline rows and one rollback/cancellation round.
  The original four-round probe remains a fixed input to the same judgment.
- **Repair:** previous-row event snapshots reuse cached enrichment when
  available, but no longer populate the current-row cache on a miss. Public
  reads and published current-row enrichment retain their caching behavior.
  This preserves the consolidated enrichment helper and removes an unused
  cache write from previous-row handling.
- **Reach and sensitivity:** the mixed construction requires both rollback
  cancellation and ordinary deletion. The nonempty construction requires
  repeated current-row reads. Each requires five histories per campaign, and
  all three missing-state controls reject their intended omissions. Bound
  wrong-key and wrong-row calibrations use the shared comparison. Restoring
  previous-row caching reproduces the original violation.
- **Candidate accounting:** an initial extra delete fixed retention and passed
  7,181 neighboring checks, but two benchmark brackets showed consistent
  4–7% increases despite passing gates. That candidate was not committed. The
  revised helper avoids the write instead. Its unchanged-source bracket gives
  write means 0.95×/1.01× and cold means 0.98×/1.02× against the controls.
  Both gates pass. One cold diagnostic occurs only against the first control.
  The existing optimistic right-delete scaling cliff remains.
- **Limits:** this is the real D2/facade component path, with public facade
  rows and private row-keyed metadata cardinality. It does not establish total
  heap usage, a complete root-query commit path or optimistic-held rollback.
  A delete still materializes its previous-row event value. No minimum total
  allocation or universal latency claim follows.

Raw probes, RED histories, restored-source controls and candidate measurements
are retained under `/tmp/pr2582-cache-rollback-probe.log`,
`/tmp/pr2582-cache-controls`, `/tmp/pr2582-cache-final-controls`,
`/tmp/pr2582-cache-verify-evidence`, `/tmp/pr2582-cache-speed-evidence`,
`/tmp/pr2582-cache-speed2-evidence` and
`/tmp/pr2582-cache-candidate2-speed-evidence`. The corrected source's final
mutation and size reports remain pending until recorded below.

Final cache validation uses source SHA256
`7f448f8a77851dcbbae67003e5801e0a9d94d7ba68a4c5d2135bc5fa7760ef08`
and owner SHA256
`d646ee28c7db33f3691945df46c7f4dd6a5bec83f77f6cbe233a543b1bdc4f9e`.
Both match the restored local files and the remote before/after hashes.
Full eight-file validation passes **7,185/7,185**, including the 30-check facade
owner. Core typechecking, the 660-name minifier-cache check and all three
missing-state controls pass. Run `fab2223d9548`, seed 20261215, rejects **9/9**
changed-line mutations, including the authored original defect, with zero
production crashes or nondeterminism. Both 30-check baselines pass. This is a
partial changed-line check, not full source closure.

The native-work observation matters: site counts alone left four cache-work
mutations open. A direct Collection retains an authored getter that always
returns the same row value. Two unchanged public reads must perform at most
one native getter read per retained row. Normal warm reads perform zero;
clearing the cache before each read performs two. This is a property-read
counter, not a wrapper-identity or total-allocation assertion. The shared
comparison rejects all four mutations under `enrichment cache work`. A bound
wrong-work calibration uses the same observation and comparison. Runtime
failures from missing enrichment now reject the product law instead of
escaping its observation.

The final size report keeps the package **104 B smaller in gzip**, with
**25 B more Brotli**. The eager app is **44 B smaller in gzip**, with
**96 B more Brotli**. The initial extra-delete candidate measured package
-98 B gzip/-16 B Brotli and app -41 B gzip/+182 B Brotli. The revised helper
improves eager-app compression and avoids that candidate's repeated benchmark
slowdown. Its package Brotli tradeoff remains explicit. These are required
cache-correctness candidates, not an all-formats reduction claim.

Final evidence is retained in `/tmp/pr2582-cache-native-work-final-evidence`,
`/tmp/pr2582-cache-native-work-controls`,
`/tmp/pr2582-cache-candidate2-size-evidence` and
`/tmp/pr2582-cache-candidate2-speed-evidence`. A first size attempt failed while
installing the merge-base worktree. The staged baseline install and repeated
size command then passed. Its benchmark gates had already passed, independently
of that setup failure. Earlier partial mutation reports and unsuccessful
instrument attempts remain preserved.

## Full-scope audit instrument failure (2026-12-15)

The ten-source changed-line audit did not establish a passing broad baseline.
Its instrumentation changes the semantics of the continuous optional chain
`group.buckets?.get(exact)!.add(key)` in `btree-index.ts`. A value wrapper ends
the chain before `.add`, so an absent bucket throws in generated code while
the original returns normally. A present-bucket control succeeds in both.
The existing native index-work file passes 5/5; its instrumented baseline fails
3/5 with that same error. Captured progress includes 34 failing files, whose
remaining causes are not all classified.

The invalid audit job was stopped after preserving progress, generated source
and state. This is no production-law kill or full-scope completion result.
Production was not changed to accommodate the instrument. The framework must
preserve the optional chain before this audit can resume on the final snapshot.
Local evidence is in `/tmp/pr2582-whole-pr-framework-blocker.md` and
`/tmp/pr2582-whole-pr-baseline-progress`. The multi-gigabyte raw captures remain
with the managed job and its saved-job archive.

## Framework retention observation repair (2026-12-15)

This test-only follow-up checks the shared retention owner on production parent
`dd94b0e6b95ed353ba56eb9ffe21579de2d824f6`. The tested owner SHA256 is
`fa3e10b0ad2d56ba13d8aeb3e2f1dfb13797a58c35741bba5f5a873445898413`.
Production, the independent history model, and every refinement check stay
unchanged. No source byte or benchmark measurement changes.

- **Law:** `CollectionConfig.gcTime` counts retention after the last subscriber
  leaves. A Collection whose sync starts without a subscriber instead keeps
  its startup retention, with the documented 50 ms minimum. The shared owner
  already distinguishes these obligations. Before the first flush, an
  unsubscribed Collection owes its startup verdict, not a release-relative
  survival sample.
- **RED:** the Angular CI history with ages `[1]`, projected rows, an immediate
  unmount, and a caller delay of 84 ms records `subscribed: false` and
  `startupKept: true` in both runs. Only its release-relative `retired` field
  differs. A controlled real Angular receiver alternates that unused diagnostic
  alone, preserving actual retirement events and the complete model/check.
  The original recorder reproduces the exact determinism failure at observation
  4, `survival`. The projected recorder passes the same unit under both values.
  The control restores the original source and verifies its hash.
  The next CI head independently reproduces the same exact diagnostic difference
  in the Svelte receiver. Its complete job log is retained separately.
- **Repair:** serialize `startupKept` for unsubscribed survival samples, omitting
  their unpromised release-relative diagnostic. Subscribed samples still expose
  `retired`. No fabricated retirement value, deadline adjustment, or relaxed
  comparison is involved. The exact CI history is a sixth fixed input to the
  same model, production driver and comparison as generated histories.
- **GREEN:** all four retention laws pass through Angular, React, Preact, Vue,
  Solid and Svelte in their normal receiving test configurations: **172 checks
  each, 1,032 total**. Other conformance properties are outside this selection.
  Core and Angular package typechecks pass. The tested before/after owner hashes
  equal the local owner. Formatting, `lint:changed`, and `git diff --check` pass.
  Focused ESLint has no errors and retains one existing `no-shadow` warning.
- **Controls:** existing bound calibrations still reject premature startup
  retirement, premature subscribed retirement before the first flush, a settled
  binding that never subscribes, immediate caller-owned retirement, failure to
  retire, and retirement under a disabling policy. The original diagnostic
  fault is an instrument control, not a production mutation kill. This repair
  makes no new whole-function mutation-closure claim.
- **Reach:** all nineteen declared states remain, with the same six
  constructions, fixed seed 2172, random campaign and run budget. Every state
  enters at least five constructed histories per campaign. The observed minimum
  across all six receivers, four laws, and both campaigns is five for callback,
  omitted/undefined config, changed-plan release, disabled input, enable,
  negative policy, pooling, positive/default supplied policy, and unchanged
  input. The other minima are caller `gcTime: 0` 15, caller-owned plan changes
  10, non-finite policy 10, positive policy 20, projected rows 12, multi-binding
  release 35, disabling supplied policy 10, and early unmount 7. Generated
  histories contribute to those observed totals, separately from the enforced
  constructed minimum.
- **Limits:** these are framework receiving tests, not browser or arbitrary host
  scheduling proofs. The established startup lower bound, deadline slack,
  horizon, exposure freedom and owner limits stay unchanged. Other review gaps,
  the full-scope instrumentation blocker, and final-head CI remain open.

ORC-001/002 preserve the existing authority and pure history model. ORC-003/009
keep the startup/release distinction beside the recorder and in the coverage
map. ORC-004/007 retain the complete arbitrary and campaigns, and reconstruct
the exact failure as a shared fixed input. ORC-005/014 run every affected real
framework binding. ORC-006/010 retain the wrong-retirement controls and the exact
original determinism failure. ORC-008 has no changed model state. ORC-011 adds
no second formulation because the demonstrated fault is an unused recorder
field, not a shared product/model semantic assumption. ORC-012 ties this record
to the tested parent and owner hash. ORC-013 preserves the existing boundary
calibrations. ORC-015 preserves all declared reach and its enforcement.
ORC-016 adds no separate expected answer or ordinary example test.

Evidence is retained in `/tmp/pr2582-angular-diagnostic-evidence`,
`/tmp/pr2582-angular-receivers-evidence`, and the latter's `summary.json`.
The first directory contains original/projected diagnostic controls. The second
contains all six receiver logs, typechecks and matching hashes. Both managed
jobs completed and their results were retrieved.

## Optional compiler demand handler (2026-12-15)

This tests-only follow-up uses production parent
`a17c7867daf4036d502378fc6892cdb960453b08`. The unchanged join source SHA256 is
`5d7b29572ff1ae4ee520f976357826a08e01cf0454e8db7cea54cb43b3e9f951`.
The tested oracle SHA256 is
`d56cbf2ff6ca0cff00c08abb5e204f6a8604dd323acf5dcd12a74d1f55aabf3a`.

- **Law:** `LazyCollectionCallbacks.setDemand?` permits omitting the function.
  A left/right outer join still retains its active-side rows when the opposite
  input is empty. The live-query guide's Basic Joins and `isUndefined` example
  specify that the missing opposite side is undefined. The callback record
  remains present throughout execution.
- **Model and path:** the existing active-row Map now also supplies immutable
  row expectations before each production batch. The real `compileQuery`/D2
  pipeline receives the same generated upserts, deletions, same-key updates and
  multi-delta batches. A weighted fold of actual selected rows preserves
  duplicates and negative multiplicities. The comparison checks `id`, `key`,
  `rev`, multiplicity, and the undefined opposite alias after every graph run.
  It makes no row-order promise and borrows no production join-key classifier.
- **Grammar:** a prepared flag moves the existing five-step setup into resolve,
  keeping every generated tail action. Every former raw history maps to
  `prepared: false`; every former construction maps to `prepared: true`.
  Two maximum-length fixed tails prove reconstruction at the 24-step boundary.
  Both properties retain 60 generated histories and seed 20261213 plus the
  random campaign. Historical seed/path coordinates refer to the earlier
  history representation; the semantic histories remain representable.
- **Reach:** left and right handler-free constructions each reach five
  histories in both campaigns. Generated histories additionally reach 31/27
  left/right cases under the fixed seed in the local run. The sibling caller
  isolation property retains all three states and its five constructed
  histories per campaign. Two controls install a real handler instead of
  omitting it; each selected construction fails only its intended missing
  absent-handler state. Sources restore to the tested hash.
- **GREEN:** unchanged production passes all **29 oracle checks**, plus 19
  neighboring ordinary compiler checks: **48 total**, locally and remotely.
  Core typechecking and focused ESLint pass without errors or warnings.
  The first recorder attempt incorrectly unpacked the compiler's
  `[key, [selectedRow, ...]]` output tuple and failed seven checks. That run is
  an instrument failure, not production RED. Correcting the recorder preserves
  the expected rows and production.
- **Mutants:** partial run `995e17588f66` rejects **5/5** selected mutations,
  with zero gaps, production crashes, excluded tests or nondeterminism. The
  three earlier cached-key work mutations and lost-public-key mutation remain
  rejected. Removing only the optional function-call guard fails the fixed-seed
  left construction under `optional demand handler`, at the legal graph
  execution checkpoint. The outer record guard remains intact. A bound
  wrong-row calibration separately proves row-comparison sensitivity.
- **Limits:** one empty opposite input, four active row IDs, keys `a/b/c/null`,
  up to 24 generated steps and an optional five-step prelude. This does not
  promise callback-record mutation, demand Set identity, delivery order,
  adapter acquisition, or arbitrary value classes. It does not close M179 or
  establish whole-function/whole-PR mutation coverage. Production is unchanged,
  so no new size or speed result is claimed.

ORC-001/002 reuse the optional callback type, documented outer-join law and
independent Map. ORC-003/009 describe the prepared history axis and weighted
recorder beside their code. ORC-004 reconstructs the maximal tails and preserves
all old histories without narrowing the typed step grammar. ORC-005 uses the
real compiled pipeline. ORC-006 rejects missing rows and a required-handler
mutation. ORC-007 preserves fixed/random budgets and direct replay. ORC-008 adds
no model state: revision and row values already existed. ORC-010 preserves
framework failures and uses the shared failure-preserving cleanup helper.
ORC-011 has no identified shared model/production semantic helper.
ORC-012 ties this record to the tested source and owner hashes. ORC-013 exercises
handler presence/absence with neighboring valid callback histories. ORC-014 is
limited to this direct compiler boundary. ORC-015 enforces both new states and
retains the three old ones. ORC-016 runs maximal inputs and corruption controls
through the shared model, driver and judgment without separate expected rows.

Evidence: `/tmp/pr2582-optional-handler-final-evidence`,
`/tmp/pr2582-optional-handler-controls`, and local baseline/type/lint logs with
that prefix. Before/after source and owner hashes match the tested snapshot.
The full-source audit's optional-chain instrumentation problem remains open.


## GC campaign reach (2026-12-15)

This tests-only repair uses production parent
`38b858bb29d64158c2bff67a5be7e60f6cfa1856`. The tested boundary-owner SHA256 is
`92f53ec4e7c1daba12c569f824360a9eccd3631a1452eb464fd9994592f69f78`.
Production, the companion model/checker and all observation checkpoints stay
unchanged.

- **Law:** reuse the GC retention companion's `BaseCollectionConfig.gcTime`
  law and its stated timing assumptions. Subscribers, preloads and persisting
  transactions hold the Collection. The startup/preload handoff, last release,
  controlled idle opportunity and cleanup settlement remain distinct.
- **RED:** CI campaign seed `521463869` missed `write-started-sync` among 250
  histories. Its legacy afterEach minimum failed with zero instead of one.
  A temporary additional fixed campaign reproduced that exact failure before
  edits. Product comparisons passed. This is a sampling failure in the
  instrument, not evidence of a production retention defect.
- **Grammar:** the original 15 focused grammars, constructive interaction
  grammar and automatic-cleanup grammar now expose their parameter records.
  Their resolver bodies are token-identical to the previous mapped bodies.
  The complete production driver and seven fixed review histories are also
  token-identical. Every old base history remains representable, including
  its entire 6–14-command interaction tail and all existing timing bounds.
  The three base families retain their 5:1:1 weights.
- **Reach:** twenty constructions require all 33 states over five bases
  each. A maximal-subset construction supplies another five histories for all
  states. Every state reaches at least ten constructed histories in each of the original
  fixed campaign, retained CI-seed campaign and random campaign. Each history
  runs optional preparations on fresh Collections, then its complete base.
  Construction adds its required preparation without removing any existing
  base preparation. The subset grammar admits zero through nineteen
  preparations. Twenty-one marginal subset shapes across twenty actual
  builders preserve their base and prior preparations in **420/420 checks**.
  Each preparation is an independent lifecycle run, not a restart. The same
  model, driver and comparison judge every run. Separately measured `base:`
  labels preserve incidental counts without satisfying a missing preparation.
  The framework enforces constructed minima instead of requiring a lucky
  sample. The generated budget remains 250 per campaign.
- **GREEN:** the complete owner passes **94/94 checks**. The unchanged shared
  checker calibration file passes **7/7**, for **101/101 total**. Core types and
  focused ESLint pass without errors or warnings.
- **Controls:** omitting preparation from each construction rejects all
  twenty selected units at the intended missing-state gate. Their failures
  name every one of the 33 required states. The base still executes its full
  production history. Restored source hashes match the tested owner. These
  are reach controls, not registered production-mutant kills. Existing checker
  controls reject missing, duplicate, extra and obsolete optimistic keys.
- **Limits:** this repairs deterministic campaign reach. It does not prove
  complete lifecycle mutation coverage or add a native-host receiving claim.
  The existing controlled idle law, public liveness freedom, cleanup-restart
  exclusion and pending-draft restoration limit stay unchanged. Historical
  seed/path coordinates refer to the old mapped representation. The original
  source and command preserve the failing campaign. The new representation
  retains direct unit replay and the reported CI seed.

The original reproduction is `/tmp/pr2582-gc-reach-red/result.log`, with its
exact command and restored source. Final checks use:

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/collection-gc-retention-oracle.property.test.ts tests/collection-gc-retention-calibration.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
pnpm exec eslint packages/db/tests/collection-gc-retention-oracle.property.test.ts --max-warnings=0
```

Reach counts and tested hash: `/tmp/pr2582-gc-constructed-final2`.
Omission controls: `/tmp/pr2582-gc-omission-controls5`.
Token comparisons: `/tmp/pr2582-gc-builder-fidelity/summary.json`.
The first control selector selected zero tests and earns no evidence credit.
A second reporter omitted nested causes from its JSON; final controls inspect
both selected test outcomes and the original missing-state cause text.
The initial preparation selector replaced an incidental preparation. The final
subset builder preserves every previous preparation and adds the requested one.
The initial mapped-base reconstruction and type failures were instrument
failures, preserved separately from the original campaign RED.

ORC-001/002 reuse the unchanged law and independent model. ORC-003/009 explain
the independent runs and their separate reach labels. ORC-004 preserves
all original builder bodies, domains, legal-action checks and fixed witnesses.
Removing any preparation loses its required state, as the omission controls
show. ORC-005 keeps the real Collection path and every comparison cut.
ORC-006 retains the seven wrong-observation checker controls. ORC-007 preserves
250 runs and the original fixed seed, adds the CI seed, and retains direct
replay. ORC-008 introduces no model state. ORC-010 retains the identical
failure-preserving cleanup. ORC-011 has no new shared semantic-fault hypothesis.
ORC-012 ties the evidence to the parent and tested owner hash. ORC-013 retains
every old below/at-deadline comparison. ORC-014 makes no new native-host claim.
ORC-015 requires all 33 states and checks every construction's omission.
ORC-016 adds no expected answer or unit test. This evidence does not close the
separate whole-PR mutation or final-review gaps.

Constructed-history counts exclude incidental base-run reach:

| Required state | Seed 20261026 | Seed 521463869 | Random |
| --- | ---: | ---: | ---: |
| queued-idle-renewal | 13 | 13 | 14 |
| startup-release-before-floor | 32 | 30 | 39 |
| last-unsubscribe-short | 18 | 17 | 21 |
| pending-rollback | 27 | 25 | 29 |
| pending-does-not-hold | 26 | 25 | 29 |
| sibling-persisting | 51 | 60 | 65 |
| preload-last-release | 13 | 12 | 11 |
| disabled-gc | 12 | 11 | 12 |
| delayed-commit | 18 | 17 | 19 |
| write-started-sync | 29 | 23 | 25 |
| late-release-short | 37 | 35 | 42 |
| warm-preload-persisting | 17 | 17 | 20 |
| warm-preload-queued-idle | 11 | 10 | 14 |
| warm-preload-repeated | 15 | 15 | 16 |
| preload-failure-held | 12 | 12 | 14 |
| preload-failure-last | 14 | 12 | 11 |
| sibling-oldest-first | 31 | 40 | 34 |
| sibling-newest-first | 32 | 34 | 41 |
| async-cleanup-settlement | 11 | 12 | 12 |
| async-cleanup-pending-idle | 17 | 18 | 20 |
| retired-settlement | 11 | 13 | 15 |
| retired-sibling-held | 11 | 13 | 15 |
| pending-subscription-held | 13 | 12 | 12 |
| pending-last-unsubscribe | 17 | 17 | 17 |
| concurrent-preload | 23 | 18 | 21 |
| interaction-subscriber-multiplicity | 13 | 12 | 11 |
| interaction-delayed-commit | 13 | 12 | 11 |
| interaction-three-persisting | 13 | 12 | 11 |
| interaction-preload-between-settlements | 13 | 12 | 11 |
| interaction-nonfifo-settlement | 13 | 12 | 11 |
| automatic-cleanup-held | 11 | 11 | 13 |
| automatic-cleanup-pending-rollback | 11 | 11 | 13 |
| automatic-cleanup-rejected | 11 | 11 | 13 |

## Lazy parent-update grammar and retry observations (2026-12-15)

This tests-only follow-up starts from `66d59539fe35512bed4ab2e5e4a7a2bd9119cc1a`.
Tested oracle SHA256:
`443b8c0ebb4ffd7c6ce6c1b756f57e1231b644e21f3f108a82bb61a467f3de0c`.
The local, remote before/after and control-restored hashes match. Production
and the minifier cache are unchanged.

- **Law:** architecture laws 9, 10 and 16 already distinguish acquisition
  coverage, pending work, authoritative replay and displayed request errors.
  Presenting unchanged demand again retries every held key whose latest lazy
  acquisition failed. A newer pending acquisition already supplies coverage.
  An authoritative replay's failed publication gate still needs authoritative
  recovery. No new product law or checkpoint is adopted.
- **Instrument RED:** repeating a non-join-key update while its retry remained
  pending failed the original recorder at step 4, `failed demand retries after
  parent update`. The old assertion inferred retry need from the displayed
  error alone. It falsely demanded duplicate work. The exact original owner,
  command, failure and restored hash are in `/tmp/pr2582-parent-update-red2`.
  This is not a production defect RED.
- **Grammar:** `parent-update` joins the real lazy step arbitrary, with keys
  1/2/3. Every previous step, prefix, option and complete ten-step generated
  tail remains representable. Primitive records replace uninvertible mapped
  records without truncating actions. The broad property's 100-history budget
  remains; seed 20261214 now runs beside its random campaign. The focused
  property's budget stays 20, with its same fixed and random campaigns.
- **Constructions:** eight schedules cross ordinary, windowed and deferred
  child-start query receivers. Twenty-four additive preparations and one
  maximal construction retain the key, base and every prior preparation.
  Each preparation runs on fresh Collections through the same model, driver
  and per-step comparisons, followed by the complete base. The arbitrary admits
  every preparation subset. All 1,300 builder-preservation checks pass over
  both keys and empty, singleton and maximal subsets. A fixed history exercises
  all 24 preparations and a complete ten-step tail. Invalid keys, unknown or
  repeated preparations and tails longer than ten are outside that grammar.
- **Reach:** all ten states below have enforced constructed minima. Counts
  exclude the separately measured `base:` observations. Removing preparations
  from all 25 selected builders rejects every intended required state through
  the same driver; restored source matches. These are framework reach failures,
  not production crashes or law kills.
- **GREEN:** the full source-health owner passes **647/647 checks**, including
  both bound calibrations. Core types and focused ESLint pass without warnings.
  The model keeps the existing replay-origin input fact after settlement.
  It derives retry need from requested, failed and pending acquisitions rather
  than the coarser displayed error.
- **Mutants:** partial report `063282a055d8` rejects **3/3** authored mutations
  under `source-health.same-reference-failed-retry`: ignoring failed unchanged
  demand, omitting a held key and retaining the error after synchronous success.
  Both selected 84-check baselines pass, with zero nondeterminism, production
  crashes, exclusions or gaps. This is selected sensitivity, not full mutation
  closure. Bound calibrations additionally remove the observed retry requests
  or add a duplicate while a retry remains pending; the shared check rejects
  each under the named law without changing model inputs or production.
- **Limits:** numeric parent keys and the existing bounded source/demand
  grammar. The Effect is a neighboring row observer whose independent requests
  succeed. Its own failed loads obey the separate fail-closed law. This witness
  makes no Effect request-error, provider, framework or intermediate-publication
  claim. Seven old anchors, full-scope instrumentation, historical original
  RED logs, projection histories and final independent review remain separate.

Three neighboring instrument defects were exposed and retained as shared-model
fixed histories. An idempotent `parent(key)` after a non-join-key update formerly
issued a conflicting insert; the driver now writes only when membership changes
(NF39). A fresh restart could synchronously receive row 10 before the explicit
row 99, even outside a subscription-status callback. Expected fresh rows now
come from this run's controlled provider writes, never the Collection's result
(NF40). A parent update behind failed source readiness can start a parked logical
acquisition without an adapter request; subsequent updates preserve that parked
coverage (NF41). The model applies its existing parked-demand rule there.

The positive input-delivery probe in
`/tmp/pr2582-parent-neighbor-input-probes/events.log` records the actual snapshot
request for key 2 with no provider request while readiness is held. It also
records provider-authored row 10 in fresh sync run 2. The probe still fails the
old assertions, preserving the accusation rather than supplying a green result.
The older 629-check neighbor run has two instrument failures; the final
647-check run includes their repairs and regressions. Earlier failed expansion
and typecheck attempts remain preserved and receive no production RED credit.

| Required state | Guaranteed per campaign | Fixed seed | Random |
| --- | ---: | ---: | ---: |
| Same-reference demand retries failed coverage | 110 | 113 | 114 |
| Parent update retries several failed held keys | 20 | 45 | 44 |
| Parent update retries another held key | 20 | 41 | 40 |
| Parent update retries a thrown load | 20 | 44 | 41 |
| Parent update retries a failed multi-key load | 20 | 27 | 27 |
| Parent update keeps an already pending retry | 20 | 24 | 28 |
| Parent update retries synchronously | 20 | 28 | 25 |
| Windowed parent update retries failed coverage | 40 | 49 | 48 |
| Deferred-start parent update retries failed coverage | 40 | 47 | 47 |
| Parent update keeps coverage behind held source readiness | 20 | 27 | 25 |

Evidence: `/tmp/pr2582-parent-final-evidence/pr2582-parent-final` contains the
full native report, before/after hashes, types, lint, both baseline results,
mutation replay coordinates and `reach-summary.json`.
`/tmp/pr2582-parent-builder-controls` records the 1,300 preservation checks;
`/tmp/pr2582-parent-omission-controls` records all 25 missing-state failures.
The executed job is `/tmp/pr2582-parent-final.sh`.

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/source-health-oracle.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
pnpm exec eslint packages/db/tests/source-health-oracle.test.ts --max-warnings=0
```

ORC-001/002 keep architecture authority and the independent source/demand
account. ORC-003/009 distinguish request error, acquisition outcome and replay
origin beside the code. The design-grammar trigger is the changed model:
replay origin distinguishes a failed authoritative replacement from failed
lazy coverage; a newer pending acquisition distinguishes the repeated-update
neighbor. Keeping origin in a separate Set reuses the existing serial-keyed
model instead of copying production segments. Deriving it only from pending
loads loses that fact after settlement. ORC-004 preserves the full base and
tests marginal subsets and maximum tails. ORC-005 retains real compiled joins,
actual adapter requests and every old comparison cut. ORC-006 has both bound
wrong-observation controls and three reproducible selected mutation rejections.
ORC-007 retains direct unit replay and adds a fixed broad campaign. ORC-008
records the distinguishing continuation for replay-origin state. ORC-010 keeps
the existing cleanup path; it adds no new failure-fidelity claim. ORC-011 has no
new shared semantic-fault hypothesis. ORC-012 ties this bounded evidence to the
exact tested hash. ORC-013 distinguishes retry from pending and authoritative
replay. ORC-014 is limited to the controlled core boundary. ORC-015 enforces all
ten states and rejects each construction's omission. ORC-016 adds only shared
histories and calibrations, without unit tests or concrete expected answers.


## Open source projection and replacement coverage (2026-12-15)

This tests-only follow-up starts from `d04280294956e5748f63a9311a84002bea03217c`.
Its tested oracle SHA256 is
`e69cef95452adf6c97105f674416c7c06050ef18672d0e8eca8fd14218ec650b`.
Remote before/after, native, omission-control, cleanup-control and local hashes
match. Production and the minifier cache are unchanged.

- **Law:** the adapter reads its source writes inside an open sync transaction,
  while public reads still show the applied source rows and optimistic intent.
  Partial updates keep omitted fields. Full updates replace the source row.
  An open snapshot or truncate replaces the adapter baseline, and abort restores
  the preceding accepted baseline. An accepted replacement applies the queued
  prefix beneath still-persisting optimistic intent. Authorities are
  `SyncConfig.rowUpdateMode`, the sync/snapshot and accepted-transaction contracts,
  and the existing optimistic and source-health executable models.
- **Baseline:** unchanged production passes. The original accepted-source
  property, its complete grammar and observations remain. Its comparison body
  moves unchanged into a shared helper with the law name as a parameter.
  The new `collection-state.open-source-projection` property supplies the missing
  open-write, partial-merge, abort and replacement histories. No production
  defect RED is claimed.
- **Model:** three ordinary Maps distinguish the accepted source baseline,
  current open writes and applied public source rows. A boolean adds only the
  unrelated optimistic insertion. The model folds input operations without
  importing production projection helpers, queues or cache machinery. Aborting
  drops the current writing Map. Committing a replacement updates both source
  and public baselines. Ordinary accepted diffs wait for the controlled mutation.
- **Grammar:** four numeric source keys and flat optional numeric fields,
  zero to twelve sequential source transactions, zero to six writes per
  transaction, commit/abort, and diff/truncate/snapshot boundaries. Each history
  runs through default-partial, explicit partial and full modes. Nine optional
  preparations use fresh Collections, followed by the complete generated base.
  Ten builders add their preparation without removing prior preparations,
  parameter values or any tail. The maximal construction keeps all nine.
- **Reach:** each preparation/mode state has a guaranteed minimum of ten
  constructed histories per campaign. Actual constructed totals are below.
  Input-delivery markers follow returned real sync calls. A semantic wrong
  result does not lose reach merely because it is wrong. The original positive
  probe independently records the held public/source split. Ten missing-
  preparation controls reject all 27 required states and restore the exact
  source hash. These are framework reach errors, not production law kills.
- **GREEN:** the full retention owner passes **160/160** checks. The neighboring
  optimistic owner and calibrations pass **293/293**, for **453/453** total.
  Core types and focused ESLint pass without warnings. Both normal campaigns
  use the same 25-history budget, model, driver and check, with fixed seed
  20261215 and a random seed. All six new bound calibrations pass.
- **Mutants:** partial run `ecd9c32fc23c` rejects **6/6** authored mutants on
  reproducible fixed-seed routes. Both selected 53-check baselines pass, with
  zero nondeterminism, exclusions, crashes or gaps. This is selected sensitivity,
  not a full-source mutation audit. Three mutants first fail `source projection`:
  replacing partial updates, reading through a truncated baseline, and retaining
  an aborted projection. Three first fail the preserved `accepted source baseline`
  law: reading through a deletion, omitting a staged write and yielding a null
  deletion marker. The raw report retains each exact key and route.
- **Fidelity:** one executed fault control corrupts an actual open-write
  observation and makes both partial-mode cleanups throw. The original
  `source projection` mismatch at `queued-update/default-partial/0:write 0`
  remains primary, with both cleanup diagnostics. A cleanup-only control reports
  `Oracle cleanup failed` with both causes. Both restore the tested source.
- **Grammar controls:** 440 checks run the actual ten builders over all four
  targets and eleven preparation-subset shapes. They retain base object identity,
  every previous preparation, and a fresh preparation list. A fixed history
  reconstructs all nine preparations plus twelve transactions of six writes.
  Seven exclusion controls reject an invalid key, unknown/repeated preparations,
  excessive transaction/write counts, a short initial array and an invalid field.
- **Limits:** controlled core sync calls and flat numeric fields only. Metadata,
  nested open transactions, provider delivery, callbacks and framework scheduling
  remain with their existing owners. The seven old refactor/comparison anchors,
  invalid broad-audit instrumentation, historical original RED logs and final
  independent review remain open. This closes the bounded NF37 history gap,
  without claiming full-function closure.

Each row below has three distinct required states: default-partial, partial and
full. The counts coincide across modes because the same history executes each.
Totals include constructions only, not generated or fixed histories.

| Required schedule in each update mode | Guaranteed per campaign | Fixed seed | Random |
| --- | ---: | ---: | ---: |
| a queued update omits a previously supplied field | 10 | 21 | 18 |
| a source snapshot commits above queued writes | 10 | 23 | 18 |
| a source snapshot opens and aborts above queued writes | 10 | 22 | 16 |
| a source truncate commits above queued writes | 10 | 29 | 17 |
| a source truncate opens and aborts above queued writes | 10 | 22 | 19 |
| an empty source snapshot commits over existing rows | 10 | 22 | 19 |
| an empty source truncate commits over existing rows | 10 | 23 | 20 |
| an open update aborts above a queued source write | 10 | 22 | 24 |
| an update follows deletion of a row with another field | 10 | 27 | 18 |

Removing each grammar axis loses a distinct observation: omitted fields separate
partial and full modes, abort separates writing from accepted state, an ordinary
commit separates accepted from public rows, and replacement separates prior
source fields from a new baseline. Empty replacements distinguish replacement
from an ordinary empty transaction. The unrelated persisting insertion separates
source projection from optimistic rows. No new contract or allowed-set policy
is adopted.

Evidence: `/tmp/pr2582-projection-final-evidence/pr2582-projection-final` contains
full native/types/lint output, before/after hashes, `reach-summary.json`, both
mutation baselines, the complete report and replay coordinates. The executed
script is `/tmp/pr2582-projection-final.sh`. Builder, omission and paired-cleanup
controls are in `/tmp/pr2582-projection-builder-controls`,
`/tmp/pr2582-projection-omission-controls` and
`/tmp/pr2582-projection-fidelity-controls`. The initial source/public probe is
`/tmp/pr2582-projection-boundary-probe.log`. Earlier reach, type and control
instrument attempts remain preserved and receive no production RED credit.

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/collection-state-retention-oracle.property.test.ts tests/optimistic-history-outcomes-oracle.test.ts tests/optimistic-history-outcomes-calibration.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
pnpm exec eslint packages/db/tests/collection-state-retention-oracle.property.test.ts --max-warnings=0
```

ORC-001/002 use existing transaction contracts and an independent Map fold.
ORC-003/009 place prose beside the model and map accepted/writing/applied to
observation cuts, not production caches. ORC-004 has reconstruction, ablation,
marginal subsets, maximum tails and seven exclusions. ORC-005 observes the
actual adapter-facing projection and public rows after every open/write/close
cut, before release and after settlement. No missing-input hypothesis survives
the direct sync delivery and positive boundary probe. ORC-006 has six bound
calibrations and six reproducible selected mutant rejections. ORC-007 retains
the shared unit/seed/path replay interface and fixed/random campaign parity.
ORC-008 distinguishes accepted from writing by abort, applied from accepted by
release, and partial from full by the next omitted-field write. The design-
grammar trigger is the new stateful model: a single source Map loses the
open/abort/public distinction, while a copied queue is unnecessary. Those three
cuts plus optimistic presence suffice for this bounded sequential grammar.
ORC-010 has executed primary-plus-two-cleanup and cleanup-only controls.
ORC-011 has no named new shared-fault hypothesis requiring another formulation.
ORC-012 ties evidence to the exact tested hash. ORC-013 distinguishes ordinary,
replacement and aborted boundaries with empty and nonempty neighbors.
ORC-014 makes no external-provider or real-host transfer claim. ORC-015 enforces
all 27 states and each construction's omission. ORC-016 uses only shared-model
histories and bound calibrations, without new unit tests or fixed answers.

## Projection and facade failure reporting (2026-12-15)

Final-head review of `c7f1177d723441f31c8f0fa192a6fc83f9096937` found three
instrument defects. A facade cleanup-only failure registered as a product-law
violation. Each source-projection driver could pass a thrown non-data value to
the framework, replacing the product failure with `OracleDataError`.

- **Law:** preserve the original law and observation cut, distinguish secondary
  cleanup diagnostics, and let framework errors escape (ORC-010). Product
  expectations, source Maps, histories, budgets and receiving paths are unchanged.
- **RED:** ten fault controls used the actual drivers and comparisons at `c7`.
  Cleanup alone failed the registered `receiving cleanup` law. Symbol, function
  and class-instance throws in each projection driver became `OracleDataError`.
  Paired product/cleanup faults and actual framework errors supplied controls.
  These are instrument RED results, not production-defect evidence.
- **Repair:** use the existing `asProductionError` at both projection catches,
  after `rethrowOracleFailure`. Throw an instrument error when facade cleanup
  alone fails. Earlier product mismatches still carry their cleanup diagnostics.
- **GREEN:** all ten controls preserve their intended classification. The paired
  facade fault keeps its original law and both distinct cleanup causes. Actual
  framework errors retain their identity. Every fault edit is restored.
  Ten owner/neighbor files pass **7,521/7,521** checks. Core types and focused
  ESLint pass without warnings.
- **Mutation preservation:** partial run `5e55f565e294` retains all **9/9** cache
  rejections; `eb70e2e55474` retains all **6/6** selected projection rejections.
  Their 30-check and 53-check baselines pass. Both reports show zero gaps,
  crashes, exclusions and nondeterminism. These selected runs do not replace
  the blocked full-source audit.
- **Reach and limits:** no grammar, declared state, construction, comparison
  checkpoint or observation promise changes. Existing reach controls and bounds
  still apply. This repair does not close the seven old mutation anchors,
  replay-coverage investigation, current CI failure, historical RED-log gap,
  wider provider/framework paths or full-function audit.

Tested/restored source hashes are
`8c96aa0f768e3806e48878a1471b80d3b52e61b43940a976a9541ce2e822cc6a`
for the retention owner and
`a22e09ec106134bed1c3988d8f96c7ad05348c1fc92a75a117078df02b782c24`
for the facade rollback owner. Production state remains
`7f448f8a77851dcbbae67003e5801e0a9d94d7ba68a4c5d2135bc5fa7760ef08`.
The reports, exact commands, full logs and hashes are in
`/tmp/pr2582-c7-fidelity-final-evidence/pr2582-c7-fidelity-final`; the executed
script is `/tmp/pr2582-c7-fidelity-final.sh`. Original and repaired controls are
in `/tmp/pr2582-c7-fidelity-red` and `/tmp/pr2582-c7-fidelity-green`.

ORC-001/002/003/005/009 retain the existing laws, independent models and actual
receivers. ORC-004/007/008/013/014/015 retain their unchanged grammar, replay,
state distinctions, boundaries and component limits. ORC-006/010 have the ten
executed fault controls and fifteen preserved selected mutation rejections.
ORC-011 has no new shared semantic-model hypothesis; this change repairs error
transport. ORC-012 records exact hashes and open limits here. ORC-016 adds no
unit tests or separate expected answers.


## Ordered release-pass participant classification (2026-12-15)

The request-authority oracle accused a blocked graph pass of losing a pending
request's participant. The pass ran inside acquisition release, where ordered
refinement is intentionally blocked. It started no request and the existing
request already had a tracked result. The initiating caller's participant
obligation still applies to ordinary, unblocked calls.

- **Law:** ARCHITECTURE, Ordered requests, continuation, and recovery, blocks
  refinement until a release pass unwinds. Atomic window publication retains
  every participant the initiating operation owns. Neither law changes.
- **RED:** the prior-head minified API job and an exact native replay fail at
  `load-more-participant`. Campaign seed `-1174774473`, shrink path
  `5799:0:0:0:0:2:8:12`, property `ordered-loader.request-authority`, unit
  `random seed: generated`. A diagnostic confirms release reentry, no new
  request, and an existing tracked participant. This is an oracle-classification
  defect, not a production-defect RED.
- **Repair:** classify calls from the driver's existing synchronous release
  boundary. The stale finite self-release remains an ordinary graph pass.
  Blocked calls must start no request. Unblocked calls still return the exact
  pending participant. The driver reads no minified private member name.
- **Histories and reach:** the existing broad arbitrary, budgets, fixed seeds
  and comparisons remain. The exact CI history becomes a shared-driver fixed
  regression. An adjunct grammar varies width 1/2, offset 0/1, installed extent
  1/3, release errors and a complete zero-to-eight-command suffix. Seven setup
  commands reach the actual blocked-release/pending-request cut before that
  suffix. Five fresh builders enforce at least 25 constructed histories per
  normal campaign. Generated histories use the same model, driver and check.
- **Sensitivity:** restoring the original classifier reproduces the original
  participant accusation. Separate faults that remove or substitute an
  ordinary returned participant fail the same original checkpoint. Five
  omission controls reject the missing declared boundary, one per builder.
  All eight controls restore the exact source hash. These instrument controls
  are separate from production-mutant kills.
- **Grammar controls:** 240 checks exercise the five actual builders over all
  sixteen width/offset/extent/error cells and empty, single and maximum tails.
  Every builder preserves each base field, command reference and complete tail,
  while allocating a fresh history and command array. Six nearby invalid
  values are rejected. Shared constant commands retain their existing identity
  requirement, so these builders do not claim JSON round-trip admission.
- **Limits:** this repairs the controlled component oracle. It does not add a
  provider, framework or public-window promise, close the seven old mutation
  anchors or framework instrumentation blocker, or repair the separately
  confirmed redundant lazy load after replay. Production is unchanged.

**GREEN:** the final native owner passes **2,558/2,558** checks. All seven
minified API files pass **3,571/3,571** checks. The exact original CI seed/path
also passes directly against the minified build. Core types and focused ESLint
pass without warnings. Each native and minified fixed/random campaign records
exactly 25 constructed boundary histories and 32 generated boundary histories.
The eight fault/omission controls and 240 builder checks use the final owner.

Tested before/after, restored and local owner SHA256 is
`fdda16568e9a607458e7ec8c7d8ec64983ee2f1aa56d4b4528f37f1a29fa96ed`.
The unchanged production loader is
`be1cb743d9fc36792e4226d35a219e032a0390cc19717402cee4778c517a7a90`.
All final Arca results are collected in
`/tmp/pr2582-ordered-participant-final2-evidence/pr2582-ordered-participant-final`.
The executed script is `/tmp/pr2582-ordered-participant-final2.sh`.
Controls and restoration hashes are in `/tmp/pr2582-ordered-participant-controls3`.
The actual-builder script and report are
`/tmp/pr2582-ordered-participant-builder-controls.cjs` and its adjacent JSON.
The original CI log and native replay remain in
`/tmp/pr2582-c7-minified-job-clean.log` and
`/tmp/pr2582-c7-ordered-native-replay.log`.

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/query/ordered-source-loader-state-oracle.test.ts
pnpm --filter @tanstack/db exec vitest run --config vitest.dist.config.ts --coverage.enabled=false --maxWorkers=1
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
```

The first native draft passed but its minified run failed because it read the
internal `isRequesting` callback, which the existing cache renames. That failed
instrument attempt is preserved separately. The final recorder uses release
callback provenance already required by the existing continuation judgment.
An earlier round-trip construction was rejected by the command arbitrary's
identity requirement. No comparison, budget or prior construction was removed.

ORC-001/002 retain the adopted laws and independent request ledger.
ORC-003/009 explain the call boundary beside the driver and grammar.
ORC-004 has original-trace reconstruction, axis ablation, maximum tails and
six exclusions. ORC-005 observes actual callback entry, request issue and
returned participants, without a missing-input hypothesis. ORC-006/010 have
original-classifier, missing/wrong participant and missing-state controls at
unchanged checkpoints. ORC-007 retains direct unit/seed/path replay and both
normal campaigns. ORC-008 changes no semantic model state. ORC-011 introduces
no shared semantic-model hypothesis. ORC-012 ties this record to final hashes.
ORC-013 distinguishes blocked reentry from an initiating call and the stale
self-release. ORC-014 makes no external-host transfer claim. ORC-015 declares
the actual boundary and controls each builder. ORC-016 adds only shared-model
histories, with no ordinary unit test or separate expected product answer.

## Successful replay retains lazy-demand coverage (2026-12-15)

A failed child acquisition followed by a successful source replay recovered
rows and health, but left the controller's retained segment marked failed.
Updating a parent's non-join field then started the same child acquisition
again. Architecture laws 9, 10 and 16 already require successful replay to
cover the retained demand. The primary oracle missed the defect because it
checked requests for failed and pending keys, without checking zero requests
for unchanged covered keys.

The pre-edit receiving inventory was written before production changed.
Native generated histories and all 24 explicit receiving paths rejected the
old implementation at `covered demand is not requested again`. Real Chromium
then rejected all 24 paths at that same registered comparison. Its 24
fixed-history determinism checks passed. The browser recorded 72 deliveries
whose built, served and executed bytes matched exactly, with no native runtime
or cleanup errors. The pre-edit gate records an empty production diff and
matching local and tested source hashes at 11:33:57 UTC.

The repair updates the existing segment state when the existing replay
verdict succeeds. `CollectionSubscriber` supplies that verdict to
`SubsetDemandController.settleReplay`. Failed replay changes no segment to
settled. This combines coverage settlement with the existing request-error
settlement, without another generation, retained structure or recovery path.
The old `clearRequestErrors` mangled slot is reused for `settleReplay`.

- **Law:** unchanged covered keys start no acquisition, including after an
  authoritative replay. The independent demand model establishes coverage
  from reported current load outcomes, without reading controller segments.
  Failed replay and pending work retain their existing distinct obligations.
- **Histories and reach:** truncate/reload, ordinary/windowed/deferred child
  start and four public construction APIs give 24 required cells. Each normal
  primary campaign constructs five histories for every cell. The grammar also
  varies rejection/throw, keys 2/3, one/two replay attempts, one/three parent
  updates and which parent's non-join field changes. Each preparation retains
  the complete old generated history and its existing comparisons and budgets.
- **Real receivers:** the browser-safe projection computes expected joined
  rows from its input keys and shares the primary owner's zero-request check.
  Native Node, the minified public API and Chromium execute the same grammar,
  recorder and comparison. Every receiving construction adds a fixture before
  its complete sampled base, preserving earlier preparations as well.
- **Calibration and failure fidelity:** the bound duplicate-request control
  rejects an extra acquisition. Eight actual-recorder controls separately
  check clean success, duplicate request, lost cause, pending load, missing
  rows, cleanup-only failure, runtime-only failure, and a product failure with
  two cleanup failures plus a runtime failure. The paired report retains the
  original law and checkpoint and all three secondary diagnostics. Cleanup or
  runtime failure alone remains a driver error.
- **Grammar controls:** 2,304 covered-demand and 2,976 retry builder checks
  preserve their bases and earlier preparations. Nine nearby invalid inputs
  reject. All 24 covered-demand and 31 retry omission controls reject every
  required state their actual builders promise. The shared receiving builders
  pass 576 preservation checks and five exclusions, including data round
  trips. All 24 receiving omissions fail their required state. Every temporary
  source or recorder change restores its exact tested hash.
- **Adjacent enforcement:** synchronous error clearance is now required in the
  existing synchronous retry constructions. Separate truncate/reload replay
  constructions keep a replay pending while a synchronous load returns.
  These additions preserve the broad owner's earlier laws and minima.
- **Limits:** the selected synchronous-abort guard mutation survives. No
  independently distinguishing history or guard removal is claimed. The seven
  earlier mutation anchors, optional-chain instrumentation blocker and missing
  original historical RED logs remain open. This core law adds no failed
  Effect retry, provider transport or framework hook scheduling promise.

The final rerun after the receiving-grammar preservation repair passes
**1,115 native**, **3,697 minified** and **126 Chromium** checks, core types
and focused lint. The primary, native receiving, minified receiving and
Chromium campaigns each enforce five constructions for every one of their
24 path states in both fixed and random campaigns. All 2,111 Chromium
deliveries have identical artifact, served and executed bytes. All 124 build
inputs remain unchanged. Before/after and local hashes match exactly.

Automatically generated changed-line run `25ebe9b3eaf4` passes both complete
owner baselines (791 primary plus 126 native receiving checks), and rejects
all five mutations on lines changed since e0f. These change successful replay
to unconditional coverage, omit successful coverage, omit the subscriber's
settlement call, remove its optional receiver, or reverse the success verdict.
All reject through registered comparisons, with zero nondeterminism,
exclusions or production crashes. Before/after hashes match. The run selects
five of 573 generated mutations by changed line. The other 568 remain
unjudged by this run. This is not a full changed-function audit.

Selected run `1a9f1ef4f417` has a passing 228-check baseline and four registered
law rejections from five authored mutations. Restoring the original failed
coverage rejects at the covered-demand comparison. Treating failed replay as
coverage also rejects. Removing the pending-replay outcome guard or omitting
synchronous success reporting rejects. Removing only the synchronous abort
guard survives as `not-observed`. This is bounded sensitivity, not a passing
whole-function or whole-PR mutation audit.

Shipped size on Linux against merge base `e0825097f` is **DB -87 B gzip /
+25 B Brotli**, **eager app -25 B gzip / +7 B Brotli**, and **eager includes
+17 B gzip / +42 B Brotli**. The successful measurement preinstalled the
baseline through the staged release installer. Its earlier implicit proxy
installation failure remains preserved separately.

A quiet e0f/candidate/e0f bracket ran 64 benchmark cases and all three 40-run
scaling campaigns. Both existing gates pass. Write geometric means are
0.97x/0.97x and cold-hydration means are 1.00x/1.01x. The unindexed synced
10,000-row `list: newest 50 open` cold case is flagged against both controls:
13.641/14.438 ms versus 23.313 ms. This result does not establish universal
absence of slowdown. The earlier scaling cliff and all prior benchmark
attempts remain separate evidence.

Artifacts are local at `/tmp/pr2582-f13-pre-production-gate.json`,
`/tmp/pr2582-covered-browser-red3-evidence`,
`/tmp/pr2582-replay-coverage-red24-final`,
`/tmp/pr2582-f13-final-evidence`, `/tmp/pr2582-f13-builder-controls`,
`/tmp/pr2582-f13-omission-controls`,
`/tmp/pr2582-f13-receiving-builder-controls`,
`/tmp/pr2582-f13-receiving-omission-controls`,
`/tmp/pr2582-f13-check-fidelity`, `/tmp/pr2582-f13-size2-evidence`, and
`/tmp/pr2582-f13-speed-evidence`. Their adjacent scripts preserve exact
commands. The first browser loader/byte-correspondence failures, first held
readiness construction failure, first receiving construction range failure,
and scratch parser/cross-realm control failures supply no product RED credit.

The final rerun is collected at `/tmp/pr2582-f13-final2-evidence` and the
changed-line report at `/tmp/pr2582-f13-functions-evidence`. The consolidated
hash, campaign and delivery check is `/tmp/pr2582-f13-final-proof.json`.
No owned Arca job remains running. The tested source hashes are:

| File | SHA256 |
| --- | --- |
| `subset-demand-controller.ts` | `03006bcabe1ebc7e3da819265191c1fd2f132e9e0cb2f84d13d8303da2e9a586` |
| `collection-subscriber.ts` | `c8fe318bff1ff3fbc0373354b79cb16a91491e97592fd81abdb75689ebcf0bbc` |
| `mangle-cache.json` | `2f14c891fd2603494ab451657592e668b3705085a888ed5b9cc4ca9a4e540419` |
| Primary `source-health-oracle.test.ts` | `5727b0dc34fba7c107eb803990c14f4943e27396e9ff7f749e4a1bdefe5b7796` |
| Shared `source-health-covered-demand-oracle.ts` | `b866e74522d0677302974550094648255ff0427b8fdb9ca129e73c65de49ee4d` |
| Receiving driver | `c39f077475c0e0abbdafbcd89b4a999c39d2efd89659dc32697d3ff85567ec2a` |
| Native registrar | `45cc71fb90aa9dc697e7f078b2eb77e76eacf9c3ef1f5efeeb3ddb02df8a9b51` |
| Chromium registrar | `9e4391a98703ec66a37aff298af5bd3d0b2d7cf24cd509d7853430db8460a478` |
| Browser entry point | `7f804c7f7d02af9716c0da9a9d029b2b4fc9502ab826abbecd1a30566e127728` |

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/source-health-oracle.test.ts tests/source-health-covered-demand-oracle.test.ts tests/collection-subscription-lifecycle-oracle.test.ts tests/collection-subscription-replay-oracle.property.test.ts tests/effect-disposal-oracle.test.ts tests/effect-crash-oracle.test.ts
pnpm --filter @tanstack/db exec vitest run --config vitest.dist.config.ts --coverage.enabled=false --maxWorkers=1
pnpm --filter @tanstack/db exec vitest run --config vitest.source-health-browser.config.ts tests/source-health-covered-demand-oracle.browser.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
pnpm size:compare --packages db --files
```

ORC-001/002 reuse the adopted coverage law and independent load ledger.
ORC-003/009 explain the covered-demand premise and receiving projection beside
their code. ORC-004 has reconstruction, replay/failure/receiver/construction
axes, preserved maximum bases and invalid-input controls. ORC-005 records
actual adapter calls before any unexpected acquisition is answered, with no
missing-input hypothesis. ORC-006/010 have bound calibration, production
mutations and actual-recorder failure controls. ORC-007 preserves fixed/random
campaigns and direct seed/path replay. ORC-008 changes no demand-model state.
ORC-011 adds no second semantic model or shared-fault hypothesis. ORC-012 ties
the results to source hashes below. ORC-013 distinguishes covered, failed and
pending demand. ORC-014 uses a real Chromium host with sealed-byte evidence.
ORC-015 declares each receiving path and tests actual construction omissions.
ORC-016 retains only shared-law histories and calibrations. The existing
lifecycle's interacting laws trigger design grammar. Its parts remain held
keys, current load outcomes, replay verdicts and public adapter calls, as
recorded in the pre-edit inventory. No new law or model state is adopted.

## Retained-key rollback witness (2026-12-15)

This test-only follow-up strengthens the existing facade rollback owner on
production head `e0a4b0d1143708771e81ae7dba558e60c50a7db3`. Production and
the independent baseline model are unchanged.

- **Law:** A failed publication restores the pre-flush public rows.
  Architecture's Coherent publication contract supplies this promise. Law 13
  bounds metadata keys by retained rows and unfinished work. It does not
  require a particular internal cached value for a retained key.
- **Reach:** Every nonempty history updates each baseline key, prepares and
  rolls back publication, then compares the public baseline. Cache keys are
  captured before a public read. A compensating graph update restores pending
  graph state before the complete previous fresh-row history continues.
  Zero to three baseline rows, one to six rounds, payloads -100 through 100,
  and all three prior schedules remain in the grammar.
- **Before:** The isolated four-cell probe varies one/three baseline rows
  and one/three rounds. Current production passes public values and the
  retained-key bound. The old cache-retention mutation leaves an updated
  internal snapshot until the next read, but also passes those observations.
  That diagnostic does not authorize a new cache-value policy. No production
  defect or product RED is claimed for this follow-up.
- **GREEN:** Eight neighboring files pass **7,229 checks**, including all
  **31** facade rollback checks, core typechecking and focused lint.
  Both complete fixed/random campaigns use the unchanged 50-history budget.
  Each required state reaches at least five constructed histories per
  campaign. Four omission controls reject their intended missing states.
  The actual builders pass 432 checks across 216 bases, reconstruct the four
  probe cells, preserve all other inputs and reject seven invalid inputs.
- **Mutant:** Run `e3021b7cc9ff` preserves all nine prior selected cache
  rejections. It selects nine of 898 mutations by changed line, including
  the authored original cache-retention defect. The other 889 are unjudged.
  Run `6e6bba34e693` rejects the authored
  `rollback-keeps-updated-baseline` mutation under `facade retained-state space`.
  Both selected baselines pass 17 checks. Both runs have zero nondeterminism,
  exclusions or production crashes. The permanent bound calibration also
  rejects an incorrect public value at the new rollback cut.
- **Limits:** These are component judgments through real D2 and the facade
  adapter. They add no complete root-query, optimistic-hold, provider,
  framework, total-heap, cached-value identity or wrapper-identity claim.
  The seven old anchors, F11 abort-guard sensitivity, broader instrumentation
  blocker and historical RED gap remain open. No full-function closure follows.

The final Arca run reports these reach counts. A separate construction supplies
the enforced minimum of five for each required state in each campaign.

| Required state | Fixed constructions | Random constructions | Fixed generated | Random generated |
| --- | ---: | ---: | ---: | ---: |
| `rollback then cancellation` | 9 | 8 | 38 | 38 |
| `published then deletion` | 9 | 9 | 26 | 32 |
| `current rows read repeatedly` | 8 | 8 | 36 | 36 |
| `baseline key update rolled back` | 8 | 8 | 36 | 36 |

The source, restored source and tested owner hashes match:

| File | SHA256 |
| --- | --- |
| `collection/state.ts` | `7f448f8a77851dcbbae67003e5801e0a9d94d7ba68a4c5d2135bc5fa7760ef08` |
| `bucket-facade-adapter.ts` | `e5489b4cb836f2755a60e25a82a85d9686c401b23d70fcfe175fc718421da0f7` |
| `bucket-facade-rollback-oracle.property.test.ts` | `c38f2c9c2773229ecf3a8876349b42de5d65409031e5cc1594bf1435abc11ef1` |

Artifacts and commands remain in `/tmp/pr2582-f17-final-evidence`,
`/tmp/pr2582-f17-final.sh`, `/tmp/pr2582-f17-reach-controls`,
`/tmp/pr2582-f17-builder-controls.json` and `/tmp/pr2582-f17-probe-final`.
The earlier overlapping probe and scratch cross-realm grammar-control failure
remain separate from product evidence. The final controls use the actual
builder expressions and arbitrary in one runtime realm.

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/query/bucket-facade-rollback-oracle.property.test.ts tests/query/bucket-facade-adapter.test.ts tests/collection-state-retention-oracle.property.test.ts tests/query/virtual-row-fields-oracle.test.ts tests/query/virtual-row-fields-input-oracle.test.ts tests/query/virtual-row-fields-effect-oracle.test.ts tests/collection-row-metadata-composition-oracle.test.ts tests/collection-metadata-publication-oracle.property.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
pnpm exec eslint packages/db/tests/query/bucket-facade-rollback-oracle.property.test.ts --max-warnings=0
```

ORC-001/002 reuse adopted public rollback and key-bound laws with the unchanged
pure baseline model. ORC-003/005/009 explain the new cut beside its driver and
compare every public row without a missing-input hypothesis. ORC-004 has the
four-cell reconstruction, bounded ranges, omission controls and seven invalid
inputs. ORC-006/013 have the bound corruption and actual rollback mutation.
ORC-007 preserves fixed/random budgets and direct replay. ORC-008 introduces
no model state. ORC-010 retains the earlier failure-fidelity repair and
cleanup diagnostics. ORC-011 has no new shared-semantic-fault hypothesis.
ORC-012 ties evidence to the hashes above. ORC-014 makes no cross-host claim.
ORC-015 enforces all four states through actual constructions and omission
controls. ORC-016 adds no ordinary example test. No design-grammar trigger
arises: the pure baseline model and adopted laws are unchanged, and these
selected runs report no gaps.


## Receiving observations and fixture error ordering (2026-12-15)

This test-only follow-up evaluates NEW-3.1 and NEW-3.2 from the independent
review of `60f10f6292d33f6fb8c12c9e1b919e8b159f7d4d`. Production, the primary
source-health owner, the mangle cache and every history input, construction,
run budget and earlier comparison remain unchanged.

- **Law:** Public parent values must reach the joined result before an
  unchanged-demand update earns zero-acquisition credit. This enforces the
  existing publication and covered-demand laws. ORC-010 requires the
  registered comparison to preserve a later product violation when an
  earlier receiving fixture reports a runtime or cleanup error.
- **Reach:** The same 24 replay/receiver/construction cells retain their
  five-construction minimum in each fixed/random campaign. A receiving
  construction still preserves its complete sampled base. No new lifecycle
  state or provider premise is introduced.
- **RED:** The old receiver accepts a driver that discards parent updates.
  Its clean and corrupted runs each pass five selected checks. The original
  multi-fixture check throws an earlier fixture error before comparing the
  later duplicate request. It also loses the later fixture's cleanup marker.
  These are instrument defects, separate from product RED evidence.
- **Repair:** Record each parent's `tag` and derive its expected value from
  the input update index. Compare all product traces before aggregating
  standalone runtime/cleanup errors. A product violation retains diagnostics
  from every recorded receiving fixture. Bound calibrations preserve both
  distinctions through the registered comparison.
- **GREEN:** Each complete receiving campaign passes 128 checks on native
  Node, minified Node and real Chromium, with no failures or skips. Core
  typechecking, focused lint and local `lint:changed` pass. Each of the
  24 cells reaches at least five constructions in each campaign and runtime.
  All 2,086 Chromium deliveries match built, served and executed bytes.
  All 124 build inputs remain unchanged, and all seven tested file hashes
  match the working files. The raw reports are local and fully retrieved.
- **Mutant:** The final dropped-update control fails `rows` at
  `covered parent update`. Five error controls plus one clean control cover
  cleanup-only, runtime-only and three earlier-error/later-product-error
  combinations. After repair, all three paired controls report
  `unchanged covered demand` and preserve all supplied diagnostic markers.
  Standalone fixture errors still fail. These are recorder/check controls,
  not a production mutation or full-function report.
- **Limits:** The same review reports recovery-callback reentry and failed
  churn-replacement continuations that the current replay grammar does not
  generate. They remain open under the primary source-health owner. No
  production repair, full replay-class closure or readiness claim follows.
  All earlier anchors, framework instrumentation and historical RED gaps
  remain open.

The model-change trigger prompted a design-grammar check. The preservation
relation keeps every named product law and checkpoint, while strengthening
what the recorder can distinguish. The input key predicts the parent/child
IDs, and the update index predicts the public tag. Dropping the tag admits
a discarded parent update, so it cannot be omitted. A tuple and an object
projection can express the same public facts. The tuple extends the existing
projection without adding model state or a competing lifecycle model. No
new product rule, priority or scheduling freedom is introduced.

ORC-001/002 reuse existing laws and input-derived expected rows.
ORC-003/005/009 explain and compare the changed public value at its update
cut. ORC-004/007 preserve the existing complete grammar and both campaigns.
ORC-006/013 have bound corruptions and actual registered fault controls.
ORC-008 introduces no stateful model field. ORC-010 has the multi-fixture
controls. ORC-011 has no new shared-semantic-fault hypothesis. ORC-012 ties
the evidence to tested file hashes below. ORC-014 reuses the same real-host
receivers. ORC-015 preserves the original 24 constructions and measured
minimums. ORC-016 adds only registered calibrations.

The review's separate primitive-Symbol claim at the facade recorder is
refuted on the actual reported catch path. Injecting
`Symbol('product refusal marker')` reaches `facade operations` and is rejected
by `facade retained-state space`. `String(Symbol(...))` succeeds, so neither
a conversion TypeError nor an OracleDataError replaces the law. The clean
fixed history and determinism check pass 2/2. The injected run has the one
intended law failure and a passing determinism check. The committed owner
restores exactly. This establishes no arbitrary thrown-object guarantee.

Reproducible commands and reports remain in
`/tmp/pr2582-r60-row-control.py`, `/tmp/pr2582-r60-row-final`,
`/tmp/pr2582-r60-multifixture-controls.py`,
`/tmp/pr2582-r60-multifixture-red2`, `/tmp/pr2582-r60-multifixture-green`,
`/tmp/pr2582-r60-symbol-control.py` and `/tmp/pr2582-r60-symbol-control`.
Earlier shrinking-enabled or zero-selected-test attempts remain separate
from the decisive controls. The final validation script is
`/tmp/pr2582-r60-receiver-validation.sh`.

The final receiver run has these tested hashes:

| File | SHA256 |
| --- | --- |
| `packages/db/tests/source-health-covered-demand-driver.ts` | `7ddad16f32417049fea3643c8b17cbefa45b2ff91c7cc21550b93201f8ed5e74` |
| `packages/db/tests/source-health-covered-demand-oracle.browser.test.ts` | `9e4391a98703ec66a37aff298af5bd3d0b2d7cf24cd509d7853430db8460a478` |
| `packages/db/tests/source-health-covered-demand-oracle.test.ts` | `45cc71fb90aa9dc697e7f078b2eb77e76eacf9c3ef1f5efeeb3ddb02df8a9b51` |
| `packages/db/tests/source-health-covered-demand-oracle.ts` | `7867fe30ad21da122374cf4aab918766414d636d65386275a0bf8a96ef0fb6fd` |
| `packages/db/src/query/live/subset-demand-controller.ts` | `03006bcabe1ebc7e3da819265191c1fd2f132e9e0cb2f84d13d8303da2e9a586` |
| `packages/db/src/query/live/collection-subscriber.ts` | `c8fe318bff1ff3fbc0373354b79cb16a91491e97592fd81abdb75689ebcf0bbc` |
| `packages/db/mangle-cache.json` | `2f14c891fd2603494ab451657592e668b3705085a888ed5b9cc4ca9a4e540419` |

The receiving validation ran these commands after the dependency builds:

```sh
export pnpm_config_verify_deps_before_run=false npm_config_verify_deps_before_run=false
pnpm --filter '@tanstack/db...' build
pnpm --filter @tanstack/db exec vitest run --coverage.enabled=false --maxWorkers=1 tests/source-health-covered-demand-oracle.test.ts
pnpm --filter @tanstack/db exec vitest run --config vitest.dist.config.ts --coverage.enabled=false --maxWorkers=1 tests/source-health-covered-demand-oracle.test.ts
TANSTACK_DB_COVERED_DEMAND_EVIDENCE="$PWD/.tmp/receiving-evidence" pnpm --filter @tanstack/db exec vitest run --config vitest.source-health-browser.config.ts tests/source-health-covered-demand-oracle.browser.test.ts
pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .
pnpm exec eslint packages/db/tests/source-health-covered-demand-oracle.ts packages/db/tests/source-health-covered-demand-driver.ts --max-warnings=0
```

The row control omits only the `parentSync.write` carrying `tag: index + 1`.
The multi-fixture control supplies an earlier recorded cleanup/runtime marker,
then a later `updates[0].requests = [[1]]` plus another cleanup marker. It uses
the actual registrar and receiving driver. A no-shrink control keeps that
paired fixture history intact. Clean, standalone-error and combined-error
controls keep the old product comparisons and apparatus-failure behavior.

Final reports, per-runtime reach counts and byte receipts remain in
`/tmp/pr2582-r60-receiver-evidence/pr2582-r60-receiver-validation`; the local
correspondence proof is `/tmp/pr2582-r60-receiver-proof.json`. The current
37-item independent review evaluation remains partial. The earlier completed
26-item audit is a separate review and supplies no closure for new findings.

## Recovery callback and failed-churn replay candidate (2026-12-15)

This candidate extends the primary source-health grammar and its shared native
and Chromium receiving witness. The 48 recovery-callback paths update demand
from the actual healthy announcement. The 72 failed-churn paths continue a
failed atomic replacement through successful truncate/reload replay and growth,
another replay or an unchanged parent update. The adopted publication,
covered-demand and acquisition-retirement laws remain unchanged.

The pre-edit primary and real-host gate rejects all 120 intended comparisons
on unchanged production, with 120 passing determinism checks in each runtime.
These results preceded the production repair. A later recorder correction
adds the actual adapter cleanup callback to the acquisition event trace.
Cleanup ends that sync run's resources without per-demand unloads, as stated
by Architecture's cleanup section and the stable lifecycle model. The
input-derived expected union stays unchanged. A new calibration inserts an
extra acquisition after cleanup, so cleanup cannot excuse a current-run leak.

Paired original/repaired runs under the corrected recorder preserve the
original 120 intended failures and 120 passing determinism checks, then pass
all 240 repaired checks in primary, native and Chromium. Both browser phases
have 360 matching deliveries and 124 unchanged inputs. These paired runs
supplement, rather than replace, the original pre-edit gate. The discarded
recorder's 36 reload mismatches remain preserved separately.

The completed full candidate baseline passes:

| Runtime | Passed | Failed or skipped |
| --- | ---: | ---: |
| Native primary, shared receiver and neighboring lifecycle/Effect owners | 2,338 | 0 |
| Distribution/minified owner set | 4,310 | 0 |
| Real Chromium shared receiver | 739 | 0 |

All 11,837 Chromium deliveries match built, served and executed bytes; all
124 build inputs remain unchanged. Core types and focused lint pass.
The actual construction controls preserve 3,456 recovery bases and 5,184
churn bases, with nine exclusion controls. All 48 recovery and 72 churn
missing-state controls reject at their required reach boundaries.

These results bind to the following exact snapshot, not a later cache refresh:

| File | SHA256 |
| --- | --- |
| `subset-demand-controller.ts` | `dd605ede9bd259b7e5e451f93596a530920337969dfd9e1a46a3c638debb33c7` |
| `collection-subscriber.ts` | `a0c44abb4bca5ee2ecdb5721ce6ab0cdc8d8b7263880e678a3ac72bf2da5b7d3` |
| `source-health-oracle.test.ts` | `6d0819271c5de7c8de04e0ef2b6be202bdad62758e92e75b966932f08b2b1082` |
| `source-health-covered-demand-driver.ts` | `f6e33eea76207015f458672e08950f363d8bef1f1861a47f4e22413a965a5c50` |
| `source-health-covered-demand-oracle.ts` | `0ce1dfe7f57130a4e48f7401d75b8a52c4ca3e83ab414ca51cbd4e5f93633c47` |
| `source-health-covered-demand-oracle.test.ts` | `c30198db3bb0ebdc9cfd33c274e267dddc8db1716066927ff5cb6888e86781c2` |
| `source-health-covered-demand-oracle.browser.test.ts` | `372e6f9ddbc7324bb064a01391d03aa8815bfa4623aa754ccc1cc353f8a2f630` |
| `mangle-cache.json` | `2f14c891fd2603494ab451657592e668b3705085a888ed5b9cc4ca9a4e540419` |

Selected mutation run `4263b79e61d0` rejects five of seven authored mutations.
Failed replay incorrectly establishing coverage and synchronous outcome after
reentrant abort remain gaps. Changed-line run `d5b63670e312` rejects seven of
ten mutations and leaves three gaps: an unconditional replacement predicate,
optional demand access and deletion of root-load settlement. The selection
does not judge 568 other mutations. Both tools exit zero while reporting
those gaps; a process exit is not a closure verdict.

The full reports, byte receipts and hash correspondence are retained in the
native and Chromium `pr2582-r60-*-full-evidence` directories. The consolidated
local proof is `/tmp/pr2582-r60-final-baseline-snapshot-proof.json`.
All earlier pre-edit failures and instrument attempts remain separate.
N1C's public pending-obligation witness, the selected gaps, wider receiving
paths and final independent review remain open. This snapshot has no new
source size/speed measurement and supplies no whole-function or PR closure.


### Failed replay retains uncovered lazy demand — primary sensitivity (2026-12-15)

Law: Architecture laws 9 and 10 distinguish failed authoritative replay from
coverage. A key whose acquisition never loaded remains uncovered after replay
fails. A parent update retries it inside the publication barrier; a previously
loaded acquisition retains its established coverage.

The existing primary retry grammar adds failed truncate/reload preparations
through ordinary, windowed and deferred startup. Each construction retains
its complete sampled base and earlier preparations. The comparison uses the
shared demand model's successful-load history rather than controller state.
Six new constructions declare the two failed-replay retry states. Full campaign
counts, construction-preservation and missing-state controls are still pending.

The selected native baseline and bound omitted-retry calibration pass 19 checks
(1,401 unselected checks). Run `84e7a850096c` passes the same 19-check baseline
and rejects `failed-replay-also-establishes-coverage` at
`source-health.same-reference-failed-retry`, fixed campaign seed 20261214,
constructed `failed-truncate-replay:ordinary`. The mutant marks retained
segments settled even when replay failed; the comparison rejects its missing
retry. The report records one selected kill, no gaps or nondeterminism, and
no type diagnostics. All eight tested, restored and local hashes match. The
primary owner SHA-256 is `c2a2903cd1de6b550bc4bcf7cdb86044f9dc79d89cb3dfce1f217a345b2695e0`.

This is test-only primary sensitivity evidence. The Chromium receiving witness,
complete campaigns and construction controls remain open. No further production
repair, F11/N1C closure, other changed-line gap disposition or whole-function
claim follows. The earlier complete baseline remains bound to its earlier owner
and cache snapshot.


### Pending acquisition before a failed replay — pre-repair evidence (2026-12-15)

Architecture laws 9/10 distinguish an acquisition lease from successful
coverage. An acquisition still pending when replay aborts it has loaded nothing.
After the complete replay attempt fails, a non-join-key parent update must
retry that uncovered key inside the still-held publication barrier.

The primary retry grammar adds pending-acquisition preparations for truncate
and reload through ordinary, windowed and deferred startup. Its complete
sampled base and earlier preparations remain. The receiving projection adds
the same initial-pending dimension through all 24 existing public paths. It
records the failed replay's quiescent cut, issues the parent update, checks the
required request and held public snapshot, then runs its original successful
replay and later-update tail. Primary and receiving paths share the required-key
retry judgment. Receiving constructions preserve their complete sampled base.

Unchanged production rejects 12 selected primary histories, with six
determinism checks passing. Native receiving rejects all 24 pending-acquisition
fixed histories, with 24 determinism checks passing. Real Chromium rejects
the same 24 at `failed demand retries after parent update`, law
`retry requests for all failed held keys`, with 24 determinism checks passing.
All 72 delivered browser scripts match their built and executed bytes. The
124 build inputs remain unchanged. Every recorded browser trace starts with
one pending acquisition, reaches a completed failed replay with no pending
load, then records no retry request. Runtime and cleanup diagnostics are empty.
The later authoritative replay still recovers; that success does not erase
the earlier missing request. No production edit occurred during this work.

The first random failure (campaign seed -1156117270, path
`0:3:4:7:7:6:6:6:6:6`) was at a different cut: one replay load failed while
a peer remained pending. The draft comparison omitted its completed-failure
premise. It now requires the replay's failed verdict with no active attempt
before adding this retry assertion. The original reduced history remains a
passing fixed replay through the existing source-health model and comparisons.
Its raw instrument failure and direct replay are preserved separately; they
are not product RED evidence and establish no new early-retry timing policy.

This is pre-repair evidence. Required construction counts and controls, final
mutation sensitivity and a repaired GREEN remain open. F11, N1C, other selected
gaps and wider receiving boundaries remain open. The exact tested/restored
snapshot is retained with the raw reports. Later local test-only import-order,
boundary-history and contract-prose edits are recorded separately from it;
the production and browser driver hashes remain identical.


### Selected mutation coverage and receiving snapshot limits (2026-12-15)

Run `2305dc6db524` tests the same three earlier changed-line gaps against the
complete two existing owners, without the former fixed-history filter. The
739-check receiving baseline and 1,401-check primary baseline pass without
skips. All three mutations reject reproducibly: M4 at generated
`source-health.covered-demand-parent-update` (also a random route), M241 at
`source-health.on-demand-reload` with an empty first commit inside sync, and
M245 at the fixed failed-replay/root-window error comparison. The tool reports
no gaps, crashes, nondeterminism or type diagnostics; all eight before/after
hashes match. Source and cache still match the current draft. The later oracle
extensions are separate snapshots. This is three selected kills, not a
whole-function audit or judgment of the remaining 568 mutations.

The earlier failed-initial-load receiving extension passes 249 Chromium checks.
Its 48 declared states each meet at least five constructions in both normal
campaigns. The failed-coverage mutation produces 24 intended browser law
failures and 24 passing determinism checks. Only the controller source changes
between baseline and mutant builds. All 4,125 baseline and 72 mutant script
deliveries match built, served and executed bytes; both sets of 124 build
inputs stay unchanged. Runtime and cleanup diagnostics are empty.

That snapshot's selected native run has 365 passes and five failures, not a
clean baseline. Two fixed-seed failures reduce to a failed churn/replay prefix,
then retiring parent1 and updating parent2. Three random failures reduce to
a failed key2 acquisition, retiring parent1, failed reload replay, then
updating parent2. All five names, campaign seeds, paths and full reports are
retained. Explicit histories through the existing primary model and comparison
confirm all five under the corrected completed-failure premise. Entries 1/2
share the churn history; entries 3/4/5 share the contraction history below.

Authored run `d44b5e177ead` is explicitly provisional: its receiving baseline
passes 49 checks while one primary baseline unit fails. Its selected mutation
rejects through a passing receiving fixed history and a primary fixed route.
That bounded sensitivity does not make the primary baseline green or dispose
of the five native failures. The later pending-acquisition RED, its corrected
premise, and its unchanged-production hashes remain separate evidence.

The five native failures remain distinct audit entries:

| Entry | Campaign unit | Campaign seed | Shrink path | Disposition |
| --- | --- | ---: | --- | --- |
| R60-NATIVE-1 | `fixed seed 20261214: other-parent:ordinary` | 20261214 | `1:0:5:6:10:7:7:7:7:7` | Confirmed open; churn history. |
| R60-NATIVE-2 | `fixed seed 20261214: thrown:deferred` | 20261214 | `0:3:9:7:7:7:7:7:7:7:7` | Confirmed open; churn history. |
| R60-NATIVE-3 | `random seed: thrown:deferred` | -474480480 | `3:3:2:2:5:5:5:5:5:5:5` | Confirmed open; contraction history. |
| R60-NATIVE-4 | `random seed: sync-reload-replay:windowed` | -474480480 | `2:3:2:2:5:5:5:5:5:5:5:5` | Confirmed open; contraction history. |
| R60-NATIVE-5 | `random seed: all retry schedules` | -474480480 | `2:4:5:6:5:5:5:5:5` | Confirmed open; contraction history. |

### Failed replay after contraction or churn — pre-repair evidence (2026-12-15)

The contraction history settles the first load, adds parent2, fails its load,
removes parent1, reloads, fails replay, then updates parent2. The churn history
settles the first load, adds parents2/3, truncates, fails the three replay loads,
removes parent3, fails the replacement and successfully settles the oldest
remaining load, then removes parent1 and updates parent2. Both remain fixed
inputs to the primary model, production driver and comparison. Neither has a
separate expected answer.

The shared receiving grammar now has 120 canonical cells: 24 original successful
replay paths and 24 each for failed initial load, pending original acquisition,
contraction-created replacement and churn replacement. The new replacement
paths give 24 intended primary failures and 12 passing determinism checks;
native and Chromium each give 48 intended failures and 48 passing determinism
checks. All 144 Chromium deliveries match built and executed bytes. All 124
build inputs remain unchanged, and eight tested/restored/local hashes match.

The first receiving judgment placed every retry at the parent-update cut.
The combined candidate instead starts churn's retry when parent1 is removed:
the remaining key is uncovered, so contraction already owes its acquisition
under Architecture law 10. The shared judgment now checks that earlier request
at `failed demand retries after contraction`, then requires the later unchanged
update to retain that pending retry without duplication. Other prefixes retain
their parent-update retry comparison. The primary model independently derives
this obligation from its held keys and successful, failed and pending loads.
The corrected earlier-cut comparison still rejects unchanged production in
all 24 Chromium churn paths, with 24 passing determinism checks, 72 exact-byte
deliveries, 124 unchanged inputs and eight matching hashes. The earlier
observation-cut error is retained separately from this product RED evidence.

The actual-builder controls pass 2,304 covered-owner, 5,280 retry-owner and
3,840 receiving preservation checks; all 120 receiving fixed inputs are
admitted. Seven, two and eight respective exclusion controls pass. Receiving
sampling weights shorter preparation lists 20:1 while retaining the full
unique-list branch through all 120 cells. Every construction preserves its
complete sampled base. Existing campaign run budgets remain unchanged.
Missing-state controls and repaired construction minima remain pending.

A disposable Arca diagnosis compares the unchanged draft with each half of
the candidate and their combination. The targeted corrected run passes 91
checks and fails 110 on the unchanged draft and on either half alone; the
combined candidate passes all 201 selected checks. The other 2,496 checks
are unselected. All eight input hashes match the local snapshot.

The completed full combined run has 2,648 passes and 49 failures, with no
skips. Forty-eight failures are construction reach failures, one per churn
cell in each campaign: the reach recorder still requires zero pending work
before the parent update, whereas the corrected comparison requires the
contraction retry to remain pending there. The remaining failure is a fresh-run
row-order comparison after cleanup during reload: actual `[10, 20, 99]`,
expected `[20, 10, 99]`. Its fixed campaign seed is 20261214 and path is
`3:5:4:8:7:7:7:7:7:9:9`. No cause or permission to change that expectation
follows from this mismatch. Source restoration and all eight before/after/local
hashes match. The tool wrapper exits zero, while this test run exits one.
There is no complete repaired GREEN.

The older checker snapshot's full run has 2,414 passes and 283 failures.
Its complete failure inventory separates 266 pending-load comparison failures,
one calibration whose clean run fails that comparison, 14 constructed-reach
failures, one health-announcement comparison and the same cleanup row-order
mismatch. The health-announcement counterexample remains an investigation;
its absence from a later random campaign is not a disposition. Both complete
reports and outer logs are local, and both jobs restored their source hashes.
No further production change has been applied locally. F11, N1C, these
remaining comparisons, wider receiving paths, current size/speed and final
review remain open.

### Churn reach recording and adjacent observations (2026-12-15)

The receiving reach recorder now uses the same observation cut as the
unchanged retry law. For churn it requires the contraction's recorded request
to contain the uncovered key, a pending load before and after the unchanged
parent update, and no request from that update. The other failed-replay
prefixes still require no pending load before their update. The comparison
is unchanged. Two bound calibrations challenge a missing contraction request
and a duplicated update request; their final candidate results remain pending.

Both adjacent counterexamples are retained as fixed inputs to the existing
primary model, driver and comparison. The fresh-start helper previously used
the insertion order of its independently recorded provider writes as expected
Collection order. The existing SortedMap contract orders Collection state by
key when no compare option is present. The helper now sorts only those expected
numeric keys; it still compares actual visible and baseline order exactly.
This changes no query ordering, array-field comparison or production behavior.

Paired native replays on the remote source candidate reject the old expectation
and accept the corrected expectation for the same input. Controls that reverse
the actual rows or omit one row still reject at `runLazyHistory:5881`. The
unchanged local source also passes this row history. This is an instrument
correction; the complete candidate baseline is still pending.

The other history remains a confirmed open health-announcement violation.
After a failed replay's demand retires, a new sync run reports a problem while
the preceding stopped problem remains visible during reload. Its ready query
announces the exact same health-tree object and facts that it exposed before
the step. A temporary recorder captured facts and object identity at callback
delivery; the earlier record also remains unchanged afterward. Thus the
failure is not inferred from a later serialization of changed callback data.
The existing Architecture law 17 comparison still rejects it on both the
unchanged source and remote candidate. No health comparison or source repair
was changed. Its governing source-problem presentation, generated reach and
real-host receiving history need further work before a repair.

The current actual builders pass 7,584 primary and 3,840 receiving preservation
checks, with all 120 fixed receiving inputs admitted.
The full native/minified candidate run and the complete covered-demand Chromium
property are running separately. Missing-state controls, final reach minima,
mutation sensitivity, size/speed and final review remain pending. Neither
the remote candidate nor these test-only corrections have been committed.


### Complete churn-reach validation and held-reload health limit (2026-12-15)

The complete remote candidate run passes 2,898 native checks and retains one
failure: the fixed history `a new run reports health after failed replay demand
retires`, at `watchRequestErrorAnnouncements:4416`. Every other native primary,
shared receiving, lifecycle, replay and Effect check in that run passes. The
minified distribution run passes all 4,793 selected checks. Its configured
selection includes the shared receivers, but does not include the broad
source-health primary or its fixed health failure. It therefore supplies no
minified GREEN for that failure.

The complete covered-demand Chromium property passes 611 selected checks.
Its 245 recovery and 366 failed-churn sibling checks are unselected in this
run. Every one of the 120 covered-demand cells meets the five-history
constructed minimum in each fixed and random campaign, independently in
native, minified and Chromium runs. All six receiving calibrations pass,
including the omitted contraction request and duplicate unchanged-update
controls. Missing-state controls remain pending.

All 4,128 Chromium deliveries match the exact built artifact, served bytes
and executed bytes. None of their traces records a native or cleanup error.
All 124 build inputs stay unchanged during the run. The candidate controller
is the only build input that differs from the local snapshot. Both jobs test
the same candidate and restore all eight recorded inputs to the local hashes.
The complete reports, outer logs and integrity record are retained. Types,
focused lint and the earlier changed-file lint pass. The remote candidate has
not been applied locally or committed; these results do not measure its
shipped size or speed.

The held-reload health failure is a presentation defect under existing
Architecture law 16: a reload's new run shows its own problems as they happen,
and its report starts its frame at once. For an already-ready source whose
old run stopped, a new run's report must therefore appear as its failure reason
before readiness completes. Retaining the stopped error until readiness hides
that report; suppressing its unchanged-node announcement alone would preserve
the defect. The broad `HealthNode.reloading` comment omits this specific
exception and needs alignment if the repair proceeds.

A separate observation-only diagnostic records 24 native histories: direct
source and dependent-query receivers, prior healthy/retrying/stopped state,
and a new-run report, two reports, report followed by healthy, or fail.
Only the six stopped/report histories keep the old stopped problem visible
and hide the new reports; they deliver unchanged nodes at the report callbacks.
The other histories expose their new-run problems or clear the reason, and
all retain their supplied row. This diagnostic has no expected-answer
assertions. It is not a generated oracle or a Chromium receiving witness.
The primary model's stopped-problem priority can share the masking assumption;
its model and generated histories still require correction under that authority
and real-host RED evidence before any health source repair. No new policy for
reportHealthy before any new-run report follows from this diagnosis.

The full native candidate baseline remains red. F11, N1C, the other recorded
anchors, wider receiving paths, current omission and mutation controls, fresh
size/speed measurements and final independent review remain open.


### Primary held-reload report model and native RED (2026-12-15)

This checkpoint keeps published head `3f263ec3bb79c6010a32a2fa884c6cf021c1dc37`
and the same nine dirty paths. It changes only the primary oracle and these
existing documentation files. Both dirty production files, lifecycle, health
tree, public types, mangle cache and receiving definitions retain their prior
bytes. The pending-acquisition candidate remains remote.

**Law.** Architecture laws 16/17 require an already-ready source to retain its
old problem at reload start, then show a new-run report immediately as that
run's failure reason. The primary model now drops the retired stopped error
when the new run reports. It keeps the existing report admission and frame
rules. This is an authority correction to the model, before health production
repair. It introduces no healthy-before-report, request-error-priority or
failed-first-load reporting policy.

**Grammar and observations.** `source-health.held-reload-reports` adds three
constructed prior-problem states: healthy, retrying and stopped. Each builder
adds a separate fixture before the COMPLETE sampled structural history,
including its prefix, suffix, shape, subscriber choice and both construction
paths. The new property uses 25 runs and fixed seed 20261215 plus a random
campaign. Existing structural/lazy budgets remain. Distinct and repeated
reports, selective/all healthy after a report, and completion/failure/cleanup
share the existing source model and driver. Actual builder extraction passes
1,080 preservation/admission checks and five invalid-input exclusions.

The primary driver now compares each source Collection's own public tree.
A report or healthy call also records source facts at synchronous return and
during health callback delivery. Existing query-tree, event, identity, row and
announcement comparisons remain. This records current callback facts and
introduces no retained callback-record mutation promise.

**RED.** The new property's selected native run has 11 assertion failures:
eight fixed/random generated units and three stopped-run fixed histories.
Every failure's full log names `runHistory:immediate-source-report`: the old
stopped error remains where the new failure reason is owed. Six isolated
healthy/retrying fixed histories pass; the other 15 passes are determinism
checks, including deterministic reproduction of failures. They are not 15
additional GREEN product histories. The 1,479 other checks are unselected.
Generated units named healthy or retrying can fail in a preserved stopped
preparation or base; their unit names do not classify the failing premise.

The existing structural fixed-history selection has 391 passes and six
failures, one per shape at the same immediate report cut. Its 1,114 siblings
are unselected. The affected history is now named `a reload keeps rows and
status while its new run reports`; raw earlier logs keep its former name.
A direct seed/path replay also rejects the defect at that cut. Complete logs,
raw JSON, all failure sections and coordinates are retained in the local
primary evidence record. The first attempt's undeclared measurement and the
initial readonly-array type error are retained as instrument failures; later
measurement declarations and the type fix do not relax a product comparison.

**Reach and limits.** Three normal construction minima are configured at five
histories per fixed/random campaign. They are not established by these RED
runs, which stop on the defect. Missing-state controls, receiving comparison
calibration and a mutation restoring the health defect remain pending. Real
Chromium must receive the same primary judgment before any health source
repair. Retired-callback additions, first-load neighbors, the full changed
primary suite and wider framework/provider paths are still open. The earlier
covered-demand Chromium GREEN is not report-during-reload evidence.

No health production repair, commit, push or PR-body update occurs at this
checkpoint. Current draft size/speed, F11, N1C, other anchored gaps and final
independent review remain open.

## Shared primary report projection and real Chromium RED (2026-12-15)

Law and authority: Architecture16 requires the new run's report to replace a
retired stopped error immediately while reload readiness is held. Architecture17
requires the changed failure frame and its announcement. The primary model,
report admission and healthy-after-report rules are shared through a small
projection in the existing covered-demand companion; the complete SourceModel
stays private. Both primary and receiving paths invoke the same strict
presentation judgment, and the primary still performs its original full-tree
comparison. The browser receives the shared grammar's commands through the
existing entry point; it computes no expected answer.

The receiving grammar retains each complete sampled base and every existing
preparation. Six constructions add the source/query × healthy/retrying/stopped
premises. The fixed corpus also exercises four dependent-query construction
paths. Commands include distinct/repeated cause values, selective/all healthy
after a report, late report/healthy/ready callbacks from the retired run, and
ready/fail/cleanup endings. A direct failed-first-load neighbor checks unchanged
report rejection and the finality of that run's failure before the ready-source
fixture. No healthy-before-report or request-error priority policy follows.
Source and dependent-query facts and retained rows are copied synchronously at
return and during every report callback. Cleanup's final cut checks the source
directly; this projection does not promise a query source node after teardown.

Unchanged-production RED commands, with held-install flags exported:

```sh
pnpm exec vitest run tests/source-health-covered-demand-oracle.test.ts \
  -t 'held-source-reports.node' --maxWorkers=1 \
  --coverage.enabled=false --typecheck.enabled=false
pnpm exec vitest run --config vitest.source-health-browser.config.ts \
  tests/source-health-covered-demand-oracle.browser.test.ts \
  -t 'held-source-reports.chromium'
```

Both run from `packages/db`. Native has 22 intended assertion failures at
`1:report`, 16 passing healthy/retrying fixed histories, 33 passing determinism
checks and two passing calibrations; 1,222 sibling checks are unselected.
Chromium has 21 intended assertion failures at that same checkpoint, the same
16 fixed neighbors/33 determinism/two calibrations, and one passing random
constructed unit; 1,222 siblings are unselected. The names of failed construction
units do not classify their failing prior state: their preserved base or another
preparation can supply a stopped run. All full failure sections are inventoried
in the local proof. Deterministic failure reproduction is not product GREEN.
The two calibrations reject a retired frame masking a new report and a missing
report callback, through the same comparison.

Chromium executes 532 fixtures: all 532 artifact/HTTP/CDP source hashes match,
all 124 build inputs remain unchanged, and all traces have no native or cleanup
errors. These fixtures include 435 ready, 13 failed and 84 cleanup endings;
247 begin with the failed-first-load neighbor. A direct replay with campaign
seed `826030740`, path `0:0:0:0:0:1:0`, property
`source-health.held-source-reports.chromium`, unit `random seed: source:stopped`
runs only the requested case and reproduces `1:report`, with two exact-byte
fixture deliveries and unchanged inputs. Native Promise settlement and real
Chromium supply the host boundaries; the sync adapter is controlled.

The primary extension still has its 11 intended report-return failures. The
existing structural fixed selection has 391 passes and the same six failures,
one per structural shape. While sharing the strict judgment, an initial
structural run produced 11 extra instrument failures: the recorder supplied an
own `cause: undefined` where the model omitted an optional, unnumbered serial.
The recorder now omits that optional serial when none was assigned. The original
full-tree comparison and the shared strict judgment are both retained. The
corrected structural run restores exactly the earlier six product failures;
no contract or comparison was relaxed. Initial grammar-admission, type and
missing-browser setup failures remain separate from product RED evidence.

Reach: the six five-history minima are configured, but failing normal campaigns
do not establish their complete fixed/random minima. The one passing Chromium
constructed unit records five entries for its own required query/retrying state;
that does not discharge the other units. AST-extracted actual builder controls
preserve 1,440 combinations and reject eight invalid inputs. These controls
supply no production missing-state proof. The existing primary structural base,
all earlier receiving properties and every old run budget are retained.

Health production and the existing dirty controller/subscriber draft, public
health types, mangle cache and browser entry are unchanged during this work.
No health repair, hostile defect restoration, repaired GREEN, full changed-owner
or minified result, final missing-state control, fresh size/speed result, wider
framework/provider witness, readiness or closure claim follows. Earlier
completed Arca reports and published size/speed qualifications remain separate.
Evidence is consolidated in `/tmp/pr2582-held-receiver-proof.json`; the prior
primary-only proof is preserved unchanged.


### New-run report presentation: first repaired validation (2026-12-15)

The unchanged-health evidence above precedes the first production repair.
An admitted report can only come from an active run. A stopped error retained
at that point therefore belongs to the retired run. The repair clears that
stopped error when the report establishes its failure reason. Reload start
still retains the old problem. The public HealthNode comment now states that
the new run's problems show while readiness is held, as Architecture16 requires.
No report admission, request-error priority or healthy-before-report rule changes.

The unchanged receiving property passes all 73 selected native checks and all
73 selected real Chromium checks. Each leaves 1,222 sibling checks unselected.
The primary held-reload property and retained original health history pass
33 selected checks, leaving 1,478 other checks unselected. All three primary
states and all six receiving states meet their five-history constructed minimum
in both fixed and random campaigns. Counts from the separate generated unit
do not replace those construction counts. Both receiving calibrations pass.

All 518 Chromium deliveries match the built artifact, served bytes and executed
bytes. Its 124 build inputs remain unchanged, and no trace records a native or
cleanup error. The current source/test snapshot differs from the preserved
pre-repair snapshot only in lifecycle.ts and the types.ts comment. Core types,
focused lint and the diff check pass. This is a first repaired result for the
bounded health law, not a full native, function or PR closure claim.

Separate Arca jobs now run same-driver missing-state controls, restoration of
the original masking defect, the broader native and minified selections, and
the complete shared Chromium receiver. They combine the already-tested remote
pending-acquisition candidate with this health repair only in disposable
checkouts. The extra controller candidate remains unapplied locally. Their
full reports, current mutation sensitivity, fresh size/speed measurements and
final review remain pending. Older remote baselines keep their original hashes
and scope; they are not results for this repaired snapshot.

### Completed held-report controls and broader validation (2026-12-15)

The completed same-driver missing-state controls reject all three omitted
primary states, all six omitted native receiving states and all six omitted
real Chromium receiving states. The Chromium controls have 228 exact
built/served/executed byte receipts and no runtime or cleanup errors. Restoring
only the original stopped-error masking defect rejects 12 primary checks and
22 native receiving checks. Eleven primary failures occur at immediate report
return; the retained original history fails at its existing
`watchRequestErrorAnnouncements` checkpoint. All receiving failures occur at
`1:report`. Their complete causes remain in the raw reports; no comparison
changed. The control-phase and browser omission proofs remain separate from
the broader validation results.

The completed nine-file native selection has 3,445 passes and seven failures,
with no unselected tests. Both principal owners pass completely: 1,511 primary
checks and 1,295 shared native receiving checks. The seven failures are two
dependent-Effect cleanup checks and five ordinary source-health examples, each
reporting an empty rejection message where its unchanged matcher expects text.
All full failure messages, reports and outer log were retrieved. This is not a
full native GREEN result.

A separate runner calibration reproduces the empty-message failure with
`Promise.reject(new Error("runner sentinel"))`, without invoking production.
Synchronous `toThrow` passes. The recorded rejected Error still has its sentinel
message; the source reload probe records `message: "sync threw"` and status
`crashed` before the original matcher fails. The package-local Vitest executable
targets a different peer-context copy from the Vitest module resolved by test
imports, jest-dom and the held oracle package. Invoking that imported instance
passes all four diagnostic checks with unchanged source/test inputs, including
the original source-error matcher. Its complete report and outer log were
retrieved. The seven original tests still require that rerun; their comparisons
remain unchanged. These apparatus failures do not replace the earlier generated
product RED or the hostile-defect result.

The first dist command selects no tests: its freshness guard detects that
control restoration rewrote lifecycle.ts after the build. Its missing JSON
report also made the job's final summary collector fail. All completed reports
were nevertheless collected, and a follow-up rebuilds after the last mutation.
Mangle passes with 657 names and core types pass. All ten before/after input
hashes match; the restored inputs match local bytes. The tested snapshot differs
from that restored snapshot only by the retained remote controller candidate.
That extra controller change remains unapplied locally. Complete Chromium,
corrected broader native/dist evidence, current size/speed and final independent
review remain pending. No commit, PR-body publication or closure follows.

The rebuilt dist follow-up completes with 4,848 passes and 18 failures, with
no unselected tests. Sixteen ordered-loader substitution cases and their
determinism check fail the unchanged `error identity` rejection matcher; one
ordinary retry example fails its `full-source rejected` matcher. Every full
cause has the same empty-rejection signature as the isolated runner calibration.
Both the full report and outer log are local, and all 12 recorded before/after
inputs match local bytes. This remains a failed lane pending confirmation on
the calibrated executable. A new remote job reruns the unchanged nine-file
native selection, rebuilds, and reruns dist through that executable. It repeats
no mutation controls or focused held-report selection. The complete shared
Chromium job continues independently. No extra controller change was applied
locally, and all local code/test/cache hashes still match the focused GREEN.


### Complete native and minified runner validation (2026-12-15)

The calibrated root Vitest executable passes all 3,452 checks in the same nine
native files, with no failures or skipped checks. That includes all 1,511
primary source-health checks, all 1,295 shared receiving checks and the cleanup,
lifecycle, publication, replay and Effect neighbors. All 12 recorded inputs
restore exactly and match the local snapshot. The only tested source difference
is the remote combined controller; it is still unapplied locally.

The first minified run with that executable fails before oracle execution:
four suites cannot read the Vitest registration context. Its 215 ordinary
checks pass, but that is not a complete minified result. The native config
already inlines @tanstack/oracles into the tests' Vitest context, while the
dist config externalizes it. Applying that same native rule to the actual
dist config in a disposable checkout passes all 18 original rejection-matcher
checks and registers all 4,866 tests. The following full run passes all 4,866
checks, with no failures or skips. It changes no assertions or test selection.
The local dist config now matches those exact tested bytes. The held Arca
installation still needs the root Vitest executable; this does not claim its
package-local shim is equivalent.

The complete native, minified and calibration reports, every failed registration
message, all restored manifests and outer logs are retained separately.
All 14 canonical-run files/logs and all 16 inline-run files/logs match downloaded
remote hashes. The inline job restores 13 inputs. A first inline launch on a
host without the reused checkout exits before any source edit or test; its
setup log remains separate. Neither setup failure is product RED.

The native and minified tested code/test hashes agree. The complete shared
Chromium run remains pending, and the extra controller remains unapplied
locally. Size and quiet benchmark scripts are prepared but have not run; they
supply no metric result. Current shipped bytes, speed, the remaining review
loss audit and independent final-head review remain open. Historical reports
and their qualifications retain their original scope.

### Complete shared Chromium validation and artifact audit (2026-12-15)

The complete shared real Chromium selection passes all 1,295 checks, with no
failures or skipped checks. Its tested controller, lifecycle, subscriber,
model, driver and test hashes match the successful native and minified runs.
The remote job restores all ten recorded inputs. The extra tested controller
still differs from the local draft; these results apply to the tested combined
candidate, not to that unapplied local variant.

All 43,101 downloaded files, including the outer log, match independently
collected remote sizes and SHA256 hashes. All 14,362 history deliveries match
the built artifact, served bytes and executed bytes. Each sealed build input
matches the candidate's corresponding local input, including the separately
preserved combined controller. The build records 124 unchanged inputs. No
recorded trace has a runtime or cleanup error.

Each shared receiving path meets five constructed histories in each fixed and
random campaign: 120 covered-demand cells, 48 replay-recovery cells, 72 failed
churn cells and six held-report cells. These minima hold separately in native,
minified and Chromium runs. The native primary held-report property also meets
five constructions for each of its three states in each campaign. Generated
histories and determinism checks remain separate from these construction counts.
The minified lane exercises the shared receiving owner; it does not select the
primary source-health owner.

The complete reports, restoration manifests, per-file transfer hashes, trace
diagnostics and per-campaign construction counts are retained locally. The
pending controller application, remaining mutation and receiving gaps, review
loss audit and independent final-head review prevent any full-closure claim.

### Measured combined health and replay draft (2026-12-15)

The fresh size comparison uses the same tested combined controller, lifecycle,
subscriber and cache bytes as the passing runtime checks. It compares against
merge-base `e0825097f` on main. DB grows by 1 gzip byte and 22 Brotli bytes. The
typical app's eager bundle grows by 24 gzip bytes and 80 Brotli bytes; its lazy
bundle shrinks by 3 gzip bytes and 25 Brotli bytes. All 16 scenario/load rows
and the per-file breakdown remain in the complete report. These results do
not meet the net-negative aim. No weight-reduction source edit was attempted
during collection; further refactoring needs the required source and owner
reading, with the current oracle evidence preserved.

The quiet benchmark brackets this exact candidate with two unchanged
published-head `3f263ec3b` controls on one host. All 64 cases use 20 warmups,
100 measured iterations and three fresh repetitions at 1,000 and 10,000 rows.
Both unchanged regression gates pass. Overall write ratios are 1.004 and
0.995; cold ratios are 0.987 and 0.998. Neither comparison flags a significant
write or cold-hydration change. This measures the follow-up against the
published PR head; it does not replace a final-head benchmark against main.

The scaling diagnostic flags one of 35 cases in both controls and the
candidate: an unindexed optimistic deletion of ten right rows in the flat
inner join ordered by createdAt. The write ratios are 7.1, 7.0 and 5.0 for the
before control, candidate and after control. This remains a qualification.
Every downloaded metric file and outer log matches independently collected
remote hashes, both disposable checkouts restore, and all recorded candidate
inputs match runtime-tested bytes. No metric job remains running. Older cold
diagnostics, measurements and attempts retain their original scope and hashes.

### Applied tested controller and bounded weight trials (2026-12-15)

The tested combined controller is now applied to the local draft. Its SHA256 is
`99392bc5211a2617e91e4fe35ec433ff0dc5f9fbe7c503304772d86d692c43de`.
All 13 recorded inputs match the successful minified snapshot at application.
The primary owner's later change updates only its receiving-limit text: the
shared Chromium path checks bounded source and dependent-query report cuts,
retired callbacks and failed-first-load admission. It does not receive every
structural shape. No model, history, comparison or run budget changed in that
prose correction. The complete runtime and metric results above now describe
the locally applied production bytes; the draft remains uncommitted.

Weight trials preserve the accepted laws and existing guards. Two candidates
factor the replay outcome branch and replacement release call. A third also
removes the forwarding closure around the two existing retired-segment release
cuts. Each disposable candidate runs the complete primary and shared native
owners before its minified checks and shipped-size comparison. The first
candidate passes all 2,806 selected native and 4,866 minified checks. Both
complete reports and logs match independently collected remote hashes. Every
shared cell meets five constructions in each fixed and random campaign in
each runtime; native also checks the primary's three held-report states.
The remaining results and measurements are pending. No weight-trial candidate
is applied locally, and the measured growth above remains the current result.

The 37-item independent review retains every raw claim, proposal and unique
detail. Twenty-three repeated items now link individually to their existing
open roots. This accounting preserves the four confirmed-open replay items,
six earlier bounded fixes and the primitive-Symbol refutation. The public
pending-barrier witness, nested release-flag hypothesis and unexecuted GC/JIT
attribution still need dispositions. Duplicate accounting closes no root, and
the review loss audit remains incomplete. The approved PostgreSQL array
ordering decision does not adopt mixed-value array, callback-record mutation,
Set-identity or internal cache-value promises. Existing mutation, receiving
and historical RED gaps and the final-head review remain open.

### Completed weight trials and build-executable calibration (2026-12-15)

The three completed control-flow proposals each pass all 2,806 selected native
checks and all 4,866 minified checks, with no failures or skips. Every required
construction minimum holds separately in each fixed and random campaign and
runtime. Complete reports, logs, tested inputs and final restoration match
independently collected remote hashes. The flat and flat-release job has 37
verified files, including its outer log; the direct-release job has 22.
These proposals have no new Chromium, mutation or final speed evidence.
None is applied locally. The local controller remains the validated combined
repair with SHA256 `99392bc5211a2617e91e4fe35ec433ff0dc5f9fbe7c503304772d86d692c43de`.

In the newly controlled build context, the unchanged combined controller gives
DB -50 gzip bytes and +161 Brotli bytes against main's merge-base. The typical
eager app grows by 16 gzip bytes and 130 Brotli bytes. The flat proposal grows
that app by 22 and 149 bytes; flat-release grows it by 12 and 201 bytes; the
direct-release proposal grows it by 2 and 89 bytes. The last proposal gives
DB -55 gzip bytes and -54 Brotli bytes, but the typical app still grows.
The net-negative aim remains unmet by those proposals. The separate
closure-only proposal now passes all 2,806 native and 4,866 minified checks,
its construction minima, mangle check and types. Its complete reports, logs
and exact restoration are verified against remote hashes. In the same
all-Vite-8 context, DB shrinks by 57 gzip bytes and 12 Brotli bytes. The typical
eager app shrinks by 2 gzip bytes and grows by 69 Brotli bytes; the lazy app
shrinks by 1 byte in each format. It remains unapplied. The validation update
below supplies its neighboring, Chromium, paired-mutation and main-speed
evidence. F11 remains open. This meets the
package and eager-app gzip aims, with the eager-app Brotli increase still
qualified. No guard was removed to obtain these measurements.

The older and newer reports have different absolute baselines at the same
clean merge-base. The older DB baseline is 112,276 gzip bytes; the newer is
111,583. Their sources and recorded build inputs match, as do root Node, zlib,
esbuild, Vite and build-config package bytes. The actual package build commands
differ: the older package-local Vite shim selects 7.3.8, while the newer
installation selects root Vite 8.4.2. Querying only the root Vite package hid
this boundary. No installation or shim was deleted.

A same-host explicit-executable calibration reproduces the older DB baseline
with Vite 7.3.7 and the newer DB and app baselines with Vite 8.4.2. All 28
downloaded files and the outer log match remote hashes, and all recorded
source inputs remain unchanged. The first calibration applies one builder to
every package; its Vite 7 app baseline therefore differs from the older mixed
build. The exact follow-up with Vite 7.3.8 for DB and Vite 8.4.2 for the other
packages reproduces the older DB row and all 16 app scenario/load rows exactly.
Returning every package to Vite 8.4.2 reproduces all 17 newer rows exactly.
Both phases rebuild the affected baseline and candidate with unchanged
recorded source inputs; complete reports, restoration and outer log match
remote hashes. This controlled change explains the discrepancy through the
actual build executable. The last phase restores the all-Vite-8 build context.
These contexts remain separate; their deltas are not subtracted. Repository
size tooling and held installation shims remain unchanged. Older size reports
and quiet-speed diagnostics retain their original scope.

### Closure-only neighboring and main-speed validation (2026-12-15)

The exact closure-only controller, SHA256
`458dd9843f4e0fbc0c61f36b35b66ff1382083ad588dc89842daa146527ad235`,
passes all 646 checks in the seven remaining native neighboring files, with
no failures or skips. Together with the earlier 2,806 primary and shared
checks, this covers 3,452 native checks across separate invocations. It is
not a new single nine-file run. All 14 neighboring report files, including
the outer log, match independently collected remote sizes and hashes. The
tested inputs match the candidate and local common inputs; source restoration
is exact. The full shared Chromium and seven-mutation paired results are
recorded below. No mutation or receiving closure follows from the native
neighbors alone.

The quiet main-speed bracket uses merge-base
`e0825097fabd4752e73d9c78ce5bf6555cf0a604`, then the exact candidate, then
unchanged main on the same host. Both sides use the same benchmark harness
and explicit root Vite 8.4.2, Node 24.22.1 and esbuild 0.28.2. Each measurement
runs 64 cases at 1,000 and 10,000 rows, with 20 warmup writes, 100 iterations
and three repetitions. Both regression gates pass. The candidate's write
geometric-mean ratios are 0.816 and 0.766 against the two main controls; cold
ratios are 0.945 and 0.901.

One cold case flags only against the second main control: `open issues +
documents`, 1,000 rows, manual source indexes and synced writes, is 17.891 ms
against 10.024 ms. The first main control is 16.317 ms. The complete samples
are retained; no GC or JIT cause is established. The scaling campaign retains
the optimistic right-delete join cliff in the candidate and both controls.
The candidate has one flagged case out of 35; each main control has four.
These results do not close the scaling class or erase older cold diagnostics.

All 54 speed files, including the outer log, match independent remote hashes
and sizes. The tested controller matches the native candidate, the original
controller and main's benchmark harness are restored, and both remote Git
diffs are empty. Reports are retained under
`.tmp/pr2582-closure-main-speed/`, including all three `speed-*.json` files,
`before.md`, `control.md`, the three scaling reports and input manifests.
The proposal was unapplied when this measurement finished; its later local
application is recorded below. The eager-app Brotli increase and all open
review, mutation and receiving limits remain in effect.

### Closure-only Chromium receiving validation (2026-12-15)

The same exact closure-only controller passes all 1,295 shared Chromium checks,
with no failures or skips. All 43,202 output files, including the final outer
log, match independently collected remote hashes and sizes. Each of the
14,395 deliveries has identical built, served and executed artifact hashes.
All 124 build inputs match the candidate or unchanged local sources, and the
final input comparison reports no changed inputs. Every trace is inspected;
there are no recorded runtime or cleanup diagnostics. The source is restored
exactly, and remote tracked and staged diffs are empty.

Every required cell reaches at least five constructions separately in both
fixed and random campaigns: 120 covered-demand and retry cells, 48 recovery
reentry cells, 72 failed-churn cells and six held-report cells. The shared
judgment and production inputs match the native candidate. This establishes
the bounded real-Chromium receiving result for this proposal; it does not
extend the grammar's stated paths or establish whole-function closure.

### Closure-only paired mutation validation (2026-12-15)

The paired semantic mutation report is complete. The original controller run
`0268056fb0b5` and closure-only run `57f9dbf99710` each pass all 2,806 baseline
checks, with no skips, type diagnostics, exclusions or nondeterministic results.
Both phases use the complete primary and shared owners, seed 20261215 and two
contexts, with no test-name filter. Each rejects the same six selected
mutations at the same named laws and reproducible witnesses. F11 survives as
`not-observed` in both phases; its production guard stays.

| Selected mutation | Result in both phases |
| --- | --- |
| Keep failed acquisition state after successful replay | Rejected by covered-demand checks |
| Establish coverage after failed replay | Rejected by failed-key retry checks |
| Clear a request error during pending replay | Rejected by same-reference failed-retry checks |
| Decide a synchronous result after reentrant abort (F11) | Survives as `not-observed` |
| Omit a successful synchronous retry outcome | Rejected by lazy-demand checks |
| Announce recovery before establishing demand coverage | Rejected by recovery reentry checks |
| Leave a failed churn replacement unfinished after replay | Rejected by failed-churn replay checks |

All 31 files, including both complete reports and the final outer log, match
independently collected remote hashes and sizes. The tested inputs differ only
in the controller proposal; final restoration matches the original controller,
and both remote Git diffs are empty. Both CLI exits are zero despite the F11
gap. The six rejections use fixed reproducible routes; this report does not
establish fresh random-route mutation sensitivity. Only these seven semantic
mutations are judged; the other 568 remain unjudged. Wider receiving,
full-function and review limits remain open.

### Applied closure-only controller (2026-12-15)

After the required contract reading, the exact tested controller
`458dd9843f4e0fbc0c61f36b35b66ff1382083ad588dc89842daa146527ad235`
is applied locally. The change removes one forwarding closure and calls
`releaseSegments(subscription, retired)` directly at its two existing call
sites. Both arguments keep the same bindings. The empty-demand branch and
the `finally` block retain their release order and grouping; no guard,
branch, callback, law or comparison changes.

The applied file and all common inputs match the completed native,
minified, Chromium, paired-mutation and main-speed evidence. All 124 sealed
Chromium inputs match the local files. The earlier controller and the full
dirty patch remain backed up. No completed heavy validation is repeated for
this exact application.

The measured result remains DB -57 gzip / -12 Brotli bytes, eager app
-2 / +69 and lazy app -1 / -1 in the all-Vite-8 context. Eager app raw bytes
grow by 29. Both main-speed gates pass with the recorded cold diagnostic and
right-delete cliff. These qualifications and the separate build contexts
remain unchanged. N1C's public pending-obligation witness, F11, the seven
anchors, wider receiving paths, historical RED evidence, the review loss
audit and final-head review remain open. This local application is not a
commit or a readiness result.

### Recovery pending-window instrument draft (2026-12-15)

The pending distinction now has a public witness under the architecture's
atomic-window law. After a failed load and failed replay, successful recovery
inserts a parent whose child load remains held. A second growth loads
synchronously. An ordered window move must still wait for the first load.
Six scratch Node probes compare current source with two explicit in-memory
overlays: a second replay settlement after recovery callbacks, and the older
settlement order. Current source keeps the move pending and fulfills with
parents `[4,3]`; both overlays fulfill early with `[4,2]` while child3 remains
held. Both truncate and reload distinguish the outcomes. Every physical input
stays unchanged. These are exploratory probes, not registered mutation kills.

The new primary `source-health.recovery-pending-window` property adds this
bounded public-window projection before each complete broad lazy history.
Native and Chromium receivers share its input-only window judgment and
compiled-query recorder. Its 48 construction cells cross truncate/reload,
immediate/deferred startup, four Collection construction paths and held,
settled or retired continuations. Numeric key choices exercise ascending and
descending order. Window fixtures retain window helpers when adding caller
utils; health-only fixtures still test complete utils replacement. The retired
neighbor settles any new contraction replacement before its window move.
Retiring one load does not remove another required load's obligation.

The first selected instrument run exposed those two setup mistakes; its full
failures remain preserved. With the setups corrected, 16 selected native
checks pass, including the bound early-fulfillment calibration. Full generated
campaigns, all construction minima, minified and Chromium results, omission
controls and registered hostile-mutation sensitivity are pending. Production
and the mangle cache are unchanged. Existing runtime and size/speed evidence
still measures their recorded production candidate; it does not validate this
new test draft or close the pending-window class.

The primary selection separately passes three fixed histories and their three
determinism checks. Its calibration initially named a checkpoint where the
assertion wrapper reports the property law ID; that binding is corrected and
the calibration passes in a separate run. These seven results are not a new
single complete campaign. Generated native/minified and real Chromium runs
with an isolated post-callback pending-clobber mutation are in progress.
This public-window projection postdates the earlier replay repair. Its new
probe and mutation results must not be described as an original pre-edit
public-window RED gate for that repair.

### Recovery pending-window native validation (2026-12-15)

The complete selected native invocation passes 492 checks: 246 in the primary
owner and 246 in the shared receiving property. The minified configuration
selects only the shared receiver, which passes 246 checks. The 2,806 older
native checks and 1,295 older minified checks are unselected; these results
are not new unfiltered baselines. Each property reaches all 48 construction
cells at least five times in each fixed and random campaign, separately in
each selected runtime.

An isolated source mutation settles replay demand again after recovery
callbacks. It makes 114 shared receiving units and 113 primary units reject
early fulfillment at the public pending-window checkpoint. The two bound
calibrations separately reject their now-failing clean-run premise; they are
not counted as additional mutation kills. All 229 failure bodies and their
full log causes are retained and classified. No timeout, setup failure or
unrelated runtime failure supplies the mutation result.

All 22 files, including the final outer log, match independently collected
remote sizes and hashes. All 12 recorded inputs match local files, the
mutation changes only the subscriber, and exact restoration leaves both
remote Git diffs empty. Chromium validation, missing-state and grammar-builder
controls, and final applicable changed-owner validation remain pending.
This evidence postdates the earlier production repair and does not establish
its original public-window RED gate or close N1C.

### Recovery pending-window Chromium current phase (2026-12-15)

The selected real Chromium invocation passes all 246 pending-window checks;
the 1,295 older receiving checks are unselected. It runs the shared receiving
property and comparison used by native validation. All 48 construction cells
reach at least five histories separately in the fixed and random campaigns.
The root Vitest entry runs `vitest.source-health-browser.config.ts` with
`--testNamePattern=source-health.recovery-pending.chromium` and one worker.

All 29,162 phase files match independently collected sizes and hashes.
All 9,717 histories have identical artifact, served and executed hashes, and
all 132 actual build inputs remain unchanged and match the local files.
The built artifact hash is
`01e59b2d1a6b39fe138bf15edf2070b8234fdad991f23bf63734ed9de54c4985`.
Every report failure body and nested runtime/cleanup diagnostic was inspected;
none reports a failure. The runtime is Node 24.22.1 with Chromium 159.0.8154.6.

The snapshot's separate bookkeeping list includes an older primary-owner
calibration binding. That primary file is not a browser build input; every
actual loaded input matches. This receipt covers the current phase and an
outer-log snapshot. The hostile clobber phase and final job restoration remain
pending. Missing-state and builder controls, final changed-owner validation,
the original pre-edit public-window RED gate and N1C closure remain open.

The shared receiver's actual arbitrary and 48 construction builders also pass
2,880 preservation/admission checks and 2,880 successive-builder checks over
20 sampled bases. Each builder preserves the complete base and prior
preparations, adds its required cell exactly once, returns fresh containers,
and produces a history the original arbitrary admits. Twelve nearby invalid
base or preparation inputs are rejected. The extraction uses the current
source AST; it supplies no replacement builder or model. These controls do
not establish primary-owner builder preservation or same-driver missing-state
rejection, which remain open.

The primary pending-window builders now separately pass 8,640
preservation/admission checks and 8,640 successive-builder checks over 20
sampled bases, each with its original suffix, an empty suffix and a ten-step
maximum suffix. Every builder retains the complete broad lazy base and pending
history by identity, preserves earlier preparations and adds its required
cell exactly once. All constructed inputs remain in the original arbitrary.
Seven invalid inputs are rejected, including an eleven-step tail, an unknown
action and an unknown deferred-start option. These checks use the actual
primary and imported shared AST definitions. Same-driver missing-state
rejection remains a separate runtime obligation.

### Bounded release-callback nesting diagnostic (2026-12-15)

The N5B proposal concerns reset-to-false versus save/restore for two flags in
the ordered-loader oracle driver. Its raw finding calls current behavior
benign and describes a latent risk from future callback or post-run changes.
A disposable diagnostic preserved the original guard, history legality and
reference comparisons. It selected 529 on-demand asynchronous histories from
4,096 samples of the existing arbitrary and added the existing blocked-release
construction's 16 bounded cases. No production code changed.

Both reset variants pass all 545 histories. Their complete histories,
observations and diagnostic traces match. Each records 1,245 callback entries
and 1,182 guarded graph passes. Every guarded entry sees both flags false,
and the maximum callback depth is one. All 19 result files and the final
outer log match collected hashes; all nine recorded inputs match local and
restored files, and both remote diffs are empty.

This probe did not admit a nested callback. It therefore does not refute the
latent hazard or close N5B. No flag refactor follows from this result. The raw
finding and its future-change condition remain in the lossless review record.

### Current-draft native phase and Chromium omission controls (2026-12-15)

The unfiltered nine-file native invocation passes all 3,944 checks with no
skips. It includes 1,757 primary source-health checks, 1,541 shared receiving
checks and 646 neighboring checks. The new primary and shared pending-window
properties each meet all 48 construction minima separately in fixed and random
campaigns. The existing shared receiving minima also pass. All seven collected
phase files match remote sizes and hashes, and all 1,018 recorded tracked
inputs match local files before and after the native phase. This is phase
evidence with an outer-log snapshot; minified, type and mangle results and the
final job log remain pending.

Real Chromium separately rejects all 48 missing-state controls. Each
disposable builder removes its named required cell from a legal history; the
original model, production driver and comparison still run. Every full cause
names that exact constructed history and its absent state. The 1,493 other
checks are unselected. No setup, timeout, unhandled-error or cleanup failure
supplies these rejections. This is construction enforcement evidence, not a
production mutation kill or a passing runtime baseline.

All 22,307 omission-job files, including the final outer log, match collected
sizes and hashes. The 7,429 browser histories match artifact, served and
executed bytes. All 132 sealed build inputs match the intentionally changed
shared owner and the other unchanged local inputs. The shared owner is the
only changed test source; all 12 recorded original inputs are restored exactly,
match local files, and leave both remote Git diffs empty. Native omission
controls and complete final runtime validation remain pending. The original
pre-edit public-window RED gap and N1C closure remain open.

### Native pending-window omission controls (2026-12-15)

The same-driver native controls reject all 96 omitted states: 48 in the
primary owner and 48 in the shared receiver. Every full cause identifies the
exact constructed history and its missing state. All other 3,202 checks are
unselected. No setup, runtime, timeout, unhandled-error or cleanup failure
supplies a rejection. These fixed-seed construction controls retain the
original law, model and comparison; the primary also retains its complete
broad lazy-history tail. They are not production mutation kills.

All 15 files, including the final outer log, match collected sizes and hashes.
Only the two disposable owner builders changed, and all 12 original inputs
are restored exactly and match local files. Both remote Git diffs are empty.
Together with the separately verified 48 Chromium controls, this establishes
missing-state rejection for the three named primary/native/browser paths.
Minified and complete final Chromium results, the original pre-edit
public-window RED gap and N1C closure remain open.

### Chromium pending-window mutation sensitivity (2026-12-15)

The isolated post-callback replay-settlement mutation makes 114 Chromium law
units reject early fulfillment at the public pending-window checkpoint:
the operation fulfills while its required load is still held. One bound
calibration separately fails its clean-run premise under the same operation
settlement law; it is not another mutation kill. The mutant invocation has
131 passes, 115 failures and 1,295 unselected checks. All JSON failure bodies
and complete log causes are retained and classified.

All 65,184 files, including the final outer log, match collected sizes and
hashes. Current and mutant phases have 9,717 and 12,002 exact artifact, served
and executed byte matches, respectively. Each phase seals 132 unchanged build
inputs; only the subscriber input differs between variants. There are no
runtime, unhandled-error or cleanup diagnostics. Every recorded original input
is restored, and both remote Git diffs are empty. The older primary bookkeeping
hash remains a recorded difference from local files; that file is not loaded
by either browser bundle. Every actual loaded input matches its normal or
mutant source. This completes the isolated job's restoration evidence, while
the unfiltered final Chromium run remains pending. It does not establish the
earlier repair's original pre-edit public-window RED gate or close N1C.

### Native, minified and supplementary type validation (2026-12-15)

The complete native and minified invocations pass 3,944 and 5,112 checks,
respectively, with no skips. The minified configuration runs its eight selected
files; the primary source-health owner is not among them. Required shared
construction minima and the new primary pending-window minima pass separately
in fixed and random campaigns. Mangle checks pass and retain 657 cached names.
All 20 result files, including the final outer log, match collected hashes,
and all 1,018 recorded tracked inputs match local and final files.

The first supplementary core type command omitted `--rootDir .` and failed
with eleven TS6059 diagnostics for cross-package imports outside the package
root. That invocation and its full log remain preserved. The previously used
command, `pnpm exec tsc --project packages/db/tsconfig.json --noEmit --rootDir .`,
passes on exactly the same 1,018 inputs. All eleven files from that separate
check, including its final outer log, match collected hashes. No source,
configuration, input exclusion or type comparison changed. These combined
results do not turn the first invocation into a passing run. Full Chromium,
historical RED, broader receiving paths and final review remain open.

### Pending-window seed-and-path replay validation (2026-12-15)

The recorded primary and real Chromium clobber counterexamples reproduce
through the property, seed, path and unit environment selectors on the
canonical root Vitest entry. Each invocation selects one generated unit and
fails at `recovery pending window`: the operation fulfills while the model
still requires it to remain pending. Both replayed histories exactly equal
their original shrunk counterexamples and need no further shrinking. This
checks the environment replay interface; the emitted `oracle-replay` CLI
executable was not invoked.

Both use seed `20261215` and unit
`random seed: truncate:windowed:standalone:held`. The primary property is
`source-health.recovery-pending-window`, with path
`0:0:0:0:0:0:0:0:0:0:0:0:0:0:0`. The receiving property is
`source-health.recovery-pending.chromium`, with path `0:0:0:0:0`.
The other 1,756 primary and 1,540 Chromium checks are unselected. These are
isolated hostile-mutation failures, not passing runtime baselines.

All 26 files, including the final outer log, match collected sizes and
hashes. The disposable subscriber mutation is the only changed input, and
all twelve recorded inputs are restored exactly and match local files. The
single Chromium delivery matches artifact, served and executed bytes; all
132 sealed build inputs match the mutant or unchanged local source as
appropriate. No runtime or cleanup diagnostic supplies either rejection.
Both remote Git diffs are empty. Full current-draft Chromium validation,
the original pre-edit public-window RED gap and N1C closure remain open.
