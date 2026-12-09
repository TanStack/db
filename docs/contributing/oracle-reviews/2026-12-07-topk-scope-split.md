# TopK scope split, 2026-12-07

This records the authorized separation of independent work from PR #2501.
The starting published head is `db55f58e73ac473b2f5da54da332b4f4dcbd7733`;
the merge-base is `eac952d18b4f6954c272a0544d9cc3c845ffdaa7`.

## Preservation

Local branch `codex/2491-preserved-correctness` retains the complete working
state at `/Users/kyle.mathews/.codex/worktrees/2491-independent-fixes/codex-2491-topk-pr-96be7dd836a4f58d`.
It includes TopK and independent work: it is a preservation copy, not a reviewed
standalone correctness change. It is uncommitted and unpublished.

A second copy, with patches, published contents, untracked files and index
metadata, is `/Users/kyle.mathews/.codex/backups/tanstack-db-2491-scope-20261207T145127Z`.
All 127 saved file bodies match the preservation worktree. The deleted validator
is represented by deletion metadata. The original index remains unchanged:
semantic SHA-256 `e7ddb119c97a8b253871856b7d9cf8180ee7504100221fffce5b78ab0391148e`.

The transfer plan, candidate contents, source hashes, commands and logs are in
`/tmp/2501-narrowed-scope-composition-1207`. The DB production hunk inventory is
`/tmp/2501-db-scope-partition-audit-1207/PARTITION-MANIFEST.json`.

## Retained contracts and receiving evidence

The retained IVM implementation contains shared TopK state, bulk admission,
occupied merge, cached extracted values, fractional indexing, ordered wrappers
and PostgreSQL count normalization. Public callback, raw-hook, grouped,
native-return, comparator-window-move, recursive-row-write refusal, result
reentry and counts-prefix guarantees remain unchanged.

DB retains builder and authored-IR count normalization, authored cache lineage,
canonical public windows, null and omission handling, deferred requested-window
inheritance and failure reset, derived-prefix overflow handling, and unlimited
controller restoration. The controller otherwise uses its published
representation. Private identity and failure-flag refactors transfer separately.

All 23 TopK-named source and receiving files match the preserved working state
byte for byte. The limit-admission owner, numeric model/driver, deferred-window
restart driver, ordered lifecycle owner/model and ordered-work owner are also
byte-identical. The shared pagination file transfers only the independent
controller-lifecycle registration and binds numeric ownership to the retained
coordinator methods. Numeric and provider-reentry histories, checks, seeds,
constructions and budgets remain unchanged.

The incrementalization owner keeps every merge-base campaign, including
ordinary/grouped ordering. Its shared completed-graph recorder and deterministic
source-work bound remain. Independent added anti-join, reducer, filter and
returned-MultiSet-method histories transfer with the work they judge. The common
`ivm.incrementalization-law` replay ID remains active.

## Transferred work

The preservation branch retains complete source, stronger tests, replay routes,
constructions, calibrations, budgets and evidence for:

- Index representation and retained-prefix invariant admission;
- join outer-emission and binary/default-writer factory refactors;
- reducer, MultiSet, structural hashing and key-comparison refactors;
- optimistic-state representation and public-read/collector coverage;
- reference-proxy, query identity, projection and optimizer fixes;
- controller lifecycle, baseline, preload and reset fixes;
- Supabase coercion and SQL-width parity investigation;
- independent structural-model, capture and failure-recording improvements.

No law is retired, defect waived or mutant gap closed by this transfer.
Supabase width failures, the approved indexed-property-path repair and the
cleanup-abandoned receipt issue remain independent work. Published test-only
ordered-loader and Supabase cursor-recording receiving improvements stay with
the ordered-query integration.

## Evidence limits

The split changes composition, not accepted TopK or count laws. Historical RED,
mutant, runtime and compressed-size evidence stays attached to its original
source composition; it does not establish the narrowed tree's results.

IVM source/test types pass with repository root `--rootDir ../..`; its default
rootDir rejects existing cross-package test imports. DB's test-inclusive
`tsconfig.test.json` passes. Early test attempts hit stale CLI module resolution,
wrong discovery directories and external setup-module resolution. All are
preserved as setup failures, with no oracle credit. The corrected direct-Node
runner disables Vitest's filesystem module cache, runs from each package,
resolves source dependencies explicitly and puts its temporary setup module
inside that package. Its initial fractional TopK owner passes 104 checks.
Full composed runs, mutation closure, runtime and size remain separate gates.

### Composed validation

The complete IVM suite passes 6,261 checks. Comparing registration identities
with the pre-split 6,446-check result retains all 4,879 TopK and orderBy checks.
The transfer preserves 186 added independent checks elsewhere; restoring the
merge-base grammar tests also restores one original check. These account for
the net reduction of 185, without reducing retained TopK coverage.

All 2,735 checks in seven DB files pass: pagination (1,094), ordered work (998),
ordered lifecycle (298), ordinary live-query Collection tests (121), startup
(48), numeric failure-fidelity controls (51), and replay routing (125).
Both package typechecks and `pnpm lint:changed` pass. Native fixed/random reach
output is retained in `CAMPAIGN-UNIT-REACH.json`; these executions supply no new
canonical mutation-closure claim. The 187 production dependency files remain
identical to the source seal taken before the runs.

`pnpm size:compare --packages db-ivm,db --files` rebuilds both changed packages
against merge-base `eac952d18`. The app eager bundle is 83,927 gzip bytes
against 83,175 (**+752**), and 74,477 Brotli bytes against 73,731 (**+746**).
Its separate lazy chunk grows 20 gzip and 10 Brotli bytes. Package bundles grow
480/428 gzip/Brotli bytes for IVM and 231/149 for DB. The command completes
successfully, but the required negative-byte gate fails. No new runtime
measurement or implementation selection follows from this size result.
