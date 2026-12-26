/**
 * This oracle owns the initial publication of an ordered window whose finite
 * subset answer arrives in several sync transactions, checked on every public
 * change while that first acquisition is pending and on `toArray` after
 * `preload()`. It owns `src/query/live/ordered-source-loader.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(rank, direction).limit(width)).preload()
 *   // → no partial window is published before the finite subset answer fulfills
 *   // → then the independently recomputed window
 * ```
 *
 * A finite ordered subset fulfills only after its requested rows have applied,
 * or after its matching source scope is exhausted. A provider may use smaller
 * transport pages and several sync transactions to establish that answer.
 * Independent source rows arriving between those transactions do not complete
 * the answer or release the initial live-query publication barrier.
 *
 * This extends pagination-oracle.property.test.ts with physical page size,
 * direction, width, rank spacing, keys, independent-row cardinality and duplicate
 * suppression. The historical property ID retains "capped" for replay and
 * budget compatibility; `cap` now limits one transport page, never a successful
 * subset answer. Every load drains its complete requested answer before return.
 * The plain window model remains the pagination owner's existing computation.
 * A public change journal checks every publication while that first acquisition
 * is definitely pending, including publications withdrawn before the held read.
 * Later initial acquisitions retain the existing completed-window observation;
 * this journal does not establish their intermediate publication cuts.
 *
 * Authority: query/live/ARCHITECTURE.md, ordered requests and atomic window
 * publication; Kyle Mathews (GitHub KyleAMathews), 2026-11-24: successful finite
 * ordered loads fulfill the requested limit or exhaust the matching scope.
 * This controlled-core fixture covers unique numeric ranks and cursor transport,
 * not adapter/provider conformance, transfer bounds or arbitrary live mutations.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { oracleProperty } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { PageRow } from './pagination-support.js'

// Direction stays fixed while shrinking a constructed mirror witness.
function sourcePrefixHistoryFor<Direction extends `asc` | `desc`>(
  direction: Direction,
) {
  return fc.record({
    direction: fc.constant(direction),
    width: fc.integer({ min: 2, max: 4 }),
    cap: fc.integer({ min: 1, max: 4 }),
    independentDelivery: fc.boolean(),
    independentTailCount: fc.integer({ min: 1, max: 5 }),
    suppressDuplicateWrites: fc.boolean(),
    firstId: fc.integer({ min: 0, max: 40 }),
    firstRank: fc.integer({ min: -20, max: 20 }),
    spacing: fc.integer({ min: 1, max: 5 }),
  })
}
const sourcePrefixHistory = fc.oneof(
  { withCrossShrink: false },
  sourcePrefixHistoryFor(`asc`),
  sourcePrefixHistoryFor(`desc`),
)
type SourcePrefixHistory =
  typeof sourcePrefixHistory extends fc.Arbitrary<infer History>
    ? History
    : never

type InitialAnswerPhase = {
  partial: boolean
  independentRows: number
}

// These rows are environment inputs. Provider writes use copies, so production
// cannot change the independent model's source. One position separates the
// first physical page from the independently applied tail. The remaining
// response pages later supply that position before the subset can fulfill.
function sourcePrefixRows(history: SourcePrefixHistory): Array<PageRow> {
  const sign = history.direction === `asc` ? 1 : -1
  return Array.from(
    { length: history.cap + 1 + history.independentTailCount },
    (_, i) => ({
      id: history.firstId + i,
      rank: history.firstRank + sign * i * history.spacing,
    }),
  )
}

const partialState = `partial transport page applied while subset pending`
const independentState = `independent rows applied before subset fulfillment`
const singleIndependentState = `one independent row applied before subset fulfillment`
const suppressedState = `duplicate response rows suppressed before subset fulfillment`

// Fresh identities retain construction obligations for generated outputs too,
// including outputs the framework does not associate with a construction unit.
const constructionStates = new WeakMap<
  SourcePrefixHistory,
  ReadonlyArray<string>
>()
function requireStates(
  history: SourcePrefixHistory,
  states: ReadonlyArray<string>,
): SourcePrefixHistory {
  constructionStates.set(history, states)
  return history
}
let sequence = 0

// The ordinary driver and the wrong-order calibration share all scheduling,
// production calls and observations. Only the calibration reverses the
// request seen by the controlled provider; the independent model stays fixed.
async function driveSourcePrefix(
  history: SourcePrefixHistory,
  observe: (checkpoint: string, value: unknown) => void,
  reverseRequestedOrder = false,
): Promise<void> {
  const backend = sourcePrefixRows(history)
  const installed = new Set<number>()
  const phaseReady = createDeferred<InitialAnswerPhase>()
  const allowFirstPage = createDeferred<void>()
  const allowRemainder = createDeferred<void>()
  let first = true
  let firstAcquisitionFulfilled = false
  let preloadSettled = false
  const source = createCollection<PageRow>({
    id: `split-prefix-history-${sequence++}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        operations.markReady()
        const apply = async (rows: ReadonlyArray<PageRow>) => {
          let suppressed = 0
          operations.begin()
          for (const row of rows) {
            if (history.suppressDuplicateWrites && installed.has(row.id)) {
              suppressed++
              continue
            }
            operations.write({
              type: installed.has(row.id) ? `update` : `insert`,
              value: { ...row },
            })
            installed.add(row.id)
          }
          const receipt = operations.commit()
          if (receipt !== true) await receipt
          return suppressed
        }
        return {
          loadSubset: async (request) => {
            // This calibration changes only the received request. A faithful
            // provider must not repair a wrong hint using the intended query.
            const options = reverseRequestedOrder
              ? {
                  ...request,
                  orderBy: request.orderBy?.map((term) => ({
                    ...term,
                    compareOptions: {
                      ...term.compareOptions,
                      direction:
                        term.compareOptions.direction === `asc`
                          ? (`desc` as const)
                          : (`asc` as const),
                    },
                  })),
                }
              : request
            const controlled = first
            first = false
            if (controlled) await allowFirstPage.promise
            const predicates = [
              options.where,
              options.cursor?.whereFrom,
            ].filter((predicate) => predicate !== undefined)
            let answer = backend.filter((row) =>
              predicates.every(
                (predicate) =>
                  evaluateReferenceExpression(predicate, row) === true,
              ),
            )
            // Serve the actual immutable request, not history.direction.
            // This fixture's legal fields are finite numeric rank and ID;
            // string collation and null placement cannot affect their order.
            if (options.orderBy) {
              answer.sort((left, right) => {
                for (const term of options.orderBy!) {
                  const a = evaluateReferenceExpression(term.expression, left)
                  const b = evaluateReferenceExpression(term.expression, right)
                  if (typeof a !== `number` || typeof b !== `number`)
                    throw new Error(
                      `Expected a numeric source-prefix order field`,
                    )
                  const order = a < b ? -1 : a > b ? 1 : 0
                  if (order !== 0)
                    return term.compareOptions.direction === `asc`
                      ? order
                      : -order
                }
                return 0
              })
            }
            // This receiver honors cursor transport; offset applies only
            // when no cursor already selects the forward scope.
            if (!options.cursor) answer = answer.slice(options.offset ?? 0)
            answer = answer.slice(0, options.limit)
            // The transport cap splits the complete answer. It never
            // truncates a successful load while matching rows remain.
            const firstPage = answer.slice(0, history.cap)
            if (options.signal?.aborted) {
              throw (
                options.signal.reason ??
                new DOMException(`Aborted`, `AbortError`)
              )
            }
            let suppressed = await apply(firstPage)
            if (controlled) {
              const independentRows = history.independentDelivery
                ? backend.slice(history.cap + 1)
                : []
              if (independentRows.length) await apply(independentRows)
              phaseReady.resolve({
                partial:
                  options.orderBy !== undefined &&
                  options.limit !== undefined &&
                  firstPage.length < answer.length,
                independentRows: independentRows.length,
              })
              await allowRemainder.promise
            }
            for (
              let start = history.cap;
              start < answer.length;
              start += history.cap
            ) {
              if (options.signal?.aborted) {
                throw (
                  options.signal.reason ??
                  new DOMException(`Aborted`, `AbortError`)
                )
              }
              suppressed += await apply(
                answer.slice(start, start + history.cap),
              )
            }
            if (controlled && suppressed > 0 && !preloadSettled) {
              observe(`reach`, suppressedState)
            }
            // Every establishing receipt has applied. No JavaScript can
            // interleave between this flag and the async function return.
            // The whole initial query may still need further acquisitions.
            if (controlled) firstAcquisitionFulfilled = true
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank, history.direction)
      .limit(history.width),
  )
  let unsubscribe: (() => void) | undefined
  await withHistoryCleanup(
    async () => {
      // Subscribing starts demand. Its first-delivery gate keeps every
      // source row behind recorder installation, so a partial publication
      // cannot disappear before the held snapshot notices it. The journal's
      // cut ends with the first acquisition, not with the broader preload.
      const subscription = live.subscribeChanges(
        () => {
          if (!firstAcquisitionFulfilled)
            observe(`pending initial subset publication`, {
              rows: live.toArray.map(({ id, rank }) => ({ id, rank })),
              settled: preloadSettled,
            })
        },
        { includeInitialState: false },
      )
      unsubscribe = () => subscription.unsubscribe()
      const preload = live.preload().then(
        () => {
          preloadSettled = true
        },
        (error: unknown) => {
          preloadSettled = true
          throw error
        },
      )
      allowFirstPage.resolve(undefined)
      const phase = await Promise.race([
        phaseReady.promise,
        preload.then(() => undefined),
      ])
      observe(`pending initial subset`, {
        rows: live.toArray.map(({ id, rank }) => ({ id, rank })),
        settled: preloadSettled,
      })
      if (phase && !preloadSettled) {
        if (phase.partial) observe(`reach`, partialState)
        if (phase.independentRows > 0) observe(`reach`, independentState)
        if (phase.independentRows === 1)
          observe(`reach`, singleIndependentState)
      }
      allowRemainder.resolve(undefined)
      await preload
      observe(
        `completed initial window`,
        live.toArray.map(({ id, rank }) => ({ id, rank })),
      )
    },
    () => [
      () => allowFirstPage.resolve(undefined),
      () => allowRemainder.resolve(undefined),
      () => unsubscribe?.(),
      () => live.cleanup(),
      () => source.cleanup(),
    ],
  )
}

export function registerSourcePrefixHistories(): void {
  oracleProperty({
    id: `pagination.capped-source-prefix`,
    law: {
      statement: `For every conforming finite ordered load, split response transactions and independent live rows preserve the unpublished initial window until subset fulfillment, then publish the independently recomputed window.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-11-24: a successful finite ordered load supplies the requested limit or exhausts its matching scope.`,
      limits: `Finite unique numeric ranks, cursor-expression transport, one core Collection, and split delivery during its first acquisition; every public change while that acquisition is definitely pending and the existing held/completed snapshots are observed, not intermediate publications of later initial acquisitions. Adapter answer completeness belongs to Collection adapter conformance and existing pagination properties retain transfer/lifecycle laws.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: {
      arbitrary: sourcePrefixHistory,
      runs: 40,
      fixedSeeds: [20261123],
      states: [
        partialState,
        independentState,
        singleIndependentState,
        suppressedState,
      ],
      constructed: [
        ...([`asc`, `desc`] as const).map((direction) => ({
          name: `${direction} split reply with independent rows`,
          enters: [partialState, independentState],
          build: (history: SourcePrefixHistory) =>
            requireStates(
              {
                ...history,
                direction,
                width: 2,
                cap: 1,
                independentDelivery: true,
                independentTailCount: 2,
              },
              [partialState, independentState],
            ),
        })),
        ...([`asc`, `desc`] as const).map((direction) => ({
          name: `${direction} split reply with one independent row`,
          enters: [partialState, independentState, singleIndependentState],
          build: (history: SourcePrefixHistory) =>
            requireStates(
              {
                ...history,
                direction,
                width: 2,
                cap: 1,
                independentDelivery: true,
                independentTailCount: 1,
              },
              [partialState, independentState, singleIndependentState],
            ),
        })),
        ...([`asc`, `desc`] as const).map((direction) => ({
          name: `${direction} split reply suppresses independently applied rows`,
          enters: [partialState, independentState, suppressedState],
          build: (history: SourcePrefixHistory) =>
            requireStates(
              {
                ...history,
                direction,
                width: 4,
                cap: 1,
                independentDelivery: true,
                independentTailCount: 2,
                suppressDuplicateWrites: true,
              },
              [partialState, independentState, suppressedState],
            ),
        })),
      ],
      fixed: [
        {
          name: `uncapped independent-delivery control`,
          history: {
            direction: `asc`,
            width: 2,
            cap: 4,
            independentDelivery: true,
            independentTailCount: 2,
            suppressDuplicateWrites: false,
            firstId: 0,
            firstRank: 0,
            spacing: 1,
          },
        },
        ...([`asc`, `desc`] as const).map((direction) => ({
          name: `${direction} minimal split reply with one independent row`,
          history: {
            direction,
            width: 2,
            cap: 1,
            independentDelivery: true,
            independentTailCount: 1,
            suppressDuplicateWrites: false,
            firstId: 0,
            firstRank: 0,
            spacing: 1,
          },
        })),
      ],
    },
    // The initial Collection has no public window before its first acquisition
    // completes. Afterwards the existing source/order/window computation is
    // the whole answer; physical page boundaries do not enter that computation.
    model: (history) => ({
      pending: { rows: [] as Array<PageRow>, settled: false },
      complete: referenceWindowRows(
        sourcePrefixRows(history),
        history.direction,
        {
          offset: 0,
          limit: history.width,
        },
      ),
    }),
    driver: driveSourcePrefix,
    check: (history, observations, expected) => {
      const pending = observations.find(
        (o) => o.checkpoint === `pending initial subset`,
      )
      // Use the same pending model for the held read and every earlier public
      // change. A later empty snapshot cannot erase a transient publication.
      for (const observation of observations) {
        if (
          (observation.checkpoint === `pending initial subset` ||
            observation.checkpoint === `pending initial subset publication`) &&
          !isDeepStrictEqual(observation.value, expected.pending)
        ) {
          return {
            kind: `violation`,
            law: `initial window publication`,
            checkpoint: observation.checkpoint,
            difference: `an unfinished subset cannot publish or settle the initial window`,
            values: { actual: observation.value, expected: expected.pending },
          }
        }
      }
      const result = observations.find(
        (observation) => observation.checkpoint === `completed initial window`,
      )
      // A driver's original error still decides when no completed observation
      // exists. A bad recorded pending publication above remains observable.
      if (result === undefined) return { kind: `pass` }
      if (pending === undefined)
        return {
          kind: `violation`,
          law: `observation completeness`,
          checkpoint: result.checkpoint,
          difference: `the held initial-subset observation is missing`,
        }
      if (!isDeepStrictEqual(result.value, expected.complete))
        return {
          kind: `violation`,
          law: `ordered window`,
          checkpoint: result.checkpoint,
          difference: `the completed conforming subset must supply the recomputed window`,
          values: { actual: result.value, expected: expected.complete },
        }
      const reached = new Set(
        observations
          .filter((o) => o.checkpoint === `reach`)
          .map((o) => o.value),
      )
      const missing = (constructionStates.get(history) ?? []).filter(
        (state) => !reached.has(state),
      )
      return missing.length
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: result.checkpoint,
            difference: `Missing generated construction states: ${missing.join(`, `)}`,
          }
        : { kind: `pass` }
    },
    calibrations: [
      {
        name: `rejects a reversed requested order with a faithful provider`,
        law: `ordered window`,
        history: { fixed: `asc minimal split reply with one independent row` },
        driver: (history, observe) => driveSourcePrefix(history, observe, true),
      },
      {
        name: `rejects a missing public row`,
        law: `ordered window`,
        history: { fixed: `uncapped independent-delivery control` },
        corrupt: (trace) =>
          trace.map((observation) =>
            observation.checkpoint === `completed initial window`
              ? { ...observation, value: [] }
              : observation,
          ),
      },
      {
        name: `rejects publication before the conforming subset fulfills`,
        law: `initial window publication`,
        history: { constructed: `asc split reply with one independent row` },
        corrupt: (trace) => {
          const complete = trace.find(
            (o) => o.checkpoint === `completed initial window`,
          )
          return trace.map((o) =>
            o.checkpoint === `pending initial subset`
              ? {
                  ...o,
                  value: {
                    ...(o.value as { settled: boolean }),
                    rows: complete?.value,
                  },
                }
              : o,
          )
        },
      },
      {
        name: `rejects a transient publication withdrawn before the held read`,
        law: `initial window publication`,
        history: { constructed: `asc split reply with one independent row` },
        corrupt: (trace) => {
          const complete = trace.find(
            (o) => o.checkpoint === `completed initial window`,
          )
          return trace.flatMap((o) =>
            o.checkpoint === `pending initial subset`
              ? [
                  {
                    checkpoint: `pending initial subset publication`,
                    value: {
                      ...(o.value as { settled: boolean }),
                      rows: complete?.value,
                    },
                  },
                  o,
                ]
              : [o],
          )
        },
      },
    ],
  })
}
