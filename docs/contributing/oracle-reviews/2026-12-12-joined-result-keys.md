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

## Compiler fast paths

Review of `7d249e5af6ae063be9e0a9e5a6d9c56741d4a0ac` against
`fadcc0a07`. The original two owners passed 283 checks in `ed7de3577675`.
They lacked two projection histories and a bound on join work.

**Law and reach.** The [live-query guide](../../guides/live-queries.md)
defines selection and aliases. The [Core field contract](../oracle-coverage.md)
requires own data fields. The maintainer asked to preserve structured stream
keys and the primitive fast path. The work bound below applies to this
optimization. It makes no promise about the spelling of a result key.

- For every conditional in the explicit join grammar, copying its public
  fields into the same `IR.Select` slot preserves its selected value.
  The [output shape owner](../../../packages/db/tests/query/identity-output-shape-oracle.test.ts)
  compiles both forms with distinct aliases and compares each graph output
  with the independent row bags before and after changing the label.
  Each campaign reached 9 matches and 11 defaults in 60 generated histories.
  The copy retains its operand instances. This does not cover arbitrary
  deserialization, data records or multiple copies of the package.
- For every selected alias, inherited data or an accessor installed after
  compilation must leave the row's own enumerable data intact. The live
  driver checks the descriptor and counts setter calls at preload and after
  a sync update. Each 32-history campaign reached 4 flat setters, 6 flat
  getters and 7 flat writable fields, plus 15 nested controls.
- For every pair of primitive Collection keys or missing sides, preload and
  each effective write require zero calls to a JSON replacer on the pair.
  The old relative work check could compare a mutant with the same slow
  baseline. A separate probe counted 296 such calls across 64 of 80 fixed-seed
  histories at preload on the reviewed commit. The pair driver now counts
  only length-two arrays with keys from the two fixture domains during
  production work. This is a work check, separate from timing. It excludes
  structured streams. The two campaigns reached string pairs in 41 and 27
  of 80 histories and mixed pairs in 13 and 14.

Each construction reached its declared states five times per campaign.
The pair constructions also reach numeric matches and both missing sides.

**RED.** Run `pnpm gap-report --package packages/db --seed 2491 --source src/query/compiler/select.ts,src/query/compiler/joins.ts`.
With the two owner files selected and `--only query/compiler/select.ts:M56`,
the unmutated baseline in `2add24757bfa` failed 31 of 320 checks, including
dependent calibrations. A copied matching branch with an empty label exposed
the branch object at initial graph output. Flat assignment lost the field to
the setter or threw on the getter. A one-row inner join of two string keys
`a` used the replacer at preload.

**GREEN and mutants.** The same command with seed 2491 and wider owner
filters passed all 1,168 checks in ten files in `4770e74c63ae`. The targeted
run rejected all 60 generated mutants in `destinationOp`, `isNestedSelectObject`,
`encodeNonFiniteKey`, `needsKeyReplacer` and `joinKeyPair`. Three additional
mutants restored the reviewed defects. Removing the conditional guard failed
the matching branch. Unconditional flat assignment failed the setter case.
Routing every nonnumeric pair through the recursive encoder failed the
flat pair construction. Removing recursion failed the separate structured
stream check. The runner also rejected bypassing the numeric shortcut on work.

This is a partial mutation run. An earlier trial put a second conditional
test in `addFromObject`. Run `491668794c4d` found 12 gaps there, including
spread parsing and alias validation. The final change classifies nested
objects once in the shared predicate. It leaves `addFromObject` unchanged
and makes no coverage claim for those branches.

| File under `packages/db` | Git blob |
| --- | --- |
| `src/query/compiler/select.ts` | `f3a80df9d5721395dc17f39ed37d76cf79c4fc72` |
| `src/query/compiler/joins.ts` | `9deac4121a98f6a8412f26d26f51d9f84c53d2cd` |
| `tests/query/identity-output-shape-oracle.test.ts` | `dd372070547739f7de585f0358295b7f7fbeeaf0` |
| `tests/query/join-result-key-oracle.property.test.ts` | `d62ddfc0feb608bc16fb60e2af9f9d9d0d9231b7` |
| `tests/oracle-config.ts` | `55c3c1ea1feebb48a45e10c54fb78455604d3d56` |

**Size.** `pnpm size:compare --packages db,db-ivm --files` against
`f92b7828d` measured +36 gzip bytes for DB, +10 for DB IVM and +55 for
the eager app. The first repair measured +59 in the app. Shared projection
classification saved four bytes. Unconditional assignment breaks inherited
fields. A single recursive encoder adds work for primitive keys, and plain
JSON loses distinctions within structured keys.

## Local performance check

I ran the 84-case production incremental update benchmark on Node 26.12.1
on an Apple M1 Pro. Each case used 20 warmups, 100 writes and five fresh
fixtures, with seed 42. The first pass ran the PR head, the reviewed
commit and the repair in order. The second reversed that order. The source
maps match the six production files and benchmark script for each build.

The table shows the geometric mean change in elapsed time against the PR
head (`fadcc0a07`) across both passes. Negative values mean less time.

| Query | Cases | Writes, reviewed | Writes, repaired | Cold, reviewed | Cold, repaired |
| --- | ---: | ---: | ---: | ---: | ---: |
| All | 84 | -6.1% | -6.5% | -10.7% | -12.2% |
| List: newest 50 open | 24 | -7.7% | -8.2% | -13.9% | -13.7% |
| List + author | 12 | -7.9% | -7.8% | -10.0% | -14.0% |
| List + comment count | 12 | -4.2% | -3.8% | -7.6% | -9.4% |
| List + 3 recent comments | 12 | -6.5% | -7.0% | -12.0% | -11.4% |
| Issue detail + comments | 12 | -4.7% | -5.6% | -4.8% | -6.0% |
| Open issues + documents | 12 | -3.8% | -4.7% | -12.4% | -16.5% |

Both passes cleared the repository's regression gate against both baselines.
At 10,000 rows the repair reduced writes by 11.3% and cold hydration by
15.0% against the PR head. The small overall differences from the reviewed
commit fall within the variation between runs. The suite measures the
combined change and cannot assign gains to individual compiler operations.

## Row wrapping and metadata, December 13

The [route contract](../../../packages/db/src/query/live/ARCHITECTURE.md)
puts routing on the namespace after FROM or JOIN. In a 10,000-row author
query, none of 140,007 route reads needed the fallback to the source.
All 20,001 context merges could reuse one side's immutable maps. The
compiler now reads the namespace once and copies maps only when both
sides contribute. All three projection paths share the code that adds
`$selected`.

Four pairs of runs of the same 84-case benchmark used both orders.
The control included the joined-key repairs and initial TopK rank change.
All pairs passed the gate. Two flagged individual slow cold cases.
Overall time changed by −0.38% cold and −0.03% for writes. At 10,000
rows cold time rose 5.73%. Alternating builds per fresh fixture instead
(672 pairs) changed cold time by +1.03% overall and −2.03% at 10,000
rows. Neither protocol shows a reliable overall gain.

Reusing the seeded collections isolates query preload. On 10,000
unindexed rows, all 60 alternating pairs per query returned identical
serialized results after 12 warmups. Median times are in milliseconds.

| Query | Control | Updated |
| --- | ---: | ---: |
| Newest 50 | 7.02 | 6.65 |
| Author | 46.28 | 41.39 |
| Comment count | 13.61 | 12.49 |
| Three recent comments | 14.35 | 13.66 |

Against `f92b7828d`, the same size command measured −276 minified bytes,
−78 gzip and −15 Brotli for the eager app. The two packages together
lost 116 gzip and 197 Brotli bytes. DB IVM alone grew 51 gzip and 28
Brotli bytes. All eager scenarios shrank under gzip. Paced mutations
grew 43 Brotli bytes.

Partial mutation run `37ee467930a3` (seed 2491) killed 26 of 30 selected
mutants. The generated histories missed scalar unwrapping, extra metadata
copies, inherited parent aliases and left attribution. Two local probes
distinguished the latter two mutations at preload.

- Read a parent limit in a correlated filter over a child subquery.
  Dropping the parent context in `wrapInputRow` removed the parent alias
  from the keys seen by the child’s functional projection.
- Join two projections that each supply explicit null attribution. Give the
  left projection an authored `$collectionId` and select that row. Keeping
  only the right map published the authored value instead of the live
  collection’s ID. The three virtual-field suites passed even with this
  mutation in a direct Vitest replay.

Replay `a45164a1f50a` left all four gaps open. It was provisional because
the mutation runner failed during setup in two virtual-field suites
(`Digest already called`). The local probes do not close the oracle gaps.
