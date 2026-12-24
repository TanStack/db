// @vitest-environment node
/**
 * This oracle owns what happens to sync metadata written for a row that is
 * missing in this sync run, checked on source reads and durable metadata at
 * each completed commit and after a named peer notice. It owns
 * `src/persisted.ts`, and `src/sqlite-core-adapter.ts` on the SQLite receiver.
 *
 * ```ts
 * begin(); write({ type: 'update', value }); begin(); write({ type: 'delete', key }); metadata.row.set(key, m); commit(); commit() // → the set writes nothing; the outer update recreates the row without metadata
 * metadata.row.set(key, m) // → lands in durable storage, not in the view, when storage holds the row and this tab's view lacks it
 * peer.begin(); peer.write({ type: 'update', value }); peer.commit() // → keeps the row's metadata
 * peer.begin(); peer.metadata.row.set(key, m); peer.commit()         // → replaces it
 * write({ type: 'delete', key }) or truncate() from the source       // → clears it
 * ```
 *
 * On the SQLite receiver, `peer` is the sync source of a second Collection on
 * the same database, and its commit reaches this one as a named notice; the
 * persisted receiver emits the same named notice from its coordinator harness.
 * Both receivers use the session oracle's model and comparison for row
 * metadata that exists only with its row (decision 23, with D9/D18). An
 * enclosing write that lands, in commit order, after an inner delete writes no
 * metadata, and a recreation without metadata revives none. Reads and durable
 * metadata are compared at each completed commit, then after a named peer
 * notice. Core holds vary application without delaying durability. This is
 * one sync run; restart and intermediate SQL statements are outside it.
 *
 * History: the number of times the missing row's metadata is written. Its
 * plan is the constructive batch of `missingRowMetadataCases`, which holds
 * every case, so every generated history is the construction that enters
 * every declared state: each case on each production path, completed without
 * a mismatch and with every authored action run.
 */
import fc from 'fast-check'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  missingRowMetadataBatch,
  missingRowMetadataRepeatsArbitrary,
  persistedPeerFullGrammar,
  persistedPeerGrammar,
  persistedPeerOnDemandGrammar,
  runSessionHistory,
} from '../../db/tests/sync-metadata-session-oracle'
import { createPersistedDriver } from './sync-metadata-session-persisted-driver'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
import {
  checkSessionRuns,
  completedSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
} from './sync-metadata-session-runs'
import type {
  SessionAction,
  SessionGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import type { OwedSessionRun } from './sync-metadata-session-runs'

const productionPaths = [
  persistedPeerGrammar,
  persistedPeerFullGrammar,
  persistedPeerOnDemandGrammar,
]
const state = (productionPathName: string, name: string) =>
  `${productionPathName}: ${name}`
/**
 * The boundaries the law needs, written out rather than read from the
 * grammar, so a grammar that drops or renames a case fails reach instead of
 * shrinking the claim. Each metadata write lands immediately or behind a core
 * hold, and either keeps or writes metadata; committed sets drop before a
 * recreation and after a source truncate; then each governing effect (named
 * peer row, update, metadata, unknown writes, peer and source deletes, and a
 * source truncate) meets the missing row's metadata. A reached run outside
 * this list fails as an undeclared state.
 */
const missingRowBoundaries = [
  `immediate: kept`,
  `immediate: explicit`,
  `core held: kept`,
  `core held: explicit`,
  `committed sets dropped before recreation: immediate`,
  `committed sets dropped before recreation: core held`,
  `after source truncate: immediate`,
  `after source truncate: core held`,
  `peer row replaces metadata`,
  `peer row update keeps metadata`,
  `peer metadata replaces metadata`,
  `unknown writes replace metadata`,
  `peer delete clears metadata`,
  `source delete clears metadata`,
  `source truncate clears metadata`,
]
const states = productionPaths.flatMap((productionPath) =>
  missingRowBoundaries.map((name) => state(productionPath.name, name)),
)
type Batch = ReturnType<typeof missingRowMetadataBatch>
const owedRuns = (batch: Batch): Array<OwedSessionRun> =>
  productionPaths.flatMap((productionPath) =>
    batch.map(({ name, history }) => ({
      path: productionPath.name,
      name,
      actions: history.length,
    })),
  )

const runMissingRowBatch = async (
  host: `persisted` | `sqlite`,
  batch: Batch,
  observe: Parameters<
    Parameters<
      typeof oracleProperty<number, Array<OwedSessionRun>, Batch>
    >[0][`driver`]
  >[1],
) => {
  for (const productionPath of productionPaths)
    for (const { name, history } of batch)
      await observeSessionRun(
        observe,
        { path: productionPath.name, name, actions: history.length },
        history,
        () =>
          runSessionHistory(productionPath, history, () =>
            host === `sqlite`
              ? createSQLiteDriver(productionPath)
              : createPersistedDriver(
                  true,
                  true,
                  false,
                  true,
                  productionPath.fullRows,
                  productionPath.onDemand,
                ),
          ),
      )
}

oracleProperty<number, Array<OwedSessionRun>, Batch>({
  id: `sync-metadata-session.persisted-missing-row-metadata`,
  law: {
    statement: `Row metadata exists only with its row: a metadata write that lands where its row is missing writes nothing, a recreation without metadata revives none, named metadata-free peer updates keep it, named metadata writes replace it, unknown writes follow D15, and source deletes and truncates clear it. Source reads and durable metadata agree with the session model at every checkpoint (persisted receiver).`,
    authority: `Sync metadata session oracle decisions D5, D9, D11, D15, D18 and 23 (packages/db/tests/sync-metadata-session-oracle.ts).`,
    limits: `One sync run per history over the three peer production paths; restart and intermediate SQL statements are outside it.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    arbitrary: missingRowMetadataRepeatsArbitrary,
    runs: 8,
    fixedSeeds: [2220037],
    states,
    constructed: [
      {
        name: `every missing-row case on every production path`,
        enters: states,
        build: (repeats) => repeats,
      },
    ],
  },
  resolve: missingRowMetadataBatch,
  model: owedRuns,
  driver: (batch, observe) => runMissingRowBatch(`persisted`, batch, observe),
  check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
  reached: (_batch, trace) =>
    completedSessionRuns(trace).map((run) => state(run.path, run.name)),
  calibrations: sessionRunCalibrations(),
  timeout: 240_000,
})

oracleProperty<number, Array<OwedSessionRun>, Batch>({
  id: `sync-metadata-session.sqlite-missing-row-metadata`,
  law: {
    statement: `Row metadata exists only with its row: a metadata write that lands where its row is missing writes nothing, a recreation without metadata revives none, named metadata-free peer updates keep it, named metadata writes replace it, unknown writes follow D15, and source deletes and truncates clear it. Source reads and durable metadata agree with the session model at every checkpoint (sqlite receiver).`,
    authority: `Sync metadata session oracle decisions D5, D9, D11, D15, D18 and 23 (packages/db/tests/sync-metadata-session-oracle.ts).`,
    limits: `One sync run per history over the three peer production paths; restart and intermediate SQL statements are outside it.`,
  },
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  histories: {
    arbitrary: missingRowMetadataRepeatsArbitrary,
    runs: 8,
    fixedSeeds: [2220037],
    states,
    constructed: [
      {
        name: `every missing-row case on every production path`,
        enters: states,
        build: (repeats) => repeats,
      },
    ],
  },
  resolve: missingRowMetadataBatch,
  model: owedRuns,
  driver: (batch, observe) => runMissingRowBatch(`sqlite`, batch, observe),
  check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
  reached: (_batch, trace) =>
    completedSessionRuns(trace).map((run) => state(run.path, run.name)),
  calibrations: sessionRunCalibrations(),
  timeout: 240_000,
})

/**
 * A row metadata set on a row this persisted tab does not hold in its view
 * (2026-12-11). Storage decides where the set lands: a stored row keeps the
 * metadata, while a row in neither the view nor storage writes nothing. The
 * set is legal at the call in both cases; no error reaches the source. The
 * tab's view still reads no metadata for a row it lacks (2026-12-10), and
 * decision 23 keeps metadata with its row.
 *
 * The two cases are the on-demand persisted grammar with no demand loaded.
 * Row 1 is either stored (`unhydratedCached`) or absent everywhere. The
 * history is one sync transaction of repeated row metadata sets, then the
 * commit. Each action checkpoint compares the source view with the session
 * model, and durable metadata after the commit. Loading the stored row later
 * (which brings its metadata from storage) is not authored here; its law is
 * owned by `sync-metadata-session.sqlite-coordinator-inline-metadata`.
 */
const storedUnloadedPath: SessionGrammar = {
  ...persistedPeerOnDemandGrammar,
  name: `persisted-peers-on-demand-stored-unloaded`,
  cached: false,
  unhydratedCached: true,
}
const unstoredPath: SessionGrammar = {
  ...persistedPeerOnDemandGrammar,
  name: `persisted-peers-on-demand-unstored`,
  cached: false,
}
const storedSetCases = [
  {
    name: `stored row not in view: the set lands in storage`,
    path: storedUnloadedPath,
    createDriver: () =>
      createPersistedDriver(true, true, false, true, false, true, false),
  },
  {
    name: `row in neither view nor storage: the set writes nothing`,
    path: unstoredPath,
    createDriver: () =>
      createPersistedDriver(true, false, false, true, false, true, true),
  },
]
const storedSetStates = storedSetCases.map(({ name }) => name)
const storedSetRepeatsArbitrary = fc.integer({ min: 1, max: 3 })
function storedSetBatch(repeats: number): Array<{
  name: string
  path: SessionGrammar
  history: Array<SessionAction>
  createDriver: () => ReturnType<typeof createPersistedDriver>
}> {
  return storedSetCases.map(({ name, path, createDriver }) => ({
    name,
    path,
    createDriver,
    history: [
      { type: `begin` },
      ...Array.from({ length: repeats }, (): SessionAction => ({
        type: `rowSet`,
        key: 1,
      })),
      { type: `commit` },
    ],
  }))
}
type StoredSetBatch = ReturnType<typeof storedSetBatch>
type StoredSetOwedRun = OwedSessionRun

oracleProperty<number, Array<StoredSetOwedRun>, StoredSetBatch>({
  id: `sync-metadata-session.persisted-stored-row-metadata-set`,
  law: {
    statement: `A persisted collection accepts a sync metadata set on a row its view lacks. A transaction applies its rows, then its metadata, so the set lands on the row its own transaction leaves, or on the row beneath it. Otherwise it lands in durable storage when storage holds the row and writes nothing when it does not; it never lands on a row that a seed or peer supplies afterward, and the source view reads no metadata for a row it lacks. Without persistence the set is rejected (MissingSyncRowError), which the other owners check.`,
    authority: `Maintainer decision of 2026-12-11 (a set is legal when the row is in this tab's view or, for a persisted collection, in durable storage), decision 23 (metadata exists only with its row), the maintainer decision of 2026-12-10 (a tab that lacks the row in view reads no metadata for it), and decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a persisted set applies to the row its own transaction leaves, or to the stored row, and never lands on a row that a seed or peer supplies afterward; such a set goes only to storage.`,
    limits: `The on-demand persisted grammar with no demand loaded, over the in-memory persisted adapter; one sync run with a single transaction of repeated sets. The SQLite receiver, a later load of the stored row, and a set followed by a peer notice are outside it.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    arbitrary: storedSetRepeatsArbitrary,
    runs: 8,
    fixedSeeds: [2220038],
    states: storedSetStates,
    constructed: [
      {
        name: `every stored-set case`,
        enters: storedSetStates,
        build: (repeats) => repeats,
      },
    ],
  },
  resolve: storedSetBatch,
  model: (batch: StoredSetBatch) =>
    batch.map(({ name, path, history }) => ({
      path: path.name,
      name,
      actions: history.length,
    })),
  driver: async (batch, observe) => {
    for (const { name, path, history, createDriver } of batch)
      await observeSessionRun(
        observe,
        { path: path.name, name, actions: history.length },
        history,
        () => runSessionHistory(path, history, createDriver),
      )
  },
  check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
  reached: (_batch, trace) =>
    completedSessionRuns(trace).map((run) => run.name),
  calibrations: sessionRunCalibrations(),
  timeout: 120_000,
})
