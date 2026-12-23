# Whole-field replacement in optimistic drafts

[Slice 5](https://github.com/TanStack/db/issues/2491) starts at
`f92b7828d2c994bcf8ade79df3feef7862e322a9`. The measured
`packages/db/src/proxy.ts` has Git blob `9776e0e9e06453578d0a673778070f6803ea0f2d`.

## Law and evidence

A draft edit must leave the stored row intact. Replacing a field before a
nested read must give the same values as editing a private native graph.
The proxy, detachment, iteration, native-method and revert contracts in the
[coverage map](../oracle-coverage.md) supply those laws. Slice 5 adds a work
target. Replacing a nonempty array with an empty one can settle equality from
length alone, so no old block or untouched sibling should be enumerated.

Run the six direct owners with the same seed on both revisions. For the
original base mutation report, copy only `packages/db/vitest.proxy-slice.config.ts`
from `fefce2b0c` into a clean checkout of `f92b7828d`. For the RED checks,
also copy the extended tests, shared history helper and registration list
from the same commit. Run this from the root of that base checkout.

```sh
git archive fefce2b0c packages/db/vitest.proxy-slice.config.ts packages/db/tests/flat-change-tracking-oracle.property.test.ts packages/db/tests/oracle-config.ts packages/db/tests/proxy-replacement-oracle.ts packages/db/tests/proxy-detachment-contract-oracle.test.ts packages/db/tests/proxy-iteration-contract-oracle.test.ts packages/db/tests/proxy-native-methods-oracle.property.test.ts packages/db/tests/proxy-revert-oracle.property.test.ts | tar -x
git diff --exit-code f92b7828d -- packages/db/src/proxy.ts
```

This replays the two defects with the tests from the first commit.
Its full test count differs from the earlier 557-check experiment.
Use `--sample 1` for RED and omit that flag for a full report.

```sh
pnpm gap-report --package packages/db --source src/proxy.ts --seed 2491 --config vitest.proxy-slice.config.ts
```

**RED.** With the extended tests and unchanged production, the command above
with `--sample 1` failed `proxy.replacement-work` at `detached` in both
campaigns. The one-block history at tick zero enumerated the discarded block
and the sibling. The other owners passed. The first lazy implementation
skipped indexing the old array when the replacement reused a stored object.
`proxy.reused-block` failed at `report` with a plain root and x = 0. Linking
the private child after looking up its handle then failed the repeated-read
identity check. The final code resolves the child before looking up the handle.

Replaying the first 557 checks against the base proxy reproduced both failures.
Six tests for replacement work and ten for reused blocks failed in the
detachment owner. With the stored block at x = 0, the draft edit should
report x = 1. The base left the old block in the replacement array.

Two attempts to shrink the proxy failed new checks that passed on the first
lazy version. Comparing every field after a scalar write reported an
untouched buffer (`proxy.scalar-after-read`). Reporting each changed index
after a native reverse lost the typed array (`proxy.typed-root`). The
final version checks aliases after nested edits or object assignments and
keeps the whole native value when a method writes without assigning a key.

**GREEN.** All 584 checks passed in the six owners. The 277 ordinary tests
in the focused run also passed. The gap reports use seed 2491. The base
report (`dc9b5965a30f`) killed 389 of 545 mutants. The first lazy
version (`74fd6b2ff807`) killed 465 of 576. The final report
(`d907f4460347`) killed 439 of 529. All 283 prior kills with matching
keys from the base and all 335 from the first lazy version still failed
a law. The other 106 and 130 keys, respectively, no longer appeared.

**Mutants.** The six owners killed all 150 mutants in changed functions,
including all 131 on changed lines. Removing the live root registration
(M239) broke the backedge. Skipping every unassigned field (M243) exposed
stored data. Skipping the setter (M369) lost the member edit. Recording a
failed deletion (M395) broke the scalar patch. Inverting the key-count
test (M435) broke the typed root. The report still lists 90 gaps in
unchanged functions, including 23 crashes, 55 survivors and 12 unreached
mutants.

**Reach.** Each row gives counts from 100 generated histories per campaign,
before adding five constructed histories per named state in each campaign.
The gap command reseeds the random campaign with 2491.

| Property and state order | Fixed | Reseeded |
| --- | --- | --- |
| Replacement work, no nested read | 100 | 100 |
| Detachment, accessor / alias / cycle / descriptor / fixed / inherited / read-only / setter | 18 / 8 / 11 / 11 / 12 / 16 / 9 / 15 | 18 / 8 / 11 / 11 / 12 / 16 / 9 / 15 |
| Iteration, Map / replacement Map / Set | 37 / 26 / 37 | 37 / 26 / 37 |
| Array method, at / reverse | 51 / 49 | 51 / 49 |
| Revert, fresh / stored | 53 / 47 | 51 / 49 |
| Reused block, array / plain / hidden symbol | 27 / 36 / 37 | 27 / 36 / 37 |
| Scalar after read, absent / sealed | 45 / 55 | 45 / 55 |
| Typed root, index / reverse | 45 / 55 | 45 / 55 |

## What the checks distinguish

- The native graph has one member shared across fields and containers. A
  scalar observation before the edit leaves the first nested access to the
  chosen operation. Afterward the driver reads the draft, its backedge and
  the reconstructed patch. It mutates the returned member and rereads the
  original after discard. A separate copy per path loses the shared edit.
  A second root copy loses the replacement through the backedge.
- The revert histories restore an equal fresh object or the original
  reference, then add a nested key. The existing revert model checks the
  final draft, patch and original. Array spread additionally checks that a
  reused element has a stable handle and the reported value changes.
  Writing the old array back clears the patch on all three root shapes.
- The typed root uses two consecutive bytes so reversing always changes
  both. A single index write changes the first one. The scalar history
  tries deleting a sealed key or a missing key after a buffer read.
  Neither deletion can account for a key in the patch.
- An accessor or descriptor can expose a nested object without a normal
  field read. A configurable read-only value still allows a draft handle.
  Fixing the value first requires its exact identity. The replacement Map
  checks that a visit creates no own property on the container.
- The traversal counter covers 1–64 discarded blocks. An empty original
  would make the replacement a no-op. An equal-length replacement may need
  to inspect elements. Neither falls under the zero-enumeration check.

The design grammar trigger was multiple gaps in one function. The work
check distinguishes unnecessary alias comparisons. Native array roots and
reused elements distinguish whole-copy reports from partial patches.
The tests reuse the existing equality model. They add no transaction
states, scheduling rules, external provider assumptions or class semantics.
The cross-product checks stop at discard. The existing Collection witnesses
still check sync confirmation after settlement. They do not establish that
every generated direct-proxy history crosses that boundary.

## Cost

The benchmark used the same Apple M1 Pro and Node 26.12.1 for both builds.
The first candidate was uncommitted, so both results name the base
commit. The blob above identifies the candidate source. Run the first
pair of commands in the base checkout and the second in the candidate
checkout. Use the same temporary directory for the two reports. Compare
them only after both runs finish.

```sh
reports=$(mktemp -d)
pnpm --filter @tanstack/db-ivm --filter @tanstack/db build
node scripts/bench/production.mjs scripts/bench/incremental-update.ts --iterations=100 --warmup=20 --repetitions=3 --outFile="$reports/base.json"

# Switch to the candidate checkout in the same shell.
pnpm --filter @tanstack/db-ivm --filter @tanstack/db build
node scripts/bench/production.mjs scripts/bench/incremental-update.ts --iterations=100 --warmup=20 --repetitions=3 --outFile="$reports/candidate.json"

pnpm exec tsx scripts/bench/compare-incremental-update.ts --base="$reports/base.json" --candidate="$reports/candidate.json" --failOnRegression=true
```

For open issues with documents, each number is the geometric mean of
median write times at 100, 1,000 and 10,000 rows with and without manual
indexes.

| Comparison | Write mode | Base (ms) | Candidate (ms) | Ratio |
| --- | --- | ---: | ---: | ---: |
| First | Optimistic | 0.1120 | 0.0764 | 0.683 |
| First | Synced | 0.0276 | 0.0279 | 1.010 |
| Fresh builds | Optimistic | 0.1115 | 0.0754 | 0.676 |
| Fresh builds | Synced | 0.0266 | 0.0274 | 1.026 |

Both comparisons passed the regression gate. Optimistic document writes took
less time in every case. Synced writes bypass the draft and took 1.0% and
2.6% longer. Across all 84 cases, the write ratios were 1.02 and 1.00.
Cold hydration ran before the first write and measured 1.08 and 1.05.
The first comparison flagged three individual cold cases. None repeated
with fresh builds of both revisions. Lint was still running during part
of the repeat, so small differences warrant caution.

`pnpm size:compare --packages db --files` measured these changes in compressed bytes.

| Build | gzip | Brotli |
| --- | ---: | ---: |
| Full DB package | −36 | −25 |
| Typical app, eager | −46 | −38 |
| Typical app, lazy | −3 | +4 |
| Typical app, total | −49 | −34 |

The first lazy version added 176 gzip bytes and 178 Brotli bytes to the
typical app. The final version removes recursive change propagation and
revert checks. A draft records direct assignments and shares one flag for
nested edits. The root checks the final values when it builds the patch.
The set trap uses one property descriptor for both presence and value.
Together these changes remove 555 minified bytes from the proxy.

Tests and runner configuration add 642 net lines outside the shipped code.

## Review of `fefce2b0cb9538a49461fe34a0b91b0e32913645`

The earlier results above describe the first implementation. This entry
records the follow-up on that commit. The new proxy blob is `6640090e10a0fc291a7054457e53b260529a6a41`.

### Law and experiment

The [update contract](../../guides/mutations.md#update) protects stored
values and keeps new objects shared with the caller during the callback.
Draft equality and the proxy contracts cited above govern the final patch.
The same member can appear both in a stored row and in an array a caller
builds with spread. Editing it must affect every draft alias while the
original survives both return and throw. Reading a field must leave the
caller's array alone. A new member alongside that member stays shared.

Run the same six owners with two workers.

```sh
pnpm gap-report --package packages/db --source src/proxy.ts --config vitest.proxy-slice.config.ts --contexts 2 --seed 2491
```

**RED.** Adding `--sample 1` to the command ran the extended tests on the
review commit before the repair. Detachment failed 71 checks, iteration 8
and revert 21. The other three owners passed. At tick zero a write through
a reused Map member produced 1 in the draft and 0 in the returned Map.
The first edit to an array with two references produced [1, 0]. An extra
read hid the fault. Reading a configurable read-only slot threw. A write
through a frozen array, a descriptor or a shifted member reached the input.
The same happened with Date and RegExp members, even on throw. The checks
also rejected stale values reached through the edited self link, missing
keys added as undefined, lost deletions and the untouched buffer in a patch
after a nested revert.

The next experiment gave a new container an indirect cycle, defined it by
descriptor, and gave it a getter. It also put opaque values behind aliases.
Those cases failed 34 checks on the first repair. A mixed replacement then
lost the caller's edit to a fresh subtree in eight checks. A final read
through a frozen root reported the unwritten item in five checks. All
three runs preceded their respective repairs.

### Why the observations distinguish these cases

| Requirement | Evidence |
| --- | --- |
| ORC-001–003 | The native graph uses the corresponding private member for a stored reference. Reading the stored input separately prevents a leaked edit from changing the expected answer. The member paths, native model and draft runs use the same authored actions. |
| ORC-004–005 | Constructed operations cover reused members and fresh controls. The direct driver captures the patch before an extra read can change it. A second run uses `withChangeTracking` through return. On throw the caller still owns fresh edits and the stored input stays intact. All input references are present when the callback starts. |
| ORC-006–007 | Bound calibrations move a typed byte to the wrong key, drop a Map clear, lose a present key or leave an alias stale. Each is rejected. A value-only observation missed a moved byte for all 255 starting values. Fixed and reseeded units use the same grammar. The fixed histories keep the failing operations at small values. |
| ORC-008–011 | A second, distinct list member makes skipping reverse observable. A missing key and an own undefined key read alike until a presence check. A symbol and a string can have the same spelling. The model keeps each distinction. The stored key of a Map stays the key while its value can change. No async scheduler, new provider premise or production equality helper enters the model. |
| ORC-012–014 | This record identifies the reviewed source and checks both sides of the sharing rule. Existing Collection confirmation witnesses still run. The new combinations exercise synchronous proxy reads, returned patches and callback failure. They make no claim about a new host or provider. |
| ORC-015–016 | The properties register through `oracleProperty`. The table below counts generated reach separately from the minimum of five per construction in each campaign. |

A direct field change need not include an untouched link back to the root.
The existing self-link and nested back-reference tests require that omission.
Editing through the link must still report the affected root keys, and a
nested edit reached through the link must survive patch reconstruction.
The design grammar trigger was multiple gaps in one function. The smaller
model uses the final keys and native members instead of a journal of edits.
One root cache keeps the draft handles stable. Resolving stored references
before exposing a container avoids writing to the caller's read-only slots.

The work probe also assigned a graph with two references to the same child
at every level. The first repair enumerated keys 21, 265 and 4,109 times
at depths 4, 8 and 12. Recording visited objects reduced those counts to
10, 18 and 26. At depth 20 it took 42 enumerations.

### Reach after review

Each property ran 100 generated histories in each campaign. The gap
report reseeds the random campaign with 2491. Unless the last column
differs, the two campaigns had the same counts. Separately, all 89
constructions reached their required states on five inputs apiece per
campaign. For reused members each path ran on both return and abort.
Native membership crossed every operation with both Map and Set.

| Property and state order | Fixed | Reseeded |
| --- | --- | --- |
| Native membership, Map / Set | 41 / 59 | Same |
| Native membership, clear / delete / insert / member / read | 20 / 19 / 20 / 18 / 23 | Same |
| Replacement detachment, accessor / alias / cycle / descriptor / fixed / inherited / readOnly / setter | 18 / 8 / 11 / 11 / 12 / 16 / 9 / 15 | Same |
| Replacement iteration, map / replacementMap / reusedMap / reusedSet / set | 23 / 18 / 20 / 20 / 19 | Same |
| Replacement native, at / reverse | 51 / 49 | Same |
| Replacement revert, fresh value / stored reference | 53 / 47 | 51 / 49 |
| Replacement work, replace without reading | 100 | Same |
| Reused block, array / plain / symbol | 27 / 36 / 37 | Same |
| Reused member, abort / return | 59 / 41 | Same |
| Reused member, box / collision / date / defined / descriptor / duplicate / field | 3 / 6 / 4 / 8 / 5 / 7 / 5 | Same |
| Reused member, freeze / fresh / getter / locked / loop / mixed / read | 2 / 3 / 3 / 4 / 8 / 4 / 6 | Same |
| Reused member, readBoth / readOnly / regexp / shift / subtree / symbol / url | 5 / 4 / 3 / 3 / 6 / 6 / 5 | Same |
| Root edits, direct / frozenRead / insert / nested / nestedBuffer / remove | 8 / 12 / 7 / 8 / 8 / 11 | Same |
| Root edits, restore / revert / scalar / sharedBuffer / view | 8 / 7 / 15 / 8 / 8 | Same |
| Scalar after read, absent / sealed | 45 / 55 | Same |
| Typed root, index / reverse / subarray | 37 / 36 / 27 | Same |

The first full run after review (`a59d78540bca`) found three gaps that
needed stronger observations. M107 dropped a URL from the returned copy.
The revert histories had caught it before lazy copying changed which
copies they needed. The detachment owner now checks the URLs and alias
identity in a replacement list. M290 and M293 bypassed subarray tracking.
A normal read still returned the right values. Reversing the full view
also has to report the whole typed array at the root.

**GREEN.** All 937 checks across six files passed in run `34b76e068d20`.
The focused run passed 277 ordinary tests in nine files. The test project
typecheck and `pnpm lint:changed` passed. A separate missing-state control
changed each construction to omit a required state while keeping the
production driver. For the one-path traversal check it added an impossible
reach requirement. All 178 constructed units failed as expected, across
both campaigns. That control run supplies no mutation score.

**Mutants.** The six owners killed 481 of 514. They killed all 166 on
changed lines and all 259 in changed functions. The iterator change is
in the nested `track` function. Its enclosing handler has only a type
change outside that function. The 33 gaps elsewhere include 18 survivors,
eight crashes and seven unreached mutants. The checks killed all 231
matching keys from the base, 260 from the initial lazy version and 284
from the reviewed commit. The respective 158, 205 and 155 remaining
previously killed keys no longer appeared in the new source.

The URL histories caught lost identity (M106) and the member histories
caught a dropped URL (M107). The subarray reverse caught M290 and M293.
Treating an unfinished cycle as a complete shared subtree (M254) failed
the indirect cycle check. Always pairing the roots (M419) failed the
reconstructed cycle check. Removing opaque pairing (M424) failed on a
sealed field. These checks concern the synchronous update contract.
They do not extend the supported class shapes, Map key mutations or
provider paths in the coverage map.

### Size after review

The size comparison against `f92b7828d` found 774 fewer minified bytes
in the proxy. Production lost 152 net lines. Tests and configuration
added 1,300 net lines.

| Build | gzip bytes | Brotli bytes |
| --- | ---: | ---: |
| Full DB package | −106 | −164 |
| Typical app, eager | −111 | −128 |
| Typical app, lazy | −1 | −4 |
| Typical app, total | −112 | −132 |

### Timings after review

I ran the same production benchmark eight times, with no tests or lint
running alongside it. A used the build from `f92b7828d`. B used the
worktree build with the proxy blob above. Both runners read Git metadata
from the same working directory, so both outputs name `fefce2b0c`.
The build paths identify the two inputs. The run order was AB, BA, BA,
AB. Each adjacent pair passed the regression gate.

| Median write times, geometric mean | Cases | A (µs) | B (µs) | Change by pair |
| --- | ---: | ---: | ---: | --- |
| Optimistic documents | 6 | 118.19 | 76.58 | −33.1%, −31.7%, −39.8%, −35.9% |
| Synced documents | 6 | 28.85 | 27.80 | −0.2%, −1.0%, −4.9%, −8.2% |
| Other writes | 72 | 38.84 | 38.03 | +3.6%, +2.0%, −8.1%, −5.4% |

Optimistic document writes took 35.2% less time overall. All 24 individual
comparisons improved. No other case was slower in all four pairs.
The optimistic visible issue delete at 10,000 rows with a manual index
took 13.6% and 16.4% longer, then 22.3% and 24.0% less time. The same
base build varied by 32.0% on that case. Cold hydration also varied by
26.0% on the base. The last two base runs were slower across workloads.
These results support the document improvement. They do not establish a
speedup for synced writes or rule out smaller regressions.

## Review of `974ec0576a38fde9042caf1d2e3008303d53aef0`

This follow-up strengthens observations in the same 89 constructions.
It leaves the history choices and production code unchanged. The work
probe now counts index and payload reads as well as enumeration. Reading
the array length still costs zero in this probe. Repeated references must
keep both caller slots intact on return and abort. The direct and detached
patches must preserve shared identity across the changed fields and
containers. Direct root edits must omit an untouched self link.

With the six owners, seed 2491 and `--sample 1`, all 939 checks passed
(`72fc4888d15c`). Two new calibrations reject an empty Set in place of
a cleared Map and a typed array in place of an index record. The entries
alone cannot distinguish those pairs.

Two temporary copies of the drivers supplied wrong observations on the
same production code. Reading the discarded payload, splitting the direct
patch alias and adding an untouched self link failed checks in
`e472dbcde998`. Enumerating the old array, replacing a caller slot,
splitting the detached alias and adding the self link failed 80 checks
in `be4b1b0c3c86`. All four duplicate-reference constructions failed
in both campaigns, including on abort. These controls establish sensitivity
at those checkpoints. They do not cover later writes through a newly
inserted container or recovery from a getter that throws.

## Review of `ca28f34e0`

### Law

The [update contract](../../guides/mutations.md#update) protects the stored
row on return and on failure. A caller can put the same stored member in an
array, a Map or a Set. The draft must isolate the member in each case.
New fields of a plain wrapper stay shared with the caller during the
callback. The native model edits its own copy of the stored member. The
driver edits through the draft and inspects the original object separately.

The maintainer chose to reject unsafe operations that the draft can detect.
A fixed data property must return its exact value. A raw stored member
would expose the input, so the draft rejects the definition before installing
it. A fresh object and a draft handle can keep their exact identity.
After a nested getter interrupts the copy, a second read and completion
must both throw the original error. A caller who catches it cannot publish
a partial update.

### RED

Run the six owners with the same seed. For RED, use the test files from
the repair with `packages/db/src/proxy.ts` from `ca28f34e0`. The counts
below separate the experiments as the history choices grew.

```sh
pnpm gap-report --package packages/db --source src/proxy.ts --contexts 2 --seed 2491 --config vitest.proxy-slice.config.ts --sample 1
```

- On the parent, `6990f6bfebe5` failed 49 detachment checks and ten
  iteration checks. A push, splice, Map insertion or Set insertion could
  change the stored member even on abort. A mixed wrapper lost edits to
  its label. A failed copy let the next read expose a sibling. A rejected
  fixed definition still installed a field. Reading a getter could create
  a patch. A write through a view lost its shared backing buffer. Defining
  or deleting a field on a Map or Set member returned a plain record.
- Reading a shared binary graph at depths 4, 8, 12 and 16 caused 16,
  256, 4,096 and 65,536 reads of the leaf during patch extraction.
  The work check counts reads for depths 5 through 10. Each level adds
  one node and two references to the previous node.
- On the first repair, `112694558aa4` failed 14 checks. Inserting a raw
  stored member in a shared wrapper after the first access bypassed
  isolation through a field read or its descriptor. Copying getters
  also failed with hidden keys, symbols and nested objects.
- A separate attempt to use a second copy as the reference reported a
  self link after a nested edit and revert. Another attempt read a
  nested getter twice if the root also had a getter. The combined case
  failed four checks in `098f3e45842a`.
- After the first read, the caller could insert a stored value in a
  shared Map or Set. Reading it through the draft leaked the original.
  Both constructions and the generated checks failed in each campaign
  on the prior repair (six failures in `79bc8e1e4186`).

### Reach

Seed 2491 reached all 127 constructions on five inputs each in both
campaigns. The three extended properties each ran 100 generated histories
per campaign. Their generated counts were the same in both campaigns.
The return and abort choices are independent of the operation.

| Observation | Generated histories per campaign |
| --- | ---: |
| First access, failed copy / fixed stored / fixed fresh / fixed handle | 7 / 4 / 2 / 3 |
| Late stored member, plain / mixed / descriptor / Map / Set | 4 / 6 / 5 / 6 / 6 |
| Getter, read / write / nested read / nested edit / combined | 5 / 1 / 3 / 8 / 1 |
| Getter, hidden key / symbol sibling / symbol read | 1 / 4 / 5 |
| Shared graph | 4 |
| Buffer, read / write / revert / DataView | 7 / 5 / 6 / 7 |
| Reused member, push / splice / unshift / Map / Set / caller label | 2 / 5 / 6 / 5 / 6 / 1 |
| Reused member, return / abort | 41 / 59 |
| Native root, Map / Set | 41 / 59 |
| Native member, define / delete / increment | 16 / 14 / 14 |

### GREEN and mutation check

Without `--sample 1`, report `b651e6d04339` passed all 1,083 checks in
the six owners on proxy blob `e39786d869a01ec170d5a4bb48e6c214d52fe3c1`.
The nine ordinary test files passed 277 tests. Changed-file lint and the
DB test TypeScript project passed. All 1,976 registered properties have a
replay owner, including the 12 covered here.

The checks killed 514 of 546 mutants. The 296 in the changed functions
all failed. Removing the guard inside the iterator's `track` callback
(M42) failed `lateSet`. Removing it from Map lookup (M361) failed
`lateMap`. The fixed property, ordinary read and descriptor histories
also detected removal of their respective guards. The shared graph probe
read the leaf once at report at each of the four depths.

All 196 matching kills from the base and 293 from the prior full review
run still failed by stable key. There were 17 survivors, eight crashes
and seven unreached mutants elsewhere. Eight of those 32 gaps belong to
the unchanged dispatch and callback handling in the enclosing iterator
helper. The changed nested `track` callback had three kills in three
attempts. Crashes do not count as kills.

A control changed each builder in the three extended properties to
miss a requested state. It swapped return and abort, Map and Set, or
the selected first access. In `654ad7af2bc3`, all 180 constructed units
failed across the two campaigns. Four calibrations also depended on the
changed builders. This control supplies no mutation score.

The checks cover synchronous draft reads, writes and patch extraction.
They do not cover writes through Map keys, private class state, concurrent
shared memory or edits made outside the proxy that the draft cannot
observe. The new histories do not follow each patch through settlement.

### Size after the repairs

Against `f92b7828d`, `pnpm size:compare --packages db --files` measured
276 fewer minified bytes. Production lost 175 lines. Tests and configuration
gained 1,734 lines. The full package gained two gzip bytes and lost five
Brotli bytes. The typical app gained 28 gzip bytes and 53 Brotli bytes
across both chunks.

One set of traps now serves the whole graph. Array methods use the
draft's native property traps. This removes a second path for mutating
arrays. Checks for failed copies, unsafe reads and shared bytes still add
compressed code. Dropping the guard lets a late insertion reach the stored
object. A second full copy as the baseline lost the cycle revert check.

### Timings after the repairs

The same eight-run benchmark used the base build and the repaired proxy
above in order AB, BA, BA, AB. Each pair compared all 84 cases. All four
regression checks passed. All 24 optimistic document comparisons improved.

| Median write times, geometric mean | Cases | Base (µs) | PR (µs) | Change by pair |
| --- | ---: | ---: | ---: | --- |
| Optimistic documents | 6 | 108.66 | 72.42 | −33.2%, −33.1%, −32.7%, −34.3% |
| Synced documents | 6 | 26.73 | 26.52 | +3.6%, −4.4%, −3.3%, +1.3% |
| Other writes | 72 | 35.53 | 35.64 | +3.2%, −2.2%, +0.2%, +0.1% |

Four cases took longer in all four pairs. The ranges give the smallest
and largest increases over the base.

| Operation | Rows | Index | Mode | Mean increase | Range |
| --- | ---: | --- | --- | ---: | ---: |
| Visible comment insert, list with count | 100 | None | Optimistic | 4.8% | 0.5–13.2% |
| Visible issue delete, newest 50 | 1,000 | Manual | Synced | 2.4% | 0.6–6.3% |
| Visible issue delete, newest 50 | 10,000 | None | Optimistic | 5.7% | 1.4–14.8% |
| Selected comment insert, detail | 10,000 | None | Optimistic | 4.2% | 1.5–9.3% |

These cases use insert or delete. The benchmark calls the draft updater
on a different path. All four cases changed direction in the earlier
eight-run comparison. With 72 independent cases and equal odds of a
slowdown on each run, 4.5 cases would be slower four times by chance.
The runs share a machine and workload, so that calculation is only a
rough check. These data do not rule out small regressions.

## Review of `561ed807b`

### Law and RED

The native array and Set contracts give identities meaning beyond draft
equality. An edit after a move must affect the member that moved. A lookup
cannot capture the contents of an object the caller has yet to insert.
The Update contract and the maintainer's failed-copy decision apply when
the draft copies a later insertion too.

Using the same six owners and `--sample 1` on `561ed807b`, report
`49d6e028d292` failed 55 detachment checks. The native model and the
draft executed the same move and subsequent edit on distinct, equal
objects. Reverse, shift and copyWithin edited the wrong object on the
draft. A Set lookup or failed deletion before add kept a stale member.
Both failures appeared on return and abort.

After the draft read a sibling, a getter interrupted an assignment,
Map insertion or Set insertion. A retry on the same wrapper returned a
partial copy. A nested read through a mixed wrapper could also reach a
raw stored object. Omitting the attributes of an existing property
rejected a safe definition. Native definitions keep omitted flags.

The earlier shared-graph check accepted two getter reads at depth five.
Deletion and a present undefined field also gave the same projection.
Two calibrations now reject these observations. The graph comparison
requires exactly one source read. The native, draft and patch projections
check the member's own key after deletion.

The first mutation run (`42290def496f`) crashed on two changes that
assumed every field already had a descriptor. An additional history now
requires defining a new fresh object with both flags omitted to succeed.

### Reach and limits

With seed 2491 all 145 constructions reached their required states on five
inputs each in both campaigns. Each campaign also ran 100 generated
histories per property. These generated counts were the same in both.

| History | Generated histories per campaign |
| --- | ---: |
| Equal members, reverse / shift / copyWithin | 3 / 3 / 2 |
| Set before insertion, has / delete | 1 / 6 |
| Failed copy, initial / assignment / Map / Set | 9 / 9 / 5 / 3 |
| Late reference under a fresh child | 1 |
| Existing property, writable / configurable / both | 4 / 4 / 3 |
| Fresh property with default flags | 3 |
| Shared getter / native member deletion | 3 / 14 |

A fixed property that holds a fresh object returns that object by identity.
The draft cannot intercept reads inside the raw object. A probe put a
stored child into that object after definition and edited it. The stored
child changed even on abort. This is the unobservable access the maintainer
allowed. The update guide warns callers to use the draft handle or a copy.
The checks do not promise protection from edits outside the proxy.

### GREEN and mutation check

On proxy blob `14ebfddee6b1f687f01730fbc63222893bef4f46`, the full
six-owner run `f8dbfc62429b` passed 1,219 checks. The oracles killed 524
of 556 mutants, including all 306 in changed functions. All 196 matching
kills from the base, all 474 from `561ed807b` and all 522 from the first
run of this repair stayed killed. The 32 gaps outside the changed functions
include 17 survivors, eight crashes and seven unreached mutants.

Removing either guard for an absent previous descriptor failed
`fixedImplicit` (M415 and M418). A separate control changed the builders
to miss their requested paths. It failed all 216 constructed units of the
three extended properties in `085b40d993b6`. Six dependent calibrations
also failed. That control gives no mutation score. The nine ordinary
files passed 277 tests. Type checking and changed-file lint passed.

Production lost 151 lines and 114 minified bytes against the base.
Tests and configuration gained 1,854 lines. The package gained 83 gzip
bytes and 42 Brotli bytes. The typical app gained 96 gzip bytes and
172 Brotli bytes. Using the same equality check for object fields and
array slots lost the identity of moved elements. Resolving all Set
arguments through the same path made a lookup change a later insertion.
The two separate checks keep those paths distinct. An interrupted copy
uses the same failure handling on initial read and on later insertion.

### Timings on the repaired proxy

I repeated the AB, BA, BA, AB sequence twice on this build. All eight
comparisons of 84 cases passed the regression check. Each optimistic
document case improved in every pair, for 48 improvements. No case took
longer in every pair.

| Median write times, geometric mean | Cases | Base (µs) | PR (µs) | Change |
| --- | ---: | ---: | ---: | ---: |
| Optimistic documents | 6 | 108.59 | 71.91 | −33.8% |
| Synced documents | 6 | 26.16 | 26.11 | −0.2% |
| Other writes | 72 | 34.96 | 34.90 | −0.2% |

The optimistic document reduction ranged from 32.4% to 35.9% across
pairs. Two cases took longer in all four initial pairs, both with manual
indexes at 10,000 rows. The synced issue delete took 5.4% longer at first
and 3.2% less time on the repeat. The optimistic author update took 6.9%
longer and then 6.8% less time. These reversals point to timing noise.
They cannot exclude small regressions.

## Recheck after fe97aa226

### Law and methods

The update guide promises that draft edits leave the stored row intact
and that edits to a newly inserted object stay visible during the
callback. The section on equal replacements records the maintainer decision.
The native method and revert laws require the right final
values, shared members, and no patch for an untouched field. The
original error must stop a failed copy, every later draft operation and
completion. No new law covers writes made outside the draft.

I kept these rules and changed which histories reach them. The design
grammar applies because more than five laws interact here. A stored
member supplies the private identity. A caller-owned container supplies
live slots. A second operation changes the slot or the member. A saved
handle lets us check which identity survived. Checking the detached
patch alone missed a correct value in the wrong caller slot. Copying the
whole wrapper also lost caller edits made after a read.

- The native model and draft both insert, remove and reinsert a wrapper.
  A caller or draft can change its keys or add an element. The check
  compares caller references, callback reads, original rows on both
  exits, and the reconstructed row on return. The Set histories use
  original objects and iterator handles. Repeating a fill must restore
  the original value once while keeping the slots shared.
- Typed-array copies overlap to the left or right. The source bytes
  before the write determine the result. A new typed view or DataView
  can refer to a stored buffer. On return the patch must show the edit.
  On both exits the original bytes must survive.
- A graph can list each parent before or after its shared children.
  A getter can have a child, a sibling, a symbol key or a root link.
  The check counts reads and checks the patch. At depths 5, 8, 10,
  12, 14 and 16, a separate probe counted one enumeration per node
  and one getter call in either order after the repair.
- An actual Collection with synchronous confirmation exercises a
  read-only callback, a scalar edit and a nested edit with deletion.
  The driver checks mutation keys, the pending row and the row after
  settlement. The controls use an ordinary label and an ordinary root.
  An unwritten top-level class instance must keep its identity. This
  check makes no claim about nested class reconstruction in #2349.
- Captured methods and iterators must reject calls after a failed
  insertion even if the callback catches the error. The check records
  error identity, completion and the caller's Map size and bytes.
  A separate discovery fault uses a safe entry to isolate the getter.

These checks extend the same oracle properties and preserve their
earlier histories and run budgets. They follow ORC-001 through ORC-016
as in the initial review above. The native model uses the corresponding
member of a separate row. Assigning the same raw stored member to that
row would couple the expected and actual values. The grammar varies
both directions of the overlapping copy, but it cannot generate an
out-of-range destination. There is no provider or host assumption.

### RED and neighboring histories

The same command as the previous repair with `--sample 1` gave report
`c7ee59b49bc0` on production from `fe97aa226`. The new histories failed
186 detachment checks, five iteration checks, five native-method checks
and five revert checks. The flat and proxy checks passed. These are
failing test units, including fixed and constructed histories. They do
not measure the prevalence of a defect in user code.

An intermediate repair passed those histories but still lost a restored
root link after a prior read. An original object could miss a Set built
from draft handles. Mixed Maps and Sets lost later insertions. A discovery
fault had a second way to throw. I replaced the Map entry with a safe
value to isolate the failing getter. These changes and a root identity
check failed 33 units in `10aa45a5db27`. The root check also caught the
wrong handle after a freeze.

A separate mutant skipped the guard for new fixed properties with both
flags omitted. All six files originally passed it. After crossing the
value source with both flag styles, the stored value failed both
constructions and the fixed history. The fresh and handle cases passed.

The first complete mutation run found 15 gaps in changed functions. It
also lost a previous kill on recording a typed view. The new checks
compare repeated view identity, the iterator's `done` flag, a failure
between two callback visits, and invalid callbacks on empty collections.
The error text comes from site 109 in the error catalog. The build modes
are controlled inputs. The missing process global simulates an unbundled
browser and makes no host claim. The work check rejects a redundant
copy of a fresh Map. A repeated run of those 16 mutants killed 14
(`1339ab359455`). The final two concerned a guard that threw the same
error type by accident and the return value of a void method. The code
now looks up the inserted member for ordinary reads as well and lets
`forEach` return normally after its visits.

### Reach

In the report with seed 2491, each construction entered its declared
states on five generated inputs per campaign. All 253 ran in each of
the fixed and reseeded campaigns. The native revert property ran 400
generated histories in each campaign with fixed seed 2026101. Each other property
listed here also ran 100 generated histories per campaign. Some states received no additional
random hits. The minimum comes from construction.

| Property | Constructions per campaign |
| --- | ---: |
| Reused member, 56 actions with normal return and throw | 112 |
| First read | 79 |
| Root edits | 16 |
| Native membership, seven actions for Map and Set | 14 |
| Replacement, detachment / iteration / native / revert | 8 / 7 / 3 / 2 |
| Typed root | 5 |
| Native revert, equal array replacement | 1 |
| Reused block / scalar after read / replacement work | 3 / 2 / 1 |

The generated member histories returned 41 times and threw 59 times
per campaign. The generated root histories reached ten null-prototype
deletions and ten self restorations. Overlapping copies ran 19 times to
the left and 26 times to the right at a typed root.

A separate check of the container fixes found no mismatch in 160
filtered Set histories, 64 reinsertion histories, 96 moves in shared
arrays, 256 typed-view writes and 128 overlapping copies. The bounded
counts come from sizes 2–6 for filtered Sets, six array operations,
eight starting values and byte lengths 3–10. They give no estimate
for arbitrary graphs.


### Intermediate GREEN before the equal replacement decision

The production blob is `7558ef41dcdd270fe4ec9a246095071a975a6e6e`.
I ran the following command without sampling.

```sh
pnpm gap-report --package packages/db --source src/proxy.ts --contexts 2 --seed 2491 --config vitest.proxy-slice.config.ts
```

Report `a4333bc469e4` passed 1,654 checks in six files. The oracles
killed 568 of 583 mutants, including all 381 in changed functions. All
175 matching kills from the base and all 304 from `fe97aa226` remained
killed. All 516 matching kills from the intermediate run also held.
Removing the entry for a copied typed view (M93) now fails the identity
check. The 15 gaps in unchanged functions comprise 11 survivors, three
unreached mutants and one crash.

## Equal replacements

The maintainer decided on 2026-12-12 that a fresh object replaces the
old object even if their contents match. Draft equality governs the
final patch. It cannot tell which reference the callback will edit next.
For example, retain the empty list, assign another empty list, then push
1 through the old handle and 2 through the new reference. The previous
model gives `[1]`. The new rule gives `[2]`. Any other field that still
points to the earlier object keeps its own reference.

The native revert model now assigns the new array in both assignment
actions. Its driver already supplied a fresh array for both. A construction
retains the handle, installs an equal list of up to three numbers and
pushes through the old handle. Three actions use record generators so
the arbitrary accepts those inputs during replay. The same property
still draws 400 histories of one to eight operations per campaign.

The detachment owner exercises `Collection.update` with arrays and
records in the same row. Seven histories distinguish a first assignment,
a prior read, different values, a getter, a fixed field, a hidden field
and no edit to the new objects. Each one
compares the callback read, the mutation, the pending and settled rows
and the input. Editing the caller objects again after return checks the
detached result. The case with no edit to the replacements requires an
empty patch even after a write through the old handles. The lengths and
numeric values stay inside the model's grammar. There is no write through
a saved handle before it exists.

### Before the decision took effect in production

In a first attempt the native arbitrary could generate the actions but
could not take a constructed history back. That setup error supplied no
evidence. After the generator change the same six-file command with
`--sample 1` produced `5797a43a4edc` on proxy blob `7558ef41dcdd270fe4ec9a246095071a975a6e6e`.
Eleven detachment checks failed at the report and four revert checks
failed at the final row. The unequal control passed. This also tests
the narrower repair that moves equal objects only in array slots.
The previous implementation had that rule.

The repair removes the structural comparison on assignment. The final
patch still compares values. The earlier handle can no longer write to
a replaced field.

### Checks on the first implementation of that decision

All 1,677 checks passed on `c1a76d48b1b40fd31341396805038245d9c89063`.
A further independent review still found two failures. A getter or
fixed field made the draft lose edits to writable siblings. Moving a
stored object in the caller's array wrote a private copy into its slot.
In one case `copyWithin` left two references to the same member in the
draft but two different objects in the caller's array.

With the same command and `--sample 1`, report `0a0a6ded5f10` failed
52 detachment checks. These included six moves with a stored member
on both exits and a copy between two stored elements. A separate
check compares both directions of an edit to a writable sibling of a
getter or fixed field. The ordinary equal and unequal controls passed.

A first repair used only the private identity to find the caller's
member. That admitted a newly introduced stored reference on a different
key. It also missed a cycle. Eleven checks failed. The proxy now keeps
the source slot for reads and the original object for moves. Only the
getter result is captured at insertion. Writable fields stay live.
The additional probes passed 128 checks of draft and caller writes
and 96 moves involving stored objects. The earlier 704 container
probes also passed.

### Final GREEN and mutation checks

The same full command on proxy blob
`3095ed2ddd575d71f2322f58d8771101f0648ad4` produced `7065b816f041`.
Both baseline runs passed all 1,757 checks. The six files killed 570
of 585 mutants. All 383 mutants in changed functions failed. Every
matching kill remained a kill, including 175 from `f92b7828d`, 304
from `fe97aa226` and 537 from the intermediate run `a4333bc469e4`.
The 15 gaps were in unchanged functions. Eleven mutants survived,
three were unreached and one crashed. The tested faults include
omitting the getter call (M206), the source field entry (M212) or
the mapping back to the original object (M216). The nine ordinary
test files passed all 277 tests. Test type checking, ESLint and
`pnpm lint:changed` passed.

In a scratch copy I changed the builders to miss their required
states. For the property with only one possible path I removed its
reach observation. Run `084dfab0f15e` rejected all 506 constructed
units and 16 dependent calibrations. This control supplies no mutation
score.

### Code weight

The production diff against `f92b7828d` removes 161 lines and 63 minified
bytes. Tests and configuration add 2,523 lines. With
`pnpm size:compare --packages db --files`, the DB package gains 218 gzip
bytes and 249 Brotli bytes. The typical app loses 47 raw bytes and gains
218 gzip bytes and 276 Brotli bytes across eager and lazy chunks.

An earlier repair with separate handlers added 631 minified bytes.
Sharing the traps, native calls and descriptor lookup removed that
increase. Copying mixed containers lost additions and deletions by the
caller. Looking up values only at insertion missed new references to
stored members. The live slot lookup and checks at invocation keep the
two cases distinct. The compressed build still costs more.

### Limits

These checks cover synchronous updates and local sync confirmation.
They do not cover mutations through Map keys, arbitrary class internals,
or later reads inside a fixed fresh object that bypass the proxy.

### Timings after the last review

The same production benchmark ran in AB, BA, BA, AB order twice.
Each of the eight pairs covered 84 cases. All eight regression checks
passed. Every optimistic document case improved in every pair. The
reduction across the six cases ranged from 33.6% to 36.3% by pair.

| Median write times, geometric mean | Cases | Base (µs) | PR (µs) | Change |
| --- | ---: | ---: | ---: | ---: |
| Optimistic documents | 6 | 107.09 | 69.48 | −35.1% |
| Synced documents | 6 | 25.74 | 25.83 | +0.3% |
| Other writes | 72 | 34.48 | 34.29 | −0.5% |

Five cases ran slower in each of the first four pairs. Four were
outside the document queries. In the repeat, all five changed
direction at least once. In particular, the optimistic author update
with 1,000 rows and manual indexes was faster in all four repeat
pairs. The optimistic issue delete with 100 rows and manual indexes
was still 2.8% slower overall. Two of its repeat pairs were faster.
No case ran slower in all eight pairs. These measurements cannot
exclude a small slowdown.

## Review of 29f6fd2f0

### Law, boundaries and original failures

The Update contract protects stored members and detaches the result of
a synchronous callback. Native Set membership and property definition
supply the rules for lookups and descriptors. A field revert restores
the original value. It does not rewrite another container's membership.
The cyclic snapshot and shared buffer laws require the published row to
preserve links through every affected field. The work bound in #2491
covers reads of discarded blocks, including their descriptors.

With the full command above plus `--sample 1`, report `375cd810a17e`
failed 31 checks on the parent. Each of these cases failed in both
campaigns. The four other proxy files and the flat file passed.

- A Set containing itself treated a search for `undefined` as a
  search for itself. Both the absent and present cases failed. The
  checks compare lookup, deletion, size and the detached self link.
  Restoring a field also broke deletion by the original member. Using
  the handle worked. The checks read the restored value and edited
  member separately and compare the patch and input.
- Replacing a getter on either the draft or the caller's wrapper
  returned a stale result. The check counts invocations and compares
  the first read, next read and detached value. A retained getter is
  a control. A fault in the new getter must also prevent completion.
- A descriptor that specifies only `writable: false` invoked an old
  getter or captured an inherited method. Conversion must leave the
  new field undefined in both cases. An existing data field keeps its
  value. The comparison includes the value, flag and getter count.
- Editing one node in a cycle omitted a second affected field from
  the patch. A write outside a typed view's visible range split two
  views of one backing buffer. The real Collection driver checks
  mutation keys, both paths and reference identity while pending and
  after local sync confirmation. It checks the original row separately.
  Reversing the direction, reading and reverting distinguish those
  failures from an implementation that publishes every field.

Two test gaps needed a separate control. A scratch proxy read each
discarded index by descriptor and reported an undefined self link
after restoring it. The old suite passed both faults in `b740d61c2501`.
The new observers rejected them in `7e8330f75b5a` at the detached
work count and root report. They still permit reading the length and
omitting a reverted link. The first repair passed both directions of
the plain cycle but missed a symbol edge. The three symbol histories
failed in `fa9d612368ba`.

### Repair

A replacement graph registers each handle before visiting its children.
This removes the need for a placeholder that can also be a Set member.
A field restore has its own copy, so lookup by the original still finds
the Set member. A getter's function identifies its snapshot on the
wrapper. An omitted descriptor value uses the previous own descriptor.

The comparison first checks the local values with child pairs assumed
equal. A changed node marks its parents changed. This continues until
every affected parent is marked, even in cycles. Each typed view depends
on its full buffer. A direct root edit still need not report a self link.

The tests exercise the same core paths and use the ORC-001 through
ORC-016 controls recorded above. An edit through a second path
distinguishes shared and equal-but-separate values. A late getter
failure shares the existing retry and completion checks. The native
controls supply independent expected values. No provider premise or
external host behavior enters this comparison.

### Shared replacement data

The first repair registered a handle when it entered an object. It
discarded the entry if it found no stored member. A new binary graph
with the same child on both sides then visited its leaf once per path.
At depths 4, 8, 12 and 16, a key counter recorded 16, 256, 4,096 and
65,536 visits. The earlier getter test exercised a stored graph. A
getter in the new graph would also force a snapshot and mask the cost.

Run `19793252205b` on proxy blob `2ebf0190a` failed three checks
on ordinary data. At depths 5 to 10 the new history allows as many
leaf scans on first access as there are nodes. This local regression
check distinguishes linear work from a scan per path. It does not set
a general time budget. After the read the caller edits the leaf. The
detached patch must show the edit and keep both links at each level.
Remembering the object itself when no translation is needed reduced
the direct count to one at each depth. Run `87918d5dd335` passed
the same comparison in a scratch copy.

### Native assignment errors

Two checks in `proxy.test.ts` failed on blob `be3e8b002`. Strict
assignment of a new field to a sealed or non-extensible draft gave
a generic proxy failure. The scalar history checked deletion and
successful writes. It now compares the failed extension with the
native TypeError message on this host and still requires the patch
to include only the existing field. Report `8c0d30a76551` failed
nine checks. Restoring direct assignment preserved the native
diagnostic. All 277 tests in nine ordinary files then passed.

### Reach and cost

The final proxy blob is `903b08881b755d2f75bca6d1827986317e297235`.
Each campaign reached all 275 constructions five times. First access
grew from 79 to 100 constructions. Scalar edits after a read grew
from two to three. The other counts stayed at 112 for reused members,
16 for root edits, 14 for native membership, 20 across the four
replacement properties, five for typed roots, three for reused blocks
and one each for replacement work and native revert histories.

The first repair added 136 minified bytes. Sharing native lookups
and removing redundant branches kept the earlier getter-only write
rule and brought the final proxy 64 minified bytes below the base.
The production diff removes 136 lines. Tests and configuration add
2,805 lines. With `pnpm size:compare --packages db --files` the DB
package adds 330 gzip bytes and 186 Brotli bytes. The typical app
loses 17 raw bytes and adds 321 gzip bytes and 388 Brotli bytes
across eager and lazy chunks.

### Verification

The full command above passed all 1,865 checks in six files. Report
`75a02741bdc0` killed 585 of 600 mutants, including all 398 in
changed functions. All matching kills remained kills, including 175
from `f92b7828d`, 432 from `29f6fd2f0` and 583 from the intermediate
report `66690e27a161`. Removing the entry for an unchanged member,
the call to the getter or the link from child to parent each failed.
The 15 gaps in unchanged code comprise 11 survivors, three unreached
mutants and one crash. Test type checking, ESLint, formatting on the
changed TypeScript files and `pnpm lint:changed` passed.

In a separate copy I made each builder miss a required state or removed
the observation on the single-path work check. Run `d72a7077cce1`
rejected 275 constructions in each campaign and 16 dependent
calibrations. This control supplies no mutation score. The limits
above still apply.

### Timings on the repaired proxy

The production benchmark used the same Node build and options as
above. The order was AB, BA, BA, AB twice. Each pair covered 84 cases
with 20 warmups, 100 timed writes and three repetitions.

| Median write times, geometric mean | Cases | Base (µs) | PR (µs) | Change |
| --- | ---: | ---: | ---: | ---: |
| Optimistic documents | 6 | 110.23 | 74.11 | −32.8% |
| Synced documents | 6 | 26.31 | 27.03 | +2.7% |
| Other writes | 72 | 35.33 | 37.07 | +4.9% |

All 48 optimistic document comparisons improved. The decrease by
pair ranged from 30.5% to 35.5%. All eight regression checks passed.
Their thresholds are too high to exclude smaller costs. For the other
72 cases, the first four pairs averaged 6.7% slower and the repeat
averaged 3.2% slower. Fifteen cases were slower in every pair.
The effect included deletes and synced writes. Neither uses the
changed draft path.

For a control, I used two copies of the base production build with
only the second copy's ESM `proxy.js` replaced by the PR build.
I reversed the order to BA, AB, AB, BA. Across 42 synced cases alone
(`--mutationModes=synced`), the difference was +0.8%, with individual
pairs ranging from −3.4% to +5.7%. With both write modes,
optimistic documents took 34.4% less time. Synced documents took
0.6% longer. The other writes took 0.9% longer, ranging from −3.2%
to +4.9% by pair. Each of the 15 cases changed direction at least
once. The benefit on optimistic documents repeated. These controls
do not establish the cause of the other slowdowns or rule out a
smaller regression.

## 2026-12-13 — Comparing only visited branches

Production commit `4b4e6907ef9fd1e7a44c83239e6c30d2072bddbb` uses a
shallow root copy and compares visited branches of a tree. Each path to
an edited leaf must pass through a draft handle. Repeated references,
native values, object assignments and descriptors can break that premise.
They retain the full graph comparison. An experiment that skipped it
unconditionally failed 73 checks, including cycles and shared buffers.

### Coverage of assignments, buffers and flat rows

The [update contract](../../guides/mutations.md#update) and the existing
detachment laws require input isolation and consistent edits through
aliases. The first run on this code missed several distinctions. The new
histories use the existing model and the synchronous production driver
in `proxy-detachment-contract-oracle.test.ts`.

- `proxy.reused-block` now constructs `sibling`. The initial lists are
  distinct. Assigning a new list with a block from the second list makes
  both fields reach that block. An edit through the first list must reach
  the second field in the patch before a draft read of the second list.
  The original block keeps its value. Undoing both changes clears the patch.
  Reusing only a block from the replaced list cannot expose a missing
  parent. The histories vary the integer payload and retain the plain,
  hidden-symbol and array roots.
- `proxy.clone-value-boundaries` now constructs `sharedBufferTag`. A
  one-byte shared buffer and a class instance advertise the same tag.
  Detachment must retain the class instance and snapshot the byte. The
  caller changes the signed byte after the callback. The saved byte must
  still equal the input in the range −8 through 8. A plain record alone
  skips native classification. A real buffer alone cannot expose a false
  match. This history does not model concurrent writes.

The existing `classDetach` history also checks that the flat tracker
declines a class row before calling the updater. In `protoPolluted`, a
throw during a flat edit now reaches the report comparison as an error.
The original driver let that error escape without a verdict.

The fixed and random campaigns reached each of these four states on five constructed
inputs apiece. The seed was 2491 for the fixed campaign. Run `610e3f956dbf`
rechecked four survivors with the expanded histories on the same production
code. The report comparison rejected both missing assignment guards
(`M373`, `M374`) and both incorrect buffer checks (`M75`, `M80`). All
1,928 unmutated oracle checks passed. These checks cover synchronous
draft operations. They make no claim about an adapter or provider.

The full six-file run `41a0d22f4c3e` used seed 2491 and six contexts.
It killed 613 of 624 mutants before the test extensions. The focused
rerun `7e1f2ccbdd5e` used the same production blob and seed, four contexts
and the detachment oracle blob `81ea762ba47fc39af9bfd582ee07b8e45dda0479`.
It selected all nine gaps in changed functions by ID. The comparisons
rejected the four faults above and three more in flat-row selection
(`M572`, `M576` and `M578`). The two other gaps in the original report
fall in unchanged array helpers. Removing the array reporter crashed
the run for `M556`. The array detachment fault `M570` survived.

Maintainer decision on 2026-12-13 for #2574 permits only `src/proxy.ts#isFlatPlainObject:return-undefined:return false` (M575, non-plain prototype) and `src/proxy.ts#isFlatPlainObject:return-undefined:return false~2` (M586, getter or object field). The sole caller, `targets.every(isFlatPlainObject)`, rejects both `false` and `undefined`. Recheck this allowance if the caller observes the return value directly.

### Timing and size

Eight alternating runs compared minified builds against `f92b7828d` on
Node 26.12.1. The fixture had 20 blocks with text, marks and attributes.
The timer included transaction creation and the optimistic update.
It excluded rollback and settlement. Each entry is the geometric mean
of eight medians after warmup, in microseconds.

| Operation | Main | This change |
| --- | ---: | ---: |
| Replace the blocks | 89.4 | 29.5 |
| Edit the first block | 128.7 | 81.3 |
| Edit the last block | 169.5 | 118.8 |
| Change a scalar on the document | 44.4 | 5.6 |
| Change two fields on a flat row | 4.88 | 4.95 |

The flat row went in both directions. The four document operations
improved in all eight runs. These timings do not measure synced writes.
The earlier 84-case comparison above used the previous implementation.

The proxy lost 145 source lines. With `pnpm size:compare --packages db`,
the typical app gained 372 gzip bytes and 320 Brotli bytes across both
chunks. The full DB package gained 398 gzip bytes and 296 Brotli bytes.

## 2026-12-13 — Smaller draft and transaction code

**Law.** The update contract and the flat tracking model require a
detached patch that preserves a stored draft's self link. The public
`PendingMutation` fields and the mutation guide distinguish the validated
row from the fields the caller supplied. A duplicate visible before sync
starts must fail before startup. A duplicate that startup reveals must
fail before admission. The startup tests state both rules.

**Reach.** In `flat-change-tracking.stored-cycle`, the fixed and random
campaigns defined the getter before storing the draft 98 and 101 times.
They defined it afterwards 102 and 99 times. Each campaign also ran five
constructed histories per order. Both trackers now face a caller edit
after patch return. In `collection-state.admission`, both campaigns ran
five constructed histories in each of 14 states. The 60 generated
histories per campaign reached every state, including two nested updates,
three flat updates and six duplicates across both startup paths.

**RED.** Report `0b39f602845d` on `31e14063e` failed the proxy comparison
in both campaigns. Resolving the raw copy of the first draft as a new
container added an extra node to a self link in the second patch.

**GREEN.** These commands replay the checks from the repository root.
The original runs selected the six draft files and the three transaction
files separately. The slice config now includes both groups.

```sh
pnpm gap-report --package packages/db --source src/proxy.ts --contexts 4 --seed 2491 --config vitest.proxy-slice.config.ts --only proxy.ts:M1
pnpm gap-report --package packages/db --source src/proxy.ts --contexts 4 --seed 2491 --config vitest.proxy-slice.config.ts --diff-base 7cb657a0d
pnpm gap-report --package packages/db --source src/collection/mutations.ts --contexts 2 --seed 2491 --config vitest.proxy-slice.config.ts --diff-base 7cb657a0d
```

**Mutants.** The first size run (`c98833f3d167`) passed 1,941 draft
checks and killed 183 of 183 mutations on changed lines. A separate run with `--only`
for M471 through M487 killed all 17 (`148fb8f14041`). It caught the
earlier array gaps at their new IDs, M475 (missing change reporter)
and M485 (lost detachment on return). Report `1381258bafa1` passed 384
checks and killed all 91 mutations on changed transaction lines.
These include skipped duplicate checks, missing transaction metadata
and switching the flat and nested update paths.

**Limits.** These are partial mutation runs. The earlier allowances
apply only to the two anchored false returns in `isFlatPlainObject`.
The transaction histories use positive numeric keys and one synchronous
schema. They check admission and leave provider timing and settlement to
the existing owners.

### Cost against `f92b7828d`

The proxy and mutation manager lost 293 lines of production code.
The trackers share field comparison. The full comparison reuses results
for children instead of building a map of parents. Inserts, updates and
deletes share transaction construction. Schema validation now has one
error path.

`pnpm size:compare --packages db --rebuild` measured both app chunks
together. Every scenario shrank under gzip. With Brotli, seven
scenarios shrank and the group-by build kept the same size.

| Build | Raw bytes | Gzip bytes | Brotli bytes |
| --- | ---: | ---: | ---: |
| Typical app | −1,806 | −53 | −71 |
| Full DB package | — | −5 | −6 |

The same 20-block fixture ran eight times per build on Node 26.12.1.
Each round ran main, the previous head and this build, then the reverse
order. The entries are geometric means of median times in microseconds.
Each sample includes transaction creation and the optimistic update.
It excludes rollback, settlement and synced writes.

| Operation | Main | `31e14063e` | This build |
| --- | ---: | ---: | ---: |
| Replace the blocks | 96.04 | 33.19 | 33.59 |
| Edit the first block | 135.55 | 89.06 | 89.02 |
| Edit the last block | 183.49 | 126.57 | 124.11 |
| Change a scalar on the document | 48.01 | 6.74 | 6.84 |
| Change two fields on a flat row | 6.57 | 5.95 | 6.05 |

All five operations beat main eight times. Flat row timings have varied
between sessions. All five results were within 2% of the previous head.
The first size experiment allocated a second array for each object's
keys. In that session it took 19% longer to replace the blocks and 24%
longer to edit the first block than the previous head. The final version
appends symbol keys to the existing key array.

### Final proxy check

After restoring the key array, report `30f67f323eb8` passed all 2,325
checks and killed 181 of 182 mutations against `7cb657a0d`. M543 let
the flat tracker turn an assigned class instance into a plain object.
The class identity rule applies to both trackers. The existing
`classDetach` history now checks the returned flat patch too. Both
campaigns reached it nine times plus five constructed histories each.
The same proxy command with `--only proxy.ts:M543` in place of
`--diff-base 7cb657a0d` killed that mutation (report `c8d15ec92c02`).
