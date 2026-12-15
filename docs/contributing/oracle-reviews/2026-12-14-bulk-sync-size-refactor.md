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

Arca run `2f406c6493ea`, seed `20261214`, passes both 33-test baselines and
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
