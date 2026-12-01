# Queued-answer integration with current main

This record separates the repair tree at `85429c125` from its normal merge with
`bc9de77d6` on main. The earlier repair and review history remains in the
[queued-answer review](2026-11-24-queued-answer-progress.md) and its
[forty-item ledger](2026-11-30-queued-answer-review-evaluation.json).
Published history is preserved. Results from the earlier tree are not evidence
that the combined tree passes.

## Preserved contracts and merge choices

The merge keeps coherent publication, applied settlement, authoritative keyed
membership, filtered subscriber convergence, and cleanup authority. It also
keeps main's accepted cold unindexed on-demand loading exception and synchronous
warm/indexed cuts. No new absent-update admission policy or AggregateError array
order is introduced.

- Collection index registration retains main's runtime/metadata extraction and
  cache, with preparation capability checks before build and registration. The
  branch's published-row and queued-before-image build views remain in place.
- BaseIndex retains runtime capabilities, the borrowed exact-bucket surface,
  private preparation, and old-membership diagnostics. BTree's borrowed-bucket
  path uses the draft-aware group reader, so private and retained handles keep
  their distinct storage. The bucket type requires synchronous `has()` and
  `keys()` operations, without an unrelated iterator-disposal obligation. A
  local constructor-identity value preserves the native fast-path guard while
  avoiding incorrect generic-class narrowing to `never`.
- Compact change filtering uses known subscription membership for only the first
  change of a key in a causal batch. Later changes retain their authored
  predecessors. Matching updates keep their raw previousValue; departures use
  the subscription's known row.
- Collection subscriber startup keeps lazy runtime loading, plan-provided demand
  construction, literal-true readiness, and the branch's cleanup/reload authority.
- Query DB settlement retains main's cold-refetch and startup-refusal owners and
  the branch's applied-settlement histories and calibrations.
- Both coverage-map appendices are preserved in full. The error catalog and
  private-name cache preserve both sets of live definitions.

Three independently allocated diagnostic codes collided. Incoming codes
263–265 remain unchanged. The branch's preparation-required diagnostic moves to
266, root-crash diagnostic to 267, and old-membership diagnostic to 268. Source,
reference observations, fixture entries and generated documentation use that
mapping. Code 147 remains retired after a global source scan found no live use.
The catalog contains 164 site entries and no class-code overlap.

The supported noncompact mangler retains 645 of main's 653 assignments without
reassigning any. It adds 107 live names and removes eight entries under its
normal safety analysis, for 752 unique mappings. Generator, cache, helper tests
and exact catalog-union checks pass. Dependency manifests and lockfile changes
in this merge come from main. No installation override is included.

## Evidence before this merge

The frozen repair tree passed 61,731 DB, 1,300 DB IVM, and 7,306 Query DB tests:
70,337 passes across 513 files, with two separately declared expected failures.
Its receiving checks passed 1,759 Chromium cases, 1,557 local-storage cases and
four guarded new-property replays. All three package type programs passed. All
80 mutation-owner file baselines passed. These facts concern the repair tree,
not the merged source.

The old gap controller did not produce mutant verdicts before its planner
performance problem was diagnosed. The executed private capture repair keeps
the assertion matcher active outside capture windows: deliberately failing
afterAll assertions still fail. The executed planner change indexes ordered
rows once per file. A further reached-key append optimization is prepared for
the combined run. Generated equivalence controls pass for both planner changes;
the indexed planner also passes the ordered real-row partition audit. These
changes preserve selection order, duplicates, owners, mutant keys, budgets and
verdict rules. Tool setup failures, timeouts and partial reports receive no
comparison-kill credit.

## Combined-tree verification

- Index update, short-circuit compatibility, cursor and WHERE publication owners:
  3,152 Node passes. Shared queued-index and index-domain receivers: 715 Chromium
  passes. Existing compatibility expectations remain unchanged.
- Callback, causal, observer and lifecycle selection: 4,065 Node passes in 18
  files. This includes 48 ordered-runtime startup/initial-cut checks and 615
  cold public-IR receivers. Shared Chromium receivers: 488 passes.
- Error documentation generation, private-name cache checks, both mangler helper
  tests, source syntax checks, and conflict-marker/whitespace checks pass.
- The proper DB test type program passes. Its recorded RED had five real merge
  errors: two iterator-shape errors and three constructor-guard narrowing
  errors. Both type corrections preserve the executed runtime behavior.

Broader package checks, the combined production build and size comparison, CI,
and fresh gap evaluation remain separate gates.
The earlier gap inventories and their exact framework cases remain open until
matched by stable key to current evidence or an explicit maintainer allowance.

## Review accounting

All four prior CodeRabbit reviews match their previously evaluated raw bodies,
as do all 26 inline bodies and 14 overflow items. Their 68 items reconcile to
65 fixes, one already-fixed item, one accepted design, and one refuted claim.
The mutable summary is paused and still covers `54356b53`; updating its latest
unreviewed SHA does not supply a review of `85429c125` or this merge. Existing
receipts remain historical where the implementation changed.
