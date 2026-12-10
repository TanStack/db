// @vitest-environment node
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

/**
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

// The two receivers share everything but their driver and the code they
// own; each registration is written out so its owns list stays literal.
oracleProperty<number, Array<OwedSessionRun>, Batch>({
  id: `sync-metadata-session.persisted-missing-row-metadata`,
  owns: [`src/persisted.ts`],
  law: {
    statement: `Row metadata exists only with its row: a metadata write that lands where its row is missing writes nothing, a recreation without metadata revives none, named writes replace metadata, unknown writes follow D15, and source deletes and truncates clear it. Source reads and durable metadata agree with the session model at every checkpoint (persisted receiver).`,
    authority: `Sync metadata session oracle decisions D9, D11, D15, D18 and 23 (packages/db/tests/sync-metadata-session-oracle.ts).`,
    limits: `One sync run per history over the three peer production paths; restart and intermediate SQL statements are outside it.`,
  },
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
  driver: async (batch, observe) => {
    for (const productionPath of productionPaths)
      for (const { name, history } of batch)
        await observeSessionRun(
          observe,
          { path: productionPath.name, name, actions: history.length },
          history,
          () =>
            runSessionHistory(productionPath, history, () =>
              createPersistedDriver(
                true,
                true,
                false,
                true,
                productionPath.fullRows,
                productionPath.onDemand,
              ),
            ),
        )
  },
  check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
  reached: (_batch, trace) =>
    completedSessionRuns(trace).map((run) => state(run.path, run.name)),
  calibrations: sessionRunCalibrations(),
  timeout: 240_000,
})
oracleProperty<number, Array<OwedSessionRun>, Batch>({
  id: `sync-metadata-session.sqlite-missing-row-metadata`,
  owns: [`src/persisted.ts`, `src/sqlite-core-adapter.ts`],
  law: {
    statement: `Row metadata exists only with its row: a metadata write that lands where its row is missing writes nothing, a recreation without metadata revives none, named writes replace metadata, unknown writes follow D15, and source deletes and truncates clear it. Source reads and durable metadata agree with the session model at every checkpoint (sqlite receiver).`,
    authority: `Sync metadata session oracle decisions D9, D11, D15, D18 and 23 (packages/db/tests/sync-metadata-session-oracle.ts).`,
    limits: `One sync run per history over the three peer production paths; restart and intermediate SQL statements are outside it.`,
  },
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
  driver: async (batch, observe) => {
    for (const productionPath of productionPaths)
      for (const { name, history } of batch)
        await observeSessionRun(
          observe,
          { path: productionPath.name, name, actions: history.length },
          history,
          () =>
            runSessionHistory(productionPath, history, () =>
              createSQLiteDriver(productionPath),
            ),
        )
  },
  check: (_batch, observations, owed) => checkSessionRuns(observations, owed),
  reached: (_batch, trace) =>
    completedSessionRuns(trace).map((run) => state(run.path, run.name)),
  calibrations: sessionRunCalibrations(),
  timeout: 240_000,
})
