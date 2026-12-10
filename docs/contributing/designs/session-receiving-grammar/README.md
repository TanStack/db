# Session receiving grammar: one history language for the sync metadata owners

Analytical state v1, 2026-12-09. Status: design grammar, not yet implemented.
Authority for the laws it carries: the sync metadata session decision record
(`docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`),
including decision 23, which retires D16.

## Why

The sync metadata session model (`packages/db/tests/sync-metadata-session-oracle.ts`)
has one legal-history grammar (`SessionAction`, `isLegal`, `planAction`) and one
runner (`runSessionHistory`). About fifteen companion owners in
`packages/db-sqlite-persistence-core/tests/` share the model's state but not
its grammar. Each hand-sequences `SessionModel` internals (`stagePeerWrite`,
`peer`, `stagePeerSourceTruncate`, `acceptNamedPeerTransaction`,
`observeUnknownStorage`, `applyStorageObservation`) against a bespoke runner
and about forty driver methods beyond `SessionDriver`. The audit of
2026-12-09 found three consequences:

1. A law change in the model's legality or planning does not reach them.
   Decision 23 made peer metadata for a row absent from storage illegal;
   delayed-notice, guarded-order, journal-only, named-detail, absent-peer and
   peer-truncate still build exactly that, so about 1,200 units failed in
   setup instead of the change landing once.
2. Several owners select their expected answer from the receiver's actual
   receipts (`journalTxIds`, unknown-storage inputs) by choosing between
   "held" and "completed" models. Production evidence then decides the
   expectation, which the oracle rules forbid unless it is a declared
   admissible alternative.
3. The same scheduling ideas exist many times under different names: a
   withheld notice is `withholdPeerMetadata`, `withholdPeerNamedDetail`,
   `gap: before-same-key-replacement` and `holdQueuedMetadata`; a lost notice
   is `missNotice`, `missPeerMetadataUntilLast` and `gap: true`.

This grammar gives every owner one history language. An owner becomes a
profile: which primitives it weights or constructs, which host profile its
driver uses, and which extra observations it compares.

## Elements (E)

- E1 Source session: this tab's sync run, its transaction frames and seeds
  (the existing model event log).
- E2 Storage: rows, row metadata and collection metadata as durable state,
  with a journal of named peer transactions and a retention threshold.
- E3 Peer transaction: one transaction another tab commits to storage, with
  an ordered list of effects and its own notice.
- E4 Notice channel: per peer transaction, the state of its notice to this
  tab: pending, delivered, withheld, lost, or queued behind a snapshot.
- E5 Receiver recovery: this tab's reads of storage without a delivered
  notice, by journal (named effects) or by unknown read (D15), with phases
  response, read and application.
- E6 Core run: one sync run's lifetime; cleanup ends it, restart begins a
  fresh run over the same storage.
- E7 Observation cut: the checkpoint after an action or at settlement, with
  its observation fields.

## Primitives (P)

The existing `SessionAction` members stay: `begin`, `commit`, `cancel`,
`abandon`, `rowSet`, `rowDelete`, `upsert`, `reinsert`, `remove`, `truncate`,
`collectionSet`, `collectionDelete`, `hold`, `release`, `seed`,
`insertOverSeed`, `conflictingInsert`. New or generalized primitives:

- P1 `peerTx { id, effects, delivery }`. Effects are an ordered list of
  `upsert(k, keepsValue?, partial?)`, `delete(k)`, `metadataSet(k)`,
  `metadataDelete(k)`, `truncate` and `snapshot` (full replacement written
  back). Delivery is `deliver`, `withhold`, `lose` or `queue`. It replaces
  `peer` with `notice` and `gap`, and the driver methods `writePeerMetadata`,
  `withholdPeerMetadata`, `withholdPeerNamedDetail`,
  `missPeerMetadataUntilLast`, `commitPeerSourceOperation`,
  `commitPeerSnapshot` and `holdQueuedMetadata`. The existing `peer` action
  is the one-effect, `deliver` case.
- P2 `deliver { id }` releases a withheld notice in its original order;
  `admit` releases a queued one behind its snapshot.
- P3 `recover { kind: journal | unknown | reconcile(id) }`: an authored
  point at which this tab reads storage. `journal` learns every named peer
  transaction the retained journal still holds; `unknown` applies D15 to
  what storage holds; `reconcile(id)` asks for one transaction by ID.
- P4 `hold { kind }` generalizes the existing hold: `core`, `store`, `read`
  (existing), `reply` (a source commit's durable reply), and
  `recovery(phase)` (a receiver recovery held at response, read or
  application). `release` ends the active hold.
- P5 `commit { abort?: phase, guard? }`: a commit whose abort signal fires
  at `pre`, `before-writer`, `after-durable` or `after-accepted`, and an
  optional source-progress guard that the host accepts or refuses.
- P6 `restart { schemaVersion? }` ends the core run (cleanup) and starts a
  fresh run over the same storage. The model starts the new run from its
  durable projection (the existing `durableProjection` pattern).
- P7 `staleCall { op }` invokes a retired run's callback, adapter or
  descriptor after `restart`; it must change nothing.

## Rules (R)

- R1 Legality comes from model state for every primitive. Decision 23 is one
  rule here, for the source (`rowSet` on a row missing from its view is
  legal and must be rejected) and for the peer (a `metadataSet(k)` effect
  needs row `k` in the peer's view at that effect, which is storage plus the
  earlier effects of the same `peerTx`).
- R2 The model decides every expectation from the history and the declared
  host profile alone. Driver evidence (journal identity, request identity,
  recovery inputs, read entries) is a premise that the driver asserts. It
  never selects the expected answer.
- R3 Where the contract leaves production a choice (for example an exact
  journal reply or a full reload when the journal is retained), the model
  states the admissible alternatives at that cut, and the comparison accepts
  any of them. The choice is declared in the grammar, not read from
  receipts.
- R4 The host profile fixes what the history cannot: path (partial, full,
  on-demand), elected role, journal retention threshold, and seed support. A
  property is the product of a grammar profile and a host profile.
- R5 Every owner runs through `isLegal`, `planAction` and
  `runSessionHistory`, with one receiving driver per host (persisted
  recording, native SQLite, OPFS, Electron). An owner may add observation
  fields; it may not add a runner.
- R6 Calibrations and mutants stay owner-level controls on recorded traces.
  Fault injection stays in the harness.

## Observations (O)

The existing cut compares source reads, consumer rows and receipts, durable
metadata after each unheld action, and stored rows at settlement. Owners may
add these fields, each compared at the same cut:

- O1 durable rows and metadata after every action (named-detail needs it;
  `runSessionHistory` compares stored rows only at settlement);
- O2 peer replica after every action (the per-step peer comparison of
  `sqlite-peer-notices`);
- O3 receipt state while a held reply is pending (guarded-order);
- O4 receiving read entries (coherent-read);
- O5 core-run status and callback index (cleanup and restart).

## Reconstruction controls (RC)

Each family is reconstructed from P1–P7 and the existing actions. "Retarget"
marks a schedule whose premise decision 23 removed; the replacement keeps
the family's law on a legal history.

- RC1 delayed-notice (four properties): `rowSet` prefix on a present row;
  `peerTx{metadataSet(2), withhold}`; a later local or peer effect;
  `recover{journal | unknown}`; `deliver`. Retarget: M was written for an
  absent row 2. Under decision 23 it is either illegal (no row in storage) or,
  for a row storage holds but this tab lacks, it writes nothing here.
  Rebuild on a present row 2; keep the absent-row case only as the decision 23
  drop.
- RC2 overlap: `peerTx{metadataSet(2), queue}`; a later effect under
  `hold{core}`; `admit`; settle. Retarget the absent-row queued M as in RC1.
- RC3 journal-only: `seed(1)`; `peerTx{metadataSet(1), withhold}`;
  `peerTx{metadataSet|Delete(1), lose}`; `peerTx{metadataSet(2), deliver}`,
  which exposes the gap; `recover{journal}`; `seed(1)`; `deliver(M)`.
  Retarget E onto a present row 2.
- RC4 named-detail: `peerTx{[delete(1), metadataSet(1)], withhold}` is
  illegal under decision 23, because the set follows the delete in the same
  transaction. Retarget X to `[delete(1)]` with its tail on a present row, or
  to `[upsert(1), metadataSet(1)]`. Then `recover{reconcile(X)}` or
  `recover{unknown}`, the successor `upsert(1)`, `deliver(X)`,
  `peerTx{metadataDelete(1), lose}`, `seed(1)`.
- RC5 guarded-order: optional `peerTx{metadataSet(1), lose}`;
  `peerTx{metadataSet(2), withhold}` on a present row 2; `begin`,
  `collectionSet`, `rowSet` or `truncate`, `hold{reply}`,
  `commit{guard: accepted | refused}`; `deliver`; `seed(2)` when refused.
- RC6 coherent-read: `hold{recovery(response)}`; two `peerTx` on row 1, the
  first lost; `peerTx{metadataSet(2), withhold}`; `peerTx` on row 2, lost;
  `release`; `deliver`; `peerTx{snapshot}`. Already decision-23 clean.
- RC7 absent-peer (two properties): the law itself is D16 (named peer
  metadata on an absent row survives). Retire it. Its legal replacement is a
  row that storage holds but this tab's run lacks: an open `remove(2)`, then
  `peerTx{metadataSet(2)}`. Decision 23 says this tab drops it.
- RC8 peer-source-truncate: `peerTx{[truncate], deliver | lose | reconcile}`;
  `recover`. Retire the post-truncate metadata profile (illegal) and the
  absent-row `newer` and `fresh` writes; retarget `fresh` onto a recreated
  row.
- RC9 recreation: existing actions; cold restore is `restart` with O1. Its
  law changes: under decision 23 a metadata-free recreation revives nothing.
- RC10 missing-row, kept-metadata, seed-reinsert: already on the grammar;
  prose only.
- RC11 guarded-cancellation: `commit{abort: phase}`, `hold{reply}`,
  successors as ordinary transactions begun after the guarded one,
  `restart`. Retarget the `orphan-metadata` effect onto a present row.
- RC12 cache-lineage, cleanup-lineage, schema-factory, seed-continuation:
  their laws are about claims, clocks, schema descriptors and source tokens,
  a host timeline outside one storage's metadata session. They keep their
  own owners. They use P6 and P7 for run boundaries and the shared grammar
  for their metadata steps, and their orphan writes are retargeted as in
  RC11.

## Ablation

Each primitive is the only way to express at least one family:
P1 `withhold` (RC1, RC3–RC6), `lose` (RC3, RC5, RC6, RC8), `queue` (RC2),
multi-effect transactions (RC4, RC8), `snapshot` (RC6); P2 (RC1–RC6);
P3 `journal` (RC1, RC3), `unknown` (RC1, RC4, RC6), `reconcile` (RC4, RC8);
P4 `reply` (RC5, RC11), `recovery(phase)` (RC6, cleanup-lineage); P5 `abort`
(RC11), `guard` (RC5, seed-continuation); P6 (RC9, RC11, RC12); P7 (RC12).
R2 is needed because RC1, RC3, RC4 and RC8 currently pick the expected model
from receipts. R3 keeps the one real production choice, exact or reload
recovery, declared rather than inferred.

## Stress readings

- Hostile: an owner keeps its runner by calling the shared grammar for some
  steps and internals for others. R5 forbids it; the lint rule for oracle
  files can report direct calls of `SessionModel` mutators outside the model
  module.
- Fracture: R2 can make an owner unable to express a real nondeterminism. R3
  is the escape, and each use must name the contract clause that leaves the
  choice open.
- Tension: one grammar makes every receiving host run every primitive, but the
  native driver lacks store and read holds and reset. Host profiles must
  declare unsupported primitives, and `isLegal` must exclude them per host
  rather than per owner.

## Implementation state

Analytical state v2, 2026-12-09, after the coherent-read pilot (RC6).

- P1, P2 and P4's `recovery(phase)` are implemented: `peerTx`, `deliver`
  and `hold { recovery }` in the shared model, `isLegal` and `planAction`, and
  in the receiving driver (`peerTransaction`, `deliver`, the recovery-hold
  branch of `hold`). A grammar opts in with `peerTransactions`.
- Knowledge is a flag on a peer frame, not a second model. A withheld or lost
  peer transaction is accepted at its original commit position but marked
  unknown; every read skips it until a delivery or a `named-journal`
  recovery input reveals it in place. An unknown read meanwhile applies D15
  at its own position. This replaces the held/completed projections that
  owners selected from receipts.
- R2 and R3 are refined: a recovery input from the driver may select only
  among the alternatives the host profile admits (an unknown read always; a
  named journal only when the journal is retained). The driver reports a
  named journal as a `named-journal` input carrying authored peer
  transaction IDs.
- Effects gained `restores: <peerTx id>`: write the metadata a key had before
  that peer transaction. Coherent-read's equal case and its gap pair need it.
- Cut rule: while a recovery hold is armed, the runner skips the per-action
  durable cut, because the elected tab's storage I/O can wait behind the
  hold. The driver's `flush` and recovery inputs also wait for `release`.
- One host entry point runs any grammar history:
  `sync-metadata-session-grammar-host.ts` (native SQLite), the OPFS page
  function `runSessionGrammarOPFS`, and the Electron renderer's
  `session-grammar` family.
- Pilot result: `sqlite-coherent-read` on the grammar gives the old owner's
  verdicts unit for unit (14 failures: the 12 equal-read units and both
  generated campaigns; changed and clear pass), which are its open
  production RED. The OPFS and Electron registrations now use the same
  owner; their receiving runs are pending.

State v3, 2026-12-09, after migrating the companion owners.

- P4's `reply` hold and P5's `commit { guard }` are implemented. A refused
  guarded commit stays readable until release, then aborts and restores model
  storage; a notice delivered behind a held reply is learned at release.
- Migrated owners: coherent-read (RC6), delayed-notice (four variants),
  overlap, journal-only (RC3), named-detail (RC4), guarded-order (RC5),
  peer-truncate (RC8) and coherent late-journal. Their bespoke runners,
  recorders and page/renderer branches are deleted. The absent-peer family
  is retired; its paths live in `sync-metadata-session-paths.ts`.
- Decision 23 retires D16 states in recreation, cleanup and cache lineage,
  guarded cancellation (`orphan-metadata`) and the native peer-notices
  property. Each history that wrote metadata for a missing row now writes the
  row first, or uses a legal metadata delete.
- The driver reports a journal's named current-run suffix as `named-journal`
  even when the journal also crosses the cached startup.
- Late-journal gains an `equal` N and an older withheld O, so the journal's
  positional authority is observable; the journal threshold follows the gap.
- P6 `restart` and P7 `staleCall` remain unimplemented; recreation's cold
  restore and the lineage restarts keep their own drivers.

## Migration order

1. Add P1–P4 and the observation fields to the model, `isLegal`,
   `planAction` and the receiving driver. The driver already implements
   their behavior under the bespoke names; this step renames and unifies it.
2. Migrate RC6 (already decision-23 clean) first as the pilot, then RC1–RC5
   and RC7–RC8 with their retargets, deleting each bespoke runner as its
   owner moves.
3. Add P5–P7 and migrate RC9, RC11 and the metadata steps of RC12.

Each migrated owner must show the same reach on a legal history, RED on a
mutant of the law it owns, and GREEN, before its bespoke runner is deleted.
