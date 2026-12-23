// @vitest-environment node
/**
 * This oracle owns what happens to sync metadata written for a row that is
 * missing in this sync run, checked on source reads and durable metadata at
 * each completed commit and after a named peer notice. It owns
 * `src/persisted.ts`, and `src/sqlite-core-adapter.ts` on the SQLite receiver.
 *
 * ```ts
 * begin(); write({ type: 'update', value }); begin(); write({ type: 'delete', key }); metadata.row.set(key, m); commit(); commit() // → the outer update keeps the row's metadata without storing it
 * peer.begin(); peer.write({ type: 'update', value }); peer.commit() // → keeps that metadata
 * peer.begin(); peer.metadata.row.set(key, m); peer.commit()         // → replaces it
 * write({ type: 'delete', key }) or truncate() from the source       // → clears it
 * ```
 *
 * On the SQLite receiver, `peer` is the sync source of a second Collection on
 * the same database, and its commit reaches this one as a named notice; the
 * persisted receiver emits the same named notice from its coordinator harness.
 * Both receivers use the session oracle's D16/D9/D18 model and comparison.
 * A nested delete leaves source metadata for a missing durable row. The outer
 * update recreates only its row unless it explicitly writes metadata. Reads
 * and durable metadata are compared at each completed commit, then after a
 * named peer notice. Core holds vary application without delaying durability.
 * This is one sync run; restart and intermediate SQL statements are outside it.
 *
 * History: the number of times the missing row's metadata is written. Its
 * plan is the constructive batch of `missingRowMetadataCases`, which holds
 * every case, so every generated history is the construction that enters
 * every declared state: each case on each production path, completed without
 * a mismatch and with every authored action run.
 */
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  missingRowMetadataBatch,
  missingRowMetadataCases,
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
import type { OwedSessionRun } from './sync-metadata-session-runs'

const productionPaths = [
  persistedPeerGrammar,
  persistedPeerFullGrammar,
  persistedPeerOnDemandGrammar,
]
const state = (productionPathName: string, name: string) =>
  `${productionPathName}: ${name}`
const states = productionPaths.flatMap((productionPath) =>
  missingRowMetadataCases.map(({ name }) => state(productionPath.name, name)),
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
    statement: `Metadata written while a row is missing in this run stays local unless explicitly written: an enclosing update that recreates the row after an inner delete commits first keeps it without storing it, named metadata-free peer updates keep it, named metadata writes replace it, unknown writes follow D15, and source deletes and truncates clear it. Source reads and durable metadata agree with the session model at every checkpoint (persisted receiver).`,
    authority: `Sync metadata session oracle decisions D5, D9, D11, D15, D16 and D18 (packages/db/tests/sync-metadata-session-oracle.ts).`,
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
    statement: `Metadata written while a row is missing in this run stays local unless explicitly written: an enclosing update that recreates the row after an inner delete commits first keeps it without storing it, named metadata-free peer updates keep it, named metadata writes replace it, unknown writes follow D15, and source deletes and truncates clear it. Source reads and durable metadata agree with the session model at every checkpoint (sqlite receiver).`,
    authority: `Sync metadata session oracle decisions D5, D9, D11, D15, D16 and D18 (packages/db/tests/sync-metadata-session-oracle.ts).`,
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
