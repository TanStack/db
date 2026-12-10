// @vitest-environment node
/**
 * Persistence receives core's transaction and hydration laws.
 *
 * A reload's truncate is not a source truncate: unknown writes follow the
 * session model's per-object authority rules (D15/D18). An on-demand schema
 * reset retires everything except this tab's
 * held hydration seeds (sync metadata decisions D19/D20). A settled optimistic
 * row stays held while a same-key committed source transaction is deferred
 * behind durability (the optimistic-history contract).
 *
 * These are receiving registrations for the existing independent oracles.
 * They introduce no reference semantics. The in-memory persisted driver
 * supplies storage holds and reset notices; the SQLite driver supplies native
 * SQLite and BroadcastChannel, with native Web Locks or the test-only exclusive
 * lock implementation on Node 22, for its existing seed/re-insert/reload
 * grammar. SQLite resets and store/read holds are not claimed by that driver.
 * The core test configuration resolves every @tanstack/db import to this source
 * copy, so a package build cannot bypass a core mutation.
 */
import '../../db-sqlite-persistence-core/tests/node-web-locks-setup'
import { createCollection as receivingCreateCollection } from '@tanstack/db'
import { persistedOptimisticHistoryProperty } from '../../db-sqlite-persistence-core/tests/persisted-optimistic-history-campaign-oracle'
import { registerSeedReinsertReloadProperty } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-campaign-oracle'
import { createPersistedDriver } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-persisted-driver'
import {
  checkSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
  sessionRuns,
} from '../../db-sqlite-persistence-core/tests/sync-metadata-session-runs'
import { createSQLiteDriver } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-sqlite-driver'
import { createCollection } from '../src/collection/index'
import { oracleProperty, violation } from './oracle-property'
import {
  constructRegime,
  historyRegimes,
  persistedPeerOnDemandGrammar,
  runSessionHistory,
  sessionHistoryArbitrary,
} from './sync-metadata-session-oracle'
import type { OwedSessionRun } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-runs'
import type { Observation } from './oracle-property'
import type {
  ConstructedRegime,
  SessionAction,
} from './sync-metadata-session-oracle'

if (receivingCreateCollection !== createCollection)
  throw new Error(`Persistence receivers must resolve the current core source`)

const optimistic = persistedOptimisticHistoryProperty()
oracleProperty({
  ...optimistic,
  id: `core-persistence.optimistic-history`,
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitPendingTransactions`,
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/sync.ts#CollectionSyncManager.enterSync`,
  ],
  histories: { ...optimistic.histories, runs: 40, fixedSeeds: [22012] },
  check: optimistic.check,
})

registerSeedReinsertReloadProperty({
  property: `core-persistence.metadata-sqlite`,
  runHistory: (history, grammar) =>
    runSessionHistory(grammar, history, () => createSQLiteDriver(grammar)),
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitPendingTransactions`,
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/sync.ts#CollectionSyncManager.enterSync`,
  ],
})

const grammar = persistedPeerOnDemandGrammar
const states: ReadonlyArray<ConstructedRegime> = [
  `full reload over a held seed`,
  `reset over a held seed`,
]
const reachLaw = `Every constructed persisted reload or reset completes its named seed-preservation comparison.`
const required = new WeakMap<Array<SessionAction>, ConstructedRegime>()
// Each prefix uses the session grammar's own legal actions and retains its
// generated suffix within 48 actions. Five fresh arrays make each premise
// required in both campaigns, including generated builder invocations.
const constructions = states.flatMap((state) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state}/${index}`,
    enters: [state],
    build(sample: Array<SessionAction>) {
      const history = constructRegime(grammar, state, sample)
      required.set(history, state)
      return history
    },
  })),
)
const reached = (trace: ReadonlyArray<Observation>) =>
  sessionRuns(trace).flatMap((run) => run.facts ?? [])

oracleProperty<Array<SessionAction>, Array<OwedSessionRun>>({
  id: `core-persistence.metadata-persisted`,
  law: {
    statement: `Persisted reloads follow the session model's per-object source authority and metadata rules; on-demand resets keep held hydration seeds. Every legal action's source reads and the settled consumer/durable rows agree with the independent session model.`,
    authority: `packages/db/tests/sync-metadata-session-oracle.ts borrowed laws and decisions D15/D18/D19/D20, as recorded in docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md.`,
    limits: `The existing persisted-peers-on-demand grammar over two rows, one sync run and 12–48 actions, using its controlled storage and coordinator. The SQLite receiving registration above covers its own existing reload grammar.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitPendingTransactions`,
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/sync.ts#CollectionSyncManager.enterSync`,
  ],
  histories: {
    arbitrary: sessionHistoryArbitrary(grammar),
    runs: 150,
    fixedSeeds: [2_220_020],
    states,
    constructed: constructions,
  },
  model: (history) => [
    { path: grammar.name, name: `history`, actions: history.length },
  ],
  driver: (history, observe) =>
    observeSessionRun(
      observe,
      { path: grammar.name, name: `history`, actions: history.length },
      history,
      () =>
        runSessionHistory(grammar, history, () =>
          createPersistedDriver(true, true, false, true, false, true),
        ),
      // A state counts only after its real receiving run completes the shared
      // per-action and settled comparisons. The classifier replays the legal
      // session history; it predicts no value from production internals.
      (result) =>
        result.mismatch === undefined
          ? [...historyRegimes(grammar, history)].filter((state) =>
              (states as ReadonlyArray<string>).includes(state),
            )
          : [],
    ),
  check(history, trace, model) {
    const result = checkSessionRuns(trace, model, { constructive: false })
    if (result.kind === `violation`) return result
    const state = required.get(history)
    if (state !== undefined && !reached(trace).includes(state))
      return violation(`receiving reach`, `Missing ${state}`, reachLaw)
    return result
  },
  reached: (_history, trace) => reached(trace),
  calibrations: [
    ...sessionRunCalibrations<Array<SessionAction>, Array<SessionAction>>({
      constructive: false,
    }).map((calibration) => ({
      ...calibration,
      history: { constructed: constructions[0]!.name },
    })),
    ...constructions.map(({ name }) => ({
      name: `${name}: rejects missing receiving reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `run`
            ? { ...entry, value: { ...(entry.value as object), facts: [] } }
            : entry,
        ),
    })),
  ],
  timeout: 240_000,
})
