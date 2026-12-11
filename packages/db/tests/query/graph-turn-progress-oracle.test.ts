import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { vi } from 'vitest'
import * as db from '../../src/index.js'
import { getBuilderFromConfig } from '../../src/query/live/collection-registry.js'
import { transactionScopedScheduler } from '../../src/scheduler.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import errorCatalog from '../fixtures/error-site-messages.json'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import { effectDependencyPublication } from './effect-dependency-publication-oracle.js'
import type { SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'

/**
 * A graph turn drains currently available synchronous input before it checks
 * ordered loaders or publishes. An empty-input turn checks loaders once. A
 * loader can write graph input inside its own call; the same turn drains that
 * input and checks loaders again before it publishes, whether the turn began
 * empty or with queued input. ARCHITECTURE.md, "One relational graph",
 * "Mutation boundaries and initial readiness", and "Coherent publication"
 * supply these rules.
 *
 * This owner observes the real builder/D2 boundary and public Collection rows.
 * Its work model is an ordering rule, not a second graph scheduler. A loader
 * check with queued input is already a forbidden prefix. So is another loader
 * check in the same turn without an intervening graph drain or an authored
 * window change. The recorder unwinds only after recording such a prefix. The
 * shared comparison judges that evidence. A legal public call's rejection is
 * an operation observation; construction and teardown failures stay separate.
 * A timeout supplies no verdict. No elapsed-time or D2-operator-count bound exists.
 * A forwarding D2 adapter may do arbitrary local work inside its drain.
 *
 * Grammar controls: empty turns reconstruct the repeated-loader fault; source
 * input reconstructs a skipped drain; a LEFT-joined eligible final row forces
 * synchronous ordered refills. Removing any of those shapes loses that cut.
 * The settled-keyed-demand shape receives an on-demand marker acquisition and
 * checks a window turn with an actual settled demand and no retry callback.
 * Counts cover one through five authored rows, with at least two in the refill
 * shape; values, direction, and a forwarding drain vary independently.
 *
 * Three further dimensions cross every shape. The loader adapter returns
 * nothing, true, or false: the loader boundary returns nothing, so no return
 * value may end or extend a turn. The explicit empty-input turn runs at once
 * or as a job that a transaction context flushes; either way it runs one turn.
 * Its loader can answer with one synchronous source update, as a provider
 * that writes inside its subset load would. That last dimension is the only
 * way the grammar reaches loader input in a turn that began empty; the
 * refill shape's initial turn reaches loader input after a pending start.
 * The publish event is the builder's flush of accumulated changes. A drain
 * that finds no queued input is permitted: D2 runs no operator for it (the
 * D2 operator-work oracle owns that law). Pending
 * provider promises and nonliteral receipts are excluded from the synchronous
 * cut, because they have a different, asynchronous readiness obligation.
 */
type Row = { id: number; rank: number; label: number }
type Shape =
  | 'empty input'
  | 'source input'
  | 'synchronous ordered acquisition'
  | 'settled keyed demand'
type LoaderReturn = 'nothing' | 'true' | 'false'
type Scheduling = 'immediate' | 'transaction context'
type History = {
  shape: Shape
  count: number
  first: number
  label: number
  descending: boolean
  forwarding: boolean
  loaderReturn: LoaderReturn
  scheduling: Scheduling
  loaderWrite: boolean
}
type Work = {
  type: 'turn' | 'drain' | 'loader' | 'window' | 'publish' | 'return'
  turn: number
  pending: boolean
  revision: number
  // Only a publish event records whether the builder had a loader to check.
  loaderInstalled?: boolean
}
const shapes: ReadonlyArray<Shape> = [
  'empty input',
  'source input',
  'synchronous ordered acquisition',
  'settled keyed demand',
]
const workLaw =
  'A graph turn processes synchronous input before loader checks and publication, and checks an empty-input turn once.'

// The turn is a driver observation of the outer builder call. A drain is the
// D2 boundary, not one operator step. Window admission is a separate cause for
// rechecking demand even when it adds no D2 input. Repeated pendingWork probes,
// time spent in a drain, and D2's private passes are deliberately unobserved.
//
// Publication is the turn's flush of accumulated changes. Inside a turn it
// owes the same quiescence as a loader check, and it also owes a loader check
// after the turn's last drain: a synchronous loader can write input that the
// same turn must process before it publishes. A drain that finds no queued
// input is permitted, because it runs no operator work. A flush outside a
// recorded turn (a status change) is not judged here.
function workDifference(work: ReadonlyArray<Work>): string | undefined {
  let currentTurn = -1
  let checked = false
  for (const event of work) {
    if (event.turn !== currentTurn) {
      currentTurn = event.turn
      checked = false
    }
    if (event.type === 'drain' || event.type === 'window') checked = false
    if (event.type === 'publish' && event.turn !== -1) {
      if (event.pending)
        return 'A turn published before its queued graph input drained.'
      if (event.loaderInstalled && !checked)
        return 'A turn published before it checked synchronous loaders after its last drain.'
    }
    if (event.type !== 'loader') continue
    if (event.pending) return 'A loader ran before queued graph input drained.'
    if (checked)
      return 'An empty-input turn checked loaders again without new graph work or window admission.'
    checked = true
  }
  return undefined
}

const loaderReturns: ReadonlyArray<LoaderReturn> = ['nothing', 'true', 'false']
const arbitrary = fc.record({
  shape: fc.constantFrom(...shapes),
  count: fc.integer({ min: 1, max: 5 }),
  first: fc.integer({ min: 1, max: 1000 }),
  label: fc.integer({ min: -100, max: 100 }),
  descending: fc.boolean(),
  forwarding: fc.boolean(),
  loaderReturn: fc.constantFrom(...loaderReturns),
  scheduling: fc.constantFrom<Scheduling>('immediate', 'transaction context'),
  loaderWrite: fc.boolean(),
})

// A loader that writes graph input inside its own call obliges the same turn
// to drain that input, check loaders again, and only then publish. The turn
// may begin with queued input (an initial ordered acquisition) or empty (the
// explicit turn whose loader answers with a source write).
const loaderInputStates = [
  'loader input after an empty immediate start',
  'loader input after an empty scheduled start',
  'loader input after a pending start',
] as const
type LoaderInputState = (typeof loaderInputStates)[number]
function loaderInputReach(
  work: ReadonlyArray<Work>,
  scheduledTurn: number | undefined,
): Array<LoaderInputState> {
  const reached = new Set<LoaderInputState>()
  const turns = new Set(work.map(({ turn }) => turn))
  for (const turn of turns) {
    if (turn === -1) continue
    const events = work.filter((event) => event.turn === turn)
    const wrote = events.some(
      (event, index) =>
        event.type === 'loader' &&
        events
          .slice(index + 1)
          .some((later) => later.type === 'drain' && later.pending),
    )
    if (!wrote) continue
    if (events[0]?.pending) reached.add('loader input after a pending start')
    else if (turn === scheduledTurn)
      reached.add('loader input after an empty scheduled start')
    else reached.add('loader input after an empty immediate start')
  }
  return [...reached]
}
const requiredLoaderInput = new WeakMap<History, LoaderInputState>()
const loaderInputShape = (
  state: LoaderInputState,
): Pick<History, 'shape' | 'scheduling' | 'loaderWrite'> =>
  state === 'loader input after a pending start'
    ? {
        shape: 'synchronous ordered acquisition',
        scheduling: 'immediate',
        loaderWrite: false,
      }
    : {
        shape: 'source input',
        scheduling:
          state === 'loader input after an empty scheduled start'
            ? 'transaction context'
            : 'immediate',
        loaderWrite: true,
      }
const loaderInputConstructions = loaderInputStates.flatMap((state) =>
  loaderReturns.map((loaderReturn) => ({
    name: `${state}, loader returns ${loaderReturn}`,
    enters: [state],
    build: (history: History) => {
      const built = { ...history, ...loaderInputShape(state), loaderReturn }
      requiredLoaderInput.set(built, state)
      return built
    },
  })),
)

// Preserve each builder's obligation for generated outputs, even if an edit
// accidentally returns another legal history cell.
const requiredProgressState = new WeakMap<History, Shape>()

oracleProperty({
  id: 'graph-turn.synchronous-progress',
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
  ],
  law: {
    statement: workLaw,
    authority:
      'Live-query ARCHITECTURE.md, One relational graph, Mutation boundaries and initial readiness, and Coherent publication.',
    limits:
      'One ordered root and one eager or literal-true keyed marker source; finite primitive rows; initial preload, ordinary source updates, same-bounds and wider windows, and explicit no-input graph turns that run at once or at a transaction-context flush. A loader adapter returns an arbitrary value and may answer the explicit turn with one synchronous source update. Checks builder/D2 work order, publication order inside turns, the explicit turn count, and public rows. A flush outside a recorded turn is not judged. Loader input after a pending start is reached only by the initial ordered refill, at once, not by a scheduled turn. No elapsed latency, operator work, asynchronous provider, or arbitrary include topology claim.',
  },
  histories: {
    arbitrary,
    runs: 18,
    fixedSeeds: [2326],
    states: [...shapes, ...loaderInputStates],
    constructed: [
      ...shapes.flatMap((shape) =>
        [false, true].map((forwarding) => ({
          name: `${shape}, ${forwarding ? 'forwarding' : 'direct'} D2`,
          enters: [shape],
          build: (history: History) => {
            const built = { ...history, shape, forwarding }
            requiredProgressState.set(built, shape)
            return built
          },
        })),
      ),
      ...loaderInputConstructions,
    ],
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredProgressState.get(history),
    requiredLoaderInput: requiredLoaderInput.get(history),
  }),
  // Full recomputation uses only authored rows and requested bounds. It shares
  // no loader, graph, or routing state with production.
  model(history) {
    const rows = Array.from(
      {
        length:
          history.shape === 'empty input'
            ? 0
            : history.shape === 'synchronous ordered acquisition' ||
                history.shape === 'settled keyed demand'
              ? Math.max(2, history.count)
              : history.count,
      },
      (_, index) => ({
        id: history.first + index,
        rank: index,
        label: history.label,
      }),
    )
    if (history.descending) rows.reverse()
    if (history.shape === 'synchronous ordered acquisition')
      rows.splice(0, rows.length - 1)
    return {
      initial: rows.slice(0, 1),
      early: rows
        .slice(0, 1)
        .map((row) => ({ ...row, label: history.label + 1 })),
      wider: rows.map((row) => ({ ...row, label: history.label + 1 })),
      changed: rows.map((row) => ({ ...row, label: history.label + 2 })),
      // scheduleGraphRun runs at once outside a transaction context. Inside
      // one it waits for that context's flush, and then runs one turn: input
      // that the turn's own loader writes drains within that turn.
      scheduledTurn:
        history.scheduling === 'immediate'
          ? { beforeFlush: 1, afterFlush: 1 }
          : { beforeFlush: 0, afterFlush: 1 },
    }
  },
  async driver(history, observe) {
    const work: Array<Work> = []
    const stopAfterViolation = new Error('graph work prefix recorded')
    const incompleteInitialCut = new Error('initial synchronous cut recorded')
    const incompleteOrdinaryCut = new Error('ordinary synchronous cut recorded')
    const initialRows = Array.from(
      {
        length:
          history.shape === 'empty input'
            ? 0
            : history.shape === 'synchronous ordered acquisition' ||
                history.shape === 'settled keyed demand'
              ? Math.max(2, history.count)
              : history.count,
      },
      (_, index): Row => ({
        id: history.first + index,
        rank: index,
        label: history.label,
      }),
    )
    const providerRows = history.descending
      ? [...initialRows].reverse()
      : initialRows
    const delivered = new Set<number>()
    let synchronousAcquisitions = 0
    let sourceSync!: Parameters<SyncConfig<Row, number>['sync']>[0]
    const source = db.createCollection<Row, number>({
      getKey: ({ id }) => id,
      syncMode:
        history.shape === 'synchronous ordered acquisition'
          ? 'on-demand'
          : 'eager',
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      sync: {
        sync(sync) {
          sourceSync = sync
          const install = (rows: ReadonlyArray<Row>, signal?: AbortSignal) => {
            sync.begin()
            for (const row of rows) {
              if (delivered.has(row.id)) continue
              delivered.add(row.id)
              sync.write({ type: 'insert', value: row })
            }
            return sync.commit(signal)
          }
          if (history.shape !== 'synchronous ordered acquisition')
            install(initialRows)
          sync.markReady()
          return {
            loadSubset: (options) => {
              const receipt = install(
                rowsForLoadSubset(providerRows, options),
                options.signal,
              )
              if (receipt === true) synchronousAcquisitions++
              return receipt
            },
          }
        },
      },
    })
    const markerRows =
      history.shape === 'synchronous ordered acquisition'
        ? [{ id: providerRows.at(-1)!.id }]
        : initialRows.map(({ id }) => ({ id }))
    let settledKeyedAcquisitions = 0
    const markerDelivered = new Set<number>()
    const markers =
      history.shape === 'settled keyed demand'
        ? db.createCollection<{ id: number }, number>({
            getKey: ({ id }) => id,
            syncMode: 'on-demand',
            autoIndex: 'eager',
            defaultIndexType: db.BTreeIndex,
            sync: {
              sync(sync) {
                sync.markReady()
                return {
                  loadSubset(options) {
                    sync.begin()
                    for (const row of rowsForLoadSubset(markerRows, options)) {
                      if (markerDelivered.has(row.id)) continue
                      markerDelivered.add(row.id)
                      sync.write({ type: 'insert', value: row })
                    }
                    const receipt = sync.commit(options.signal)
                    if (receipt === true) settledKeyedAcquisitions++
                    return receipt
                  },
                }
              },
            },
          })
        : db.createCollection(
            db.localOnlyCollectionOptions({
              getKey: (row: { id: number }) => row.id,
              autoIndex: 'eager',
              defaultIndexType: db.BTreeIndex,
              initialData: markerRows,
            }),
          )
    const live = db.createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .leftJoin({ marker: markers }, ({ row, marker }) =>
          db.eq(row.id, marker.id),
        )
        .where(({ marker }) => db.not(db.isUndefined(marker.id)))
        .orderBy(({ row }) => row.rank, history.descending ? 'desc' : 'asc')
        .limit(1)
        .select(({ row }) => ({
          id: row.id,
          rank: row.rank,
          label: row.label,
        })),
    )
    const builder = getBuilderFromConfig(live.config)!
    const runTurn = builder.maybeRunGraph.bind(builder)
    const instrumentedGraphs = new WeakSet<object>()
    const instrumentedPublications = new WeakSet<object>()
    let turn = 0
    let activeTurn: number | undefined
    let reachedSettledKeyedWindow = false
    let loader: (() => void) | undefined
    let writeOnNextLoader = false
    let scheduledTurn: number | undefined
    const record = (type: Work['type']) => {
      const graph = builder.currentSyncState?.graph
      work.push({
        type,
        turn: activeTurn ?? -1,
        pending: graph?.pendingWork() ?? false,
        revision: builder.getGraphInputRevision(),
        ...(type === 'publish'
          ? { loaderInstalled: loader !== undefined }
          : {}),
      })
      if ((type === 'loader' || type === 'publish') && workDifference(work))
        throw stopAfterViolation
    }
    Object.defineProperty(builder, 'loadMoreFn', {
      configurable: true,
      get: () => loader,
      set(value: (() => void) | undefined) {
        loader =
          value &&
          (() => {
            record('loader')
            value()
            // A provider can answer inside the loader's call. This adapter
            // writes the next ordinary update there once, so the turn that
            // called the loader holds new graph input.
            if (writeOnNextLoader) {
              writeOnNextLoader = false
              void updateLabels(2)
            }
            // The loader boundary returns nothing. This adapter returns an
            // arbitrary value: only queued graph input decides another pass.
            return history.loaderReturn === 'nothing'
              ? undefined
              : history.loaderReturn === 'true'
          })
      },
    })
    builder.maybeRunGraph = () => {
      // This private observation supplies reach only. The model and row/work
      // judgments do not consult the builder's demand representation.
      const demands = Reflect.get(builder, 'activeDemands') as Map<
        string,
        { settled: boolean; retry?: () => void }
      >
      if (
        Reflect.get(builder, 'activeWindowOperation') &&
        [...demands.values()].some(
          (demand) => demand.settled && demand.retry === undefined,
        )
      )
        reachedSettledKeyedWindow = true
      if (activeTurn !== undefined) return runTurn()
      activeTurn = ++turn
      const graph = builder.currentSyncState?.graph
      if (graph && !instrumentedGraphs.has(graph)) {
        instrumentedGraphs.add(graph)
        const drain = graph.run.bind(graph)
        graph.run = () => {
          record('drain')
          // This adapter changes the call boundary without changing graph
          // semantics. Its local work has no imposed speed or count bound.
          const forward = () => drain()
          if (history.forwarding) forward()
          else drain()
        }
      }
      const syncState = builder.currentSyncState
      const flush = syncState?.flushPendingChanges
      if (syncState && flush && !instrumentedPublications.has(syncState)) {
        instrumentedPublications.add(syncState)
        syncState.flushPendingChanges = () => {
          record('publish')
          flush()
        }
      }
      record('turn')
      try {
        runTurn()
      } finally {
        record('return')
        activeTurn = undefined
      }
    }
    const rows = () =>
      live.toArray.map(({ id, rank, label }) => ({ id, rank, label }))
    const updateLabels = (increment: number) => {
      sourceSync.begin()
      for (const row of initialRows)
        sourceSync.write({
          type: 'update',
          value: { ...row, label: history.label + increment },
        })
      return sourceSync.commit()
    }
    let interrupted = false
    let operation = 'initial preload'
    await withHistoryCleanup(
      async () => {
        try {
          const preload = live.preload()
          // Literal-true establishing acquisitions owe initial rows/readiness
          // before the initiating stack returns. Do not await a broken gate
          // before recording the observation it failed to expose.
          void preload.catch(() => {})
          observe('initial synchronous readiness', live.status === 'ready')
          if (live.status !== 'ready') throw incompleteInitialCut
          await preload
          observe('initial', rows())
          operation = 'ordinary source label update before a window move'
          const earlyReceipt = initialRows.length ? updateLabels(1) : true
          const pending = builder.currentSyncState?.graph.pendingWork() ?? false
          observe('ordinary input pending', pending)
          observe('early', rows())
          // Labels change neither ordering nor demand, and no barrier is open.
          // Ordinary source publication therefore stays synchronous.
          if (pending) throw incompleteOrdinaryCut
          await earlyReceipt
          // Authored admission can justify a demand check without new input.
          operation = 'unchanged window'
          record('window')
          await live.utils.setWindow({ limit: 1 })
          operation = 'wider window'
          record('window')
          await live.utils.setWindow({
            limit:
              history.shape === 'settled keyed demand'
                ? Math.max(2, history.count)
                : history.count,
          })
          observe('wider', rows())
          // The public API need not schedule a job for unchanged bounds. This
          // explicit internal turn exercises the documented no-input path,
          // either at once or as a job that its transaction context flushes.
          operation = 'empty-input turn'
          const turnsBefore = turn
          const loaderWrites = history.loaderWrite && initialRows.length > 0
          writeOnNextLoader = loaderWrites
          if (history.scheduling === 'immediate') {
            builder.scheduleGraphRun()
            observe('scheduled turn', {
              beforeFlush: turn - turnsBefore,
              afterFlush: turn - turnsBefore,
            })
          } else {
            const contextId = Symbol('graph-turn context')
            scheduledTurn = turnsBefore + 1
            builder.scheduleGraphRun({ contextId })
            const beforeFlush = turn - turnsBefore
            transactionScopedScheduler.flush(contextId)
            observe('scheduled turn', {
              beforeFlush,
              afterFlush: turn - turnsBefore,
            })
          }
          writeOnNextLoader = false
          if (initialRows.length && !loaderWrites) {
            operation = 'ordinary source label update'
            await updateLabels(2)
          }
          observe('changed', rows())
        } catch (error) {
          if (
            error !== stopAfterViolation &&
            error !== incompleteInitialCut &&
            error !== incompleteOrdinaryCut
          )
            // Construction and teardown are outside this captured boundary.
            // These legal calls owe success with this conforming source.
            observe('public operation error', {
              operation,
              name: error instanceof Error ? error.name : typeof error,
            })
          interrupted = true
        }
        observe('work', work)
        observe('interrupted', interrupted)
        const reached =
          history.shape === 'empty input'
            ? work.some((event) => event.type === 'turn' && !event.pending)
            : history.shape === 'source input'
              ? work.some((event) => event.type === 'drain' && event.pending)
              : history.shape === 'synchronous ordered acquisition'
                ? synchronousAcquisitions > 1
                : settledKeyedAcquisitions > 0 && reachedSettledKeyedWindow
        if (
          !interrupted &&
          reached &&
          work.some((event) => event.type === 'loader')
        )
          observe('reach', history.shape)
        if (!interrupted)
          for (const state of loaderInputReach(work, scheduledTurn))
            observe('reach', state)
      },
      () => [
        () => {
          builder.maybeRunGraph = runTurn
          Object.defineProperty(builder, 'loadMoreFn', {
            configurable: true,
            writable: true,
            value: loader,
          })
        },
        () => live.cleanup(),
        () => source.cleanup(),
        () => markers.cleanup(),
      ],
    )
  },
  check(history, trace, expected) {
    const work = trace.find((event) => event.checkpoint === 'work')?.value as
      Array<Work> | undefined
    if (!work)
      return violation(
        'graph work',
        'The graph work trace is missing.',
        workLaw,
      )
    const difference = workDifference(work)
    if (difference)
      return violation('graph work prefix', difference, workLaw, {
        actual: work,
        expected: 'drained synchronous input and one empty-input loader check',
      })
    const failedOperation = trace.find(
      (event) => event.checkpoint === 'public operation error',
    )
    if (failedOperation)
      return violation(
        'public graph operation',
        'A legal graph operation failed with a conforming synchronous source.',
        workLaw,
        { actual: failedOperation.value, expected: 'successful operation' },
      )
    if (
      !trace.some(
        (event) =>
          event.checkpoint === 'initial synchronous readiness' &&
          event.value === true,
      )
    )
      return violation(
        'initial synchronous cut',
        'Literal-true establishing acquisitions did not expose initial rows and readiness on the initiating stack.',
        workLaw,
      )
    if (
      !trace.some(
        (event) =>
          event.checkpoint === 'ordinary input pending' &&
          event.value === false,
      )
    )
      return violation(
        'ordinary synchronous cut',
        'An ordinary label update left committed graph input unprocessed without a publication barrier.',
        workLaw,
      )
    if (
      !trace.some(
        (event) =>
          event.checkpoint === 'reach' &&
          event.value === (history.requiredState ?? history.shape),
      )
    )
      return violation(
        'graph path',
        'The generated history did not reach its graph-turn state.',
        workLaw,
      )
    if (
      history.requiredLoaderInput &&
      !trace.some(
        (event) =>
          event.checkpoint === 'reach' &&
          event.value === history.requiredLoaderInput,
      )
    )
      return violation(
        'loader input path',
        'The generated history did not write graph input inside its selected loader turn.',
        workLaw,
      )
    const scheduled = trace.find(
      (event) => event.checkpoint === 'scheduled turn',
    )?.value
    if (!isDeepStrictEqual(scheduled, expected.scheduledTurn))
      return violation(
        'scheduled turn',
        'The explicit graph turn did not run once at its scheduling boundary.',
        workLaw,
        { actual: scheduled, expected: expected.scheduledTurn },
      )
    for (const checkpoint of [
      'initial',
      'early',
      'wider',
      'changed',
    ] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (!isDeepStrictEqual(actual, expected[checkpoint]))
        return violation(
          checkpoint,
          'The public rows differ from full recomputation.',
          workLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return pass
  },
  calibrations: [
    {
      name: 'rejects a legal public operation that throws',
      law: workLaw,
      history: { constructed: 'source input, direct D2' },
      corrupt: (trace: ReadonlyArray<Observation>) => [
        ...trace,
        {
          checkpoint: 'public operation error',
          value: { operation: 'initial preload', name: 'TypeError' },
        },
      ],
    },
    {
      name: 'rejects pending input at a loader checkpoint',
      law: workLaw,
      history: { constructed: 'source input, direct D2' },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((event) =>
          event.checkpoint === 'work'
            ? {
                ...event,
                value: [
                  { type: 'loader', turn: 1, pending: true, revision: 1 },
                ],
              }
            : event,
        ),
    },
    {
      name: 'rejects repeated empty-input checks within one turn',
      law: workLaw,
      history: { constructed: 'empty input, direct D2' },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((event) =>
          event.checkpoint === 'work'
            ? {
                ...event,
                value: [
                  { type: 'loader', turn: 1, pending: false, revision: 0 },
                  { type: 'loader', turn: 1, pending: false, revision: 0 },
                ],
              }
            : event,
        ),
    },
    {
      name: 'rejects publication before the loader check that follows a drain',
      law: workLaw,
      history: {
        constructed:
          'loader input after an empty immediate start, loader returns nothing',
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((event) =>
          event.checkpoint === 'work'
            ? {
                ...event,
                value: [
                  { type: 'turn', turn: 1, pending: false, revision: 0 },
                  { type: 'drain', turn: 1, pending: false, revision: 0 },
                  { type: 'loader', turn: 1, pending: false, revision: 0 },
                  { type: 'drain', turn: 1, pending: true, revision: 1 },
                  {
                    type: 'publish',
                    turn: 1,
                    pending: false,
                    revision: 1,
                    loaderInstalled: true,
                  },
                ],
              }
            : event,
        ),
    },
    {
      name: 'rejects publication with queued graph input',
      law: workLaw,
      history: { constructed: 'source input, direct D2' },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((event) =>
          event.checkpoint === 'work'
            ? {
                ...event,
                value: [
                  { type: 'turn', turn: 1, pending: true, revision: 1 },
                  {
                    type: 'publish',
                    turn: 1,
                    pending: true,
                    revision: 1,
                    loaderInstalled: false,
                  },
                ],
              }
            : event,
        ),
    },
    {
      name: 'rejects a scheduled turn that runs before its context flushes',
      law: workLaw,
      history: {
        constructed:
          'loader input after an empty scheduled start, loader returns true',
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((event) =>
          event.checkpoint === 'scheduled turn'
            ? { ...event, value: { beforeFlush: 1, afterFlush: 1 } }
            : event,
        ),
    },
    ...loaderInputConstructions.map(({ name, enters: [state] }) => ({
      name: `${name}: rejects missing loader input`,
      law: workLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (event) => event.checkpoint !== 'reach' || event.value !== state,
        ),
    })),
    ...shapes.flatMap((shape) =>
      [false, true].map((forwarding) => ({
        name: `${shape}, ${forwarding ? 'forwarding' : 'direct'} D2: rejects missing generated graph path`,
        law: workLaw,
        history: {
          constructed: `${shape}, ${forwarding ? 'forwarding' : 'direct'} D2`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((event) => event.checkpoint !== 'reach'),
      })),
    ),
  ],
})
/**
 * A graph failure crashes its current live query with the thrown error. It
 * cannot publish from the partly advanced graph, and later input cannot run
 * that graph again. An obsolete graph failure cannot crash a cleaned-up query.
 * If an eager source already failed the initial load, that first-load error
 * keeps its authority. These are ARCHITECTURE law 16 and the graph-failure
 * paragraph under Identity; none changes the progress law above.
 *
 * Faults occur inside the real functional projection, after a public preload
 * or inside its initial drain. The independent model retains only which run
 * may still decide the public status. It does not model builder catch guards.
 */
const failureShapes = [
  'current graph',
  'retired graph',
  'failed initial source',
] as const
const failureEnvironments = [
  'development',
  'production',
  'without process',
] as const
type FailureHistory = {
  shape: (typeof failureShapes)[number]
  environment: (typeof failureEnvironments)[number]
  id: number
  label: number
}
const failureLaw =
  'Only a current, serving graph failure crashes its live query, preserving the original error and prior publication.'
const failureState = ({
  shape,
  environment,
}: Pick<FailureHistory, 'shape' | 'environment'>) =>
  `${shape} in ${environment}`
const failureCells = failureShapes.flatMap((shape) =>
  failureEnvironments.map((environment) => ({ shape, environment })),
)

const requiredFailureState = new WeakMap<FailureHistory, string>()

oracleProperty({
  id: 'graph-turn.failure-fidelity',
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
  ],
  law: {
    statement: failureLaw,
    authority:
      'Live-query ARCHITECTURE.md, graph-run failure under Identity, Cleanup/restart, and normative law 16; frozen error 212 catalog and production-error-messages-oracle.test.ts diagnostic policy.',
    limits:
      'One eager source and a faulting real functional projection. Current graph failure after readiness, cleanup inside that projection, and source failure inside initial projection; exact error identity, terminal status, prior rows, and a later explicit graph turn. No arbitrary operator or asynchronous provider fault claim.',
  },
  histories: {
    arbitrary: fc.record({
      shape: fc.constantFrom(...failureShapes),
      environment: fc.constantFrom(...failureEnvironments),
      id: fc.integer({ min: 1, max: 1000 }),
      label: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: failureCells.map(failureState),
    constructed: failureCells.map((cell) => ({
      name: failureState(cell),
      enters: [failureState(cell)],
      build: (history: FailureHistory) => {
        const built = { ...history, ...cell }
        requiredFailureState.set(built, failureState(cell))
        return built
      },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredFailureState.get(history),
  }),
  model: ({ shape, environment, id, label }) => ({
    status:
      shape === 'current graph'
        ? 'crashed'
        : shape === 'retired graph'
          ? 'cleaned-up'
          : 'error',
    error:
      shape === 'current graph'
        ? 'graph error'
        : shape === 'retired graph'
          ? 'none'
          : 'source error',
    rows: shape === 'current graph' ? [{ id, label }] : [],
    laterGraphCalls: 0,
    diagnostics:
      shape === 'current graph'
        ? [
            environment === 'development'
              ? `[Live Query Error] ${errorCatalog['212'].template}`
              : 'TanStack DB error 212: https://tanstack.com/db/latest/docs/errors#error-212',
          ]
        : [],
  }),
  async driver({ shape, environment, id, label }, observe) {
    const graphError = new Error('the real graph projection failed')
    const sourceError = new Error('the eager initial load failed first')
    let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
    const source = db.createCollection<Row, number>({
      getKey: (row) => row.id,
      sync: {
        sync(operations) {
          sync = operations
          operations.begin()
          operations.write({ type: 'insert', value: { id, rank: 0, label } })
          operations.commit()
          if (shape !== 'failed initial source') operations.markReady()
        },
      },
    })
    let failProjection = shape === 'failed initial source'
    let cleanup: Promise<void> | undefined
    let faultCalls = 0
    const live = db.createLiveQueryCollection((q) =>
      q.from({ row: source }).fn.select(({ row }) => {
        if (failProjection) {
          faultCalls++
          if (shape === 'retired graph') cleanup = cleanupQuery()
          if (shape === 'failed initial source') sync.fail(sourceError)
          throw graphError
        }
        return { id: row.id, label: row.label }
      }),
    )
    const cleanupQuery = () => live.cleanup()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    const builder = getBuilderFromConfig(live.config)!
    let reached = false
    const read = () =>
      live.toArray.map((row) => ({ id: row.id, label: row.label }))
    await withHistoryCleanup(
      async () => {
        let thrown: unknown
        const enterEnvironment = () => {
          if (environment === 'without process')
            vi.stubGlobal('process', undefined)
          else vi.stubEnv('NODE_ENV', environment)
        }
        if (shape === 'failed initial source') {
          try {
            enterEnvironment()
            await live.preload()
          } catch (error) {
            thrown = error
          } finally {
            vi.unstubAllGlobals()
            vi.unstubAllEnvs()
          }
        } else {
          await live.preload()
          failProjection = true
          try {
            enterEnvironment()
            sync.begin()
            sync.write({
              type: 'update',
              value: { id, rank: 0, label: label + 1 },
            })
            sync.commit()
          } catch (error) {
            thrown = error
          } finally {
            vi.unstubAllGlobals()
            vi.unstubAllEnvs()
          }
        }
        if (cleanup) await cleanup
        reached =
          faultCalls > 0 &&
          (thrown === graphError ||
            (shape === 'failed initial source' && thrown === sourceError))
        const callsBefore = faultCalls
        let laterThrown: unknown
        if (shape === 'current graph') {
          try {
            sync.begin()
            sync.write({
              type: 'update',
              value: { id, rank: 0, label: label + 2 },
            })
            sync.commit()
            builder.scheduleGraphRun()
          } catch (error) {
            laterThrown = error
          }
        }
        const publicError = live.health.error?.cause
        observe('failure', {
          status: live.status,
          error:
            publicError === graphError
              ? 'graph error'
              : publicError === sourceError
                ? 'source error'
                : publicError == null
                  ? 'none'
                  : 'other error',
          rows: read(),
          laterGraphCalls: faultCalls - callsBefore,
          diagnostics:
            shape === 'current graph'
              ? errorLog.mock.calls.map((call) => call[0])
              : [],
        })
        observe('later throw', laterThrown === undefined)
        if (reached) observe('reach', failureState({ shape, environment }))
      },
      () => [
        () => {
          failProjection = false
          vi.unstubAllGlobals()
          vi.unstubAllEnvs()
          errorLog.mockRestore()
        },
        () => live.cleanup(),
        () => source.cleanup(),
      ],
    )
  },
  check(history, trace, expected) {
    const actual = trace.find((event) => event.checkpoint === 'failure')?.value
    if (!isDeepStrictEqual(actual, expected))
      return violation(
        'graph failure',
        'The graph failure changed the wrong public state or lost its error.',
        failureLaw,
        { actual, expected },
      )
    if (
      !trace.some(
        (event) =>
          event.checkpoint === 'reach' &&
          event.value === (history.requiredState ?? failureState(history)),
      )
    )
      return violation(
        'graph fault path',
        'The generated graph fault did not reach its declared state.',
        failureLaw,
      )
    if (
      !trace.some(
        (event) => event.checkpoint === 'later throw' && event.value === true,
      )
    )
      return violation(
        'terminal graph',
        'A later graph turn ran a failed graph.',
        failureLaw,
      )
    return pass
  },
  calibrations: failureCells.map((cell) => ({
    name: `${failureState(cell)}: rejects missing fault reach`,
    law: failureLaw,
    history: { constructed: failureState(cell) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter((event) => event.checkpoint !== 'reach'),
  })),
})

/**
 * Cleanup can reenter any graph collaborator through ordinary user code: a
 * functional projection, synchronous provider, or publication listener. The
 * retired turn cannot acquire more work, publish, or mark a successor ready.
 * A restart from cleaned-up is legal (ARCHITECTURE, Cleanup/restart). This
 * model simply recomputes the successor's initial window from installed source
 * rows; it has no graph generation or catch-guard state.
 * The acquisition-order observation follows the graph-wide input-progress law
 * in "Mutation boundaries and initial readiness": an establishing request is
 * permitted, but a continuation cannot race input that has not reached D2.
 */
const retirementPhases = ['projection', 'provider', 'publication'] as const
type RetirementHistory = {
  phase: (typeof retirementPhases)[number]
  restart: boolean
  first: number
  label: number
}
const retirementState = ({
  phase,
  restart,
}: Pick<RetirementHistory, 'phase' | 'restart'>) =>
  `${phase} cleanup ${restart ? 'with' : 'without'} restart`
const retirementCells = retirementPhases.flatMap((phase) =>
  [false, true].map((restart) => ({ phase, restart })),
)
const retirementLaw =
  'Cleanup retires the whole graph turn before a successor sync run can publish.'
const requiredRetirementState = new WeakMap<RetirementHistory, string>()

oracleProperty({
  id: 'graph-turn.retirement',
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph',
  ],
  law: {
    statement: retirementLaw,
    authority:
      'Live-query ARCHITECTURE.md, Cleanup/restart, Mutation boundaries and initial readiness, and normative laws 6, 9, 14, and 16.',
    limits:
      'A controlled synchronous indexed ordered source; cleanup reenters through a real projection, source acquisition, or root subscriber; an optional restart begins at the public cleaned-up status event. Checks final public rows/readiness, operation rejection, and absence of requests after retirement; no asynchronous provider teardown or arbitrary graph topology claim.',
  },
  histories: {
    arbitrary: fc.record({
      phase: fc.constantFrom(...retirementPhases),
      restart: fc.boolean(),
      first: fc.integer({ min: 1, max: 1000 }),
      label: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: retirementCells.map(retirementState),
    constructed: retirementCells.map((cell) => ({
      name: retirementState(cell),
      enters: [retirementState(cell)],
      build: (sample: RetirementHistory) => {
        const built = { ...sample, ...cell }
        requiredRetirementState.set(built, retirementState(cell))
        return built
      },
    })),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredRetirementState.get(history),
  }),
  model: ({ phase, restart, first, label }) => ({
    status: restart ? 'ready' : 'cleaned-up',
    rows: restart
      ? [{ id: first, label: label + (phase === 'provider' ? 0 : 1) }]
      : [],
    move: phase === 'provider' ? 'aborted' : 'none',
    window: { offset: 0, limit: 1 },
    prematureAcquisition: false,
    next: restart
      ? { status: 'ready', rows: [{ id: first, label: label + 3 }] }
      : null,
  }),
  async driver(history, observe) {
    const { phase, restart, first, label } = history
    const providerRows = [
      { id: first, rank: 0, label },
      { id: first + 1, rank: 1, label },
    ]
    let sync!: Parameters<SyncConfig<Row, number>['sync']>[0]
    const delivered = new Set<number>()
    let armed = false
    let retirements = 0
    const acquisitionCounts = new Map<number, number>()
    let prematureAcquisition = false
    let cleanup: Promise<void> | undefined
    const source = db.createCollection<Row, number>({
      getKey: (row) => row.id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: db.BTreeIndex,
      sync: {
        sync(operations) {
          sync = operations
          operations.markReady()
          return {
            loadSubset(options) {
              const count = acquisitionCounts.get(retirements) ?? 0
              acquisitionCounts.set(retirements, count + 1)
              // The first request establishes this sync run's input. A later
              // continuation must wait for any synchronous input it supplied
              // to reach the current graph before selecting another request.
              if (count > 0 && builder.currentSyncState?.graph.pendingWork())
                prematureAcquisition = true
              operations.begin()
              for (const row of rowsForLoadSubset(providerRows, options)) {
                if (delivered.has(row.id)) continue
                delivered.add(row.id)
                operations.write({ type: 'insert', value: row })
              }
              const receipt = operations.commit(options.signal)
              if (armed && phase === 'provider') retire()
              return receipt
            },
          }
        },
      },
    })
    const live = db.createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank)
        .limit(1)
        .fn.select(({ row }) => {
          if (armed && phase === 'projection') retire()
          return { id: row.id, label: row.label }
        }),
    )
    const stopStatus = live.on('status:change', ({ status }) => {
      if (restart && status === 'cleaned-up') live.startSyncImmediate()
    })
    const builder = getBuilderFromConfig(live.config)!
    const retire = () => {
      armed = false
      retirements++
      cleanup = live.cleanup()
    }
    const readRows = () =>
      live.toArray.map((row) => ({ id: row.id, label: row.label }))
    let stopPublication: (() => void) | undefined
    await withHistoryCleanup(
      async () => {
        await live.preload()
        const subscription = live.subscribeChanges(
          () => {
            if (armed && phase === 'publication') retire()
          },
          { includeInitialState: false },
        )
        stopPublication = () => subscription.unsubscribe()
        armed = true
        let move = 'none'
        if (phase === 'provider') {
          try {
            await live.utils.setWindow({ limit: 2 })
            move = 'fulfilled'
          } catch (error) {
            move =
              error instanceof Error && error.name === 'AbortError'
                ? 'aborted'
                : 'other error'
          }
        } else {
          sync.begin()
          sync.write({
            type: 'update',
            value: { ...providerRows[0]!, label: label + 1 },
          })
          sync.commit()
        }
        if (cleanup) await cleanup
        if (restart) {
          builder.scheduleGraphRun()
          await live.preload()
        }
        const result = {
          status: live.status,
          rows: readRows(),
          move,
          window: live.utils.getWindow(),
        }
        let next: {
          status: string
          rows: Array<Pick<Row, 'id' | 'label'>>
        } | null = null
        if (restart) {
          sync.begin()
          sync.write({
            type: 'update',
            value: { ...providerRows[0]!, label: label + 3 },
          })
          sync.commit()
          next = {
            status: live.status,
            rows: readRows(),
          }
        }
        observe('retirement', { ...result, next, prematureAcquisition })
        if (retirements === 1) observe('reach', retirementState(history))
      },
      () => [
        () => {
          armed = false
          stopPublication?.()
          stopStatus()
        },
        () => live.cleanup(),
        () => source.cleanup(),
      ],
    )
  },
  check(history, trace, expected) {
    const actual = trace.find(
      (event) => event.checkpoint === 'retirement',
    )?.value
    if (!isDeepStrictEqual(actual, expected))
      return violation(
        'retired graph turn',
        'A discarded graph turn changed the public result or window outcome.',
        retirementLaw,
        { actual, expected },
      )
    if (
      !trace.some(
        (event) =>
          event.checkpoint === 'reach' &&
          event.value === (history.requiredState ?? retirementState(history)),
      )
    )
      return violation(
        'retirement path',
        'The generated cleanup did not enter the required collaborator.',
        retirementLaw,
      )
    return pass
  },
  calibrations: retirementCells.map((cell) => ({
    name: `${retirementState(cell)}: rejects missing reach`,
    law: retirementLaw,
    history: { constructed: retirementState(cell) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter((event) => event.checkpoint !== 'reach'),
  })),
})

// The same graph-ordering law reaches an Effect that joins one raw source
// with that source's initially idle live-query projection.
oracleProperty({
  id: `graph-turn.effect-dependency-publication`,
  law: effectDependencyPublication.law,
  owns: [
    `src/query/effect.ts#EffectPipelineRunner.start`,
    `src/query/live/graph-scheduler.ts#scheduleQueryGraphRun`,
  ],
  histories: effectDependencyPublication.histories,
  resolve: effectDependencyPublication.resolve,
  model: effectDependencyPublication.model,
  driver: effectDependencyPublication.driver,
  check: effectDependencyPublication.check,
  calibrations: effectDependencyPublication.calibrations,
})
