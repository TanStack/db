# Nullable count CI compatibility, 2026-12-07

Reviewed parent: `17c7e88b654c2c5a0f4d3f4e5ad546d2d238ea39`.
CI run 47869968532 reports TS2322 at two Supabase serializer assignments because
core Limit/Offset now include null. This also blocks collection builds,
previews and SQLite-adapter typechecks.

The existing public queryOnce law compares results with core and checks its
documented server route. The adopted PostgreSQL rule makes null LIMIT
unlimited and null OFFSET zero. The builder already removes null LIMIT and
retains null OFFSET as explicit zero. Zero LIMIT still means no rows. The
route model now recognizes that existing null-LIMIT builder behavior; explicit
offsets and query-shape restrictions keep their existing routing.

The existing shared grammar adds null beside its old numeric counts. Four
constructions cover null LIMIT, legal singleton null OFFSET, both null, and
zero LIMIT with null OFFSET. Each keeps generated rows and neighboring queries
and reaches a nonempty source. A shared check enforces generated construction
reach, calibrated by removing a required reach observation. No new owner,
private layout assertion, budget cut or fixed-seed removal is introduced.

Production changes exactly two guards from `!== undefined` to `!= null`.
This keeps the private representation numeric and preserves zero. Public
aggregate execution constructs a request without these paging fields, so
final-result checks are not claimed to kill the private copy branches.

The original controlled owner passes 150 checks. The strengthened owner
passes 163 checks before production changes and the same 163 afterward. All
150 original identities remain. Each new recipe reaches five histories in
fixed seed 20261022 and fresh campaigns, with the same 40-history budgets.
This is stronger public coverage over correct behavior; no semantic RED is
expected. The package typecheck reproduces exactly the two TS2322 errors before
the repair and passes afterward. Its production build also passes. This is a
type-level RED/GREEN, not a semantic mutant kill. Both early runner setup
failures are preserved and receive no baseline or RED credit.

Source snapshots and complete test/identity reports are in
`/tmp/2501-flat-validation-1207`; command receipts and logs are in
`/tmp/2501-narrowed-scope-composition-1207`. The shared real-stack receiver
remains intact. No new real-provider run or canonical mutation closure is
claimed locally; those remain part of PR readiness.

ORC-001/002 use the existing parity/route law and adopted null rule;
ORC-003 keeps explanations with the shared owner. ORC-004/007/013 widen the
count boundary with unchanged campaign budgets. ORC-005/006 retain public
settlement and wrong-answer/reach calibration. ORC-008/009 add no model state
or subsystem term. ORC-010/011 retain failure capture, cleanup and differential
judgment. ORC-012 is this record and source archive. ORC-014 retains the real
provider receiver and states the unrun local path. ORC-015 adds four declared
states with five constructed bases per campaign. ORC-016 keeps registrations
on oracleProperty. No design-grammar trigger was introduced: this adds no law,
model-state simplification or gap report.

## Update, 2026-12-08

The final gap report on `src/serialize.ts` (seed 409033) found that no oracle kills either mutant on the two serializer guards. They also survive on the `join`, `groupBy`, `having`, `orderBy` and `distinct` assignments in `serializeQueryIR`. No legal history can observe them:
- `experimental_queryOnce` reads only `from`, `select`, `where` and `singleResult` from the serialized IR.
- The server path admits only queries whose raw IR sets no other clause.
- The serialized IR never leaves the package.

`serializeQueryIR` now serializes only those four clauses. The now-unused `serializeJoinClause` and `serializeOrderByClause` are removed. This removes the nullable-count guards with them, and the type compatibility no longer needs a serializer change. The `SerializedQueryIR` type keeps its wider shape for `queryIrToSearch`, which unit tests drive directly. The package suite passes (2,052 tests, no type errors). The controlled and real-provider gap reports are rerun on this source.
