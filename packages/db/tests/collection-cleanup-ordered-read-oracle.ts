/**
 * # Cleanup from an ordered local predicate read
 *
 * ARCHITECTURE law 14 ends the current query sync run at cleanup start.
 * A local snapshot already being evaluated cannot deliver into that retired
 * graph. Atomic window publication also rejects a window operation that cleanup
 * interrupts, including cleanup before the operation registers its waiter.
 * A direct source subscriber keeps its own rows and subsequent source updates.
 *
 * The authored predicate reads a nested, value-stable getter. Root Collection
 * enrichment copies the payload reference, so it keeps this getter. The getter
 * starts public query cleanup only inside the subscription's limited-snapshot
 * index read, after initial preload. Passive wrappers around that method and
 * the actual index methods identify the receiving cut. They delegate every
 * argument and result unchanged, excluding the loader's earlier boundary reads.
 * No subscription callback is invoked by the fixture.
 */
import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import {
  BTreeIndex,
  createCollection,
  createLiveQueryCollection,
  eq,
} from '../src'
import { CollectionSubscription } from '../src/collection/subscription.js'
import { pass, violation } from './oracle-property.js'
import { captureHostRejections } from './source-health-host-support.js'
import { flushPromises } from './utils.js'
import type { Observation } from './oracle-property.js'
import type { SyncConfig } from '../src/types.js'

type Row = {
  id: number
  rank: number
  tag: string
  payload: { selected: boolean }
}
type History = { width: 2 | 3; base: number; tag: string }
type Plan = History & { requiredState: string }
type Outcome = `pending` | `fulfilled` | { rejected: string }
const statement = `Cleanup during an indexed local predicate read retires the query before further graph delivery, aborts its unfinished window operation, and preserves a direct source subscriber.`
const reachLaw = `Each ordered-read construction reaches an authored getter inside the subscription's real limited-snapshot index read and starts public query cleanup there.`
const state = ({ width }: Pick<History, `width`>) =>
  `indexed predicate retires a ready query while widening to ${width}`
const required = new WeakMap<History, string>()
const constructions = ([2, 3] as const).flatMap((width) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state({ width })}/${index}`,
    enters: [state({ width })],
    build(sample: History): History {
      const history = { ...sample, width }
      required.set(history, state({ width }))
      return history
    },
  })),
)
const errorName = (error: unknown) =>
  error instanceof Error ? error.name : typeof error

export const orderedReadRetirement = {
  law: {
    statement,
    authority: `Live-query ARCHITECTURE.md, normative law 14 and Atomic window publication; the glossary's cleanup-start and subscription ownership rules.`,
    limits: `One ascending indexed eager source, one filtered ordered query initially showing one of three rows, and a window widening to two or three. A nested value-stable getter starts public cleanup during the actual local index read. One direct source subscriber remains. No manual callback delivery, remote acquisition, truncate, restart, asynchronous adapter cleanup, or general getter policy is modeled.`,
  },
  histories: {
    arbitrary: fc.record({
      width: fc.constantFrom(2 as const, 3 as const),
      base: fc.integer({ min: 1, max: 100 }),
      tag: fc.string({ maxLength: 12 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: ([2, 3] as const).map((width) => state({ width })),
    constructed: constructions,
  },
  resolve(history: History): Plan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
    }
  },
  model({ base, tag }: Plan) {
    // The index is only a receiving path. Ordinary ordered membership is the
    // authored first key; cleanup then discards that query, while the peer
    // retains every source row and accepts the independent later write.
    const ids = [base, base + 1, base + 2]
    return {
      initial: { status: `ready`, ids: [base], peerIds: ids },
      retirement: {
        status: `cleaned-up`,
        cleanup: `fulfilled`,
        window: { rejected: `AbortError` },
        publications: [],
        hostErrors: 0,
      },
      later: {
        status: `cleaned-up`,
        ids: [],
        sourceStatus: `ready`,
        peerRows: ids.map((id) => ({
          id,
          tag: id === base ? `${tag}:later` : tag,
        })),
        publications: [],
        hostErrors: 0,
      },
    }
  },
  async driver(
    plan: Plan,
    observe: (checkpoint: string, value: unknown) => void,
  ) {
    const sourceRun: {
      params?: Parameters<SyncConfig<Row, number>[`sync`]>[0]
    } = {}
    const readState = { armed: false, retired: false }
    let indexReadDepth = 0
    let limitedSnapshotDepth = 0
    let cleanup: Outcome = `pending`
    let window: Outcome = `pending`
    let retire: () => void = () => {
      throw new Error(`The ordered-read fixture has no cleanup operation`)
    }
    const rows = [0, 1, 2].map((offset): Row => ({
      id: plan.base + offset,
      rank: offset,
      tag: plan.tag,
      payload: {
        get selected() {
          if (
            readState.armed &&
            indexReadDepth > 0 &&
            limitedSnapshotDepth > 0
          ) {
            readState.armed = false
            readState.retired = true
            retire()
          }
          return true
        },
      },
    }))
    const source = createCollection<Row, number>({
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync(params) {
          sourceRun.params = params
          params.begin()
          for (const row of rows) params.write({ type: `insert`, value: row })
          params.commit()
          params.markReady()
        },
      },
    })
    const peerRows = new Map<number, string>()
    // Register each restore as soon as its resource exists, so a setup step
    // that throws cannot leave a prototype spy or the peer to later histories.
    const restoreSpies: Array<() => void> = []
    let peer: { unsubscribe: () => void } | undefined
    let cleanupQuery: (() => Promise<void>) | undefined
    let host: ReturnType<typeof captureHostRejections> | undefined
    let stopQuery: (() => void) | undefined
    try {
      peer = source.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (change.type === `delete`) peerRows.delete(change.key)
            else peerRows.set(change.key, change.value.tag)
          }
        },
        { includeInitialState: true },
      )
      const index = source.createIndex((row) => row.rank, {
        indexType: BTreeIndex,
      })
      const duringIndexRead = <T>(read: () => T): T => {
        indexReadDepth++
        try {
          return read()
        } finally {
          indexReadDepth--
        }
      }
      const take = index.take.bind(index)
      const fromStart = index.takeFromStart.bind(index)
      const takeSpy = vi
        .spyOn(index, `take`)
        .mockImplementation((...args) => duringIndexRead(() => take(...args)))
      restoreSpies.push(() => takeSpy.mockRestore())
      const startSpy = vi
        .spyOn(index, `takeFromStart`)
        .mockImplementation((...args) =>
          duringIndexRead(() => fromStart(...args)),
        )
      restoreSpies.push(() => startSpy.mockRestore())
      const limitedSnapshot =
        CollectionSubscription.prototype.requestLimitedSnapshot
      const snapshotSpy = vi
        .spyOn(CollectionSubscription.prototype, `requestLimitedSnapshot`)
        .mockImplementation(function (this: CollectionSubscription, ...args) {
          limitedSnapshotDepth++
          try {
            return limitedSnapshot.apply(this, args)
          } finally {
            limitedSnapshotDepth--
          }
        })
      restoreSpies.push(() => snapshotSpy.mockRestore())
      const query = createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .where(({ row }) => eq(row.payload.selected, true))
          .orderBy(({ row }) => row.rank)
          .limit(1),
      )
      cleanupQuery = () => query.cleanup()
      retire = () => {
        void query.cleanup().then(
          () => {
            cleanup = `fulfilled`
          },
          (error: unknown) => {
            cleanup = { rejected: errorName(error) }
          },
        )
      }
      const publications: Array<Array<number>> = []
      host = captureHostRejections()
      const ids = () => query.toArray.map((row) => row.id)
      try {
        await query.preload()
      } catch (error) {
        observe(`initial`, { failure: errorName(error) })
        return
      }
      const subscription = query.subscribeChanges(() =>
        publications.push(ids()),
      )
      stopQuery = () => subscription.unsubscribe()
      observe(`initial`, {
        status: query.status,
        ids: ids(),
        peerIds: [...peerRows.keys()].sort((a, b) => a - b),
      })
      const getterPreserved = source.toArray.every(
        (row) =>
          typeof Object.getOwnPropertyDescriptor(row.payload, `selected`)
            ?.get === `function`,
      )
      readState.armed = true
      // Capture only this admitted public operation's result. Fixture setup,
      // source writes and teardown keep their own errors.
      try {
        const request = query.utils.setWindow({ limit: plan.width })
        if (request === true) window = `fulfilled`
        else
          void request.then(
            () => {
              window = `fulfilled`
            },
            (error: unknown) => {
              window = { rejected: errorName(error) }
            },
          )
      } catch (error) {
        window = { rejected: errorName(error) }
      }
      await flushPromises()
      // The only retirement writer disarms the getter first, so retirement
      // already proves that the one-shot trigger ran.
      if (getterPreserved && readState.retired) observe(`reach`, state(plan))
      observe(`retirement`, {
        status: query.status,
        cleanup,
        window,
        publications: publications.map((batch) => [...batch]),
        hostErrors: host.errors.length,
      })
      const params = sourceRun.params
      if (!params)
        throw new Error(`The ordered-read fixture has no source sync run`)
      params.begin()
      params.write({
        type: `update`,
        value: {
          id: plan.base,
          rank: 0,
          tag: `${plan.tag}:later`,
          payload: { selected: true },
        },
      })
      await params.commit()
      await flushPromises()
      observe(`later`, {
        status: query.status,
        ids: ids(),
        sourceStatus: source.status,
        peerRows: [...peerRows]
          .sort(([a], [b]) => a - b)
          .map(([id, tag]) => ({ id, tag })),
        publications: publications.map((batch) => [...batch]),
        hostErrors: host.errors.length,
      })
    } finally {
      host?.restore()
      readState.armed = false
      for (const restore of restoreSpies) restore()
      stopQuery?.()
      peer?.unsubscribe()
      await cleanupQuery?.()
      await source.cleanup()
    }
  },
  check(
    plan: Plan,
    trace: ReadonlyArray<Observation>,
    expected: Record<string, unknown>,
  ) {
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `Ordered-read retirement changed the discarded query, operation outcome, or independent peer.`,
          statement,
          { actual, expected: prediction },
        )
    }
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === plan.requiredState,
      )
    )
      return violation(
        `ordered read reach`,
        `The authored getter did not retire the query during the subscription's limited-snapshot index read.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual retirement reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...([2, 3] as const).map((width) => ({
      name: `${state({ width })}: wrong window error`,
      law: statement,
      history: { constructed: `${state({ width })}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `retirement`
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  window: { rejected: `TypeError` },
                },
              }
            : entry,
        ),
    })),
  ],
}
