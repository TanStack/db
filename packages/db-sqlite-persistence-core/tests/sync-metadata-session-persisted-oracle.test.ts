/**
 * This oracle owns the sync metadata session promises of the persisted
 * wrapper, checked on source reads after every action, on `collection.base`
 * and stored rows at the final checkpoint, and on durable metadata. It owns
 * `src/persisted.ts`.
 *
 * ```ts
 * metadata.row.get(key) inside persistedCollectionOptions({ sync })                                // → what the same read gives on a bare Collection
 * begin(); metadata.row.set(key, m); commit(), after an implicit keep reached storage              // → repairs the durable metadata
 * collection.cleanup(), then the next run's failed local read                                      // → recovers durable row metadata; the first run's seed cannot prevent it
 * commit() of a write that read metadata.collection.get(key) or list(key) queued by commit(signal) // → rejects when that signal aborts; a passive read or a replacing write leaves it independent
 * ```
 *
 * The persisted wrapper is a second production path for the sync metadata
 * session oracle. Its laws, model, grammar, and comparison are the oracle's
 * own (`packages/db/tests/sync-metadata-session-oracle.ts`). The source and
 * the wrapper are one session: a source read through the wrapper must give
 * what the same read gives on a bare Collection.
 *
 * Production path: `persistedCollectionOptions` over an in-memory adapter.
 * The source sync function receives the wrapper's sync API. A `hold` holds
 * one kind of delay. A store hold makes the adapter's next durable write
 * wait, so transactions committed after it stay deferred in the wrapper. A
 * core hold is a persisting optimistic insert of a fresh fixture key, so
 * transactions the wrapper has handed to core stay held there. `release`
 * ends either.
 *
 * Checkpoints: source reads after every action; `collection.base` only at the
 * final checkpoint, after every hold ends and the wrapper's continuations
 * drain. The wrapper hands rows to core after its durable step, so consumers
 * see them a turn or more later even with no hold. In the peer production paths the
 * holding adapter's stored rows are compared at the final checkpoint too.
 *
 * Production paths: `persisted-flat`, `persisted-nested`, `persisted-seeds`,
 * `persisted-cached` (row 1 is in storage when the run starts),
 * `persisted-conflicts` (inner writes that land ahead of enclosing ones), and
 * `persisted-nested-seeds`, which crosses seeds with nesting and the cached
 * row, `persisted-reads`, whose read hold keeps an on-demand storage
 * read in flight, `persisted-reads-seeds`, which adds seeds and the cached
 * row and may abort a buffered commit's signal, and `persisted-peers`, where another tab's source writes
 * storage and sends its notices through the persistence coordinator, with
 * `persisted-peers-full` under full row updates and
 * `persisted-peers-on-demand`, which loads on demand with a demand for every
 * row active from the start. Seeds
 * use a `DbClient` that owns the persisted Collection. The restart campaign
 * follows two runs of the same Collection. Resume reads stay outside its scope.
 *
 * A peer is a second writer the driver plays. It writes the stored row and
 * metadata directly, takes the next stream position after this tab's
 * durable commits, and emits the `tx:committed` notice that the Browser and
 * Electron coordinators send: changed rows with their metadata, metadata
 * alone, a deleted key, or a notice that requires a full reload. A reset
 * empties storage, starts the next reset epoch, and sends
 * `collection:reset`. The model
 * makes a peer action legal only when no store hold or read hold is active,
 * so every accepted transaction of this tab is durable and the notice is the
 * next one in the stream.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import {
  constructRegime,
  historyRegimes,
  persistedCachedGrammar,
  persistedConflictGrammar,
  persistedFlatGrammar,
  persistedNestedGrammar,
  persistedNestedSeedGrammar,
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
  persistedReadGrammar,
  persistedReadSeedGrammar,
  persistedReadUnhydratedGrammar,
  persistedSeedGrammar,
  queuedMetadataRepairBatch,
  queuedMetadataRepairInputArbitrary,
  retiredDemandHeldRowBatch,
  retiredDemandHeldRowInputArbitrary,
  retiredDemandReached,
  retiredDemandStates,
  runSessionHistory,
  seedReinsertReloadReplay,
  sessionHistoryArbitrary,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property'
import { createPersistedDriver } from './sync-metadata-session-persisted-driver'
import {
  registerKeptMetadataDurabilityProperty,
  registerPeerMetadataObservationProperty,
  registerReadHoldDurabilityProperty,
  registerSeedReinsertReloadProperty,
} from './sync-metadata-session-campaign-oracle'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
} from './sync-metadata-session-runs'
import {
  atPersistedOracleCheckpoint,
  createEventGate,
  createRecordingAdapter,
} from './persisted-support'
import type {
  ConstructedRegime,
  SessionAction,
  SessionGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import type { Todo, TodoSyncParams } from './persisted-support'
import type { OwedSessionRun, SessionRun } from './sync-metadata-session-runs'

/**
 * Each production path's fixed campaign and the states it must reach (ORC-015). The
 * conflict production path runs more histories: an insert over a different row needs an
 * outer insert, an inner write to the same row, and the inner commit.
 */
const sessionProductionPaths: Array<{
  productionPath: SessionGrammar
  property: string
  seed: number
  runs: number
  reach: Array<ConstructedRegime>
  fixed?: Array<{ name: string; history: Array<SessionAction> }>
}> = [
  // The flat production path, whose raw fixed and random campaigns of 50
  // histories this property replaced with the same seed and budget.
  {
    productionPath: persistedFlatGrammar,
    property: `sync-metadata-session.persisted-flat`,
    seed: 2_220_011,
    runs: 50,
    reach: [
      `read with two held transactions`,
      `open transaction over a held transaction`,
      `store hold`,
      `core hold`,
      // Decision 23: the sync API rejects row metadata for a missing row.
      `row metadata for a missing row`,
    ],
  },
  {
    productionPath: persistedNestedGrammar,
    property: `sync-metadata-session.persisted-nested`,
    seed: 2_220_012,
    runs: 50,
    reach: [
      `nested commit`,
      `nested commit during a hold`,
      `store hold`,
      // Decision 23: an inner delete that commits first puts the enclosing
      // transaction's legal metadata write on the missing row.
      `metadata write lands on a missing row`,
    ],
  },
  {
    productionPath: persistedSeedGrammar,
    property: `sync-metadata-session.persisted-seeds`,
    seed: 2_220_013,
    runs: 50,
    reach: [`seed`, `store hold`],
  },
  {
    productionPath: persistedCachedGrammar,
    property: `sync-metadata-session.persisted-cached`,
    seed: 2_220_015,
    runs: 80,
    reach: [
      `source insert over a seeded row`,
      `source update over a seeded row`,
      `store hold`,
    ],
  },
  {
    productionPath: persistedConflictGrammar,
    property: `sync-metadata-session.persisted-conflicts`,
    seed: 2_220_014,
    runs: 150,
    reach: [
      `inner write to an enclosing row`,
      `insert replaces a different row`,
      `duplicate source insert`,
      `store hold`,
    ],
  },
  // Writes while a storage read is in flight follow the same laws: the
  // wrapper buffers their transactions until the read ends.
  {
    productionPath: persistedReadGrammar,
    property: `sync-metadata-session.persisted-reads`,
    seed: 2_220_017,
    runs: 150,
    reach: [
      `write during a storage read`,
      `storage read of a stored row`,
      `nested commit`,
      `store hold`,
    ],
  },
  // A transaction committed during a read and abandoned before the wrapper
  // hands it to core never wrote its rows, so a seed beneath it still holds
  // them (decision 21). Abandoning a seeded row's writer is rare here; a
  // fixed history covers it.
  {
    productionPath: persistedReadSeedGrammar,
    property: `sync-metadata-session.persisted-reads-seeds`,
    seed: 2_220_021,
    runs: 150,
    reach: [`write during a storage read`, `abort after commit`, `seed`],
  },
  // Another tab's source writes reach this tab through its notices: a named
  // write is a source write that lands beneath open transactions and over
  // seeds (decision 11); a full reload keeps a held seed and makes every
  // changed stored row a source write (decisions 13 and 15).
  {
    productionPath: persistedPeerGrammar,
    property: `sync-metadata-session.persisted-peers`,
    seed: 2_220_018,
    runs: 150,
    reach: [
      `peer row notice`,
      `peer metadata notice`,
      `peer delete notice`,
      `peer reload notice`,
      `named peer write over a held seed`,
      `peer row update over a held seed`,
      `full reload over a held seed`,
      `peer write during an open insert`,
      `peer write during a hold`,
    ],
    // The #2317 / P8 witness, recorded as a seed and shrink path of the earlier
    // raw campaign (seed 346038028, path 36:2:4:6:10:14:16:14:14:13:13:13).
    // The native campaign draws other histories for that seed, so the
    // history itself is kept, and runs through the same model and driver.
    // #2303 (b19094596) repaired it: with that commit's persisted.ts change
    // reverted, this history fails at step 11 (`metadata.row.get`, row 2
    // `<absent>` where the model owes `{"s":3}`); with it, it passes. It now
    // guards that repair.
    fixed: [
      {
        name: `a named peer write of an unchanged row supersedes a held seed`,
        history: [
          { type: `seed`, key: 2, narrow: true, bare: true },
          { type: `rowSet`, key: 1 },
          { type: `begin` },
          { type: `peer`, key: 1, notice: `row`, keepsValue: true },
          { type: `begin` },
          { type: `collectionSet`, key: `cursor` },
          { type: `upsert`, key: 1, metadata: false },
          { type: `peer`, key: 1, notice: `row`, keepsValue: true },
          { type: `commit` },
          { type: `begin` },
          { type: `peer`, key: 2, notice: `row`, keepsValue: true },
          { type: `seed`, key: 2, narrow: false, bare: true },
        ],
      },
      {
        name: `#2317 P8 source-facing metadata witness`,
        history: [
          { type: `seed`, key: 2, narrow: false, bare: true },
          { type: `begin` },
          { type: `begin` },
          { type: `rowSet`, key: 2 },
          { type: `commit` },
          { type: `upsert`, key: 2, metadata: false },
          { type: `commit` },
          { type: `commit` },
          { type: `truncate` },
          { type: `collectionDelete`, key: `cursor` },
          { type: `release` },
          { type: `peer`, key: 1, notice: `row`, keepsValue: true },
          { type: `commit` },
          { type: `peer`, key: 1, notice: `row`, keepsValue: true },
          { type: `seed`, key: 1, narrow: false, bare: true },
          { type: `collectionSet`, key: `cursor` },
          { type: `release` },
        ],
      },
    ],
  },
  // The peer production path under full row updates: an update replaces its row, so
  // storage must not keep a seed's fields beneath it (decision 17).
  {
    productionPath: persistedPeerFullGrammar,
    property: `sync-metadata-session.persisted-peers-full`,
    seed: 2_220_019,
    runs: 150,
    reach: [
      `peer row notice`,
      `peer metadata notice`,
      `peer delete notice`,
      `peer reload notice`,
      `named peer write over a held seed`,
      `peer row update over a held seed`,
      `full reload over a held seed`,
      `peer write during an open insert`,
      `peer write during a hold`,
      `accepted update drops a field`,
    ],
  },
  // The peer production path on demand: a reset is a source truncate that keeps the
  // seeds this tab holds (decisions 19 and 20). Metadata of a missing row is
  // rare here; a fixed history covers a reset over it.
  {
    productionPath: persistedPeerOnDemandGrammar,
    property: `sync-metadata-session.persisted-peers-on-demand`,
    seed: 2_220_020,
    runs: 150,
    reach: [
      `peer row notice`,
      `peer reload notice`,
      `peer reset notice`,
      `named peer write over a held seed`,
      `peer row update over a held seed`,
      `full reload over a held seed`,
      `reset over a held seed`,
      `reset that rewrites its rows`,
      `peer write during a hold`,
    ],
    // A random campaign's counterexample (campaign seed -1865235257, path
    // 1:2:0:0:5:11:14:19:20:21:12:12:12:12:12:12:12). It fails at its fifth
    // action; the rest keeps it within the grammar's history lengths. The
    // open update merges over the cached row 1 and the re-insert equals it,
    // so it keeps metadata. A later `DbClient` seed still holds row 1: the
    // open writes have not committed. A reset keeps that seed and its row
    // (decision 20), and a later seed alone does not change the open
    // re-insert's kind (decision 10), so the seed's metadata survives the
    // reset.
    fixed: [
      {
        name: `a reset keeps a held seed's metadata beneath an open re-insert`,
        history: [
          { type: `begin` },
          { type: `upsert`, key: 1, metadata: false },
          { type: `reinsert`, key: 1, metadata: false },
          { type: `seed`, key: 1, narrow: false },
          { type: `peer`, key: 1, notice: `reset`, rewrites: true },
          { type: `collectionSet`, key: `cursor` },
          { type: `seed`, key: 1, narrow: false, bare: true },
          { type: `truncate` },
          { type: `begin` },
          { type: `truncate` },
          { type: `hold`, store: false },
          { type: `hold`, store: false },
          { type: `reinsert`, key: 1, metadata: false },
          { type: `release` },
          { type: `collectionSet`, key: `cursor` },
          { type: `peer`, key: 1, notice: `row`, keepsValue: true },
          { type: `commit` },
        ],
      },
      // The exemption covers only the seeds the reset keeps. Here the reset
      // truncates row 2, so the open re-insert lands on no row: it is an
      // insert and clears the set before it. Collection metadata writes pad
      // the history to the grammar's lengths.
      {
        name: `a reset re-judges an open re-insert of a row it truncates`,
        history: [
          { type: `begin` },
          { type: `upsert`, key: 2, metadata: true },
          { type: `commit` },
          { type: `begin` },
          { type: `rowSet`, key: 2 },
          { type: `reinsert`, key: 2, metadata: false },
          { type: `peer`, key: 1, notice: `reset` },
          { type: `collectionSet`, key: `cursor` },
          { type: `collectionSet`, key: `cursor` },
          { type: `collectionSet`, key: `cursor` },
          { type: `collectionSet`, key: `cursor` },
          { type: `collectionSet`, key: `cursor` },
          { type: `commit` },
        ],
      },
    ],
  },
  // A seed's metadata still governs a row whose metadata an accepted
  // re-insert kept, here also when the re-insert committed ahead of the
  // enclosing transaction whose row it re-inserted.
  {
    productionPath: persistedNestedSeedGrammar,
    property: `sync-metadata-session.persisted-nested-seeds`,
    seed: 2_220_016,
    runs: 300,
    reach: [
      `seed under a kept re-insert`,
      `inner write to an enclosing row`,
      `insert replaces a different row`,
      `duplicate source insert`,
      `store hold`,
    ],
    // A random campaign's counterexample (campaign seed 164443750, path
    // 174:3:0:0:16:23:28:28:36:37:25:25:25:25), shrunk. A store hold keeps
    // the first commit's durable step open, so the wrapper has not handed
    // the inner transaction, whose update writes row 2, to the Collection
    // when the `DbClient` seed of row 2 arrives. The seed is older than that
    // update (decision 4); the update keeps metadata, so the seed's metadata
    // governs row 2 once settlement cancels the enclosing insert, as it does
    // without the hold.
    fixed: [
      {
        name: `a seed's metadata beneath a held inner update of its row`,
        history: [
          { type: `begin` },
          { type: `upsert`, key: 1, metadata: false },
          { type: `hold`, store: true },
          { type: `commit` },
          { type: `begin` },
          { type: `upsert`, key: 2, metadata: false },
          { type: `begin` },
          { type: `upsert`, key: 2, metadata: false },
          { type: `upsert`, key: 1, metadata: false },
          { type: `commit` },
          { type: `begin` },
          { type: `seed`, key: 2, narrow: false },
        ],
      },
    ],
  },
]

/**
 * Shrunk counterexamples from the peer production paths, replayed through the same model, driver,
 * and comparison as the campaigns. Each reached a defect that the fixed and
 * random campaigns rarely generate: a held seed that a reload must keep, a
 * row that held transactions wrote, metadata of a missing row, a write over a
 * seed that must store the seed's row, a seed's metadata that a later seed
 * replaced, a row a held delete already removed, and a full reload's staged
 * writes beneath an open re-insert, and a notice whose row keeps a held
 * row's value while dropping its other fields: the campaigns almost never
 * hold an absent row's insert when such a notice arrives. Recorded in
 * docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md.
 */
const peerReplays: Array<[string, Array<SessionAction>]> = [
  [
    `a notice whose row keeps a held row's value still replaces it`,
    [
      { type: `hold` },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: true },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `row`, keepsValue: true },
    ],
  ],
  [
    `a reload keeps a seed accepted during a hold`,
    [
      { type: `hold` },
      { type: `seed`, key: 2 },
      { type: `peer`, key: 1, notice: `row` },
    ],
  ],
  [
    `a notice for a row held transactions wrote reloads it`,
    [
      { type: `hold` },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: true },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `row` },
    ],
  ],
  [
    `a reload keeps metadata of a missing row`,
    [
      { type: `begin` },
      { type: `rowSet`, key: 2 },
      { type: `commit` },
      { type: `peer`, key: 1, notice: `row` },
    ],
  ],
  [
    `a write over a seed stores the seed's row`,
    [
      { type: `seed`, key: 1, narrow: true, bare: true },
      { type: `begin` },
      { type: `seed`, key: 2 },
      { type: `upsert`, key: 1, metadata: true },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `row` },
    ],
  ],
  [
    `a reload after a named notice keeps a later seed's metadata`,
    [
      { type: `seed`, key: 2, narrow: true },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: false },
      { type: `commit` },
      { type: `seed`, key: 2 },
      { type: `peer`, key: 1, notice: `row` },
    ],
  ],
  [
    `a reload does not delete a row a held delete removed`,
    [
      { type: `peer`, key: 2, notice: `row` },
      { type: `hold` },
      { type: `begin` },
      { type: `peer`, key: 2, notice: `delete` },
      { type: `rowSet`, key: 2 },
      { type: `commit` },
      { type: `peer`, key: 1, notice: `reload` },
    ],
  ],
  [
    `a reload after a reset deletes a held row that storage lacks`,
    [
      { type: `peer`, key: 1, notice: `reset` },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: true },
      { type: `hold`, store: false },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `delete` },
    ],
  ],
  [
    `a named notice after a full reload keeps another row's seed metadata`,
    [
      { type: `peer`, key: 1, notice: `reload` },
      { type: `seed`, key: 2 },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: false },
      { type: `commit` },
      { type: `peer`, key: 1, notice: `row`, keepsValue: true },
    ],
  ],
  [
    `an equal re-insert of a row a reset wrote back keeps its metadata`,
    [
      { type: `peer`, key: 1, notice: `reset`, rewrites: true },
      { type: `begin` },
      { type: `reinsert`, key: 1, metadata: false },
    ],
  ],
  [
    `a held reload's writes stay beneath an open re-insert`,
    [
      { type: `seed`, key: 2, bare: true },
      { type: `begin` },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `hold` },
      { type: `peer`, key: 2, notice: `reload` },
    ],
  ],
]

// Under full row updates an update replaces its row, so storage keeps no
// field the update dropped: neither a seed's (decision 17 stores the row this
// tab shows) nor the stored row's own.
const peerFullReplays: Array<[string, Array<SessionAction>]> = [
  [
    `a full update over a seed stores only the update`,
    [
      { type: `seed`, key: 1 },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `reload` },
    ],
  ],
  [
    `a full update drops a field the stored row had`,
    [
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `commit` },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `reload` },
    ],
  ],
]

// On demand, a reset keeps a held seed and truncates every other source
// object, held rows and metadata of a missing row included (decisions 19
// and 20). A notice after the reset reloads storage (the reset fence).
const peerOnDemandReplays: Array<[string, Array<SessionAction>]> = [
  [
    `a reset whose storage keeps a row keeps the row's stored metadata`,
    [
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: true },
      { type: `commit` },
      { type: `peer`, key: 1, notice: `reset`, rewrites: true },
    ],
  ],
  [
    `a reset beside a held seed clears metadata of a missing row`,
    [
      { type: `seed`, key: 1 },
      { type: `begin` },
      { type: `rowSet`, key: 2 },
      { type: `commit` },
      { type: `peer`, key: 1, notice: `reset` },
    ],
  ],
  [
    `a reset keeps a held seed's source-written metadata from a later seed`,
    [
      { type: `peer`, key: 1, notice: `metadata` },
      { type: `seed`, key: 1, bare: true },
      { type: `peer`, key: 1, notice: `reset` },
      { type: `seed`, key: 1, bare: true },
    ],
  ],
  [
    `a source row write keeps a kept seed's metadata open to a later seed`,
    [
      { type: `begin` },
      { type: `seed`, key: 1, bare: true },
      { type: `peer`, key: 1, notice: `reset` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
      { type: `hold`, store: false },
      { type: `begin` },
      { type: `seed`, key: 1 },
    ],
  ],
  [
    `a reset beside a held seed deletes a held row`,
    [
      { type: `seed`, key: 1 },
      { type: `hold`, store: false },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: true },
      { type: `commit` },
      { type: `peer`, key: 1, notice: `reset` },
    ],
  ],
]

// A transaction the wrapper buffers during a read and that is abandoned
// before it is handed to core wrote nothing, so the seed beneath it holds. A
// seed that arrives after it was judged then and stays ignored (decision 22).
const readSeedReplays: Array<[string, Array<SessionAction>]> = [
  [
    `a seed that arrives after a buffered write stays ignored when it is abandoned (metadata)`,
    [
      { type: `begin` },
      { type: `hold`, read: true },
      { type: `rowSet`, key: 2 },
      { type: `commit` },
      { type: `seed`, key: 2 },
      { type: `abandon` },
      { type: `release` },
    ],
  ],
  [
    `a seed that arrives after a buffered write stays ignored when it is abandoned (row)`,
    [
      { type: `hold`, read: true },
      { type: `begin` },
      { type: `upsert`, key: 2, metadata: false },
      { type: `commit` },
      { type: `seed`, key: 2 },
      { type: `abandon` },
      { type: `release` },
    ],
  ],
  [
    `an abandoned commit leaves a seed held against a later read`,
    [
      { type: `seed`, key: 1 },
      { type: `hold`, read: true },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
      { type: `abandon` },
      { type: `release` },
      { type: `hold`, read: true },
      { type: `release` },
    ],
  ],
]

// The broad peer campaigns can already generate this interaction. This constructive
// grammar measures its scarce overlap and adjacent legal histories directly;
// it uses the existing independent model, driver, and per-action comparison.
const persistedSessionDriver = (productionPath: SessionGrammar) =>
  createPersistedDriver(
    true,
    true,
    false,
    true,
    productionPath.fullRows === true,
    productionPath.onDemand === true,
  )
registerSeedReinsertReloadProperty({
  property: `sync-metadata-session.persisted-seed-reinsert-reload`,
  runHistory: (history, productionPath) =>
    runSessionHistory(productionPath, history, () =>
      persistedSessionDriver(productionPath),
    ),
  owns: [`src/persisted.ts`],
})

/**
 * Each production path above, flat, nested, and seeded, is its own property
 * over the general session grammar, with the same model, persisted driver and
 * per-action comparison. Generated histories may hold
 * actions that are illegal where they fall; the runner skips them, so these
 * properties do not require every authored action to run.
 *
 * Reach: `historyRegimes` reads each declared regime from the model as the
 * history replays. Every declared regime is required in every campaign by a
 * constructed history: `constructRegime` splices that regime's prefix of
 * legal actions (`regimeConstructions` in the session oracle) in front of a
 * generated history, so the rest stays random. The regime list types each
 * entry as a `ConstructedRegime`, so a declared regime without a construction
 * does not compile, and a construction that stops entering its regime fails
 * its campaign.
 *
 * Before this property moved to the oracle framework, each fixed campaign
 * required at least five of its random histories in each regime, and the
 * random campaign required none. A required state must not depend on the
 * seed (oracle framework, declared reach), so the regimes are required
 * through constructed histories instead. Each constructed history runs in
 * its own unit on 5 bases, the framework's default: the first five draws of
 * its own stream, each a different generated history behind the regime's
 * prefix, and each must enter the regime (register M, 2026-11-16, "N bases
 * per constructed history"). So every campaign, fixed or random, enters each
 * regime at least five times, the minimum the old fixed campaigns required.
 * The generated unit draws only from the arbitrary, with the unchanged
 * budget, so its own regime counts are measured and not required. The flat
 * property was two raw fast-check campaigns of 50 histories, fixed seed
 * 2220011 and random, with a sample test that required more than five
 * fixed-seed histories in each of its four regimes. It keeps its seed and
 * budget, and its constructed histories replace that sample test.
 */
for (const {
  productionPath,
  property: productionPathProperty,
  seed,
  runs,
  reach: states,
  fixed,
} of sessionProductionPaths) {
  oracleProperty<Array<SessionAction>, Array<OwedSessionRun>>({
    id: productionPathProperty,
    law: {
      statement: `A source read through the persisted wrapper gives what the same read gives on a bare Collection: on ${productionPath.name} histories, source reads after every action, consumer rows at the final checkpoint, and in the peer production paths the stored rows, agree with the session model.`,
      authority: `The sync metadata session oracle's laws and decisions (packages/db/tests/sync-metadata-session-oracle.ts header).`,
      limits: `Histories of 12 to 48 actions over two rows on one production path; restart and resume reads are outside it.`,
    },
    owns: [`src/persisted.ts`],
    histories: {
      arbitrary: sessionHistoryArbitrary(productionPath),
      runs,
      fixedSeeds: [seed],
      states,
      constructed: states.map((regime) => ({
        name: regime,
        enters: [regime],
        build: (generated) =>
          constructRegime(productionPath, regime, generated),
      })),
      ...(fixed === undefined ? {} : { fixed }),
    },
    model: (history) => [
      { path: productionPath.name, name: `history`, actions: history.length },
    ],
    driver: (history, observe) =>
      observeSessionRun(
        observe,
        { path: productionPath.name, name: `history`, actions: history.length },
        history,
        () =>
          runSessionHistory(productionPath, history, () =>
            createPersistedDriver(
              productionPath.seeds,
              productionPath.cached === true,
              productionPath.readHold === true,
              productionPath.peers === true,
              productionPath.fullRows === true,
              productionPath.onDemand === true,
            ),
          ),
      ),
    check: (_history, observations, owed) =>
      checkSessionRuns(observations, owed, { constructive: false }),
    reached: (history) =>
      [...historyRegimes(productionPath, history)].filter((regime) =>
        (states as ReadonlyArray<string>).includes(regime),
      ),
    calibrations: sessionRunCalibrations({ constructive: false }),
    timeout: 240_000,
  })
}

/**
 * Direct durability is a separate cut from this tab's metadata read. Each
 * generated batch crosses implicit keeps with explicit writes and updates
 * with flat/inner equal re-inserts, before and after named/unknown reloads.
 */
registerKeptMetadataDurabilityProperty({
  property: `sync-metadata-session.persisted-kept-metadata-durability`,
  runHistory: (history, productionPath) =>
    runSessionHistory(productionPath, history, () =>
      persistedSessionDriver(productionPath),
    ),
  owns: [`src/persisted.ts`],
  timeout: 240_000,
})

/**
 * Storage holds belong to this controlled receiver. The native schedule awaits
 * every durable commit separately and uses the same action-level comparison.
 *
 * History: the seed's narrowness and the number of inner re-inserts. Its plan
 * is the constructive batch of both seed metadata forms crossed with immediate
 * writes and writes queued behind a store hold, so every generated history is
 * the construction that enters all four declared states.
 */
const queuedRepairState = (bare: boolean, held: boolean) =>
  `${bare ? `bare` : `metadata`} seed: ${held ? `store hold` : `immediate`}`
const queuedRepairStates = [false, true].flatMap((bare) =>
  [false, true].map((held) => queuedRepairState(bare, held)),
)
type QueuedRepairBatch = ReturnType<typeof queuedMetadataRepairBatch>
const queuedRepairRuns = (batch: QueuedRepairBatch): Array<OwedSessionRun> =>
  batch.map(({ bare, held, history }) => ({
    path: persistedPeerGrammar.name,
    name: queuedRepairState(bare, held),
    actions: history.length,
  }))
oracleProperty<
  { narrow: boolean; repeats: number },
  Array<OwedSessionRun>,
  QueuedRepairBatch
>({
  id: `sync-metadata-session.persisted-queued-metadata-repair`,
  law: {
    statement: `A later explicit write repairs a wrong implicit durable keep: with both seed metadata forms, immediate or queued behind a store hold, durable metadata between queued commits and source reads agree with the session model at every checkpoint.`,
    authority: `Sync metadata session oracle decisions D9 and D18 (packages/db/tests/sync-metadata-session-oracle.ts, queuedMetadataRepairHistoriesArbitrary).`,
    limits: `The controlled persisted receiver on the peer production path; key 1 only.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    arbitrary: queuedMetadataRepairInputArbitrary,
    runs: 8,
    fixedSeeds: [2220031],
    states: queuedRepairStates,
    constructed: [
      {
        name: `both seed metadata forms, immediate and behind a store hold`,
        enters: queuedRepairStates,
        build: (input) => input,
      },
    ],
  },
  resolve: queuedMetadataRepairBatch,
  model: queuedRepairRuns,
  driver: async (batch, observe) => {
    for (const { bare, held, history } of batch)
      await observeSessionRun(
        observe,
        {
          path: persistedPeerGrammar.name,
          name: queuedRepairState(bare, held),
          actions: history.length,
        },
        history,
        () =>
          runSessionHistory(persistedPeerGrammar, history, () =>
            createPersistedDriver(true, true, false, true),
          ),
      )
  },
  check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
  reached: (_batch, trace) =>
    completedSessionRuns(trace).map((run) => run.name),
  calibrations: sessionRunCalibrations(),
  timeout: 120_000,
})

registerPeerMetadataObservationProperty({
  property: `sync-metadata-session.persisted-observed-peer-metadata`,
  owns: [`src/persisted.ts`],
  runHistory: (history, grammar) =>
    runSessionHistory(grammar, history, () =>
      createPersistedDriver(
        true,
        true,
        false,
        true,
        grammar.fullRows,
        grammar.onDemand,
      ),
    ),
})

/**
 * Read-hold durability, abandonment, and failed-load baseline recovery (#2341,
 * D4/D9/D18/D21/D22). Each batch runs through the controlled persisted driver
 * with durable metadata traces enabled on every unheld cut and at settlement.
 */
registerReadHoldDurabilityProperty({
  property: `sync-metadata-session.persisted-read-hold-durability`,
  owns: [`src/persisted.ts`],
  limits: `Controlled persisted receiver with two rows and one sync run.`,
  runHistory: (history, grammar, preloadDemand) =>
    runSessionHistory(grammar, history, () =>
      createPersistedDriver(
        true,
        true,
        true,
        false,
        false,
        true,
        preloadDemand,
      ),
    ),
  timeout: 120_000,
})

// Cleanup ends the first sync run, including its metadata seed authority.
// The next failed local read recovers metadata from the same durable row
// beneath the second run's buffered partial update (D4, D9, and D18).
const restartSeedStates = [`bare seed`, `metadata seed`, `no seed`] as const
type RestartSeedInput = {
  seed: (typeof restartSeedStates)[number]
  narrow: boolean
  repeats: number
}
type RestartSeedRun = {
  owed: OwedSessionRun
  history: Array<SessionAction>
}
const restartSeedHistory = fc.record({
  seed: fc.constantFrom(...restartSeedStates),
  narrow: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 3 }),
})
const restartReachLaw = `the selected seed and failed-read restart ran`
const reachedRestartSeeds = (
  trace: Parameters<typeof completedSessionRuns>[0],
) =>
  completedSessionRuns(trace)
    .slice(1)
    .flatMap((run) => run.facts ?? [])

function restartFacts(
  first: ReadonlyArray<SessionAction>,
  second: ReadonlyArray<SessionAction>,
): ReadonlyArray<string> {
  const hold = second[0]
  if (
    second.length < 5 ||
    hold?.type !== `hold` ||
    !hold.read ||
    !hold.readFails ||
    second[1]?.type !== `begin` ||
    second.at(-2)?.type !== `commit` ||
    second.at(-1)?.type !== `release` ||
    !second
      .slice(2, -2)
      .every(
        (action) =>
          action.type === `upsert` &&
          action.key === 1 &&
          action.forceUpdate === true &&
          !action.metadata,
      )
  )
    return []
  if (first.length === 0) return [`no seed`]
  const seed = first[0]
  return first.length === 1 && seed?.type === `seed` && seed.key === 1
    ? [seed.bare ? `bare seed` : `metadata seed`]
    : []
}

oracleProperty<RestartSeedInput, Array<OwedSessionRun>, Array<RestartSeedRun>>({
  id: `sync-metadata-session.persisted-restart-seed-metadata`,
  law: {
    statement: `A sync run's seed cannot prevent a later run of the same Collection from recovering durable row metadata after cleanup.`,
    authority: `Glossary cleanup and restart, and sync metadata session decisions D4, D9, and D18.`,
    limits: `Two sync runs of one on-demand Collection using a controlled persisted receiver. Run one supplies only a hydration seed. Native host restart and resume are outside this property.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    arbitrary: restartSeedHistory,
    runs: 12,
    fixedSeeds: [2_220_044],
    states: restartSeedStates,
    constructed: restartSeedStates.map((seed) => ({
      name: seed,
      enters: [seed],
      build: (history) => ({ ...history, seed }),
    })),
  },
  resolve: ({ seed, narrow, repeats }) => {
    const first: Array<SessionAction> =
      seed === `no seed`
        ? []
        : [{ type: `seed`, key: 1, bare: seed === `bare seed`, narrow }]
    const second: Array<SessionAction> = [
      { type: `hold`, read: true, readFails: true },
      { type: `begin` },
      ...Array.from({ length: repeats }, (): SessionAction => ({
        type: `upsert`,
        key: 1,
        metadata: false,
        forceUpdate: true,
      })),
      { type: `commit` },
      { type: `release` },
    ]
    return [
      { name: `before cleanup`, history: first },
      { name: seed, history: second },
    ].map(({ name, history }) => ({
      owed: {
        path: persistedReadUnhydratedGrammar.name,
        name,
        actions: history.length,
      },
      history,
    }))
  },
  model: (runs) => runs.map(({ owed }) => owed),
  driver: async (runs, observe) => {
    const driver = await createPersistedDriver(
      true,
      true,
      true,
      false,
      false,
      true,
      false,
    )
    for (const [index, { owed, history }] of runs.entries()) {
      // runSessionHistory ends the prior run via public Collection.cleanup().
      // The fresh model sees the same durable baseline in each run because
      // the first run writes only a hydration seed, which never reaches disk.
      await observeSessionRun(
        observe,
        owed,
        history,
        () =>
          runSessionHistory(
            persistedReadUnhydratedGrammar,
            history,
            async () => {
              if (index > 0) await driver.restart()
              return driver
            },
          ),
        () => (index > 0 ? restartFacts(runs[0]!.history, history) : []),
      )
    }
  },
  check: (_plan, trace, owed) => {
    const checked = checkSessionRuns(trace, owed)
    const state = owed[1]!.name
    return checked.kind !== `pass` || reachedRestartSeeds(trace).includes(state)
      ? checked
      : violation(`reach`, `missing ${state} at restart`, restartReachLaw)
  },
  reached: (_plan, trace) => reachedRestartSeeds(trace),
  calibrations: [
    ...sessionRunCalibrations(),
    {
      name: `rejects a bare seed label without a matching history`,
      law: restartReachLaw,
      difference: `missing bare seed at restart`,
      history: { constructed: `bare seed` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `run`) return entry
          const run = entry.value as SessionRun
          return run.name === `bare seed`
            ? { ...entry, value: { ...run, facts: [`no seed`] } }
            : entry
        }),
    },
  ],
  timeout: 120_000,
})

/**
 * Retired on-demand subsets validate already-accepted rows against storage
 * (`validationRows`), including rows kept out of `collection.base` by a core
 * hold. Peer deletes, updates, and metadata changes converge after release,
 * while metadata-free peer updates keep local metadata (D5/D9/D11/D15/D18).
 * A changed cached row becomes a source row under D15, while an unchanged
 * row stays a seed. A source insert of the same row tests D9 on both sides.
 */
type RetiredDemandBatch = ReturnType<typeof retiredDemandHeldRowBatch>
const retiredDemandConstruction = `every retired-demand core-held peer validation case`
const retiredDemandReachLaw = `every declared retired-demand state is reached`
const reachedRetiredDemandStates = (
  trace: Parameters<typeof completedSessionRuns>[0],
) =>
  completedSessionRuns(trace).flatMap((run) =>
    run.facts?.includes(run.name) ? [run.name] : [],
  )
const retiredDemandRuns = (batch: RetiredDemandBatch): Array<OwedSessionRun> =>
  batch.map(({ name, history }) => ({
    path: persistedPeerOnDemandGrammar.name,
    name,
    actions: history.length,
  }))
oracleProperty<number, Array<OwedSessionRun>, RetiredDemandBatch>({
  id: `sync-metadata-session.persisted-retired-demand-held-rows`,
  law: {
    statement: `Retired on-demand validation checks accepted rows against durable storage, including core-held rows. Observed changes apply after a hold releases. An equal source reinsert after validation keeps metadata only if the row belongs to the source, including when an unknown observation found it had changed.`,
    authority: `Sync metadata session oracle decisions D5, D9, D11, D15 and D18 (packages/db/tests/sync-metadata-session-oracle.ts).`,
    limits: `The controlled on-demand peer receiver with retired subset demand, with and without a core hold; one sync run.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    arbitrary: retiredDemandHeldRowInputArbitrary,
    runs: 8,
    fixedSeeds: [2220041],
    states: retiredDemandStates,
    constructed: [
      {
        name: retiredDemandConstruction,
        enters: retiredDemandStates,
        build: (repeats) => repeats,
      },
    ],
  },
  resolve: retiredDemandHeldRowBatch,
  model: retiredDemandRuns,
  driver: async (batch, observe) => {
    for (const { name, history } of batch)
      await observeSessionRun(
        observe,
        {
          path: persistedPeerOnDemandGrammar.name,
          name,
          actions: history.length,
        },
        history,
        () =>
          runSessionHistory(persistedPeerOnDemandGrammar, history, () =>
            createPersistedDriver(true, true, false, true, false, true, true),
          ),
        () => {
          const state = retiredDemandReached(history)
          return state === undefined ? [] : [state]
        },
      )
  },
  check: (_batch, trace, owed) => {
    const refinement = checkSessionRuns(trace, owed)
    if (refinement.kind !== `pass`) return refinement
    const entered = new Set(reachedRetiredDemandStates(trace))
    const missing = retiredDemandStates.filter((state) => !entered.has(state))
    return missing.length === 0
      ? refinement
      : violation(
          `reach`,
          `missing ${missing.join(`, `)}`,
          retiredDemandReachLaw,
        )
  },
  reached: (_batch, trace) => reachedRetiredDemandStates(trace),
  calibrations: [
    ...sessionRunCalibrations<number, RetiredDemandBatch>().map(
      (calibration) => ({
        ...calibration,
        history: { constructed: retiredDemandConstruction },
      }),
    ),
    {
      name: `a construction omits its changed-row reinsert premise`,
      law: retiredDemandReachLaw,
      difference: `observed changed row keeps metadata on equal source reinsert`,
      history: { constructed: retiredDemandConstruction },
      corrupt: (trace) => {
        const firstRun = trace.findIndex((entry) => entry.checkpoint === `run`)
        return trace.map((entry, index) =>
          index === firstRun
            ? { ...entry, value: { ...(entry.value as SessionRun), facts: [] } }
            : entry,
        )
      },
    },
  ],
  timeout: 120_000,
})

// Fixed regressions and peer replays, each replayed through the same
// production path, model, driver, and comparison as its generated campaign.
const fixedSessionHistories: Array<{
  name: string
  path: string
  history: ReadonlyArray<SessionAction>
}> = [
  {
    name: `keeps a held cursor visible after a later commit (store hold: false)`,
    path: persistedFlatGrammar.name,
    history: [
      { type: `hold`, store: false },
      { type: `begin` },
      { type: `collectionSet`, key: `cursor` },
      { type: `commit` },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
    ],
  },
  {
    name: `keeps a held cursor visible after a later commit (store hold: true)`,
    path: persistedFlatGrammar.name,
    history: [
      { type: `hold`, store: true },
      { type: `begin` },
      { type: `collectionSet`, key: `cursor` },
      { type: `commit` },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
    ],
  },
  // The reported path: once the wrapper has handed transactions to core and
  // core holds them, a read after a third transaction loses the earliest
  // write. A store hold keeps them in the wrapper's staging instead; that
  // neighbour passes on 30175be48.
  {
    name: `keeps a held write visible after a third transaction (store hold: false)`,
    path: persistedFlatGrammar.name,
    history: [
      { type: `hold`, store: false },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `commit` },
      { type: `begin` },
      { type: `commit` },
      { type: `begin` },
      { type: `collectionSet`, key: `cursor` },
      { type: `commit` },
    ],
  },
  // The reported path: once the wrapper has handed transactions to core and
  // core holds them, a read after a third transaction loses the earliest
  // write. A store hold keeps them in the wrapper's staging instead; that
  // neighbour passes on 30175be48.
  {
    name: `keeps a held write visible after a third transaction (store hold: true)`,
    path: persistedFlatGrammar.name,
    history: [
      { type: `hold`, store: true },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `commit` },
      { type: `begin` },
      { type: `commit` },
      { type: `begin` },
      { type: `collectionSet`, key: `cursor` },
      { type: `commit` },
    ],
  },
  // A source insert equal to a seeded row is still an insert: the source never
  // wrote the row, so it names the row's metadata and clears the seed's.
  {
    name: `clears a seed's metadata when the source inserts an equal row`,
    path: persistedSeedGrammar.name,
    history: [
      { type: `seed`, key: 1 },
      { type: `begin` },
      { type: `reinsert`, key: 1, metadata: false },
    ],
  },
  // An equal re-insert keeps metadata as an update does, without writing it,
  // so the latest seed still governs the row's metadata after it commits.
  {
    name: `lets a later seed replace metadata that an accepted re-insert kept`,
    path: persistedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `seed`, key: 1, bare: true },
      { type: `upsert`, key: 1, metadata: false },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `seed`, key: 1 },
      { type: `commit` },
      { type: `seed`, key: 1, bare: true },
    ],
  },
  // The same holds when the re-insert commits ahead of the enclosing
  // transaction whose row it re-inserted and lands on a seeded row.
  {
    name: `lets a later seed replace metadata that an inner re-insert kept`,
    path: persistedNestedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `seed`, key: 2 },
      { type: `upsert`, key: 2, metadata: false },
      { type: `begin` },
      { type: `reinsert`, key: 2, metadata: false },
      { type: `commit` },
      { type: `seed`, key: 2, bare: true },
    ],
  },
  // A persisted cache row is a seed (decision C), so a later DbClient seed
  // replaces its metadata until the source writes the metadata.
  {
    name: `lets a later seed replace a cached row's metadata`,
    path: persistedNestedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `seed`, key: 1, bare: true },
    ],
  },
  // An update without metadata keeps metadata, so the insert before it still
  // decides the row's metadata. When an inner transaction commits ahead and
  // changes the row that insert lands on, the insert clears the metadata.
  {
    name: `rejudges an enclosing re-insert that a later update kept`,
    path: persistedNestedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `upsert`, key: 1, metadata: false },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `commit` },
    ],
  },
  // Every insert without metadata in an enclosing transaction is re-judged
  // when an inner one commits ahead: an earlier re-insert that now lands on a
  // different row clears metadata, and a later equal re-insert keeps that.
  {
    name: `rejudges every enclosing re-insert of a key, not only the last`,
    path: persistedNestedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `insertOverSeed`, key: 1, metadata: false },
      { type: `commit` },
      { type: `begin` },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `commit` },
    ],
  },
  // An enclosing insert that cleared metadata can become an equal re-insert
  // of the row an inner transaction committed ahead; it then keeps the
  // metadata a seed supplied beneath.
  {
    name: `lets an enclosing clear become an equal re-insert after an inner commit`,
    path: persistedNestedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `insertOverSeed`, key: 1, metadata: false },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `begin` },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `seed`, key: 1 },
      { type: `commit` },
    ],
  },
  // A later seed beneath an open re-insert does not change its kind, but an
  // inner update that merges over that seed and commits ahead does: the
  // re-insert then lands on a different row and clears metadata (decision 10).
  {
    name: `lets an inner update merged over a later seed change an enclosing re-insert`,
    path: persistedNestedSeedGrammar.name,
    history: [
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `begin` },
      { type: `seed`, key: 1, bare: true },
      { type: `upsert`, key: 1, metadata: false },
      { type: `commit` },
    ],
  },
  // An inner transaction reads the open writes of the transactions it began
  // inside: one session reads all its open writes.
  {
    name: `reads an enclosing transaction's write inside a nested transaction`,
    path: persistedNestedGrammar.name,
    history: [{ type: `begin` }, { type: `rowSet`, key: 1 }, { type: `begin` }],
  },
  // An inner transaction's equal re-insert keeps the row's metadata. When it
  // commits ahead of the outer transaction whose row it re-inserted, it lands
  // where that row is absent; it is still the re-insert it was written as.
  {
    name: `keeps an inner re-insert's metadata when it commits ahead of the row it re-inserted`,
    path: persistedConflictGrammar.name,
    history: [
      { type: `begin` },
      { type: `rowSet`, key: 1 },
      { type: `commit` },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: false },
      { type: `begin` },
      { type: `reinsert`, key: 1, metadata: false },
      { type: `commit` },
    ],
  },
  // An insert without metadata clears the row's metadata, even inside the
  // transaction that set it (2026-10-05 rules).
  {
    name: `reads an insert's implicit metadata clear in the open transaction`,
    path: persistedFlatGrammar.name,
    history: [
      { type: `begin` },
      { type: `rowSet`, key: 2 },
      { type: `upsert`, key: 2, metadata: false },
    ],
  },
  ...peerReplays.map(([name, history]) => ({
    name: `replays: ${name}`,
    path: persistedPeerGrammar.name,
    history,
  })),
  ...peerFullReplays.map(([name, history]) => ({
    name: `replays under full rows: ${name}`,
    path: persistedPeerFullGrammar.name,
    history,
  })),
  // Fixed history found by the earlier raw persisted-peers-full random campaign
  // (seed 654774679; the native campaign draws other histories for that seed):
  // an outer transaction inserts over a bare seed and an inner equal re-insert
  // commits first. Its implicit metadata keep writes no metadata to storage;
  // the shared model judges source reads and the later unknown-author reload
  // separately under D9, D15 and D18. This uses the campaigns' model, driver,
  // and comparison.
  {
    name: `replays under full rows: keeps source metadata reads consistent across an inner re-insert and reload`,
    path: persistedPeerFullGrammar.name,
    history: seedReinsertReloadReplay,
  },
  ...peerOnDemandReplays.map(([name, history]) => ({
    name: `replays on demand: ${name}`,
    path: persistedPeerOnDemandGrammar.name,
    history,
  })),
  ...readSeedReplays.map(([name, history]) => ({
    name: `replays with reads and seeds: ${name}`,
    path: persistedReadSeedGrammar.name,
    history,
  })),
]

// The production paths that the fixed histories name.
const fixedSessionPaths = new Map(
  [
    persistedConflictGrammar,
    persistedFlatGrammar,
    persistedNestedGrammar,
    persistedNestedSeedGrammar,
    persistedPeerFullGrammar,
    persistedPeerGrammar,
    persistedPeerOnDemandGrammar,
    persistedReadSeedGrammar,
    persistedSeedGrammar,
  ].map((productionPath) => [productionPath.name, productionPath]),
)

oracleProperty({
  id: `sync-metadata-session.persisted-fixed`,
  law: {
    statement: `A source read through the persisted wrapper gives what the same read gives on a bare Collection, for each named fixed regression and peer replay on its production path: source reads after every action, consumer rows at the final checkpoint, and in the peer production paths the stored rows, agree with the session model.`,
    authority: `The sync metadata session oracle's laws and decisions (packages/db/tests/sync-metadata-session-oracle.ts header).`,
    limits: `The named histories below, each on one production path; restart and resume reads are outside them.`,
  },
  owns: [`src/persisted.ts`],
  histories: fixedSessionHistories,
  label: ({ name }) => name,
  resolve: ({ path, history }) => ({
    productionPath: fixedSessionPaths.get(path)!,
    history,
  }),
  model: ({ productionPath, history }) => [
    { path: productionPath.name, name: `history`, actions: history.length },
  ],
  driver: ({ productionPath, history }, observe) =>
    observeSessionRun(
      observe,
      { path: productionPath.name, name: `history`, actions: history.length },
      history,
      () =>
        runSessionHistory(productionPath, history, () =>
          createPersistedDriver(
            productionPath.seeds,
            productionPath.cached === true,
            productionPath.readHold === true,
            productionPath.peers === true,
            productionPath.fullRows === true,
            productionPath.onDemand === true,
          ),
        ),
    ),
  check: (_plan, observations, owed) =>
    checkSessionRuns(observations, owed, { constructive: false }),
  timeout: 240_000,
})

// The source can read queued metadata with or without an open transaction.
// An open write also takes precedence over a queued write of the same key.
const dependencyCuts = [
  `passive read before abort`,
  `read inside successor`,
  `read queued set from list`,
  `read queued delete from list`,
  `list excludes queued key`,
  `set before get`,
  `set before list`,
  `delete before list`,
] as const
// Row metadata reaches the same staged view through its own map, and its
// queued write needs its row in view (decision 23), so the queued writer also
// inserts that row. Row metadata has no list, so only the get cuts apply.
const rowDependencyCuts = [
  `passive read before abort`,
  `read inside successor`,
] as const
type MetadataDependency =
  | {
      cut: (typeof dependencyCuts)[number]
      rank: number
      layer: `collection`
    }
  | {
      cut: (typeof rowDependencyCuts)[number]
      rank: number
      layer: `row`
    }
const dependencyState = ({ cut, layer }: MetadataDependency) =>
  layer === `row` ? `row metadata: ${cut}` : cut
const dependencyLaw = `a transaction depends only on staged metadata it reads`

oracleProperty<MetadataDependency, unknown>({
  id: `sync-metadata-session.persisted-staged-dependency`,
  law: {
    statement: `A successor that uses a queued metadata value rejects when that writer aborts before acceptance. A passive read or an open write that replaces the queued value leaves the successor independent. Collection metadata get and list see the same replacement. List includes settled entries and returns no entries after the source retires.`,
    authority: `Sync metadata session decisions on the source's staged view and the abandonment of a write used by a later transaction; decision 21 (acceptance is the handoff to core) and decision 23 (row metadata needs its row) in 2026-10-22-sync-metadata-session.md.`,
    limits: `One controlled receiver, one held durable write, and one queued collection metadata write, or one queued row insert with its row metadata write, followed by a successor. Row metadata covers the passive and successor get cuts only.`,
  },
  owns: [
    `src/persisted.ts#markPendingMetadataDependency`,
    `src/persisted.ts#readStagedMetadata`,
    `src/persisted.ts#list`,
  ],
  histories: {
    arbitrary: fc.oneof(
      fc.record({
        cut: fc.constantFrom(...dependencyCuts),
        rank: fc.integer({ min: 1, max: 100 }),
        layer: fc.constant(`collection` as const),
      }),
      fc.record({
        cut: fc.constantFrom(...rowDependencyCuts),
        rank: fc.integer({ min: 1, max: 100 }),
        layer: fc.constant(`row` as const),
      }),
    ),
    fixedSeeds: [2_220_092],
    runs: 8,
    states: [
      ...dependencyCuts,
      ...rowDependencyCuts.map((cut) =>
        dependencyState({ cut, rank: 0, layer: `row` }),
      ),
    ],
    constructed: [
      ...dependencyCuts.map((cut) => ({
        name: cut,
        enters: [cut],
        build: (history: MetadataDependency): MetadataDependency => ({
          ...history,
          cut,
          layer: `collection`,
        }),
      })),
      ...rowDependencyCuts.map((cut) => {
        const name = dependencyState({ cut, rank: 0, layer: `row` })
        return {
          name,
          enters: [name],
          build: (history: MetadataDependency): MetadataDependency => ({
            ...history,
            cut,
            layer: `row`,
          }),
        }
      }),
    ],
  },
  // The prediction does not depend on the layer: a read of either layer's
  // queued write makes the reader depend on that writer.
  model: ({ cut, rank }) => {
    const dependent =
      cut === `read inside successor` || cut.startsWith(`read queued`)
    const ownSet = cut === `set before get` || cut === `set before list`
    const queuedDelete = cut === `read queued delete from list`
    const stored = ownSet
      ? `Replacement ${rank}`
      : queuedDelete
        ? `Stored`
        : undefined
    const readsQueuedSet =
      cut === `passive read before abort` || (dependent && !queuedDelete)
    const read = readsQueuedSet ? `Queued ${rank}` : ownSet ? stored : undefined
    const row = dependent
      ? undefined
      : {
          id: `next`,
          title:
            cut === `passive read before abort`
              ? `Independent`
              : (read ?? `Absent`),
        }
    return {
      read,
      baseList: [
        { key: `base`, value: `Stable` },
        ...(queuedDelete ? [{ key: `shared`, value: `Stored` }] : []),
      ],
      retiredList: [],
      predecessor: `AbortError`,
      successor: dependent ? `same rejection` : `fulfilled`,
      visible: row,
      durable: row,
      stored,
      status: dependent ? `crashed` : `ready`,
    }
  },
  driver: async (history, observe) => {
    const { cut, rank, layer } = history
    const adapter = createRecordingAdapter()
    adapter.collectionMetadata.set(`base`, `Stable`)
    const queuedDelete = cut === `read queued delete from list`
    if (queuedDelete) adapter.collectionMetadata.set(`shared`, `Stored`)
    const apply = adapter.applyCommittedTx.bind(adapter)
    const firstWrite = createEventGate()
    const release = createEventGate()
    let first = true
    adapter.applyCommittedTx = async (...args) => {
      if (first) {
        first = false
        firstWrite.resolve()
        await release.promise
      }
      await apply(...args)
    }
    let source!: TodoSyncParams
    const collection = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: `staged-dependency-${rank}`,
        getKey: (row) => row.id,
        sync: {
          sync: (controls) => {
            source = controls
            controls.markReady()
          },
        },
        persistence: { adapter },
      }),
    )
    const abort = new AbortController()
    const receipts: Array<Promise<void>> = []
    const receive = (signal?: AbortSignal) => {
      const receipt = Promise.resolve(source.commit(signal)).then(
        () => undefined,
      )
      void receipt.catch(() => undefined)
      receipts.push(receipt)
      return receipt
    }
    try {
      await collection.preload()
      source.begin()
      source.write({
        type: `insert`,
        value: { id: `gate`, title: `Durability gate` },
      })
      const gate = receive()
      await atPersistedOracleCheckpoint(
        firstWrite.promise,
        `first write reached storage`,
      )

      const metadata = source.metadata!.collection
      const baseList = metadata.list()
      source.begin()
      if (layer === `row`) {
        source.write({
          type: `insert`,
          value: { id: `shared`, title: `Shared` },
        })
        source.metadata!.row.set(`shared`, `Queued ${rank}`)
      } else if (queuedDelete) metadata.delete(`shared`)
      else metadata.set(`shared`, `Queued ${rank}`)
      const predecessor = receive(abort.signal)

      const passive = cut === `passive read before abort`
      if (!passive) source.begin()
      if (cut === `set before get` || cut === `set before list`)
        metadata.set(`shared`, `Replacement ${rank}`)
      if (cut === `delete before list`) metadata.delete(`shared`)
      const read =
        layer === `row`
          ? source.metadata!.row.get(`shared`)
          : cut === `list excludes queued key`
            ? metadata.list(`other`).at(0)?.value
            : cut.endsWith(`list`)
              ? metadata.list(`shared`).at(0)?.value
              : metadata.get(`shared`)
      if (passive) source.begin()
      source.write({
        type: `insert`,
        value: {
          id: `next`,
          title: passive ? `Independent` : String(read ?? `Absent`),
        },
      })
      const successor = receive()
      abort.abort()
      release.resolve()
      await gate
      const [before, after] = await Promise.allSettled([predecessor, successor])
      observe(`staged metadata dependency reached`, dependencyState(history))
      const outcome = {
        read,
        baseList,
        predecessor:
          before.status === `rejected` && before.reason instanceof Error
            ? before.reason.name
            : before.status,
        successor:
          after.status === `rejected` &&
          before.status === `rejected` &&
          after.reason === before.reason
            ? `same rejection`
            : after.status,
        visible: collection.base.get(`next`),
        durable: adapter.rows.get(`next`),
        stored:
          layer === `row`
            ? adapter.rowMetadata.get(`shared`)
            : adapter.collectionMetadata.get(`shared`),
        status: collection.status,
      }
      await collection.cleanup()
      observe(`staged metadata dependency settlement`, {
        ...outcome,
        retiredList: metadata.list(),
      })
    } catch (error) {
      observe(`staged metadata dependency settlement`, {
        readFailure: error instanceof Error ? error.name : String(error),
      })
    } finally {
      release.resolve()
      await Promise.allSettled(receipts)
      await collection.cleanup()
    }
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `staged metadata dependency reached`
        ? [value as string]
        : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `staged metadata dependency settlement`,
      dependencyLaw,
      trace.find(
        ({ checkpoint }) =>
          checkpoint === `staged metadata dependency settlement`,
      )?.value,
      expected,
    ) ?? pass,
  calibrations: [
    // A suffix that read the aborted writer's queued row metadata built its
    // row from a value that never happened. It cannot apply as independent.
    {
      name: `a successor that read queued row metadata cannot outlive its aborted writer`,
      history: {
        constructed: dependencyState({
          cut: `read inside successor`,
          rank: 0,
          layer: `row`,
        }),
      },
      law: dependencyLaw,
      corrupt: (trace, { rank }) =>
        trace.map((entry) =>
          entry.checkpoint === `staged metadata dependency settlement`
            ? {
                ...entry,
                value: {
                  ...(entry.value as Record<string, unknown>),
                  successor: `fulfilled`,
                  visible: { id: `next`, title: `Queued ${rank}` },
                  durable: { id: `next`, title: `Queued ${rank}` },
                  status: `ready`,
                },
              }
            : entry,
        ),
    },
  ],
})
