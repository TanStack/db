/**
 * This oracle owns a window move whose native local snapshot read fails after a
 * provisional subset result, checked on the live query's rows, window, status
 * and `utils.lastSubsetError` around `utils.setWindow(...)`. It owns
 * `CollectionConfigBuilder.setWindow` and `recordSubsetError`,
 * `CollectionSubscriber.loadMoreIfNeeded`,
 * `src/query/live/ordered-source-loader.ts` and
 * `CollectionSubscription.requestSnapshot`.
 *
 * ```ts
 * live.utils.setWindow(window) // → fails with the original Error, when the following local snapshot read fails
 *                              // → rows, window and status keep the last settled snapshot
 * live.utils.setWindow(window) // → a later explicit retry settles with the numeric sort-and-slice window
 * ```
 *
 * A provisional subset result does not complete a window. If the following
 * native local snapshot read fails, that window fails with the same Error and
 * keeps its last settled public snapshot. A later explicit retry may publish
 * its complete chosen window. Authority: ARCHITECTURE.md, Ordered requests,
 * continuation, and recovery; Atomic window publication; and law9.
 *
 * This extends the primary pagination oracle's failure grammar. The model is
 * an independent numeric sort and slice. The same window, publication and
 * error judgment checks generated histories, the fixed regression, three controls for the mutation outcomes, and a
 * terminal-snapshot control. It accepts either a throw or a rejected promise;
 * there is no new synchronous-throw or exact-read-count promise.
 *
 * The native path is an unindexed on-demand Collection. Every provider row is
 * installed before readiness, so literal true honestly fulfills finite loads
 * without writing during the move. A filtered-out object's Symbol.toStringTag
 * getter injects a transient local normalization failure. Two throws keep the
 * fault present through the current scan fallback; that count is a controlled
 * fault premise, not required product work. Reach requires the actual native
 * snapshot fault after the finite literal answer, not a label on the input.
 *
 * A second fault path makes the same promise for a synchronous fault in the
 * graph call of a window move. The driver replaces the builder's graph-call
 * hook so that it throws once inside the failed move, the controlled fault
 * that the loader-state oracle also uses; it is not claimed to be an adapter
 * or native graph throw. No older window is pending, so the move owns the
 * whole failure: it fails with that Error, the last settled rows, window and
 * status stay public, and an unarmed retry of the same window settles with the
 * complete chosen window. This path is not a subset load failure, so it does
 * not judge `lastSubsetError`.
 *
 * Limits: one Node core path, numeric order terms, successful literal adapters,
 * no concurrent writes or holds, and one transient local normalization fault
 * or one controlled graph-call fault.
 * No configured-index, Query DB, browser, replay, backend, or resource-count
 * claim follows. The receiving path supplies all matching rows from startup;
 * this oracle does not infer remote coverage or exhaustion from local rows.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { eq } from '../../src/query/builder/functions.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { getBuilderFromConfig } from '../../src/query/live/collection-registry.js'
import { oracleProperty } from '../oracle-config.js'
import { retainOracleCleanupObservation } from '../oracle-cleanup.js'
import { flushPromises } from '../utils.js'
import type { Observation, Verdict } from '../oracle-property.js'

const predicatePaths = ['root', 'nested'] as const
const poisonKinds = ['plain', 'null-prototype', 'class'] as const
// Where the failed move's fault enters: the native snapshot read after the
// provider's literal answer, or the move's synchronous graph call.
const faults = ['normalization', 'graph-call'] as const
type Window = { offset: number; limit: number }
type Row = { id: number; rank: number }
type SourceRow = Row & { marker: unknown; nested: { marker: unknown } }
type History = {
  fault: (typeof faults)[number]
  predicatePath: (typeof predicatePaths)[number]
  poisonKind: (typeof poisonKinds)[number]
  poisonPosition: 'before' | 'middle' | 'after'
  firstId: number
  keyStep: number
  keepValue: number
  poisonRank: number
  offset: number
  width: number
  growth: number
  advance: number
  direction: 'asc' | 'desc'
  ranks: ReadonlyArray<number>
}
type Snapshot = { rows: Array<Row>; window: Window | undefined; status: string }
type Outcome = {
  returned: 'true' | 'promise' | 'throw' | 'invalid'
  settlement: 'pending' | 'fulfilled' | 'rejected'
  exactError: boolean
  atSettlement?: Snapshot
}
type Phase = 'initial' | 'failure' | 'retry' | 'next'
type Load = {
  phase: Phase
  ordered: boolean
  limit: number | undefined
  offset: number | undefined
  literal: boolean
  filteredFullSource: boolean
}
type Move = {
  outcome: Outcome
  immediate: Snapshot
  settled: Snapshot
  publications: Array<Snapshot>
}
type Trace = {
  initial: Snapshot
  failure: Move & { exactRecordedError: boolean }
  retry: Move
  next: Move
  loads: Array<Load>
  reads: Array<{ afterFiniteAnswer: boolean; nativeSnapshot: boolean }>
  writesDuringFailure: number
  graphFaults: number
  cleanupErrors?: ReadonlyArray<string>
}
type Model = {
  initial: Snapshot
  chosen: Snapshot
  next: Snapshot
  states: ReadonlyArray<string>
}

const arbitrary: fc.Arbitrary<History> = fc
  .record({
    fault: fc.constantFrom(...faults),
    predicatePath: fc.constantFrom(...predicatePaths),
    poisonKind: fc.constantFrom(...poisonKinds),
    poisonPosition: fc.constantFrom(
      'before' as const,
      'middle' as const,
      'after' as const,
    ),
    firstId: fc.integer({ min: -30, max: 30 }),
    keyStep: fc.integer({ min: 2, max: 5 }),
    keepValue: fc.integer({ min: -3, max: 3 }),
    poisonRank: fc.integer({ min: -50, max: 50 }),
    offset: fc.integer({ min: 0, max: 2 }),
    width: fc.integer({ min: 1, max: 3 }),
    growth: fc.integer({ min: 1, max: 2 }),
    advance: fc.integer({ min: 0, max: 1 }),
    direction: fc.constantFrom('asc' as const, 'desc' as const),
    ranks: fc.array(fc.integer({ min: -30, max: 30 }), {
      minLength: 2,
      maxLength: 12,
    }),
  })
  .filter((h) => h.ranks.length >= h.offset + h.advance + h.width + h.growth)
// The row-count constraint excludes incomplete chosen windows. The direct
// record/filter grammar also validates fixed and constructed histories without
// generation context; a dependent chain cannot supply that membership check.
const routes = predicatePaths.flatMap((predicatePath) =>
  poisonKinds.map((poisonKind) => ({ predicatePath, poisonKind })),
)
const routeName = (h: Pick<History, 'predicatePath' | 'poisonKind'>) =>
  `${h.predicatePath} predicate with ${h.poisonKind} payload`
const graphCallStates = [
  `graph-call fault: failed move retains its public window`,
  `graph-call fault: explicit retry and legal next use`,
]
const routeStates = (h: Pick<History, 'predicatePath' | 'poisonKind'>) => [
  `${routeName(h)}: actual finite post-result snapshot failure`,
  `${routeName(h)}: authoritative retry and legal next use`,
]
const statesFor = (
  h: Pick<History, 'fault' | 'predicatePath' | 'poisonKind'>,
) => (h.fault === 'graph-call' ? graphCallStates : routeStates(h))
const routeConstructions = routes.flatMap((route) =>
  Array.from({ length: 3 }, (_, copy) => ({
    name: `${routeName(route)} construction ${copy}`,
    enters: routeStates(route),
    build(h: History): History {
      // Every call returns a fresh history. Each route forces both directions;
      // its third construction retains the generated direction.
      return {
        ...h,
        ...route,
        fault: 'normalization',
        direction: copy === 0 ? 'asc' : copy === 1 ? 'desc' : h.direction,
        ranks: [...h.ranks],
      }
    },
  })),
)
// The graph-call fault keeps the generated route: the payload never throws on
// this path. Its constructions force both directions and keep one generated.
const graphCallConstructions = Array.from({ length: 3 }, (_, copy) => ({
  name: `graph-call fault construction ${copy}`,
  enters: graphCallStates,
  build(h: History): History {
    return {
      ...h,
      fault: 'graph-call',
      direction: copy === 0 ? 'asc' : copy === 1 ? 'desc' : h.direction,
      ranks: [...h.ranks],
    }
  },
}))
const constructions = [...routeConstructions, ...graphCallConstructions]

// Numeric array recomputation follows the window law. Provider request data,
// production comparators, loader state and the fault counter are absent.
function model(h: History): Model {
  const rows = h.ranks
    .map((rank, index) => ({
      id: h.firstId + index * h.keyStep,
      rank,
    }))
    .sort(
      (a, b) =>
        (h.direction === 'asc' ? a.rank - b.rank : b.rank - a.rank) ||
        a.id - b.id,
    )
  const snapshot = (window: Window): Snapshot => ({
    rows: rows.slice(window.offset, window.offset + window.limit),
    window,
    status: 'ready',
  })
  return {
    initial: snapshot({ offset: h.offset, limit: h.width }),
    chosen: snapshot({
      offset: h.offset + h.advance,
      limit: h.width + h.growth,
    }),
    next: snapshot({ offset: 0, limit: h.width }),
    states: statesFor(h),
  }
}

// This recorder observes the real public return channel. An invalid answer is
// data for the shared judgment; it cannot become a spurious TypeError.
function callWindow(
  call: () => unknown,
  snapshot: () => Snapshot,
  expectedError: Error,
): Outcome {
  const outcome: Outcome = {
    returned: 'invalid',
    settlement: 'pending',
    exactError: false,
  }
  try {
    const answer = call()
    if (answer === true) {
      outcome.returned = 'true'
      outcome.settlement = 'fulfilled'
      outcome.atSettlement = snapshot()
    } else if (answer instanceof Promise) {
      outcome.returned = 'promise'
      void answer.then(
        () => {
          outcome.settlement = 'fulfilled'
          outcome.atSettlement = snapshot()
        },
        (error: unknown) => {
          outcome.settlement = 'rejected'
          outcome.exactError = error === expectedError
          outcome.atSettlement = snapshot()
        },
      )
    }
  } catch (error) {
    outcome.returned = 'throw'
    outcome.settlement = 'rejected'
    outcome.exactError = error === expectedError
    outcome.atSettlement = snapshot()
  }
  return outcome
}
async function waitForOutcome(outcome: Outcome): Promise<void> {
  // A pending promise remains observable after this bounded native turn wait;
  // the checker reports lack of settlement instead of turning it into a timeout.
  for (let turn = 0; turn < 100 && outcome.settlement === 'pending'; turn++)
    await flushPromises()
  await flushPromises()
}
let sequence = 0
async function drive(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const expected = model(h)
  const readError = new Error('native finite snapshot normalization failed')
  let phase: Phase = 'initial'
  let remainingFaults = 0
  // Graph-call faults still armed, and how many the failed move raised.
  let armedGraphFaults = 0
  let graphFaults = 0
  let finiteAnswer = false
  let writes = 0
  let stop = () => {}
  let cleanLive: () => unknown = () => {}
  let cleanSource: () => unknown = () => {}
  const loads: Array<Load> = []
  const reads: Trace['reads'] = []
  const trace = await retainOracleCleanupObservation<Trace>(async () => {
    const payload =
      h.poisonKind === 'class'
        ? new (class Payload {})()
        : h.poisonKind === 'null-prototype'
          ? Object.create(null)
          : {}
    Object.defineProperty(payload, Symbol.toStringTag, {
      get(): string {
        if (remainingFaults > 0) {
          remainingFaults--
          reads.push({
            afterFiniteAnswer: finiteAnswer,
            nativeSnapshot: String(new Error().stack).includes(
              'currentStateAsChanges',
            ),
          })
          throw readError
        }
        return 'FiniteSnapshotPayload'
      },
    })
    const sourceRows: Array<SourceRow> = h.ranks.map((rank, index) => ({
      id: h.firstId + index * h.keyStep,
      rank,
      marker: h.keepValue,
      nested: { marker: h.keepValue },
    }))
    const poison: SourceRow = {
      id: h.firstId + 1,
      rank: h.poisonRank,
      marker: payload,
      nested: { marker: payload },
    }
    const poisonAt =
      h.poisonPosition === 'before'
        ? 0
        : h.poisonPosition === 'after'
          ? sourceRows.length
          : Math.floor(sourceRows.length / 2)
    sourceRows.splice(poisonAt, 0, poison)
    let initialApplied = false
    let sourcePredicate: unknown
    let capturedPredicate = false
    const source = createCollection<SourceRow, number>({
      id: `finite-snapshot-failure-${sequence++}`,
      getKey: (row) => row.id,
      autoIndex: 'off',
      syncMode: 'on-demand',
      startSync: true,
      sync: {
        sync(operations) {
          operations.begin()
          sourceRows.forEach((value) => {
            writes++
            operations.write({ type: 'insert', value })
          })
          initialApplied = operations.commit() === true
          operations.markReady()
          return {
            loadSubset(options) {
              if (!initialApplied)
                throw new Error(
                  'The controlled source is not applied before its literal load',
                )
              if (
                phase === 'initial' &&
                options.orderBy?.length &&
                !capturedPredicate
              ) {
                sourcePredicate = options.where
                capturedPredicate = true
              }
              loads.push({
                phase,
                ordered: Boolean(options.orderBy?.length),
                limit: options.limit,
                offset: options.offset,
                literal: true,
                filteredFullSource:
                  capturedPredicate &&
                  options.where === sourcePredicate &&
                  options.orderBy === undefined &&
                  options.limit === undefined &&
                  options.cursor === undefined,
              })
              if (
                h.fault === 'normalization' &&
                phase === 'failure' &&
                options.orderBy?.length &&
                options.where === sourcePredicate &&
                (options.offset ?? 0) === 0 &&
                options.limit ===
                  expected.chosen.window!.offset + expected.chosen.window!.limit
              ) {
                remainingFaults = 2
                finiteAnswer = true
              }
              // Every matching provider row is already applied. This exact load
              // is complete, and starts no write that could hide a missing failure.
              return true
            },
          }
        },
      },
    })
    cleanSource = () => source.cleanup()
    const live = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .where(({ row }) =>
          eq(
            h.predicatePath === 'root' ? row.marker : row.nested.marker,
            h.keepValue,
          ),
        )
        .orderBy(({ row }) => row.rank, h.direction)
        .orderBy(({ row }) => row.id, 'asc')
        .limit(h.width)
        .offset(h.offset)
        .select(({ row }) => ({ id: row.id, rank: row.rank })),
    )
    cleanLive = () => live.cleanup()
    const snapshot = (): Snapshot => ({
      rows: Array.from(live.values(), ({ id, rank }) => ({ id, rank })),
      window: live.utils.getWindow(),
      status: live.status,
    })
    let publications: Array<Snapshot> = []
    const subscription = live.subscribeChanges(() =>
      publications.push(snapshot()),
    )
    stop = () => subscription.unsubscribe()
    await live.preload()
    await flushPromises()
    const initial = snapshot()
    const move = async (nextPhase: Phase, window: Window): Promise<Move> => {
      phase = nextPhase
      publications = []
      const outcome = callWindow(
        () => live.utils.setWindow(window),
        snapshot,
        readError,
      )
      const immediate = snapshot()
      await waitForOutcome(outcome)
      return {
        outcome: { ...outcome },
        immediate,
        settled: snapshot(),
        publications: [...publications],
      }
    }
    if (h.fault === 'graph-call') {
      // The controlled graph-call fault replaces the builder's graph-call hook,
      // which exists once the sync run started. It throws only inside the failed
      // move; every other call runs the real graph. The normalization path keeps
      // the real hook.
      const builder = getBuilderFromConfig(live.config)
      if (!builder) throw new Error('The live query has no graph builder')
      const runGraph = Reflect.get(builder, 'maybeRunGraphFn') as
        (() => void) | undefined
      if (typeof runGraph !== 'function')
        throw new Error('The live query has no graph-call hook')
      Reflect.set(builder, 'maybeRunGraphFn', () => {
        if (armedGraphFaults > 0) {
          armedGraphFaults--
          graphFaults++
          throw readError
        }
        runGraph()
      })
    }
    const beforeFailureWrites = writes
    if (h.fault === 'graph-call') armedGraphFaults = 1
    const failureMove = await move('failure', expected.chosen.window!)
    armedGraphFaults = 0
    const failure = {
      ...failureMove,
      // A graph-call fault is not a subset load failure, so this path does
      // not judge the recorded subset error.
      exactRecordedError:
        h.fault === 'graph-call' || live.utils.lastSubsetError === readError,
    }
    const writesDuringFailure = writes - beforeFailureWrites
    // The graph-call path reaches its state when its one fault fired inside
    // the failed move, with no source write that could hide a missing failure.
    if (
      h.fault === 'graph-call' &&
      graphFaults === 1 &&
      writesDuringFailure === 0
    )
      observe('reach', graphCallStates[0]!)
    // The native stack and exact recorded error show a local snapshot failure,
    // after the literal finite callback. The injected two-read schedule itself
    // is never a product expectation or a required work count.
    if (
      h.fault === 'normalization' &&
      finiteAnswer &&
      reads.some((read) => read.afterFiniteAnswer && read.nativeSnapshot) &&
      writesDuringFailure === 0 &&
      failure.exactRecordedError
    )
      observe('reach', statesFor(h)[0]!)
    remainingFaults = 0
    const retry = await move('retry', expected.chosen.window!)
    const next = await move('next', expected.next.window!)
    if (
      h.fault === 'graph-call' &&
      retry.outcome.settlement === 'fulfilled' &&
      next.outcome.settlement === 'fulfilled'
    )
      observe('reach', graphCallStates[1]!)
    if (
      h.fault === 'normalization' &&
      loads.some(
        (load) =>
          load.phase === 'retry' && load.filteredFullSource && load.literal,
      ) &&
      retry.outcome.settlement === 'fulfilled' &&
      next.outcome.settlement === 'fulfilled'
    )
      observe('reach', statesFor(h)[1]!)
    return {
      initial,
      failure,
      retry,
      next,
      loads,
      reads,
      writesDuringFailure,
      graphFaults,
    }
  }, [
    () => {
      remainingFaults = 0
      armedGraphFaults = 0
      stop()
    },
    () => cleanLive(),
    () => cleanSource(),
  ])
  observe('trace', trace)
}

function mismatch(
  law: string,
  checkpoint: string,
  difference: string,
): Verdict {
  return { kind: 'violation', law, checkpoint, difference }
}
const sameSnapshot = (a: Snapshot, b: Snapshot) => isDeepStrictEqual(a, b)
const sameRows = (a: Snapshot, b: Snapshot) =>
  a.status === b.status && isDeepStrictEqual(a.rows, b.rows)

// One reusable judgment checks the original and every generated history.
// Failed publications retain the whole old snapshot. Successful publications
// carry the whole chosen row set; getWindow owes its chosen value at fulfillment.
function check(
  _h: History,
  observations: ReadonlyArray<Observation>,
  expected: Model,
): Verdict {
  const trace = observations.find(({ checkpoint }) => checkpoint === 'trace')
    ?.value as Trace | undefined
  // No driver observation uses this missing-completion checkpoint. The pinned
  // framework therefore preserves an earlier driver exception on this prefix;
  // a completed driver that lost its trace is still rejected by the same check.
  if (!trace)
    return mismatch(
      'trace fidelity',
      'history complete',
      'The completed history supplied no final trace',
    )
  const fail = (law: string, checkpoint: string, difference: string): Verdict =>
    mismatch(
      law,
      checkpoint,
      difference +
        (trace.cleanupErrors?.length
          ? `\nSecondary cleanup diagnostics:\n${trace.cleanupErrors.join('\n')}`
          : ''),
    )
  if (!sameSnapshot(trace.initial, expected.initial))
    return fail(
      'ordered initial window',
      'initial readiness',
      'The initial window differs from numeric sort and slice',
    )
  if (
    trace.failure.publications.some(
      (snapshot) => !sameSnapshot(snapshot, expected.initial),
    )
  )
    return fail(
      'atomic window publication',
      'during failed finite snapshot',
      'A failed move published a different public snapshot',
    )
  if (
    !sameSnapshot(trace.failure.immediate, expected.initial) ||
    !sameSnapshot(trace.failure.settled, expected.initial)
  )
    return fail(
      'atomic window publication',
      'failed move return and settlement',
      'The failed move changed its public rows, window or status',
    )
  if (
    !trace.failure.outcome.atSettlement ||
    !sameSnapshot(trace.failure.outcome.atSettlement, expected.initial)
  )
    return fail(
      'atomic window publication',
      'failed operation terminal outcome',
      'The rejection or throw did not retain its prior complete public snapshot',
    )
  if (trace.failure.outcome.settlement !== 'rejected')
    return fail(
      'failed window rejects',
      'finite snapshot outcome',
      'The required local read failed without failing its window operation',
    )
  if (!trace.failure.outcome.exactError || !trace.failure.exactRecordedError)
    return fail(
      'failed window error identity',
      'finite snapshot error',
      'The operation and lastSubsetError did not keep the original Error',
    )
  for (const [name, move, chosen, before] of [
    ['retry', trace.retry, expected.chosen, expected.initial],
    ['next use', trace.next, expected.next, expected.chosen],
  ] as const) {
    if (move.publications.some((snapshot) => !sameRows(snapshot, chosen)))
      return fail(
        'atomic window publication',
        `${name} publication`,
        'A successful operation published a partial or stale row set',
      )
    if (!sameRows(move.immediate, before) && !sameRows(move.immediate, chosen))
      return fail(
        'atomic window publication',
        `${name} immediate`,
        'The immediate rows are neither the old nor the complete chosen window',
      )
    if (
      move.outcome.settlement !== 'fulfilled' ||
      !sameSnapshot(move.settled, chosen) ||
      !move.outcome.atSettlement ||
      !sameSnapshot(move.outcome.atSettlement, chosen)
    )
      return fail(
        'ordered retry and next use',
        `${name} settlement`,
        'The successful operation did not settle with its complete chosen window',
      )
  }
  const reached = new Set(
    observations
      .filter(({ checkpoint }) => checkpoint === 'reach')
      .map(({ value }) => value),
  )
  const missing = expected.states.filter((state) => !reached.has(state))
  if (missing.length)
    return fail(
      'constructed reach',
      'native finite snapshot and retry',
      `Missing ${missing.join(', ')}`,
    )
  if (trace.cleanupErrors?.length)
    return mismatch(
      'cleanup integrity',
      'history cleanup',
      trace.cleanupErrors.join('\n'),
    )
  return { kind: 'pass' }
}

const firstConstruction = constructions[0]!.name
const firstGraphCallConstruction = graphCallConstructions[0]!.name
function corruptFailure(
  observations: ReadonlyArray<Observation>,
  mutant: 'M242' | 'M360' | 'M361',
): ReadonlyArray<Observation> {
  return observations.map((observation) => {
    if (observation.checkpoint !== 'trace') return observation
    const trace = structuredClone(observation.value) as Trace
    if (mutant === 'M242') {
      // Retaining rows alone cannot excuse a false successful return.
      trace.failure.outcome = {
        returned: 'true',
        settlement: 'fulfilled',
        exactError: false,
        atSettlement: trace.failure.settled,
      }
    } else {
      // The same complete chosen rows are valid only after recovery. Before
      // the failed operation unwinds, publishing them violates its old snapshot.
      const leaked = { ...trace.initial, rows: trace.retry.settled.rows }
      trace.failure.publications.push(leaked)
      trace.failure.immediate = leaked
      trace.failure.settled = leaked
      if (mutant === 'M360')
        trace.failure.outcome = {
          returned: 'true',
          settlement: 'fulfilled',
          exactError: false,
          atSettlement: leaked,
        }
    }
    return { ...observation, value: trace }
  })
}

export function registerSnapshotFailureHistories(): void {
  oracleProperty({
    id: 'pagination.finite-snapshot-failure',
    law: {
      statement:
        'A required native finite snapshot failure fails its window with the original Error and retains every public snapshot; an unarmed explicit retry and later window settle with numeric sort-and-slice results.',
      authority:
        'ARCHITECTURE.md: Ordered requests, continuation, and recovery (provisional result), Atomic window publication, and normative law9.',
      limits:
        'Unindexed on-demand core Collection, finite numeric primary order and numeric key tie-breaker, startup-applied complete matching rows, literal true adapters, one transient normalization fault or one controlled graph-call fault with no older window pending (lastSubsetError is not judged on the graph-call path), no concurrent writes. No exact read count, synchronous-throw, configured-index, Query DB, browser, replay or resource-count claim.',
    },
    owns: [
      'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
      'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.recordSubsetError',
      'src/query/live/collection-subscriber.ts#CollectionSubscriber.loadMoreIfNeeded',
      'src/query/live/ordered-source-loader.ts',
      'src/collection/subscription.ts#CollectionSubscription.requestSnapshot',
    ],
    histories: {
      arbitrary,
      runs: 40,
      fixedSeeds: [20261201],
      states: [...routes.flatMap(routeStates), ...graphCallStates],
      constructed: constructions,
      fixed: [
        {
          name: 'finite post-result normalization failure retains its public window',
          history: {
            fault: 'normalization' as const,
            predicatePath: 'root' as const,
            poisonKind: 'plain' as const,
            poisonPosition: 'middle' as const,
            firstId: 1,
            keyStep: 2,
            keepValue: 1,
            poisonRank: 9,
            offset: 0,
            width: 1,
            growth: 1,
            advance: 0,
            direction: 'asc' as const,
            ranks: [0, 1],
          },
        },
      ],
    },
    model,
    driver: drive,
    check,
    calibrations: [
      ...constructions.flatMap((construction) =>
        construction.enters.map((state) => ({
          name: `rejects missing ${state} from ${construction.name}`,
          law: 'constructed reach',
          history: { constructed: construction.name },
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== 'reach' || value !== state,
            ),
        })),
      ),
      // The graph-call path owes the same retained snapshot: a failed move
      // that shows the chosen rows, or reports success, is rejected there too.
      ...(['M242', 'M361'] as const).map((mutant) => ({
        name: `rejects the ${mutant} wrong observation on the graph-call fault path`,
        law:
          mutant === 'M242'
            ? 'failed window rejects'
            : 'atomic window publication',
        history: { constructed: firstGraphCallConstruction },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          corruptFailure(observations, mutant),
      })),
      ...(['M242', 'M360', 'M361'] as const).map((mutant) => ({
        name: `rejects the ${mutant} wrong observation through the shared judgment`,
        law:
          mutant === 'M242'
            ? 'failed window rejects'
            : 'atomic window publication',
        history: { constructed: firstConstruction },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          corruptFailure(observations, mutant),
      })),
      {
        name: 'rejects losing only the final trace after actual reach',
        law: 'trace fidelity',
        history: { constructed: firstConstruction },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(({ checkpoint }) => checkpoint !== 'trace'),
      },
      {
        name: 'rejects a transient wrong window at terminal rejection',
        law: 'atomic window publication',
        history: { constructed: firstConstruction },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== 'trace') return observation
            const trace = structuredClone(observation.value) as Trace
            // Rows and later cuts remain correct. A wrong reported window at
            // rejection must not disappear before the settled checkpoint.
            trace.failure.outcome.atSettlement = {
              ...trace.initial,
              window: trace.retry.settled.window,
            }
            return { ...observation, value: trace }
          }),
      },
    ],
    timeout: 120_000,
  })
}
