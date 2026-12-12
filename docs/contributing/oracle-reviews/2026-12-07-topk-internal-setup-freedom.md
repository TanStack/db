# TopK internal setup freedom, 2026-12-07

This is an enforcement repair under the existing four-argument native-return
law, not a new product-law decision. The reviewed parent is
`17c7e88b654c2c5a0f4d3f4e5ad546d2d238ea39`. The source/history authority audit and
repair ledger are in `/tmp/2501-internal-setup-freedom-1207`.

## Authority and defect

The merge-base exposes four `processElement` arguments. This branch added an
optional fifth touched-state argument marked `@internal`. The main-integration
record's small-flush adoption, the coverage map and the owner expressly say
that fifth-argument calls supply setup only. Immediate setup without exposed
handles is permitted; no fifth-return, private Map or handle promise exists.

Three fixtures nevertheless inferred `Parameters<Native>[4]`. One also built a
`Parameters<Native>` argument tuple and pushed a touched Set into it. A valid
four-argument implementation therefore failed typechecking before its public
behavior could be compared. A standalone typed-fifth script did the same, but
had no registered caller or assertion. Its diagnostic snapshots were not laws.

The fixtures now use a small driver-only adapter. Its default calls the public
method with four arguments. The peer-flush stress fixture can explicitly select
a legacy handle adapter; absent exposure remains allowed. Local adapter types
no longer infer a fifth public parameter. The unused standalone diagnostic was
removed; its original source remains in the parent commit and repair archive.
The optional facade injection affects only the production driver. Models,
histories, legal domains, comparisons, checkpoints, IDs, budgets, fixed seeds,
required states and wrong-result calibrations are unchanged.

## Evidence

A TypeScript compiler-host control overlays a four-argument implementation
without editing production. Before the repair, all three old fixture locations
report TS2493 (tuple has no fifth element), with dependent type errors. After
the repair, the same implementation has zero type errors. The complete
`TYPE-SEAM-CONTROL.json` retains both sets of diagnostics.

Eight ordinary accepted-alternative controls run raw/grouped singleton and
fifteen-row setups, with and without a nested bulk graph, through the same
production driver, independent `runResultModel` and `checkRunResult`. Their
facade accepts only four arguments. All pass; removing returned native changes
from the trace fails the same comparison. The controls add no product oracle.

The complete IVM suite passes **6,271 checks**, exit zero. Every preceding
6,263 test identity remains; eight controls were added. Property IDs, run
budgets and fixed-seed declarations are unchanged. Source/test types,
changed-oracle lint and strict ESLint of all changed driver/control modules
pass. An earlier JSON-only attempt exited one despite reporting 6,270 passing
checks and omitted the unchanged hash-retry harness file. That file passes in
isolation; the clean full rerun includes it and all 6,271 checks. The earlier
attempt receives no full-suite GREEN credit.

The in-progress mutation run using the old drivers was stopped with SIGINT,
exit 130, before any mutant was selected. Its partial baseline is retained in
`/tmp/2501-checkpoint-optimization-1207/direct-jump-gaps`; it supplies no mutation
closure. Run the final source composition through the canonical check again.

This repair was validated against the three local option/window implementation
reductions, whose public results already pass the prior owner. The subsequent
private admission redesign is a separate production change and needs its own
unchanged-oracle, mutation, runtime and official-size evidence.

## Separate authority question left unchanged

The internal fractional-index owner states exact former-library key equality.
No public fresh-key-layout promise was found, but changing that stated private
compatibility law is a separate review delta. This repair leaves its model,
169 histories, calibrations and production allocator unchanged. Strict bounds,
contradictory-bound refusal, retained indices and public ordering remain owed.


## CI follow-up

Renaming the local history field `detach` to `resultDetachment` resolves its
collision with a production name in the existing minifier cache. Its values,
history stream, state names, observation cuts and comparisons stay the same.
No production minifier policy changed. `pnpm check:mangle`, all ten ordinary
checker controls and IVM source/test types pass after the rename.

The separate flat-group production candidate passes all 6,271 IVM checks and
2,735 checks in the seven retained DB receiving files before this field rename.
Its official typical-app delta remains positive: 597 gzip and 593 Brotli bytes
against `eac952d18`. Those uncommitted source changes have no runtime or mutation
acceptance. Their seals and receipts are under `/tmp/2501-flat-validation-1207`.

For this driver repair, ORC-001/002 retain the adopted law and independent
signed-command model; ORC-003 retains the public setup explanation.
ORC-004/007/013/015 retain all history dimensions, constructions, seeds and
budgets. ORC-005/006 have public-only facade and wrong-result controls.
ORC-008/009 add no model state or vocabulary. ORC-010/011 retain existing cleanup
and alternate judgments. ORC-012 is this parent-bound record and archive;
ORC-014 makes no new host/provider claim. ORC-016 keeps accepted-alternative
controls in an ordinary test file. The type-seam control is an old-driver
rejection, not a production mutant kill. Canonical mutation remains pending.
