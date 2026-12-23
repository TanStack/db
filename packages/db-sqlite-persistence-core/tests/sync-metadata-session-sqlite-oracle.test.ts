// @vitest-environment node
/**
 * This oracle owns what a sync source reads back through SQLite persistence:
 * its rows, row metadata and collection metadata, checked at each session
 * checkpoint on the eager, full and on-demand peer production paths. It owns
 * `src/persisted.ts` and `src/sqlite-core-adapter.ts`, and for peer notices
 * `BroadcastCollectionCoordinator.publishCommittedTx` and
 * `SQLiteCorePersistenceAdapter.applyCommittedTxInternal`.
 *
 * ```ts
 * metadata.row.get(key)        // → what the same read gives on a bare Collection, on every peer production path
 *                              // → in a fresh on-demand Collection on another connection, the first committed row metadata, before the next source commit
 * metadata.collection.get(key) // → in that fresh Collection, the first committed collection metadata
 * metadata.row.get(key)        // → in a receiving source after a peer's named notice, the peer's committed row metadata, sets and clears included
 * ```
 *
 * The laws, decisions and model belong to
 * `packages/db/tests/sync-metadata-session-oracle.ts`; this file runs them
 * through `createSQLiteDriver` over native SQLite. The generated campaigns
 * for the seed/re-insert/reload replay, kept-metadata durability, observed
 * peer metadata and read-hold durability come from
 * `sync-metadata-session-campaign-oracle.ts`. Two laws are this file's own.
 * A fresh on-demand Collection on a separate SQLite connection restores the
 * first committed row, row metadata and collection metadata before the next
 * source commit begins (SQLite persistence guide, "Persistence retains source
 * data and metadata"; decisions D9, D12, D17 and D18). A receiving source
 * reads a peer's committed row metadata after the named notice, and the replay
 * delta carries the same metadata writes, including sets and clears on a
 * PersistedTx row mutation (decisions D9, D11 and D18).
 *
 * Limits: one process with file-backed Node SQLite; for the restore, one
 * buffered partial update, one fresh subscription and a later repair, with a
 * fresh source that supplies no rows; for peer notices, two real coordinators
 * and an eager or undemanded on-demand receiver.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import {
  absentMarker,
  cachedMetadata,
  createSessionModel,
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
  persistedReadSeedGrammar,
  planAction,
  runSessionHistory,
  seedReinsertReloadReplay,
} from '../../db/tests/sync-metadata-session-oracle'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import {
  registerKeptMetadataDurabilityProperty,
  registerPeerMetadataObservationProperty,
  registerReadHoldDurabilityProperty,
  registerSeedReinsertReloadProperty,
} from './sync-metadata-session-campaign-oracle'
import {
  PersistedOperationFailed,
  createSQLiteDriver,
  restoreMetadataKey,
  runSQLiteSessionWithRestore,
} from './sync-metadata-session-sqlite-driver'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
} from './sync-metadata-session-runs'
import type { OwedSessionRun } from './sync-metadata-session-runs'
import type { PersistedTx } from '../src'
import type { RestoredSessionValues } from './sync-metadata-session-sqlite-driver'
import type {
  SessionAction,
  SessionGrammar,
} from '../../db/tests/sync-metadata-session-oracle'

const productionPaths = [
  persistedPeerGrammar,
  persistedPeerFullGrammar,
  persistedPeerOnDemandGrammar,
]
async function check(
  history: ReadonlyArray<SessionAction>,
  productionPath: SessionGrammar,
) {
  return runSessionHistory(productionPath, history, () =>
    createSQLiteDriver(productionPath),
  )
}
// The seed/re-insert/reload replay through SQLite on each peer production
// path, with the model, driver, and comparison of the generated campaigns.
oracleProperty({
  id: `sync-metadata-session.sqlite-seed-reinsert-reload-replay`,
  law: {
    statement: `A source read through SQLite persistence gives what the same read gives on a bare Collection for the seed/re-insert/reload replay on every peer production path.`,
    authority: `The sync metadata session oracle's laws and decisions (packages/db/tests/sync-metadata-session-oracle.ts header).`,
    limits: `The one named replay on the three peer production paths.`,
  },
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  histories: productionPaths.map(({ name }) => name),
  label: (name) =>
    `receives the seed/re-insert/reload replay through SQLite (${name})`,
  resolve: (name) => ({
    productionPath: productionPaths.find((path) => path.name === name)!,
  }),
  model: ({ productionPath }) => [
    {
      path: productionPath.name,
      name: `history`,
      actions: seedReinsertReloadReplay.length,
    },
  ],
  driver: ({ productionPath }, observe) =>
    observeSessionRun(
      observe,
      {
        path: productionPath.name,
        name: `history`,
        actions: seedReinsertReloadReplay.length,
      },
      seedReinsertReloadReplay,
      () => check(seedReinsertReloadReplay, productionPath),
    ),
  check: (_plan, observations, owed) =>
    checkSessionRuns(observations, owed, { constructive: false }),
  timeout: 240_000,
})

// The peer action asserts actual requiresFullReload delivery before the
// shared comparison passes; the property changes no host premise.
registerSeedReinsertReloadProperty({
  property: `sync-metadata-session.sqlite-seed-reinsert-reload`,
  runHistory: check,
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
})

/**
 * Direct durability is a separate cut from this tab's metadata read. Each
 * generated batch crosses implicit keeps with explicit writes and updates
 * with flat/inner equal re-inserts, before and after named/unknown reloads.
 *
 * The on-demand production path also reaches a host fact: a completed run
 * whose recovery crossed a cached prior-run version (row version 0 to 2 or
 * later) without replay details. Every on-demand run of every batch reaches
 * it, so the batch construction enters it too.
 */
const recoveryState = `on-demand: cached prior-run version crossed without replay details`
registerKeptMetadataDurabilityProperty({
  property: `sync-metadata-session.sqlite-kept-metadata-durability`,
  runHistory: check,
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  extraStates: [recoveryState],
  extraReached: (productionPath, result) =>
    productionPath.onDemand &&
    result.recoveryInputs.some(
      (input) => input.fromRowVersion === 0 && input.latestRowVersion >= 2,
    )
      ? [recoveryState]
      : [],
  timeout: 240_000,
})

registerPeerMetadataObservationProperty({
  property: `sync-metadata-session.sqlite-observed-peer-metadata`,
  owns: [`src/persisted.ts`],
  runHistory: (history, grammar) =>
    runSessionHistory(grammar, history, () => createSQLiteDriver(grammar)),
})

/**
 * Native SQLite receiving witness for read-hold durability, abandonment, and
 * failed-load baseline recovery (#2341, D4/D9/D18/D21/D22). Shares the exact
 * model, histories, and durable metadata trace comparison with the controlled
 * receiver.
 */
registerReadHoldDurabilityProperty({
  property: `sync-metadata-session.sqlite-read-hold-durability`,
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  limits: `One-process native node:sqlite with BrowserCollectionCoordinator; two rows, one sync run. With no initial demand, the first source notice can trigger unknown-authorship recovery before the late seed.`,
  runHistory: (history, grammar, preloadDemand) =>
    runSessionHistory(grammar, history, () =>
      createSQLiteDriver(grammar, { preloadDemand }),
    ),
  bases: 1,
  constructionName: `native SQLite read-hold application, abandonment, and failed-load baseline recovery`,
  timeout: 240_000,
})

/**
 * A fresh Collection must restore the committed row and metadata while the
 * writer has no later commit to read. A later repair in the same history can
 * otherwise make the final state agree even when the first restore was wrong.
 */
const restoreModes = [
  {
    name: `kept row metadata, absent collection metadata`,
    row: false,
    collection: false,
  },
  {
    name: `written row metadata, absent collection metadata`,
    row: true,
    collection: false,
  },
  {
    name: `kept row metadata, written collection metadata`,
    row: false,
    collection: true,
  },
  { name: `written row and collection metadata`, row: true, collection: true },
] as const
const restoreLaw = `a fresh Collection restores the committed row and metadata`
const restoreCut = `fresh Collection before the repair`
const restoreInput = fc.record({
  mode: fc.constantFrom(...restoreModes),
  repeats: fc.integer({ min: 1, max: 3 }),
})
const restoreFields = [`row`, `rowMetadata`, `collectionMetadata`] as const

type RestoreInput = { mode: (typeof restoreModes)[number]; repeats: number }
type RestorePlan = {
  firstCommit: Array<SessionAction>
  history: Array<SessionAction>
  owed: OwedSessionRun
}
type RestoreModel = { owed: OwedSessionRun; restored: RestoredSessionValues }

function restoredMode(firstCommit: ReadonlyArray<SessionAction>) {
  const row = firstCommit.some(
    (action) => action.type === `upsert` && action.metadata,
  )
  const collection = firstCommit.some(
    (action) => action.type === `collectionSet`,
  )
  return restoreModes.find(
    (entry) => entry.row === row && entry.collection === collection,
  )?.name
}

oracleProperty<RestoreInput, RestoreModel, RestorePlan>({
  id: `sync-metadata-session.sqlite-fresh-restore-before-repair`,
  law: {
    statement: `A fresh on-demand Collection on a separate SQLite connection restores the first committed row, row metadata and collection metadata before the next source commit begins.`,
    authority: `SQLite persistence guide, “Persistence retains source data and metadata”; sync metadata session decisions D9, D12, D17, and D18.`,
    limits: `A file-backed Node SQLite cache. One buffered partial update transaction, one fresh subscription, and a later repair to the same row and collection metadata. One process, two SQLite connections. The fresh source supplies no rows.`,
  },
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  histories: {
    arbitrary: restoreInput,
    fixedSeeds: [2_220_046],
    runs: 8,
    states: restoreModes.map(({ name }) => name),
    constructed: restoreModes.map((mode) => ({
      name: mode.name,
      enters: [mode.name],
      build: (input) => ({ ...input, mode }),
    })),
  },
  resolve: ({ mode, repeats }) => {
    const firstCommit: Array<SessionAction> = [
      { type: `begin` },
      ...Array.from({ length: repeats }, (): SessionAction => ({
        type: `upsert`,
        key: 1,
        metadata: mode.row,
      })),
      ...(mode.collection
        ? [{ type: `collectionSet`, key: restoreMetadataKey } as const]
        : []),
      { type: `commit` },
    ]
    const history: Array<SessionAction> = [
      { type: `hold`, read: true },
      ...firstCommit,
      { type: `release` },
      { type: `begin` },
      { type: `upsert`, key: 1, metadata: true },
      { type: `collectionSet`, key: restoreMetadataKey },
      { type: `commit` },
    ]
    return {
      firstCommit,
      history,
      owed: {
        path: persistedReadSeedGrammar.name,
        name: mode.name,
        actions: history.length,
      },
    }
  },
  model: ({ firstCommit, owed }) => {
    // At the restore point the read hold has drained the first commit.
    // The independent session model can evaluate that committed prefix
    // immediately. Index zero belongs to the hold in the authored history.
    const model = createSessionModel(persistedReadSeedGrammar)
    for (const [step, action] of firstCommit.entries())
      planAction(model, action, { s: step + 1 })
    return {
      owed,
      restored: {
        row: model.storedRows()[1],
        rowMetadata: model.storedRowMetadata()[1],
        // This prefix has one committed frame and no collection metadata
        // seeds. Its explicit collection metadata is also the durable value.
        collectionMetadata: model.observe().collection[restoreMetadataKey],
      },
    }
  },
  driver: ({ history, owed }, observe) =>
    observeSessionRun(observe, owed, history, () =>
      runSQLiteSessionWithRestore(history, (values) =>
        observe(restoreCut, values),
      ),
    ),
  check: ({ firstCommit }, trace, { restored, owed }) => {
    const snapshots = trace.filter(
      ({ checkpoint }) => checkpoint === restoreCut,
    )
    if (snapshots.length !== 1)
      return violation(
        restoreCut,
        `expected one fresh restore, saw ${snapshots.length}`,
        restoreLaw,
      )
    const observed = snapshots[0]!.value as RestoredSessionValues
    for (const field of restoreFields) {
      if (!isDeepStrictEqual(observed[field], restored[field]))
        return violation(restoreCut, `wrong ${field}`, restoreLaw, {
          expected: restored[field],
          actual: observed[field],
        })
    }
    const session = checkSessionRuns(trace, [owed])
    if (session.kind !== `pass`) return session
    const mode = restoredMode(firstCommit)
    return mode === owed.name
      ? session
      : violation(
          restoreCut,
          `expected ${owed.name}, reached ${mode}`,
          restoreLaw,
        )
  },
  reached: ({ firstCommit }, trace) => {
    // Count the completed history with its public restore, using the writes
    // that ran to determine which metadata regime it exercised.
    if (
      !trace.some(({ checkpoint }) => checkpoint === restoreCut) ||
      completedSessionRuns(trace).length !== 1
    )
      return []
    const mode = restoredMode(firstCommit)
    return mode ? [mode] : []
  },
  calibrations: [
    ...restoreFields.map((field) => ({
      name: `rejects a restored ${field} that the next commit repairs`,
      law: restoreLaw,
      difference: `wrong ${field}`,
      history: { constructed: restoreModes[0].name },
      corrupt: (trace: Parameters<typeof completedSessionRuns>[0]) =>
        trace.map((entry) =>
          entry.checkpoint === restoreCut
            ? {
                ...entry,
                value: {
                  ...(entry.value as RestoredSessionValues),
                  [field]: { corrupt: true },
                },
              }
            : entry,
        ),
    })),
    {
      name: `rejects a run without the fresh restore`,
      law: restoreLaw,
      difference: `expected one fresh restore, saw 0`,
      history: { constructed: restoreModes[0].name },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== restoreCut),
    },
  ],
  timeout: 120_000,
})

/**
 * A receiving source reads metadata named by a committed peer write (D11).
 * PersistedTx can name a set or a clear on its row mutation. An explicit
 * rowMetadataMutations entry for that key takes precedence in SQLite. A
 * later row deletion clears metadata and drops an earlier inline write.
 * A named notice can deliver metadata to a source before any query demands
 * its row. That source cannot recover the metadata by reloading its row.
 */
const peerWriteModes = [
  `row-only update`,
  `row-only delete`,
  `inline set`,
  `inline set without demand`,
  `inline clear`,
  `inline set with an empty explicit list`,
  `inline set followed by row delete`,
  `explicit override`,
] as const
type PeerWriteHistory = { mode: (typeof peerWriteModes)[number]; value: number }
type PeerWriteExpected = {
  value: unknown
  writes: PersistedTx[`rowMetadataMutations`]
}
const peerWriteLaw = `a committed peer notice carries its row metadata changes`

oracleProperty<PeerWriteHistory, PeerWriteExpected>({
  id: `sync-metadata-session.sqlite-coordinator-inline-metadata`,
  law: {
    statement: `A receiving source reads a peer's committed row metadata after the named notice. The replay delta carries the same metadata writes, including sets and clears supplied on a PersistedTx row mutation.`,
    authority: `Sync metadata session decisions D9, D11 and D18, and the PersistedTx row mutation contract.`,
    limits: `Two real Node SQLite coordinators and an eager or undemanded on-demand receiver. An update of an existing row with inline and explicit metadata writes, optionally followed by a delete, and row-only updates and deletes.`,
  },
  owns: [
    `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.publishCommittedTx`,
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.applyCommittedTxInternal`,
  ],
  histories: {
    arbitrary: fc.record({
      mode: fc.constantFrom(...peerWriteModes),
      value: fc.integer({ min: -100, max: 100 }),
    }),
    fixedSeeds: [2_220_048],
    runs: 8,
    states: peerWriteModes,
    constructed: peerWriteModes.map((mode) => ({
      name: mode,
      enters: [mode],
      build: (input) => ({ ...input, mode }),
    })),
    fixed: [
      {
        name: `a named notice carries metadata set on a row mutation`,
        history: { mode: `inline set`, value: 0 },
      },
      {
        name: `a replay delta carries metadata cleared on a row mutation`,
        history: { mode: `inline clear`, value: 0 },
      },
    ],
  },
  model: ({ mode, value }) => {
    if (mode === `row-only update`) return { value: cachedMetadata, writes: [] }
    if (
      mode === `row-only delete` ||
      mode === `inline set followed by row delete`
    )
      return { value: absentMarker, writes: [] }
    if (mode === `inline clear`)
      return { value: absentMarker, writes: [{ type: `delete`, key: 1 }] }
    const metadata =
      mode === `explicit override` ? { explicit: value } : { inline: value }
    return {
      value: metadata,
      writes: [{ type: `set`, key: 1, value: metadata }],
    }
  },
  driver: async ({ mode, value }, observe) => {
    let driver: Awaited<ReturnType<typeof createSQLiteDriver>> | undefined
    try {
      const noDemand = mode === `inline set without demand`
      driver = noDemand
        ? await createSQLiteDriver(persistedPeerOnDemandGrammar, {
            preloadDemand: false,
            recordRecoveryInputs: false,
          })
        : await createSQLiteDriver(persistedPeerGrammar)
      if (noDemand) {
        await driver.writeThroughPeerCoordinator({
          mutations: [{ type: `insert`, key: 2, value: { id: 2, v: value } }],
        })
        if (driver.observe().base[1] !== absentMarker)
          throw new Error(`the receiving source already read the test row`)
      }
      const write: PersistedTx[`mutations`][number] = {
        type: `update`,
        key: 1,
        value: { id: 1, v: { updated: value } },
        ...(mode === `row-only update` ? {} : { metadataChanged: true }),
        ...(mode !== `inline clear` && mode !== `row-only update`
          ? { metadata: { inline: value } }
          : {}),
      }
      const deletion = { type: `delete`, key: 1, value: write.value } as const
      const replay = await driver.writeThroughPeerCoordinator({
        mutations:
          mode === `inline set followed by row delete`
            ? [write, deletion]
            : mode === `row-only delete`
              ? [deletion]
              : [write],
        rowMetadataMutations:
          mode === `explicit override`
            ? [{ type: `set`, key: 1, value: { explicit: value } }]
            : mode === `inline set with an empty explicit list`
              ? []
              : undefined,
      })
      observe(`mode`, mode)
      observe(`durable row metadata`, driver.storedRowMetadata?.()[1])
      observe(`receiving source metadata`, driver.observe().rowMetadata[1])
      observe(`metadata in the replay delta`, replay)
    } catch (error) {
      if (!(error instanceof PersistedOperationFailed)) throw error
      observe(`persistence error`, error.message)
    } finally {
      await driver?.cleanup()
    }
  },
  check: ({ mode }, trace, expected) => {
    const rejection = trace.find(
      ({ checkpoint }) => checkpoint === `persistence error`,
    )
    if (rejection)
      return violation(
        rejection.checkpoint,
        `a valid persisted transaction failed to commit or replay`,
        peerWriteLaw,
        { actual: rejection.value, expected: undefined },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === `mode` && value === mode,
      )
    )
      return violation(
        `peer write`,
        `the requested peer write did not run`,
        peerWriteLaw,
      )
    for (const checkpoint of [
      `durable row metadata`,
      `receiving source metadata`,
    ]) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (!isDeepStrictEqual(actual, expected.value))
        return violation(
          checkpoint,
          `the metadata differs from the committed peer write`,
          peerWriteLaw,
          { actual, expected: expected.value },
        )
    }
    const actual = trace.find(
      (entry) => entry.checkpoint === `metadata in the replay delta`,
    )?.value
    return isDeepStrictEqual(actual, expected.writes)
      ? pass
      : violation(
          `metadata in the replay delta`,
          `the replay drops a committed metadata write`,
          peerWriteLaw,
          { actual, expected: expected.writes },
        )
  },
  reached: (_plan, trace) =>
    trace
      .filter(({ checkpoint }) => checkpoint === `mode`)
      .map(({ value }) => value as string),
  calibrations: [
    {
      name: `rejects a failed response to a valid peer transaction`,
      history: { constructed: `row-only delete` },
      law: peerWriteLaw,
      difference: `a valid persisted transaction failed to commit or replay`,
      corrupt: () => [
        { checkpoint: `persistence error`, value: `unexpected error` },
      ],
    },
    {
      name: `rejects a receiver that missed the inline write`,
      history: { constructed: `inline set` },
      law: peerWriteLaw,
      difference: `the metadata differs from the committed peer write`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `receiving source metadata`
            ? { ...entry, value: cachedMetadata }
            : entry,
        ),
    },
    {
      name: `rejects a replay delta that drops the inline write`,
      history: { constructed: `inline set` },
      law: peerWriteLaw,
      difference: `the replay drops a committed metadata write`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `metadata in the replay delta`
            ? { ...entry, value: [] }
            : entry,
        ),
    },
  ],
  timeout: 120_000,
})
