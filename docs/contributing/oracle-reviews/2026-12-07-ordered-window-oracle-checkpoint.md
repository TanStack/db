# Ordered-window oracle checkpoint, 2026-12-07

This checkpoint publishes the strengthened ordered-window oracles together with
the correctness changes they require. Its parent is
`db55f58e73ac473b2f5da54da332b4f4dcbd7733`. It is an intermediate checkpoint;
compressed size, final-source runtime and canonical mutation closure remain open.

The accepted laws and RED/GREEN evidence live in the PostgreSQL count,
comparator admission, native-hook results and main-integration records beside
this file. The scope-split record identifies independent work preserved on
`codex/2491-preserved-correctness` and its durable backup. That transfer removes
independent optimization machinery from this PR without retiring its contracts.
The observation-freedom record documents the three explicitly approved oracle
relaxations; these permit implementation alternatives without loosening selected
rows, signed multiplicity, order, retained indices or window results.

The checkpoint includes the shared count normalizer, its query/builder/compiler
and window receiving paths, and TopK support/reentry fixes. Publishing only the
tests would leave direct imports unresolved and tested laws violated on the
published parent. Tests and fixes are therefore published together.

Validation on this exact retained source composition:

- Complete IVM suite: 6,263 checks pass, no failures or skipped checks. All
  preceding 6,261 identities remain, with two added ordinary checker controls.
- Retained DB window/lifecycle/work/startup/failure-fidelity/replay selection:
  2,735 checks pass. Its source and receiving files are unchanged since that run.
- IVM source/test types, DB test-inclusive types, changed-oracle lint and strict
  lint of the three observation-repair modules pass.
- Permitted getter, comparator-count and balanced-delta implementations pass
  the same registered constructed units that rejected them before the repair.
  A dropped selected row still fails the selected-row judgment. These are
  targeted controls, not a fresh canonical mutation-coverage claim.

Evidence is in `/tmp/2501-narrowed-scope-composition-1207`,
`/tmp/2501-relax-oracle-constraints-1207` and
`/tmp/2501-checkpoint-optimization-1207`. The last official narrowed-source
size comparison reports app eager +752 gzip / +746 Brotli and app lazy chunk
+20 / +10 against the merge-base. This checkpoint does not meet the negative
byte gate and is not merge-ready. Continue production simplification, then run
the required mutation, runtime, size, review and CI gates on the final source.
