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

Run the six direct owners with the same seed on both revisions. Copy the
selection config to the base when reproducing the original report.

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
Run these commands once per revision, changing the output path for the
candidate. The candidate was uncommitted, so both results name the base
commit. The blob above identifies the candidate source.

```sh
pnpm --filter @tanstack/db-ivm --filter @tanstack/db build
node scripts/bench/production.mjs scripts/bench/incremental-update.ts --iterations=100 --warmup=20 --repetitions=3 --outFile=base.json
pnpm exec tsx scripts/bench/compare-incremental-update.ts --base=base.json --candidate=candidate.json --failOnRegression=true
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
