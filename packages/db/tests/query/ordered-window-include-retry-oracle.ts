import { setImmediate as flush } from 'node:timers/promises'
import { fc } from '@fast-check/vitest'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import type * as DbModule from '../../src/index.js'
import type {
  LoadSubsetOptions,
  LoadSubsetRequestResult,
  SyncConfig,
} from '../../src/types.js'
import type {
  IncludePublicationProvider,
  controlledIncludeProvider,
} from './ordered-include-publication-oracle.js'

/**
 * An include retry can synchronously apply a source change. The applicable
 * routes are derived from the applied parent row before another failed route
 * can start work for that window. Two include plans see the same parent key
 * and use separate Collections, so either provider can accept the first retry.
 */
type Parent = { id: number; lookup: number; revision: number }
type Child = { id: number; parentId: number; value: number }
const asyncInputs = ['new route', 'same route', 'no input'] as const
const emptyReceipt = 'synchronous empty receipt'
const replayedReceipt = 'one replayed include'
type RetryInput =
  (typeof asyncInputs)[number] | typeof emptyReceipt | typeof replayedReceipt
type History = {
  id: number
  key: number
  reverse: boolean
  input: RetryInput
  repairedSide: 0 | 1
}

export function registerOrderedWindowIncludeRetry({
  id,
  owns,
  db,
  provider,
  canLoadSynchronously = false,
  canTruncate = false,
}: {
  id: string
  owns: Array<string>
  db: Parameters<typeof controlledIncludeProvider>[0] &
    Pick<typeof DbModule, 'add'>
  provider: IncludePublicationProvider
  canLoadSynchronously?: boolean
  canTruncate?: boolean
}) {
  const law =
    'Include retries use the applied route and clear its request errors on success.'
  const checkpoint = 'include retries after the parent update'
  const retryInputs: Array<RetryInput> = [...asyncInputs]
  if (canLoadSynchronously) retryInputs.push(emptyReceipt)
  if (canTruncate) retryInputs.push(replayedReceipt)
  const historyName = (
    input: RetryInput,
    reverse: boolean,
    repairedSide = 0,
  ) => {
    const ordering = reverse ? 'reverse include order' : 'forward include order'
    if (input === replayedReceipt)
      return `${ordering}, replay ${repairedSide === 0 ? 'left' : 'right'}`
    return input === 'new route' ? ordering : `${ordering}, ${input}`
  }

  oracleProperty({
    id,
    owns,
    law: {
      statement: law,
      authority:
        'Live-query ARCHITECTURE.md, Atomic window publication and laws 6, 7, 12 and 16.',
      limits:
        'One ordered parent and two array includes on separate Collections. Core also exercises synchronous empty coverage and replay of either include before the other retries.',
    },
    histories: {
      arbitrary: fc.record({
        id: fc.integer({ min: 1, max: 50 }),
        key: fc.integer({ min: 1, max: 50 }),
        reverse: fc.boolean(),
        input: fc.constantFrom(...retryInputs),
        repairedSide: fc.constantFrom(0 as const, 1 as const),
      }),
      runs: 12,
      fixedSeeds: [2326],
      states: retryInputs,
      constructed: retryInputs.flatMap((input) =>
        [false, true].flatMap((reverse) => {
          const sides =
            input === replayedReceipt ? ([0, 1] as const) : ([0] as const)
          return sides.map((repairedSide) => ({
            name: historyName(input, reverse, repairedSide),
            enters: [input],
            build: (history: History) => ({
              ...history,
              input,
              reverse,
              repairedSide,
            }),
          }))
        }),
      ),
    },
    resolve: (history) => history,
    // The first retry starts against the old parent row. Its write can make
    // the original key current for both relations. A write to an unrelated
    // field leaves the next retry and the expected child rows unchanged.
    model({ id: parentId, key, input, repairedSide }) {
      const current = input === 'new route' ? key : key + 100
      const children = input === emptyReceipt ? [] : [current]
      return {
        receipt: {
          retriesForFailedKey:
            input === 'new route' || input === replayedReceipt ? 1 : 2,
          rows: [{ id: parentId, left: children, right: children }],
          settled: true,
          requestErrors: 0,
        },
        waiting:
          input === replayedReceipt
            ? { outcome: 'pending', retriedSides: [1 - repairedSide] }
            : undefined,
      }
    },
    async driver(
      { id: parentRowId, key, reverse, input, repairedSide },
      observe,
    ) {
      const {
        createCollection,
        createLiveQueryCollection,
        BasicIndex,
        eq,
        toArray,
      } = db
      const retired = key + 100
      const held = createDeferred<void>()
      const faults = [
        new Error('left include'),
        new Error('right include'),
      ] as const
      const calls: Array<{ side: number; phase: string; keys: Array<number> }> =
        []
      let phase = 'initial'
      const firstRetry = { started: false, observedInput: false }
      let synchronousRetries = 0
      let sync!: Parameters<SyncConfig<Parent, number>['sync']>[0]
      const root = createCollection<Parent, number>({
        getKey: (row) => row.id,
        autoIndex: 'eager',
        defaultIndexType: BasicIndex,
        sync: {
          sync(operations) {
            sync = operations
            sync.begin()
            sync.write({
              type: 'insert',
              value: { id: parentRowId, lookup: key, revision: 0 },
            })
            sync.commit()
            sync.markReady()
          },
        },
      })
      const update = (lookup: number) => {
        const previousValue = root.get(parentRowId)!
        sync.begin()
        sync.write({
          type: 'update',
          value: {
            ...previousValue,
            lookup,
            revision: previousValue.revision + 1,
          },
          previousValue,
        })
        return sync.commit()
      }
      const createSide = (
        side: 0 | 1,
      ): ReturnType<IncludePublicationProvider> => {
        const receive = ({
          where,
          signal,
        }: Pick<LoadSubsetOptions, 'where' | 'signal'>) => {
          const rows = [key, retired]
            .map((parentId) => ({ id: parentId, parentId, value: side }))
            .filter(
              (row) =>
                !where || evaluateReferenceExpression(where, row) === true,
            )
          const keys = rows.map(({ parentId }) => parentId)
          calls.push({ side, phase, keys })
          if (phase === 'failure') return Promise.reject(faults[side])
          if (phase === 'retry' && keys.includes(retired)) {
            if (!firstRetry.started) {
              firstRetry.started = true
              const lookup = input === 'new route' ? key : retired
              const revision = root.get(parentRowId)!.revision
              const writes = input === 'new route' || input === 'same route'
              if (writes) update(lookup)
              const applied = root.get(parentRowId)
              firstRetry.observedInput =
                applied?.lookup === lookup &&
                applied.revision === revision + Number(writes)
            }
            if (input === emptyReceipt) return []
            return held.promise.then(() => (signal?.aborted ? [] : rows))
          }
          return signal?.aborted ? [] : rows
        }
        if (input !== emptyReceipt)
          return provider((options) => Promise.resolve(receive(options)))

        // The controlled core adapter can complete an empty request without
        // a promise or a source transaction.
        const collection = createCollection<Child>({
          getKey: (row) => row.id,
          syncMode: 'on-demand',
          autoIndex: 'eager',
          defaultIndexType: BasicIndex,
          sync: {
            sync({ begin, write, commit, markReady }) {
              markReady()
              return {
                loadSubset(options) {
                  const apply = (
                    rows: Array<Child>,
                  ): LoadSubsetRequestResult => {
                    if (options.signal?.aborted || rows.length === 0)
                      return true
                    begin()
                    for (const value of rows) write({ type: 'insert', value })
                    return commit()
                  }
                  const result = receive(options)
                  if (!(result instanceof Promise)) {
                    const receipt = apply(result)
                    if (phase === 'retry' && receipt === true)
                      synchronousRetries++
                    return receipt
                  }
                  return result.then(async (rows) => {
                    await apply(rows)
                  })
                },
              }
            },
          },
        })
        return { collection, cleanup: () => collection.cleanup() }
      }
      const left = createSide(0)
      const right = createSide(1)
      const live = createLiveQueryCollection((q) =>
        q
          .from({ parent: root })
          .orderBy(({ parent }) =>
            input === replayedReceipt ? db.add(parent.id, 0) : parent.id,
          )
          .limit(1)
          .select(({ parent }) => {
            const include = (source: typeof left) =>
              toArray(
                q
                  .from({ child: source.collection })
                  .where(({ child }) => eq(child.parentId, parent.lookup))
                  .select(({ child }) => ({ id: child.id })),
              )
            const includes = reverse
              ? { right: include(right), left: include(left) }
              : { left: include(left), right: include(right) }
            return { id: parent.id, ...includes }
          }),
      )
      try {
        await live.preload()
        phase = 'failure'
        await update(retired)
        await flush()
        const failed = new Set(
          calls
            .filter(
              (call) => call.phase === 'failure' && call.keys.includes(retired),
            )
            .map((call) => call.side),
        )
        const errors = live.health.error?.errors.map(({ cause }) => cause) ?? []
        const bothFailed =
          failed.size === 2 && faults.every((fault) => errors.includes(fault))
        if (input === replayedReceipt && bothFailed) {
          const repaired = repairedSide === 0 ? left : right
          const pending = repairedSide === 0 ? right : left
          phase = 'replay'
          await repaired.truncate!()
          await flush()
          const remaining = live.health.error?.errors ?? []
          if (
            repaired.collection.has(retired) &&
            !pending.collection.has(retired) &&
            remaining.length === 1 &&
            remaining[0]?.cause === faults[1 - repairedSide]
          )
            observe('reach', input)
        }
        phase = 'retry'
        const status = { outcome: 'pending' }
        const move = Promise.resolve(live.utils.setWindow({ limit: 1 })).then(
          () => {
            status.outcome = 'fulfilled'
            return true
          },
          () => {
            status.outcome = 'rejected'
            return false
          },
        )
        await flush()
        if (input === replayedReceipt) {
          observe('held surviving retry', {
            outcome: status.outcome,
            retriedSides: calls
              .filter((call) => call.phase === 'retry')
              .map((call) => call.side),
          })
        } else if (
          firstRetry.observedInput &&
          bothFailed &&
          (input !== emptyReceipt || synchronousRetries === 2)
        )
          observe('reach', input)
        held.resolve()
        const settled = await move
        observe(checkpoint, {
          retriesForFailedKey: calls.filter(
            (call) => call.phase === 'retry' && call.keys.includes(retired),
          ).length,
          rows: live.toArray.map((row) => ({
            id: row.id,
            left: row.left.map(({ id: child }) => child),
            right: row.right.map(({ id: child }) => child),
          })),
          settled,
          requestErrors: live.health.error?.errors.length ?? 0,
        })
      } finally {
        held.resolve()
        await live.cleanup()
        await left.cleanup()
        await right.cleanup()
        await root.cleanup()
      }
    },
    check(history, trace, expected) {
      const reached = trace.some(
        (event) =>
          event.checkpoint === 'reach' && event.value === history.input,
      )
      if (!reached)
        return violation(
          'first retry input',
          'The retry must follow the two failures and the authored source actions.',
          law,
        )
      if (expected.waiting) {
        const waiting = trace.find(
          (event) => event.checkpoint === 'held surviving retry',
        )?.value
        if (JSON.stringify(waiting) !== JSON.stringify(expected.waiting))
          return violation(
            'held surviving retry',
            'The replayed include is covered and the other retry still owns settlement.',
            law,
            { actual: waiting, expected: expected.waiting },
          )
      }
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      return JSON.stringify(actual) === JSON.stringify(expected.receipt)
        ? pass
        : violation(
            checkpoint,
            'The window must use the applied parent route and clear its settled request errors.',
            law,
            { actual, expected: expected.receipt },
          )
    },
    calibrations: retryInputs.map((input) => ({
      name: `rejects missing retry input evidence for ${input}`,
      law,
      history: { constructed: historyName(input, false) },
      corrupt: (trace) => trace.filter((event) => event.checkpoint !== 'reach'),
    })),
  })
}
