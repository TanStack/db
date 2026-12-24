/**
 * This oracle owns an ordered live query's window after a retirement callback
 * delivers a source deletion, checked on its public rows at every publication.
 * It owns the code its caller lists: `src/query/live/ordered-source-loader.ts`
 * and `readOrderedSnapshot` in `src/collection/subscription.ts` and
 * `src/collection/ordered-snapshots.ts`.
 *
 * ```ts
 * await live.preload()      // → the eligible rows in complete source order
 * invalidateLoadedSubsets() // → the current window after repair and retirement, with any previously unseen replacement row
 *                           // → the prior complete window stays public until that replacement row applies
 * ```
 *
 * A retirement callback may deliver a real source deletion. The current source
 * prefix, including its complete leading tie, must then be revalidated before
 * an unseen replacement can be skipped by strict continuation. This is the
 * primary pagination owner's window law at a native Collection receiving path.
 *
 * Lower source keys fail the LEFT-join filter but share the visible rows'
 * leading value. Their secondary values sort later. After a repaired prefix
 * and tie settle, releasing an older acquisition makes the provider replace a
 * visible row by a previously unseen earlier row. It delivers the known row's
 * deletion. Every acquisition is complete at its own settlement; the backend
 * replacement happens afterwards. An ordinary strict-leading suffix is still
 * a complete answer to its exact request, but cannot discover the replacement.
 *
 * The shared referenceWindowRows computation receives ordinal source positions,
 * independently authored from these numeric rank/secondary inputs. It supplies
 * every expected window; no loader classifier or index supplies expected rows.
 * Actual adapter answers, unload identity, source deletion, and a held next
 * acquisition establish receiving reach. The held read and every publication
 * before the unseen replacement row applies retain the prior complete window.
 * A backend change does not supply that source row. The test prescribes no
 * repair shape.
 *
 * Limits: controlled native core Collections, numeric homogeneous order terms,
 * widths 1/2, both rank directions, explicit secondary order and one-to-one
 * eager markers. No native Query, provider-conformance, or transfer-bound claim.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { createDeferred } from '../../src/deferred.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { oracleProperty } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-config.js'

const history = fc.record({
  width: fc.constantFrom(1 as const, 2 as const),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  firstId: fc.integer({ min: 1000, max: 1100 }),
  idStep: fc.integer({ min: 1, max: 5 }),
  rank: fc.integer({ min: -10, max: 10 }),
  rankStep: fc.integer({ min: 1, max: 5 }),
  secondary: fc.integer({ min: -20, max: 20 }),
  secondaryStep: fc.integer({ min: 1, max: 5 }),
  tails: fc.integer({ min: 1, max: 3 }),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
type Row = { id: number; rank: number; secondary: number }
type Controls = Parameters<SyncConfig<Row, number>[`sync`]>[0]
type Answer = {
  index: number
  options: LoadSubsetOptions
  rows: Array<Row>
  refetch: boolean
  kind: `prefix` | `tie` | `cursor` | `other`
  afterSwap: boolean
  outcome: `pending` | `fulfilled` | `rejected`
  unloaded: boolean
}

// These arrays are provider INPUTS in full requested order. Small source keys
// occupy the rejected part of the tie; secondary order places eligible targets
// first. The new row is earlier than every surviving target in that same tie.
function plan(h: History) {
  const id = (position: number) => h.firstId + position * h.idStep
  const targets = Array.from({ length: h.width }, (_, i): Row => ({
    id: id(h.width + i),
    rank: h.rank,
    secondary: h.secondary + i * h.secondaryStep,
  }))
  const reserves = Array.from({ length: h.width }, (_, i): Row => ({
    id: id(i),
    rank: h.rank,
    secondary: h.secondary + (2 * h.width + i) * h.secondaryStep,
  }))
  const tails = Array.from({ length: h.tails }, (_, i): Row => ({
    id: id(2 * h.width + i),
    rank: h.rank + (h.direction === `asc` ? 1 : -1) * (i + 1) * h.rankStep,
    secondary: h.secondary,
  }))
  const replacement: Row = {
    id: id(2 * h.width + h.tails),
    rank: h.rank,
    secondary: h.secondary - h.secondaryStep,
  }
  return {
    before: [...targets, ...reserves, ...tails],
    after: [replacement, ...targets.slice(1), ...reserves, ...tails],
    targets,
    reserves,
    deleted: targets[0]!,
    replacement,
    eligible: new Set([...targets, ...tails, replacement].map((row) => row.id)),
  }
}

// Ordinal projection is the same abstraction as the existing leading-tie
// companion. The primary pagination model filters the eligible source order
// and applies the window. It never reads requested IR or observed source rows.
function model(h: History) {
  const p = plan(h)
  const window = (rows: Array<Row>) => {
    const originals = new Map(rows.map((row) => [row.id, row]))
    const projected = rows
      .map(({ id }, rank) => ({ id, rank }))
      .filter(({ id }) => p.eligible.has(id))
    return referenceWindowRows(projected, `asc`, {
      offset: 0,
      limit: h.width,
    }).map(({ id }) => originals.get(id)!)
  }
  return { before: window(p.before), after: window(p.after) }
}

const sharedStates = [
  `actual repaired prefix and complete tie oppose leading-index keys`,
  `old-prefix unload applies backend replacement after acquisition settlement`,
  `next exact acquisition is held before replacement delivery`,
] as const
const routes = ([1, 2] as const).flatMap((width) =>
  ([`asc`, `desc`] as const).map((direction) => ({ width, direction })),
)
const routeState = (h: Pick<History, `width` | `direction`>) =>
  `width ${h.width}, ${h.direction} rank retirement receiving path`
const statesFor = (h: Pick<History, `width` | `direction`>) => [
  ...sharedStates,
  routeState(h),
]
let sequence = 0

// The provider honors ACTUAL predicates, complete order terms, and pagination.
// This is separate from the ordinal expected-window computation above.
function answerRequest(options: LoadSubsetOptions, backend: Map<number, Row>) {
  const predicates = [options.where, options.cursor?.whereFrom].filter(
    (expression) => expression !== undefined,
  )
  let rows = [...backend.values()].filter((row) =>
    predicates.every(
      (expression) => evaluateReferenceExpression(expression, row) === true,
    ),
  )
  if (options.orderBy?.length)
    rows.sort((a, b) => {
      for (const term of options.orderBy!) {
        const left = evaluateReferenceExpression(term.expression, a)
        const right = evaluateReferenceExpression(term.expression, b)
        if (typeof left !== `number` || typeof right !== `number`)
          throw new Error(`The boundary provider requires numeric order terms`)
        const compared = left < right ? -1 : left > right ? 1 : 0
        if (compared)
          return compared * (term.compareOptions.direction === `asc` ? 1 : -1)
      }
      return 0
    })
  const offset = options.cursor ? 0 : (options.offset ?? 0)
  rows = rows.slice(
    offset,
    options.limit === undefined ? undefined : offset + options.limit,
  )
  return rows.map((row) => ({ ...row }))
}

async function drive(
  h: History,
  observe: (cut: string, value: unknown) => void,
) {
  const p = plan(h)
  const backend = new Map(p.before.map((row) => [row.id, { ...row }]))
  const installed = new Map<number, Row>()
  const answers: Array<Answer> = []
  const tasks: Array<Promise<void>> = []
  const allowNextAnswer = createDeferred<void>()
  let controls!: Controls
  let armed = false
  const retirementFacts = { swapped: false, swapApplied: false }
  let initialPrefix: Answer | undefined
  let heldNext: Answer | undefined
  let primary: { error: unknown } | undefined
  let cleanupStarted = false
  const id = `boundary-prefix-preservation-${sequence++}`

  const source = createCollection<Row, number>({
    id,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `off`,
    defaultStringCollation: { stringSort: `lexical` },
    sync: {
      sync: (operations) => {
        controls = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            const rowAnswer = answerRequest(options, backend)
            const answer: Answer = {
              index: answers.length,
              options,
              rows: rowAnswer,
              refetch: options.refetch === true,
              kind: options.cursor
                ? `cursor`
                : options.orderBy?.length && options.where === undefined
                  ? `prefix`
                  : options.where !== undefined && options.orderBy === undefined
                    ? `tie`
                    : `other`,
              afterSwap: retirementFacts.swapped,
              outcome: `pending`,
              unloaded: false,
            }
            answers.push(answer)
            if (!armed && answer.kind === `prefix` && !initialPrefix)
              initialPrefix = answer
            const task = (async () => {
              try {
                if (answer.afterSwap && !heldNext && !cleanupStarted) {
                  heldNext = answer
                  observe(`post-swap acquisition held`, {
                    index: answer.index,
                    kind: answer.kind,
                    rows: rowAnswer.map((row) => ({ ...row })),
                    delivered: 0,
                  })
                  observe(`reach`, sharedStates[2])
                  await allowNextAnswer.promise
                }
                options.signal?.throwIfAborted()
                // No writes are needed for rows this immutable provider has
                // already applied. The successful answer still fulfills its
                // exact request from that same authoritative base.
                const changed = rowAnswer.filter(
                  (row) => !isDeepStrictEqual(installed.get(row.id), row),
                )
                if (changed.length) {
                  operations.begin()
                  for (const row of changed) {
                    operations.write({
                      type: installed.has(row.id) ? `update` : `insert`,
                      value: { ...row },
                    })
                    installed.set(row.id, { ...row })
                  }
                  const receipt = operations.commit()
                  if (receipt !== true) await receipt
                }
                answer.outcome = `fulfilled`
              } catch (error) {
                answer.outcome = `rejected`
                throw error
              }
            })()
            tasks.push(task)
            void task.catch(() => {})
            return task
          },
          unloadSubset: (options) => {
            const old = answers.find((answer) => answer.options === options)
            if (old) old.unloaded = true
            if (
              !armed ||
              retirementFacts.swapped ||
              cleanupStarted ||
              old !== initialPrefix
            )
              return
            const freshPrefix = answers.find(
              (answer) =>
                answer.refetch &&
                answer.kind === `prefix` &&
                answer.outcome === `fulfilled` &&
                isDeepStrictEqual(
                  answer.rows.map((row) => row.id),
                  p.targets.map((row) => row.id),
                ),
            )
            const freshTie = answers.find(
              (answer) =>
                answer.refetch &&
                answer.kind === `tie` &&
                answer.outcome === `fulfilled` &&
                [...p.targets, ...p.reserves].every((row) =>
                  answer.rows.some((actual) => actual.id === row.id),
                ),
            )
            const leadingKeys = leadingIndex.takeFromStart(h.width)
            observe(`retirement premise`, {
              released: old?.index,
              freshPrefix: freshPrefix?.index,
              freshTie: freshTie?.index,
              leadingKeys,
              fullPrefixKeys: freshPrefix?.rows.map((row) => row.id),
            })
            if (
              freshPrefix &&
              freshTie &&
              isDeepStrictEqual(
                leadingKeys,
                p.reserves.map((row) => row.id),
              )
            )
              observe(`reach`, sharedStates[0])
            // The backend change is later than both complete fresh answers.
            // This delete is an authoritative stream write, not an eviction
            // of a row that another acquisition still owns.
            retirementFacts.swapped = true
            backend.delete(p.deleted.id)
            backend.set(p.replacement.id, { ...p.replacement })
            operations.begin()
            operations.write({ type: `delete`, value: { ...p.deleted } })
            installed.delete(p.deleted.id)
            const receipt = operations.commit()
            const markApplied = () => {
              retirementFacts.swapApplied =
                source.get(p.deleted.id) === undefined &&
                source.get(p.replacement.id) === undefined &&
                backend.has(p.replacement.id)
              observe(`retirement backend swap`, {
                applied: retirementFacts.swapApplied,
                oldAcquisition: old?.index,
                deleted: { ...p.deleted },
                replacement: { ...p.replacement },
              })
              if (freshPrefix && freshTie && retirementFacts.swapApplied)
                observe(`reach`, sharedStates[1])
            }
            if (receipt === true) markApplied()
            else {
              const task = receipt.then(markApplied)
              tasks.push(task)
              void task.catch(() => {})
            }
          },
        }
      },
    },
  })
  const leadingIndex = source.createIndex((row) => row.rank, {
    indexType: BasicIndex,
    options: {
      compareOptions: {
        direction: h.direction,
        nulls: `first`,
        stringSort: `lexical`,
      },
    },
  })
  const markers = createCollection<{ id: number }, number>({
    id: `${id}-markers`,
    getKey: (row) => row.id,
    sync: {
      sync: (operations) => {
        operations.begin()
        for (const marker of p.eligible)
          operations.write({ type: `insert`, value: { id: marker } })
        operations.commit()
        operations.markReady()
      },
    },
  })
  const live = createLiveQueryCollection((query) =>
    query
      .from({ row: source })
      .leftJoin({ marker: markers }, ({ row, marker }) => eq(row.id, marker.id))
      .where(({ marker }) => not(isUndefined(marker.id)))
      .orderBy(({ row }) => row.rank, {
        direction: h.direction,
        nulls: `first`,
        stringSort: `lexical`,
      })
      .orderBy(({ row }) => row.secondary, `asc`)
      .limit(h.width)
      .select(({ row }) => ({
        id: row.id,
        rank: row.rank,
        secondary: row.secondary,
      })),
  )
  const snapshot = () => ({
    rows: live.toArray.map(({ id: key, rank, secondary }) => ({
      id: key,
      rank,
      secondary,
    })),
    status: live.status,
    afterSwap: retirementFacts.swapped,
    // This public source fact is sampled inside the same callback/read. A
    // backend replacement alone does not deliver its previously unseen row.
    replacementApplied: source.has(p.replacement.id),
  })
  const subscription = live.subscribeChanges(
    () => observe(`public window`, snapshot()),
    { includeInitialState: false },
  )
  // Pure microtask progress, never elapsed-time polling. Normal requests in
  // this controlled receiver contain no transports, timers or pending user work.
  const advance = async (predicate: () => boolean, turns = 512) => {
    for (let turn = 0; turn < turns && !predicate(); turn++)
      await Promise.resolve()
    return predicate()
  }
  try {
    await live.preload()
    observe(`initial window`, snapshot())
    armed = true
    controls.invalidateLoadedSubsets()
    await advance(() => heldNext !== undefined)
    observe(`held after retirement`, snapshot())
    allowNextAnswer.resolve(undefined)
    let stable = 0
    let previousCount = -1
    const drained = await advance(() => {
      const idle = answers.every((answer) => answer.outcome !== `pending`)
      stable = idle && previousCount === answers.length ? stable + 1 : 0
      previousCount = answers.length
      return stable >= 16
    })
    observe(
      `provider answers`,
      answers.map((answer) => ({
        index: answer.index,
        kind: answer.kind,
        refetch: answer.refetch,
        afterSwap: answer.afterSwap,
        outcome: answer.outcome,
        unloaded: answer.unloaded,
        ids: answer.rows.map((row) => row.id),
      })),
    )
    observe(`receiver progress`, {
      swapped: retirementFacts.swapped,
      swapApplied: retirementFacts.swapApplied,
      held: heldNext !== undefined,
      drained,
    })
    if (
      retirementFacts.swapped &&
      retirementFacts.swapApplied &&
      heldNext &&
      drained
    )
      observe(`reach`, routeState(h))
    observe(`completed window`, snapshot())
    observe(`completed`, true)
  } catch (error) {
    primary = { error }
  }
  cleanupStarted = true
  allowNextAnswer.resolve(undefined)
  const failures: Array<unknown> = []
  for (const cleanup of [
    () => subscription.unsubscribe(),
    () => live.cleanup(),
    () => source.cleanup(),
    () => markers.cleanup(),
    async () => {
      const results = await Promise.allSettled(tasks)
      for (const result of results)
        if (result.status === `rejected`) throw result.reason
    },
  ]) {
    try {
      await cleanup()
    } catch (error) {
      failures.push(error)
    }
  }
  if (primary) {
    if (failures.length)
      throw new AggregateError(
        [primary.error, ...failures],
        `Boundary history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (failures.length)
    throw new AggregateError(failures, `Boundary cleanup failed`)
}

function check(
  h: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const bad = (
    law: string,
    checkpoint: string,
    difference: string,
  ): Verdict => ({ kind: `violation`, law, checkpoint, difference })
  for (const observation of trace) {
    if (
      [
        `public window`,
        `initial window`,
        `held after retirement`,
        `completed window`,
      ].includes(observation.checkpoint)
    ) {
      const value = observation.value as {
        rows: Array<Row>
        status: string
        afterSwap: boolean
        replacementApplied: boolean
      }
      const allowed =
        observation.checkpoint === `completed window`
          ? [expected.after]
          : // The explicit held cut precedes release of the first post-swap
            // acquisition. Its replacement row is still absent from the source.
            // Every publication before that row applies keeps the same prior
            // complete window, even though the provider's backend already changed.
            observation.checkpoint === `held after retirement` ||
              !value.afterSwap ||
              !value.replacementApplied
            ? [expected.before]
            : [expected.before, expected.after]
      if (!allowed.some((rows) => isDeepStrictEqual(rows, value.rows)))
        return bad(
          `ordered window`,
          observation.checkpoint,
          `Expected ${JSON.stringify(allowed)}; observed ${JSON.stringify(value.rows)}`,
        )
      if (
        [`initial window`, `completed window`].includes(
          observation.checkpoint,
        ) &&
        value.status !== `ready`
      )
        return bad(
          `ordered window`,
          observation.checkpoint,
          `A fulfilled native window must be ready`,
        )
    }
  }
  if (
    !trace.some(
      (observation) =>
        observation.checkpoint === `completed` && observation.value === true,
    )
  )
    return bad(
      `receiving observation completeness`,
      `completed`,
      `The receiver omitted its completed marker`,
    )
  for (const cut of [
    `initial window`,
    `retirement premise`,
    `retirement backend swap`,
    `post-swap acquisition held`,
    `held after retirement`,
    `provider answers`,
    `receiver progress`,
    `completed window`,
  ])
    if (!trace.some((observation) => observation.checkpoint === cut))
      return bad(
        `receiving observation completeness`,
        cut,
        `A completed receiver omitted ${cut}`,
      )
  const entered = new Set(
    trace
      .filter((observation) => observation.checkpoint === `reach`)
      .map((observation) => observation.value),
  )
  const missing = statesFor(h).filter((state) => !entered.has(state))
  return missing.length
    ? bad(
        `receiving reach`,
        `completed window`,
        `Missing actual receiving states: ${missing.join(`; `)}`,
      )
    : { kind: `pass` }
}

export function registerEagerBoundaryPreservationHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  oracleProperty({
    id: `pagination.boundary-prefix-retirement-preservation`,
    law: {
      statement: `For every retirement-delivered source deletion, the repaired public window equals the primary pagination model after any required acquisition of previously unseen rows.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery (qualifying deletion delivered by retirement), Atomic window publication, and initial-demand law; primary pagination model referenceWindowRows.`,
      limits: `Controlled native core receiver, complete numeric two-term requests, explicit BasicIndex, one-to-one eager LEFT-join markers, widths1/2 and both rank directions. No native Query/provider-conformance/transfer-work claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 25,
      fixedSeeds: [20261201],
      states: [...sharedStates, ...routes.map(routeState)],
      constructed: routes.map((route) => ({
        name: routeState(route),
        enters: [...sharedStates, routeState(route)],
        build: (base: History): History => ({ ...base, ...route }),
      })),
    },
    model,
    driver: drive,
    check,
    calibrations: routes.flatMap((route) => [
      {
        name: `${routeState(route)} rejects the future completed rows in a held public callback`,
        history: { constructed: routeState(route) },
        law: `ordered window`,
        corrupt: (trace: ReadonlyArray<Observation>) => {
          // Keep the real held read intact. Insert a separate callback at
          // that same held phase with the future rows already judged by the
          // shared model at completion, while its source row is still absent.
          const held = trace.find(
            (observation) => observation.checkpoint === `held after retirement`,
          )
          const completed = trace.find(
            (observation) => observation.checkpoint === `completed window`,
          )
          if (!held || !completed) return undefined
          const rows = (completed.value as { rows: Array<Row> }).rows
          const premature = {
            checkpoint: `public window`,
            value: {
              ...(held.value as object),
              rows: structuredClone(rows),
              replacementApplied: false,
            },
          }
          return trace.flatMap((observation) =>
            observation === held ? [premature, observation] : [observation],
          )
        },
      },
      {
        name: `${routeState(route)} rejects the future completed rows while acquisition is held`,
        history: { constructed: routeState(route) },
        law: `ordered window`,
        corrupt: (trace: ReadonlyArray<Observation>) => {
          // Reuse the successful receiving history's final rows. The shared
          // model already judges them; this control moves only their timing.
          const completed = trace.find(
            (observation) => observation.checkpoint === `completed window`,
          )
          if (!completed) return undefined
          const rows = (completed.value as { rows: Array<Row> }).rows
          return trace.map((observation) =>
            observation.checkpoint === `held after retirement`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as object),
                    rows: structuredClone(rows),
                  },
                }
              : observation,
          )
        },
      },
      ...[
        `initial window`,
        `retirement premise`,
        `retirement backend swap`,
        `post-swap acquisition held`,
        `held after retirement`,
        `provider answers`,
        `receiver progress`,
        `completed window`,
        `completed`,
      ].map((cut) => ({
        name: `${routeState(route)} rejects omitted ${cut}`,
        history: { constructed: routeState(route) },
        law: `receiving observation completeness`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter((observation) => observation.checkpoint !== cut),
      })),
      {
        name: `${routeState(route)} rejects a lost completed window`,
        history: { constructed: routeState(route) },
        law: `ordered window`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((observation) =>
            observation.checkpoint === `completed window`
              ? {
                  ...observation,
                  value: { ...(observation.value as object), rows: [] },
                }
              : observation,
          ),
      },
      ...statesFor(route).map((state) => ({
        name: `${routeState(route)} rejects omitted ${state}`,
        history: { constructed: routeState(route) },
        law: `receiving reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (observation) =>
              observation.checkpoint !== `reach` || observation.value !== state,
          ),
      })),
    ]),
    timeout: 30_000,
  })
}
