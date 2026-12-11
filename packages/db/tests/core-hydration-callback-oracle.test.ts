// @vitest-environment node
/**
 * A public callback cannot erase a committed source write's authority.
 *
 * D5 judges a hydration seed when it arrives, independently for row data and
 * row metadata. A persisted reload's private replacement does not make an
 * already-written object unwritten. The session model owns that rule. Its
 * composite peer action applies the peer write, then the callback's seed;
 * the receiving driver delivers that seed inside the real public truncate
 * callback. No expected value comes from the production replacement state.
 *
 * Every input runs eight authored write histories through controlled storage
 * and native SQLite/coordinators, eager/on-demand, partial/full row updates,
 * and bare/metadata-bearing callback seeds. The histories end at that reload,
 * so later writes cannot repair a wrong callback seed before comparison.
 * Noise changes the other row before the authority premise. A generated
 * narrow/wide seed and repeated writes vary the target row's shape and age.
 * Native Web Locks are preserved; Node 22 uses the test-only exclusive locks.
 * One sync run, one correlated reload, two rows; resets and arbitrary nested
 * callbacks remain owned by the other session and lifecycle properties.
 */
import '../../db-sqlite-persistence-core/tests/node-web-locks-setup'
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { DbClient as ReceivingDbClient } from '@tanstack/db'
import { createPersistedDriver } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-persisted-driver'
import {
  checkSessionRuns,
  observeSessionRun,
  sessionRunCalibrations,
  sessionRuns,
} from '../../db-sqlite-persistence-core/tests/sync-metadata-session-runs'
import { createSQLiteDriver } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-sqlite-driver'
import { DbClient } from '../src/client'
import { oracleProperty, violation } from './oracle-property'
import {
  createSessionModel,
  persistedPeerGrammar,
  planAction,
  runSessionHistory,
} from './sync-metadata-session-oracle'
import type { OwedSessionRun } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-runs'
import type { Observation } from './oracle-property'
import type {
  SessionAction,
  SessionDriver,
  SessionObservation,
  SessionRowKey,
} from './sync-metadata-session-oracle'

if (ReceivingDbClient !== DbClient)
  throw new Error(`The callback receiver must resolve the current core source`)

const writes = [
  `source row and metadata`,
  `source row only`,
  `source metadata only`,
  `source metadata clear only`,
  `source delete`,
  `source delete and recreate`,
  `source truncate`,
  `seed only`,
] as const
type Input = {
  key: SessionRowKey
  narrow: boolean
  repeats: number
  noise: Array<boolean>
}
const input = fc.record({
  key: fc.constantFrom(1 as const, 2 as const),
  narrow: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 2 }),
  noise: fc.array(fc.boolean(), { maxLength: 2 }),
})
const paths = ([`persisted`, `sqlite`] as const).flatMap((host) =>
  [false, true].flatMap((onDemand) =>
    [false, true].flatMap((fullRows) =>
      [false, true].flatMap((bare) =>
        writes.map((write) => ({ host, onDemand, fullRows, bare, write })),
      ),
    ),
  ),
)
type Path = (typeof paths)[number]
const state = ({ host, onDemand, fullRows, bare, write }: Path) =>
  `${host}/${onDemand ? `on-demand` : `eager`}/${fullRows ? `full` : `partial`}/${bare ? `bare` : `metadata`} callback seed/${write}`
const states = paths.map(state)
const otherKey = (key: SessionRowKey): SessionRowKey => (key === 1 ? 2 : 1)
// An unwritten target must be absent and uncached here. A held DbClient seed
// can legitimately make a reload keep rows without emitting truncate at all.
// Source-written cases still vary cached key 1 and uncached key 2.
const targetKey = (sample: Input, write: Path[`write`]): SessionRowKey =>
  write === `seed only` ||
  write === `source metadata only` ||
  write === `source metadata clear only`
    ? 2
    : sample.key
const transaction = (
  ...actions: Array<SessionAction>
): Array<SessionAction> => [{ type: `begin` }, ...actions, { type: `commit` }]

/**
 * Each case is a history of the existing session grammar. A source update
 * without metadata keeps it; metadata-only writes leave uncached key 2 absent;
 * delete/recreate exercises the prior deleted-key authority. The shared
 * model also judges D15's unknown stored writes before the callback seed.
 */
function historyFor(
  sample: Input,
  { write, bare }: Path,
): Array<SessionAction> {
  const key = targetKey(sample, write)
  const upsert = (metadata: boolean): SessionAction => ({
    type: `upsert`,
    key,
    metadata,
  })
  return [
    // Keep a source-written peer row present even when random noise is empty.
    // Its changed durable value makes the full reload enter a replacement;
    // a seed-only Collection can otherwise finish without a truncate event.
    ...transaction({ type: `upsert`, key: otherKey(key), metadata: true }),
    ...sample.noise.flatMap((metadata) =>
      transaction({ type: `upsert`, key: otherKey(key), metadata }),
    ),
    ...(write === `seed only` ||
    write === `source metadata only` ||
    write === `source metadata clear only`
      ? []
      : [
          {
            type: `seed` as const,
            key,
            narrow: sample.narrow,
            // On uncached key 2 this makes the row-only case keep unwritten,
            // absent metadata, which a metadata-bearing callback seed may supply.
            bare: write === `source row only`,
          },
        ]),
    ...(write === `seed only`
      ? []
      : write === `source metadata only`
        ? transaction({ type: `rowSet`, key })
        : write === `source metadata clear only`
          ? transaction({ type: `rowDelete`, key })
          : write === `source truncate`
            ? transaction({ type: `truncate` })
            : Array.from({ length: sample.repeats }).flatMap(() =>
                transaction(upsert(write !== `source row only`)),
              )),
    ...(write === `source delete` ? transaction({ type: `remove`, key }) : []),
    ...(write === `source delete and recreate`
      ? [...transaction({ type: `remove`, key }), ...transaction(upsert(false))]
      : []),
    ...(write === `source truncate`
      ? transaction({ type: `upsert`, key: otherKey(key), metadata: true })
      : []),
    {
      type: `peer`,
      key: otherKey(key),
      notice: `reload`,
      seedDuringReload: { key, narrow: sample.narrow, bare },
    },
  ]
}
type OwedCallbackRun = OwedSessionRun & {
  key: SessionRowKey
  rowSeedAllowed: boolean
  metadataSeedAllowed: boolean
}
const grammarFor = (path: Path) => ({
  ...persistedPeerGrammar,
  ...path,
  storeHold: false,
})
const marker = (value: unknown): boolean =>
  typeof value === `object` && value !== null && `hydration` in value
const rowMarker = (value: unknown): boolean =>
  typeof value === `object` && value !== null && `v` in value && marker(value.v)
/**
 * Ask the same independent model whether a distinguishing, non-bare seed
 * can supply each object after the peer write. The driver's private view is
 * irrelevant. Non-bare metadata distinguishes an allowed clear from a source
 * clear whose absence is authoritative.
 */
const owedRuns = (sample: Input): Array<OwedCallbackRun> =>
  paths.map((path) => {
    const key = targetKey(sample, path.write)
    const history = historyFor(sample, path)
    const model = createSessionModel(grammarFor(path))
    for (const [index, action] of history.entries())
      planAction(
        model,
        action.type === `peer`
          ? {
              ...action,
              seedDuringReload: { ...action.seedDuringReload!, bare: false },
            }
          : action,
        { s: index },
      )
    const expected = model.observe()
    return {
      path: state(path),
      name: `callback hydration`,
      actions: history.length,
      key,
      rowSeedAllowed: rowMarker(expected.base[key]),
      metadataSeedAllowed: marker(expected.rowMetadata[key]),
    }
  })
type CallbackViews = {
  path: string
  publications: Array<SessionObservation>
  publicationValues: Array<unknown>
  callbacks: Array<{ before: SessionObservation; after: SessionObservation }>
}
const callbackViews = (trace: ReadonlyArray<Observation>) =>
  trace
    .filter(({ checkpoint }) => checkpoint === `callback views`)
    .map(({ value }) => value as CallbackViews)
const required = new WeakSet<Input>()
const constructions = Array.from({ length: 5 }, (_, index) => ({
  name: `all callback authority cases/${index}`,
  enters: states,
  build(sample: Input): Input {
    // Key 2 is not cached: the row-only case therefore guarantees a neighbor
    // in which the callback may supply metadata. Generated inputs also draw
    // cached key 1, whose unknown durable metadata follows D15.
    const built = { ...sample, key: 2 as const, noise: [...sample.noise] }
    required.add(built)
    return built
  },
}))
const reached = (trace: ReadonlyArray<Observation>) =>
  sessionRuns(trace).flatMap((run) => run.facts ?? [])
const reachLaw = `Every constructed batch completes every receiving callback and its shared session comparison.`

oracleProperty<Input, Array<OwedCallbackRun>>({
  id: `core-persistence.hydration-callback-authority`,
  law: {
    statement: `A hydration seed delivered by a persisted reload's public truncate callback obeys the same independent per-object source authority as any other seed. Every source read and the settled consumer/durable rows agree with the session model.`,
    authority: `Sync metadata session D5/D15/D18 and the glossary's hydration seed: arrival time cannot revoke an earlier committed source write.`,
    limits: `One full-reload notice and one callback seed per history, controlled storage or native SQLite/BroadcastChannel, eager/on-demand and partial/full row modes; no reset or overlapping callback chain.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitPendingTransactions`,
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/sync.ts#CollectionSyncManager.enterSync`,
  ],
  histories: {
    arbitrary: input,
    runs: 8,
    fixedSeeds: [20261201],
    states,
    constructed: constructions,
    // Every base executes 128 receiving histories. Five distinct builders
    // supply five required bases per state; both generated units add eight.
    bases: 1,
  },
  model: owedRuns,
  async driver(sample, observe) {
    for (const path of paths) {
      const grammar = grammarFor(path)
      const history = historyFor(sample, path)
      let callbacks = 0
      const views: CallbackViews = {
        path: state(path),
        publications: [],
        publicationValues: [],
        callbacks: [],
      }
      const create = async (): Promise<SessionDriver> => {
        const driver =
          path.host === `sqlite`
            ? await createSQLiteDriver(grammar)
            : await createPersistedDriver(
                true,
                true,
                false,
                true,
                path.fullRows,
                path.onDemand,
              )
        const subscribe = driver.onTruncate!
        const snapshot = () => structuredClone(driver.observe())
        const stopChanges = driver.onChange!((changes) => {
          views.publications.push(snapshot())
          for (const change of changes) {
            const { value, previousValue } = change as {
              value?: { v?: unknown }
              previousValue?: { v?: unknown }
            }
            views.publicationValues.push(
              structuredClone(value?.v),
              structuredClone(previousValue?.v),
            )
          }
        })
        return {
          ...driver,
          onTruncate: (callback) =>
            subscribe(() => {
              callbacks++
              const before = snapshot()
              callback()
              views.callbacks.push({ before, after: snapshot() })
            }),
          cleanup: async () => {
            const errors: Array<unknown> = []
            try {
              stopChanges()
            } catch (error) {
              errors.push(error)
            }
            try {
              await driver.cleanup()
            } catch (error) {
              errors.push(error)
            }
            if (errors.length)
              throw new AggregateError(
                errors,
                `callback receiver cleanup failed`,
                {
                  cause: errors[0],
                },
              )
          },
        }
      }
      await observeSessionRun(
        observe,
        {
          path: state(path),
          name: `callback hydration`,
          actions: history.length,
        },
        history,
        () => runSessionHistory(grammar, history, create),
        (result) => {
          if (result.mismatch)
            console.info(
              `HYDRATION_CALLBACK_MISMATCH ${JSON.stringify({ path: state(path), mismatch: result.mismatch })}`,
            )
          return callbacks > 0 &&
            result.steps === history.length &&
            result.mismatch === undefined
            ? [state(path)]
            : []
        },
      )
      observe(`callback views`, views)
    }
  },
  check(sample, trace, expected) {
    const result = checkSessionRuns(trace, expected)
    if (result.kind === `violation`) return result
    const views = callbackViews(trace)
    if (views.length !== expected.length)
      return violation(
        `callback views`,
        `Expected ${expected.length} views; observed ${views.length}`,
        `every receiving view is observed`,
      )
    for (const [index, owed] of expected.entries()) {
      const seen = views[index]
      if (!seen || seen.path !== owed.path)
        return violation(
          `callback views`,
          `Missing ${owed.path}`,
          `every receiving view is observed`,
        )
      if (
        !owed.rowSeedAllowed &&
        (seen.publicationValues.some(marker) ||
          [
            ...seen.publications,
            ...seen.callbacks.flatMap(({ before, after }) => [before, after]),
          ].some((view) => rowMarker(view.base[owed.key])))
      )
        return violation(
          `callback publication`,
          owed.path,
          `source authority rejects a forbidden hydration publication`,
        )
      if (
        !owed.metadataSeedAllowed &&
        (seen.publications.some((view) => marker(view.rowMetadata[owed.key])) ||
          seen.callbacks.some(
            ({ before, after }) =>
              !isDeepStrictEqual(
                before.rowMetadata[owed.key],
                after.rowMetadata[owed.key],
              ),
          ))
      )
        return violation(
          `callback metadata`,
          owed.path,
          `source authority rejects a forbidden hydration metadata write`,
        )
    }
    if (required.has(sample)) {
      const actual = new Set(reached(trace))
      const missing = states.filter((name) => !actual.has(name))
      if (missing.length)
        return violation(
          `callback receiving reach`,
          missing.join(`, `),
          reachLaw,
        )
    }
    return result
  },
  reached: (_sample, trace) => reached(trace),
  calibrations: [
    ...sessionRunCalibrations<Input, Input>().map((calibration) => ({
      ...calibration,
      history: { constructed: constructions[0]!.name },
    })),
    {
      name: `rejects a forbidden publication repaired before settlement`,
      law: `source authority rejects a forbidden hydration publication`,
      history: { constructed: constructions[0]!.name },
      corrupt: (trace) =>
        trace.map((entry) => {
          const view = entry.value as CallbackViews
          return entry.checkpoint === `callback views` &&
            view.path.endsWith(`/source row and metadata`)
            ? {
                ...entry,
                value: {
                  ...view,
                  publicationValues: [
                    ...view.publicationValues,
                    { hydration: `forbidden` },
                  ],
                },
              }
            : entry
        }),
    },
    {
      name: `rejects an immediate forbidden metadata change`,
      law: `source authority rejects a forbidden hydration metadata write`,
      history: { constructed: constructions[0]!.name },
      corrupt: (trace) =>
        trace.map((entry) => {
          const view = entry.value as CallbackViews
          return entry.checkpoint === `callback views` &&
            view.path.endsWith(`/source metadata only`)
            ? {
                ...entry,
                value: {
                  ...view,
                  callbacks: view.callbacks.map(({ before, after }) => ({
                    before,
                    after: {
                      ...after,
                      rowMetadata: {
                        ...after.rowMetadata,
                        2: { hydration: `forbidden` },
                      },
                    },
                  })),
                },
              }
            : entry
        }),
    },
    ...constructions.map(({ name }) => ({
      name: `${name}: rejects missing callback receiving reach`,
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
