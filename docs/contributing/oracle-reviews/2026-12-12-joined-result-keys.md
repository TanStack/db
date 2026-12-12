# Joined result keys and projections, December 12, 2026

A joined pair keeps its public key when only its parent context changes.
Raw compiler streams retain the distinctions the old encoder made between
nested non-finite numbers and null. The [sorting law](../../guides/sorting.md)
allows different rows to tie. That freedom never merges their identities.

## Scope and authority

**ORC-001, ORC-009, ORC-012.** The [live-query guide](../../guides/live-queries.md)
defines joins, selection and `getKey`. The [architecture](../../../packages/db/src/query/live/ARCHITECTURE.md)
separates public keys from the routing of weighted contributions and requires
coherent publication. The maintainer chose to preserve prior structured
compiler keys on December 12. This decision concerns `compileQuery` input
streams. Collection keys remain strings or numbers.

The [owner](../../../packages/db/tests/query/join-result-key-oracle.property.test.ts)
uses a pair of source IDs to name one result occurrence. A missing side has
an undefined ID. A cut is the snapshot at preload or after one effective sync
change. A facade is the child Collection in a parent's result. The model
keeps source pairs and parent membership. It has no transport key or D2 index.

Base `f92b7828d2c994bcf8ade79df3feef7862e322a9`, reviewed slice
`63b454c08bcff3aa3d493f9011dec99097e60e16`. The repaired files have these
Git blob IDs, so the evidence can be checked independently of the merge.

| File under `packages/db` | Blob |
| --- | --- |
| `src/query/compiler/joins.ts` | `1436f3458b605ab2d4f635459067033da7aaaf40` |
| `src/query/compiler/includes-compiler.ts` | `d40f438d806dc9d0c30a71eeb46cc7453a98a436` |
| `src/query/compiler/select.ts` | `9a81e55269881b9db48b429da854816191a8f2a3` |
| `tests/query/join-result-key-oracle.property.test.ts` | `5d6eb4a2a1fe9a5d097caf27be93275a65fe152c` |
| `tests/oracle-config.ts` | `07814d5aad5b9f967afa5b374238a20c1c587e14` |

## How the comparison distinguishes failures

**ORC-002, ORC-003, ORC-005, ORC-008.** Nested loops recompute the pairs at
each cut from the initial rows and the effective writes. Source IDs separate
rows in one group. Changing the group changes membership without renaming
either source. The previous set distinguishes a delete from a continuing
pair. A history of opaque keys catches renaming on reentry. A missing side
must still project its selected fields as own properties.

The driver reads `toArray`, entries, size and `$key`. It records each
callback's snapshot and change messages at delivery. The model's set
difference predicts old deletes and new inserts. One nonempty delta must
arrive together. An initial empty snapshot can have an empty callback.
Message order within a batch is free. A custom root `getKey` can collapse
congruent projections. Each surviving entry must use the authored key even
if an incorrect entry key agrees with `$key`.

**ORC-004, ORC-011, ORC-013.** Each row below names a witness and the
distinction lost by removing it. The generated and fixed histories use the
same driver and comparison. Repeated keys within a Collection are illegal.

| History | Distinguishing observation |
| --- | --- |
| Up to five rows per side, three groups, inner, left or full join, zero to three group moves | Delimiters, `1` and `"1"`, both infinities and `NaN` expose lossy encodings. Flat and nested projections test missing sides. A move can leave one pair in place while several others change. |
| Two parents add 0 and 7 to both join operands. Generated shifts range from 0 to 10, IDs from 1 to 20, with optional numeric and string fanout. | Addition cancels for these small integers. The same pair must have the same key in both facades before and after a move. Equal shifts alone masked the leak. |
| Ordered right join in a subquery before correlation, three parents on two anchors | An unmatched right row has no main key. Dropping the source key, anchor or parent context loses contributions before filtering. Membership and multiplicity matter here. The check permits either sibling order. |
| One raw D2 input holds five keys, the other a peer from 1 to 99. Swap sides and wrap the leaves in arrays, records or object and callable `toJSON` results. | At graph completion five independent labels each need weight one and a distinct key. A finite peer and null separate the non-finite cases. The reference never serializes keys. |
| Whole-source selection, including explicit and default keys | The retained 192 forms cross four receivers and six cuts. A wrong prefix on both entry and readable keys defeats an agreement-only check. |

**ORC-010, ORC-014, ORC-016.** The pair driver records preload errors.
The routed driver also records failures during root creation. Cleanup uses
`withOracleCleanup` to retain the first failure and release subscriptions
and Collections. No independent teardown fault was injected. The source
rows and sync commits are supplied before each promised read. These results
cover controlled core execution only. They establish no provider delivery
or framework schedule. The owner registers through `oracleProperty`. Fixed
regressions are histories and corrupt observations run as calibrations.

## Before and after

**ORC-006.** Runs used `pnpm gap-report --package packages/db --seed 2491`
with `--source src/query/compiler/select.ts,src/query/compiler/joins.ts,src/query/compiler/includes-compiler.ts`
and temporary test filters. The following failures occurred on the unchanged
path for each repair.

- Run `9744bdfb90cd` failed 11 of 230 tests. The routed comparison failed
  at preload with shift 1 and both IDs 1, even without fanout. Carrying the
  joined row's public key separately from the internal route passed all 230.
  The expanded right-join check rejected all nine route mutations in
  `62c714542160`.
- Run `967d93ca95ab` failed 7 of 249 tests. In an array with an empty prefix
  and peer 1, nested infinities and null collapsed at graph output. Keeping
  recursive encoding for objects and functions passed all 249 and rejected
  all 12 targeted mutations in `93c82f8cf05f`.
- Removing a nested field, changing a message's readable key, returning a
  partial snapshot and splitting a publication each fail the pair comparison.
  A recorder that kept only message type, IDs and entry key discarded the
  first two differences. Comparing only the final snapshot missed the others.
- On the base, ten contributions made 20 projection path slices and ten
  replacer calls. The repaired ordinary join made zero of each with the
  same rows, keys and changes. The base already passed the semantic checks
  for this optimization.

## Reach and replay

**ORC-007, ORC-015.** The gap runner supplies a seed for the random campaign.
Each constructed history entered its declared states five times per campaign.
Both pair constructions entered the numeric and two missing-side states.
The split-context construction also reached the ordered unmatched right.
In a temporary negative control (`215e74f1d9e6`), emptying both pair inputs,
swapping the two stream sides and the two routed constructions, and removing
the explicit root key failed all 14 construction checks and four dependent
calibrations. Fixed examples do not count toward reach.

Unconstrained histories in run `c3befeb284e2` gave these counts. All 250
checks passed with random seed 2492. The fixed seed was 44501962 for pairs,
2491 for stream and routed, and 15811743 for whole-source.

| Property and histories per campaign | States in order | Fixed | Random |
| --- | --- | --- | --- |
| Pairs, 80 | Flat, nested, numeric, missing left, missing right | 35, 33, 7, 3, 10 | 31, 32, 2, 6, 8 |
| Stream, 24 | Structured left, right | 13, 11 | 18, 6 |
| Routed, 24 | Same shift, different shifts, ordered unmatched right | 1, 23, 9 | 1, 23, 12 |
| Whole-source, 80 | Explicit root key | 39 | 37 |

A direct replay used `TANSTACK_DB_ORACLE_PROPERTY=join-result-key.stream`,
`TANSTACK_DB_ORACLE_UNIT='random seed: structured left'` and
`TANSTACK_DB_ORACLE_PATH=0:0` with `--seed 2491` and
`--only query/compiler/joins.ts:M292`. The selected unit passed on the
repair and rejected the disabled recursive encoder on the first replayed
history. These properties use records, so no commands replay path applies.

## Mutation results and limits

Run `deb71d4c2496` checked the joined-key owner against all 1,071 mutations
in the three files without a site filter. The owner killed 264. It left 277
gaps, including ten production crashes. Another 530 were outside its ownership.
Two of those gaps were in changed functions. The alias-shadowing owner
rejects loss of an absent main binding. The context-transport owner rejects
loss of inherited context in a joined subquery.

Run `2d25e27f2b8e` combined the joined-key owner with aggregate selection,
cold join reconciliation, identity and output shape, alias shadowing, context
transport, functional projections, publication and IR identity. All 1,092
checks passed. The owners rejected all 69 generated mutations across the
seven changed functions and both authored mutations (coerce main keys to
strings and omit undefined fields). The same seed kept all 29 base kills
whose anchors remain. The edits replaced 21 base anchors and added 42 new
ones. All 50 kills from the reviewed slice remain. Run `c3a102cd422a`
separately rejected prefixing both public keys despite an explicit `getKey`.
The supplemental run `5839ac364da5` passed 639 checks, including projection
examples, public container copies and included Collection ordering.

These results cover the listed compiler paths and checkpoints. They leave
key spelling free and make no claim about arbitrary objects, cyclic keys,
unbounded write overlap or the remaining gaps in unchanged functions.

## Follow-up on PR #2573

The review of `4ae175e9a69983b319588d1e202c30bfe0d82419` exposed two
gaps in the histories. The revised oracle has Git blob
`c6c1700b094e9c5bdf9b3d852c04d6a94e908579`. The production files and
the authorities and limits above stay the same.

**ORC-002 through ORC-006, ORC-013 and ORC-015.** A structured key can
match two peers in the same group. Keeping only the structured operand
passed all 250 earlier checks in `b982858aad3f`. The model now requires
five distinct contributions per peer, each with weight one. The second
peer has the next integer key. The single-peer case remains in the grammar.
The revised check rejects the same mutant at graph output in `87c5802e8997`.
A calibration also gives nested infinity and null one key without changing
their labels or weights.

**ORC-008.** Both parents can change context in one sync transaction.
Shifting both operands by one more preserves the child pairs. The model
checks the new parent shifts and compares the public keys with their first
values at preload, after this transaction and after the child move. One
calibration renames a pair in one facade at preload. Another renames it in
both facades after the shift. Resetting the keys at each cut missed only
the second rename in `2242c63f4279`.

The missing-field calibration now removes an own undefined field from
the unmatched left insert at preload. A mutant driver gives the root a
different getter so its two key readings agree on a wrong value. Only
the `explicit root getKey` failure satisfies that calibration.

With seed 2491, all 254 checks passed in `87c5802e8997`. Each campaign
reached two peers in five constructions per side and 11 of 24 generated
histories. Each reached a continuing pair after the shift in five shared
and five split contexts and all 24 generated histories. Removing the
second peer from the constructions and omitting the shifts failed 13
checks in `d098ce50443e`. The other rubric findings above still apply.
