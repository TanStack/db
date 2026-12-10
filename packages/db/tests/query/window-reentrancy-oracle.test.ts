import fc from 'fast-check'
import { TopKWithFractionalIndexOperator } from '@tanstack/db-ivm'
import { vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { SetWindowReentrancyError } from '../../src/errors.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { flushPromises } from '../utils.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { Observation } from '../oracle-config.js'
import type { SyncConfig } from '../../src/types.js'

/**
 * A window request made from its own ordered acquisition or while the graph
 * publishes synchronously throws before it can change that window. The model
 * applies only the outer legitimate operation to the sorted source relation.
 */
const entryPoints = [
  'ordered-startup',
  'graph-publication',
  'downstream-publication',
] as const
type EntryPoint = (typeof entryPoints)[number]
type History = { entry: EntryPoint; width: number; firstId: number }
type Row = { id: number; rank: number; revision: number }
const sourceRows = ({ firstId }: History): Array<Row> =>
  Array.from({ length: 6 }, (_, rank) => ({
    id: firstId + rank,
    rank,
    revision: 0,
  }))

oracleProperty({
  id: 'pagination.window-reentrancy',
  law: {
    statement:
      'A reentered window move throws SetWindowReentrancyError and leaves the outer operation authoritative.',
    authority:
      'Live-query ARCHITECTURE.md, Atomic window publication and Coherent publication. The public SetWindowReentrancyError names the admission boundary.',
    limits:
      'One first-request provider callback, one ordinary publication, or a downstream callback during an imperative move. No asynchronous reentry after the outer operation returns.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
  ],
  histories: {
    arbitrary: fc.record({
      entry: fc.constantFrom(...entryPoints),
      width: fc.integer({ min: 1, max: 3 }),
      firstId: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: entryPoints,
    constructed: entryPoints.map((entry) => ({
      name: entry,
      enters: [entry],
      build: (sample: History) => ({ ...sample, entry }),
    })),
  },
  resolve: (history) => history,
  model(history) {
    const offset = history.entry === 'downstream-publication' ? 1 : 0
    return {
      window: { offset, limit: history.width },
      rows: sourceRows(history)
        .slice(offset, offset + history.width)
        .map(({ id }) => id),
      receipt: 'reentrancy-error',
    }
  },
  async driver(history, observe) {
    const rows = sourceRows(history)
    const installed = new Set<number>()
    const onDemand = history.entry === 'ordered-startup'
    let operations!: Parameters<SyncConfig<Row, number>['sync']>[0]
    let receipt: string | undefined
    const reenter = () => {
      if (receipt !== undefined) return
      receipt = 'entered'
      try {
        const result = live.utils.setWindow({
          offset: 2,
          limit: history.width + 1,
        })
        if (result instanceof Promise) void result.catch(() => {})
        receipt = 'accepted'
      } catch (error) {
        receipt =
          error instanceof SetWindowReentrancyError
            ? 'reentrancy-error'
            : 'other-error'
      }
      observe('reach', history.entry)
    }
    const source = createCollection<Row, number>({
      getKey: ({ id }) => id,
      syncMode: onDemand ? 'on-demand' : 'eager',
      autoIndex: 'eager',
      defaultIndexType: BTreeIndex,
      sync: {
        sync(sync) {
          operations = sync
          if (onDemand) {
            sync.markReady()
            return {
              loadSubset(options) {
                reenter()
                const newRows = rowsForLoadSubset(rows, options).filter(
                  ({ id }) => !installed.has(id),
                )
                sync.begin()
                for (const value of newRows) {
                  installed.add(value.id)
                  sync.write({ type: 'insert', value })
                }
                return sync.commit()
              },
            }
          }
          sync.begin()
          for (const value of rows) sync.write({ type: 'insert', value })
          sync.commit()
          sync.markReady()
          return undefined
        },
      },
    })
    const live = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank)
        .limit(history.width),
    )
    const downstream =
      history.entry === 'downstream-publication'
        ? createLiveQueryCollection((q) => q.from({ row: live }))
        : undefined
    let unsubscribe: (() => void) | undefined
    try {
      await live.preload()
      if (downstream) {
        await downstream.preload()
        const subscription = downstream.subscribeChanges(reenter)
        unsubscribe = () => subscription.unsubscribe()
        await live.utils.setWindow({ offset: 1, limit: history.width })
      } else if (!onDemand) {
        const subscription = live.subscribeChanges(reenter)
        unsubscribe = () => subscription.unsubscribe()
        const previousValue = rows[0]!
        operations.begin()
        operations.write({
          type: 'update',
          previousValue,
          value: { ...previousValue, revision: 1 },
        })
        await operations.commit()
      }
      observe('outer operation settled', {
        window: live.utils.getWindow(),
        rows: live.toArray.map(({ id }) => id),
        receipt,
      })
    } finally {
      unsubscribe?.()
      await downstream?.cleanup()
      await live.cleanup()
      await source.cleanup()
    }
  },
  check(history, trace, expected) {
    const checkpoint = 'outer operation settled'
    const actual = trace.find((event) => event.checkpoint === checkpoint)?.value
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        (event) =>
          event.checkpoint === 'reach' && event.value === history.entry,
      )
      ? pass
      : violation(
          checkpoint,
          'reentry did not reject before changing the requested window',
          'window reentrancy',
          { actual, expected },
        )
  },
})

/**
 * A local snapshot read can fail after the provider returns from an
 * acquisition while an imperative window call is still on its stack.
 * The failed operation leaves the previous window authoritative, including
 * its width when a later call supplies only an offset. Track cancellation at
 * the operation-owner boundary to distinguish retiring a failed operation
 * from leaving it registered until the Collection is cleaned up.
 * A second sync run reentered from the cleaned-up event owns its new window
 * and later source delivery even if the first run is still unwinding a throw.
 * A fault in the compiled window callback also exercises the unattached cut,
 * where no load-operation receipt exists to cancel.
 */
const windowFailures = [
  'active query',
  'active window callback',
  'retired query',
  'unattached query',
] as const
type WindowFailureHistory = {
  firstId: number
  width: number
  descending: boolean
  failure: (typeof windowFailures)[number]
}
const windowFailureState = (failure: WindowFailureHistory['failure']) =>
  `window collaborator fails in ${failure}`
const windowFailureLaw =
  'A synchronous window failure retires its imperative operation when one was opened. The settled bounds govern the next partial move, and a restarted sync run retains authority over its own window.'
const requiredWindowFailure = new WeakMap<WindowFailureHistory, string>()
const windowFailureConstructions = windowFailures.map((failure) => {
  const state = windowFailureState(failure)
  return {
    name: state,
    enters: [state],
    build(sample: WindowFailureHistory) {
      const history = { ...sample, failure }
      requiredWindowFailure.set(history, state)
      return history
    },
  }
})

oracleProperty({
  id: 'pagination.window-synchronous-failure',
  law: {
    statement: windowFailureLaw,
    authority:
      'Live-query ARCHITECTURE.md, Ordered requests, continuation and recovery and Atomic window publication. A synchronous acquisition result stays provisional until its local read returns. An omitted bound inherits the still-settled window.',
    limits:
      'One unindexed on-demand source with distinct finite ranks. A larger window acquires rows and its local snapshot read throws, followed by a same-run retry. An injected fault in the compiled window callback instead runs before attachment or after retiring and restarting the sync run on the failure stack.',
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
  ],
  histories: {
    arbitrary: fc.record({
      firstId: fc.integer({ min: 1, max: 100 }),
      width: fc.integer({ min: 2, max: 4 }),
      descending: fc.boolean(),
      failure: fc.constantFrom(...windowFailures),
    }),
    runs: 10,
    fixedSeeds: [2326],
    states: windowFailureConstructions.map(({ name }) => name),
    constructed: windowFailureConstructions,
  },
  resolve(history) {
    return {
      ...history,
      required:
        requiredWindowFailure.get(history) ??
        windowFailureState(history.failure),
    }
  },
  model({ firstId, descending, failure }) {
    const first = descending ? firstId + 5 : firstId
    const second = descending ? first - 1 : first + 1
    if (failure === 'retired query') {
      return {
        failed: { rejected: true },
        successor: {
          ready: true,
          window: { offset: 0, limit: 1 },
          rows: [{ id: first, revision: 1 }],
        },
      }
    }
    if (failure === 'unattached query') {
      return {
        failed: {
          receipt: 'own error',
          window: { offset: 0, limit: 1 },
          rows: [],
          publications: [],
          retired: false,
        },
      }
    }
    return {
      failed: {
        receipt: 'own error',
        window: { offset: 0, limit: 1 },
        rows: [first],
        publications: [],
        retired: true,
      },
      ...(failure === 'active window callback' && {
        'ordinary write': {
          rows: [{ id: first, revision: 0 }],
          publications: [],
        },
      }),
      retried: {
        window: { offset: 1, limit: 1 },
        rows: [second],
        publications: [[second]],
      },
    }
  },
  async driver(history, observe) {
    const rows = Array.from({ length: 6 }, (_, rank) => ({
      id: history.firstId + rank,
      rank,
      revision: 0,
    }))
    if (history.descending) rows.reverse()
    const error = new Error('synchronous window acquisition failed')
    const installed = new Set<number>()
    let inMove = false
    let applied = false
    // The compiled window and snapshot callbacks can set this inside setWindow.
    let failedRead = false as boolean
    let cleanup: Promise<void> | undefined
    let restart: Promise<void> | undefined
    let sourceSync!: Parameters<SyncConfig<Row, number>['sync']>[0]
    const source = createCollection<Row, number>({
      getKey: ({ id }) => id,
      syncMode: 'on-demand',
      autoIndex: 'off',
      sync: {
        sync(operations) {
          sourceSync = operations
          const { begin, write, commit, markReady } = operations
          markReady()
          const apply = (selected: Array<Row>, signal?: AbortSignal) => {
            begin()
            for (const value of selected) {
              write({ type: 'insert', value })
              installed.add(value.id)
            }
            return commit(signal)
          }
          return {
            loadSubset(options) {
              const selected = rowsForLoadSubset(rows, options).filter(
                ({ id }) => !installed.has(id),
              )
              const receipt = apply(selected, options.signal)
              if (inMove && selected.length > 0)
                applied = source.has(selected[0]!.id)
              return receipt
            },
          }
        },
      },
    })
    const windowOperator = TopKWithFractionalIndexOperator.prototype
    const moveWindow = windowOperator.moveTopK
    const compiledWindow = vi
      .spyOn(windowOperator, 'moveTopK')
      .mockImplementation(function (this: typeof windowOperator, options) {
        moveWindow.call(this, options)
        if (!inMove || failedRead || history.failure === 'active query') return
        failedRead = true
        if (history.failure === 'retired query') {
          cleanup = live.cleanup()
          void cleanup.catch(() => {})
        }
        throw error
      })
    const live = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank, history.descending ? 'desc' : 'asc')
        .limit(1),
    )
    const stopRestart = live.on('status:cleaned-up', () => {
      if (history.failure === 'retired query' && inMove) {
        restart = live.preload()
        void restart.catch(() => {})
      }
    })
    const localRead = source.currentStateAsChanges.bind(source)
    const snapshot = vi
      .spyOn(source, 'currentStateAsChanges')
      .mockImplementation((options) => {
        if (
          history.failure === 'active query' &&
          inMove &&
          applied &&
          !failedRead
        ) {
          failedRead = true
          throw error
        }
        return localRead(options)
      })
    let retired = false
    const beginOperation = live._sync.beginLoadSubsetOperation.bind(live._sync)
    const operation = vi
      .spyOn(live._sync, 'beginLoadSubsetOperation')
      .mockImplementation(() => {
        const receipt = beginOperation()
        return {
          wait: receipt.wait,
          cancel() {
            receipt.cancel()
            retired = true
          },
        }
      })
    const publications: Array<Array<number>> = []
    const read = () => live.toArray.map(({ id }) => id)
    const readRevisions = () =>
      live.toArray.map(({ id, revision }) => ({ id, revision }))
    const updateFirstSourceRow = async () => {
      const first = rows[0]!
      sourceSync.begin()
      sourceSync.write({
        type: 'update',
        previousValue: first,
        value: { ...first, revision: 1 },
      })
      await sourceSync.commit()
      await flushPromises()
    }
    let stop: (() => void) | undefined
    try {
      if (history.failure !== 'unattached query') {
        await live.preload()
        await flushPromises()
        const subscription = live.subscribeChanges(
          () => publications.push(read()),
          { includeInitialState: false },
        )
        stop = () => subscription.unsubscribe()
      }
      let pending: true | Promise<void> | undefined
      let outcome = 'fulfilled'
      inMove = true
      try {
        pending = live.utils.setWindow({ limit: history.width })
      } catch (failure) {
        outcome = failure === error ? 'own error' : 'different error'
      } finally {
        inMove = false
      }
      if (pending instanceof Promise) {
        outcome = await Promise.race([
          pending.then(
            () => 'fulfilled',
            (failure: unknown) =>
              failure === error ? 'own error' : 'different error',
          ),
          flushPromises().then(() => 'pending'),
        ])
      }
      if (history.failure === 'retired query') {
        observe('failed', {
          rejected: outcome === 'own error' || outcome === 'different error',
        })
        if (!failedRead || !cleanup || !restart) return
        observe('reach', windowFailureState(history.failure))
        try {
          await cleanup
          await Promise.race([restart, flushPromises().then(() => undefined)])
          await updateFirstSourceRow()
          observe('successor', {
            ready: live.isReady(),
            window: live.utils.getWindow(),
            rows: readRevisions(),
          })
        } catch (failure) {
          observe('successor', { failure: String(failure) })
        }
        return
      }
      if (failedRead) observe('reach', windowFailureState(history.failure))
      observe('failed', {
        receipt: outcome,
        window: live.utils.getWindow(),
        rows: read(),
        publications: [...publications],
        retired,
      })
      if (history.failure === 'unattached query') return
      if (history.failure === 'active window callback') {
        await updateFirstSourceRow()
        observe('ordinary write', {
          rows: readRevisions(),
          publications: [...publications],
        })
      }
      try {
        await live.utils.setWindow({ offset: 1 })
        observe('retried', {
          window: live.utils.getWindow(),
          rows: read(),
          publications,
        })
      } catch (failure) {
        observe('retried', { failure: String(failure) })
      }
    } finally {
      stop?.()
      stopRestart()
      snapshot.mockRestore()
      compiledWindow.mockRestore()
      operation.mockRestore()
      await live.cleanup()
      await source.cleanup()
    }
  },
  check({ required }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === 'reach' && value === required,
      )
    )
      return violation(
        'window failure reach',
        'The required collaborator did not fail inside the window call.',
        windowFailureLaw,
      )
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          'The failed call or partial retry published a different window.',
          windowFailureLaw,
          { actual, expected: prediction },
        )
    }
    return pass
  },
  calibrations: windowFailureConstructions.map(({ name }) => ({
    name: `${name}: rejects missing failure reach`,
    law: windowFailureLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
  })),
})
