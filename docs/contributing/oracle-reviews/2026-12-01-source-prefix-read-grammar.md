# Source-prefix retrieval grammar before paging

The accepted Boolean law is unchanged: a proof must identify the applied callback
and source-deletion authority for every requested missing key in that certified
prefix, at one durable read boundary. Authority is
`SyncPersistenceCapabilityV1.resumeSnapshot.hasAppliedSourcePrefix`, the glossary's
source-progress token, and the November 25 source-publication decision. No public
numeric read or latency bound is introduced.

The existing `sqlite-resume.source-prefix-authority` retains its original three
loss states/constructions, seed 50076, 16 generated runs, random campaign, and
calibrations. Its independent model still judges source membership and physical
integrity. The additional missing-key case directly applies the existing
universal rule: a never-deleted key cannot borrow another key's deletion witness.
The optional new history fields preserve reconstruction of old four-field input.

Four randomized constructions put tracked-deletion witnesses on opposite sides
of a long sequence of empty source advances. Two prove both requested deletions;
two refuse a proof when one requested key has no deletion witness. Actual required
journal distances range from 62–66 and 126–130, accounting for the fixed source
edges as well as the random gap. An actual journal count checks the distance;
these constants select neighboring inputs and are not production work limits.
Irrelevant entries before `from` remain a separate `olderEdges` dimension.

## Unchanged-production results

The complete normal Node property executes all 36 units. The final boundary-aware
snapshot uses fresh campaign seed -488548695 and reports 31 passes and five failures:

| Result | Count | Meaning |
| --- | --- | --- |
| Semantic raw-loss RED | 4 | Both constructed raw-loss units and both generated campaigns reject the existing I06 false proof. |
| Blocked calibration | 1 | The raw-loss reach calibration's selected clean baseline already fails. No kill credit. |
| Passing normal units | 12 | Original tracked/present controls and all four deep constructions under fixed and fresh seeds. |
| Passing calibrations | 9 | Preserved usable controls plus new deep valid/refusal corruptions. |
| Passing determinism | 10 | All seven constructed and three generated observations reproduce. |

Every deep construction reports five histories in each campaign: eight completed
deep units and 40 measured deep-history bases. Both the valid proof and the
missing-key refusal pass near each selected boundary. The original raw-loss RED
remains `source-prefix proof return`, law `source-prefix omission authority`.
Its minimized history retains the old four-field shape. A failed generated
campaign does not establish completion of its entire configured sampling budget.

The separate ordinary recorder calibration passes, and the complete core package
TypeScript check passes. `pnpm lint:changed` passes after restoring the isolated
checkout's missing `origin/main` reference from the already available local
bundle. The initial typecheck setup had also resurrected a test file already
listed in the task's deletion manifest; applying that existing manifest repaired
the setup. Neither correction changed production, the model, or its policy.

All 338 production-file hashes and all four instrument hashes matched before
and after the final normal campaigns. The base commit was
`d3aec600e2ab62cc622a9dbeb0c4b3251e3a2a7f` plus the oracle-only changes. Exact tested
SHA-256 values:

| File under `packages/db-sqlite-persistence-core/tests/` | SHA-256 |
| --- | --- |
| `source-prefix-authority-oracle.ts` | `b666bb9df99bd7fb620a72d963e1bf119b4d4dddc12469b06505b931da6010ab` |
| `source-prefix-read-recorder.ts` | `9445fb966353b4f691a259063819daf42fb1c0be34a308f70522d186bc8aaa74` |
| `source-prefix-read-recorder.test.ts` | `c97a7931a3810aaab99434c1027cbbe6220d952b3dfeb6e91a956acfc394bf4e` |
| `sqlite-resume-snapshot-oracle.test.ts` | `cfa1e1c3cda360d071be0934cc2f5503cc5a563d73b876b665c546a9abad9a06` |

Reproduce the complete property with all four replay variables unset:

```sh
pnpm --config.verifyDepsBeforeRun=false --dir packages/db-sqlite-persistence-core exec vitest run --config vite.config.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/sqlite-resume-snapshot-oracle.test.ts -t '^sqlite-resume\.source-prefix-authority(?: | > )'
```

The retained evidence separately preserves all five failures, their raw reports
and supplied replay coordinates, and every deep-state reach count. No paging
implementation, paging performance result, production GREEN, or I06 closure is
claimed by these tests. Existing real OPFS/SDK receivers retain their original
scope; these new deep-history executions are Node evidence.

## Exact measurement scope

`source-prefix-read-recorder.ts` observes returned journal payloads only while the
named omission-proof call runs. It recognizes `replay_json` independently of
projection order and an explicit `AS` alias, and preserves transaction-scoped
observation. It records:

- returned payload-row count, including a row whose payload is null;
- UTF-8 bytes of non-null returned replay strings;
- each matching query's returned rows and bytes, including empty batches.

Setup, writes, later evidence queries, and the separate exact-token identity
control are outside that counter's cut. It does not measure SQLite rows scanned
or sorted, decoded edges, allocation totals, worker IPC overhead, or transaction
wall time. Numeric assertions in its ordinary unit test calibrate this recorder
against known inputs; they impose no numerical product law. No maximum fetched
row, byte, or batch count is asserted by the contract oracle.

## Remaining paging gates

A future finite performance experiment should compare the same correct proof
requests over different irrelevant-prefix sizes and payload sizes, while retaining
long valid proofs and refusals. Returning false after a new arbitrary work cap
would narrow semantics and is not an authorized performance repair. Every page
must remain in the existing single read transaction. No claim of bounded SQLite
scanning follows from smaller returned batches: the current schema has no
journal `(collection_id,row_version)` index.

Before using only `row_version < last` as a keyset cursor, establish uniqueness
for every supported retained-journal history. Current writes compute
`max(current + 1, incoming)` under the writer transaction, and schema reset deletes
the journal before resetting the version; these are evidence for ordinary finite
writes, not complete authority about legacy/imported history or numeric limits.
The schema uniquely keys Collection/term/sequence, not row version. Preserve the
existing primary row-version order and every supported tie; a stable secondary
cursor requires its own justification and a page boundary inside a tie group.
These tests adopt no new uniqueness law and do not classify all ties as malformed.
