/**
 * This oracle owns the ordered prefix of a positive-offset window after a later
 * independent tail delivery, checked on the live query's `toArray` after
 * `preload()`, after the delivery and after `utils.setWindow(...)`. It owns
 * `src/query/live/ordered-source-loader.ts`, `readOrderedPrefixKeys` and
 * `countOrderedPrefixRows` in `src/utils/index-optimization.ts`, and
 * `countSourceRows` in `src/collection/subscription.ts` and
 * `src/collection/ordered-snapshots.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(rank, { direction, nulls }).limit(width)).preload()
 *   // → the first `width` source rows in rank order
 * live.utils.setWindow({ offset: width, limit: width })
 *   // → the source's sort-and-slice at that offset, after a later tail row arrived
 *   // → the same rows whether the provider reads the cursor or the offset, for either index direction
 * ```
 *
 * A later source row cannot advance an established ordered prefix. After an
 * exact initial acquisition and an independent tail delivery, a positive-offset
 * public window still equals the primary pagination model's sort-and-slice.
 * LoadSubsetOptions permits adapters to interpret either cursor or offset;
 * physical index direction and configured null placement cannot change rows.
 *
 * The independent model remains referenceWindowRows. These histories have
 * finite unique numeric ranks, so configured null placement selects receiving
 * geometry without adding nullish-value semantics to that numeric model.
 * The grammar crosses physical direction, query direction/null placement and
 * both provider strategies; widths, spacing, keys and delivery also vary.
 *
 * This is a core receiving witness, not adapter conformance or an index-choice
 * law. Public operations and applied answers establish reach. A canonical
 * mutation harness must establish an active target hit separately. A correct
 * alternate plan may miss receiving reach without violating the window law.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { oracleProperty } from '../oracle-config.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import { requestFingerprint } from './ordered-work-support.js'
import { selectReversePrefixAnswer } from './pagination-reverse-prefix-fixtures.js'
import type { PageRow } from './pagination-support.js'
import type { SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-config.js'

type Direction = `asc` | `desc`
type NullPlacement = `first` | `last`
type Relation = `same` | `opposite`
type Strategy = `cursor` | `offset`
const arbitrary = fc.record({
  direction: fc.constantFrom<Direction>(`asc`, `desc`),
  relation: fc.constantFrom<Relation>(`same`, `opposite`),
  nulls: fc.constantFrom<NullPlacement>(`first`, `last`),
  strategy: fc.constantFrom<Strategy>(`cursor`, `offset`),
  independentTail: fc.boolean(),
  suppressDuplicateWrites: fc.boolean(),
  width: fc.integer({ min: 1, max: 3 }),
  firstId: fc.integer({ min: 100, max: 300 }),
  idStep: fc.integer({ min: 1, max: 5 }),
  firstRank: fc.integer({ min: -50, max: 50 }),
  spacing: fc.integer({ min: 1, max: 7 }),
})
type History = typeof arbitrary extends fc.Arbitrary<infer H> ? H : never
type Route = Pick<History, `direction` | `relation` | `nulls` | `strategy`>
type Controls = Parameters<SyncConfig<PageRow, number>[`sync`]>[0]
type AnswerFact = {
  sequence: number
  fingerprint: string
  strategy: Strategy
  usedEncoding: Strategy
  ordered: boolean
  cursorSupplied: boolean
  offset: number | undefined
  limit: number | undefined
  selectedIds: Array<number>
  returnedRows: number
  writtenIds: Array<number>
  suppressedIds: Array<number>
  applied: boolean
  outcome: `pending` | `fulfilled` | `rejected`
  phase: `initial` | `after initial` | `window move`
}

function rowsFor(history: History): Array<PageRow> {
  const sign = history.direction === `asc` ? 1 : -1
  const count = 3 * history.width + 2
  return Array.from({ length: count }, (_, position) => ({
    id: history.firstId + position * history.idStep,
    rank:
      history.firstRank +
      sign *
        history.spacing *
        (position === count - 1 ? 100 * count : position),
  }))
}
const routes: Array<Route> = ([`asc`, `desc`] as const).flatMap((direction) =>
  ([`same`, `opposite`] as const).flatMap((relation) =>
    ([`first`, `last`] as const).flatMap((nulls) =>
      ([`cursor`, `offset`] as const).map((strategy) => ({
        direction,
        relation,
        nulls,
        strategy,
      })),
    ),
  ),
)
const routeState = (route: Route) =>
  `${route.direction} query, ${route.relation} physical direction, nulls ${route.nulls}, ${route.strategy} provider`
const sharedStates = [
  `manual configured index installed`,
  `finite initial answer applied`,
  `initial public window settled`,
  `independent tail applied after initial settlement`,
  `positive-offset public window settled`,
  `continuation provider strategy received`,
  `complete provider answers applied`,
] as const
const requiredStates = new WeakMap<History, ReadonlyArray<string>>()
let sequence = 0

// Receiving reach is separate from the row law. The actual selected branch
// must match a construction's requested transport. A cursor-policy fallback
// can return correct rows while leaving its cursor-specific reach unproved.
function receivedContinuation(
  answers: ReadonlyArray<AnswerFact>,
  strategy: Strategy,
): boolean {
  return answers.some(
    (answer) =>
      answer.phase !== `initial` &&
      answer.ordered &&
      (answer.offset ?? 0) > 0 &&
      answer.applied &&
      answer.outcome === `fulfilled` &&
      answer.usedEncoding === strategy &&
      (strategy !== `cursor` || answer.cursorSupplied),
  )
}

// The backend is immutable authored truth. Selection uses actual request IR,
// then writes copies. Duplicate suppression never participates in selection.
// The actual selected array length is recorded; no limit-based volume estimate
// is used, and this property adds no transfer quota.
async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const backend = rowsFor(history)
  const tail = backend.at(-1)!
  const installed = new Set<number>()
  const answers: Array<AnswerFact> = []
  const entered = new Set<string>()
  const reach = (state: string) => {
    if (!entered.has(state)) {
      entered.add(state)
      observe(`reach`, state)
    }
  }
  let controls: Controls | undefined
  let phase: AnswerFact[`phase`] = `initial`
  const apply = async (rows: ReadonlyArray<PageRow>) => {
    if (!controls) throw new Error(`Source sync has not started`)
    const writtenIds: Array<number> = []
    const suppressedIds: Array<number> = []
    controls.begin()
    for (const row of rows) {
      if (history.suppressDuplicateWrites && installed.has(row.id)) {
        suppressedIds.push(row.id)
        continue
      }
      controls.write({
        type: installed.has(row.id) ? `update` : `insert`,
        value: { ...row },
      })
      installed.add(row.id)
      writtenIds.push(row.id)
    }
    const receipt = controls.commit()
    if (receipt !== true) await receipt
    return { writtenIds, suppressedIds }
  }
  const source = createCollection<PageRow, number>({
    id: `reverse-prefix-source-${sequence++}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    startSync: true,
    autoIndex: `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        controls = operations
        operations.markReady()
        return {
          loadSubset: (request) => {
            const response = selectReversePrefixAnswer(
              backend,
              request,
              history.strategy,
            )
            const selected = response.rows
            const fact: AnswerFact = {
              sequence: answers.length,
              fingerprint: requestFingerprint(request),
              strategy: history.strategy,
              usedEncoding: response.usedEncoding,
              ordered: request.orderBy !== undefined,
              cursorSupplied: request.cursor !== undefined,
              offset: request.offset,
              limit: request.limit,
              selectedIds: selected.map((row) => row.id),
              returnedRows: selected.length,
              writtenIds: [],
              suppressedIds: [],
              applied: false,
              outcome: `pending`,
              phase,
            }
            answers.push(fact)
            const work = apply(selected).then((applied) => {
              fact.writtenIds = applied.writtenIds
              fact.suppressedIds = applied.suppressedIds
              fact.applied = true
            })
            // Observe the actual returned Promise's settlement separately from
            // its establishing receipt. Raw errors stay on that Promise path.
            void work.then(
              () => {
                fact.outcome = `fulfilled`
              },
              () => {
                fact.outcome = `rejected`
              },
            )
            return work
          },
        }
      },
    },
  })
  const cleanups: Array<() => unknown> = [() => source.cleanup()]
  await withHistoryCleanup(
    async () => {
      await source.stateWhenReady()
      const physicalDirection =
        history.relation === `same`
          ? history.direction
          : history.direction === `asc`
            ? `desc`
            : `asc`
      source.createIndex((row) => row.rank, {
        indexType: BTreeIndex,
        options: {
          compareOptions: {
            direction: physicalDirection,
            nulls: history.nulls,
            stringSort: `lexical`,
          },
        },
      })
      reach(`manual configured index installed`)
      const live = createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .orderBy(({ row }) => row.rank, {
            direction: history.direction,
            nulls: history.nulls,
            stringSort: `lexical`,
          })
          .limit(history.width)
          .select(({ row }) => ({ id: row.id, rank: row.rank })),
      )
      cleanups.unshift(() => live.cleanup())
      await live.preload()
      if (
        answers.some(
          (answer) =>
            answer.ordered &&
            answer.limit !== undefined &&
            answer.applied &&
            answer.outcome === `fulfilled`,
        )
      )
        reach(`finite initial answer applied`)
      reach(`initial public window settled`)
      observe(
        `initial window`,
        live.toArray.map(({ id, rank }) => ({ id, rank })),
      )
      const tailInitiallySelected = answers.some((answer) =>
        answer.selectedIds.includes(tail.id),
      )
      const tailPreviouslyInstalled = installed.has(tail.id)
      phase = `after initial`
      if (history.independentTail) {
        const applied = await apply([tail])
        observe(`independent tail`, {
          id: tail.id,
          absentFromInitialAnswers: !tailInitiallySelected,
          previouslyInstalled: tailPreviouslyInstalled,
          writtenIds: applied.writtenIds,
          applied: true,
        })
        if (
          !tailInitiallySelected &&
          !tailPreviouslyInstalled &&
          applied.writtenIds.includes(tail.id)
        )
          reach(`independent tail applied after initial settlement`)
      }
      observe(
        `after independent delivery`,
        live.toArray.map(({ id, rank }) => ({ id, rank })),
      )
      phase = `window move`
      const window = { offset: history.width, limit: history.width }
      await live.utils.setWindow(window)
      reach(`positive-offset public window settled`)
      observe(
        `completed window`,
        live.toArray.map(({ id, rank }) => ({ id, rank })),
      )
      if (receivedContinuation(answers, history.strategy))
        reach(`continuation provider strategy received`)
      if (
        answers.length > 0 &&
        answers.every(
          (answer) => answer.applied && answer.outcome === `fulfilled`,
        )
      )
        reach(`complete provider answers applied`)
      if (sharedStates.every((state) => entered.has(state)))
        reach(routeState(history))
      observe(
        `provider answers`,
        answers.map((answer) => ({
          ...answer,
          selectedIds: [...answer.selectedIds],
          writtenIds: [...answer.writtenIds],
          suppressedIds: [...answer.suppressedIds],
        })),
      )
      observe(`completed`, true)
    },
    () => cleanups,
  )
}

// Physical configuration and transport never enter this independent prediction.
// The authored backend and public window alone determine all expected rows.
function model(history: History) {
  const rows = rowsFor(history)
  return {
    initial: referenceWindowRows(rows, history.direction, {
      offset: 0,
      limit: history.width,
    }),
    moved: referenceWindowRows(rows, history.direction, {
      offset: history.width,
      limit: history.width,
    }),
  }
}
function check(
  history: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  for (const [checkpoint, rows] of [
    [`initial window`, expected.initial],
    [`after independent delivery`, expected.initial],
    [`completed window`, expected.moved],
  ] as const) {
    const actual = observations.find((entry) => entry.checkpoint === checkpoint)
    if (actual && !isDeepStrictEqual(actual.value, rows))
      return {
        kind: `violation`,
        law: `ordered window`,
        checkpoint,
        difference: `The public window differs from independent source sort-and-slice`,
        values: { actual: actual.value, expected: rows },
      }
  }
  // A thrown provider/setup/cleanup error retains its framework classification;
  // the absence of a completed receiver is not a product row mismatch.
  if (!observations.some((entry) => entry.checkpoint === `completed`))
    return { kind: `pass` }
  for (const checkpoint of [
    `initial window`,
    `after independent delivery`,
    `completed window`,
    `provider answers`,
  ])
    if (!observations.some((entry) => entry.checkpoint === checkpoint))
      return {
        kind: `violation`,
        law: `receiving observation completeness`,
        checkpoint,
        difference: `A completed receiver omitted a required observation`,
      }
  const required = requiredStates.get(history) ?? []
  const answers = observations.find(
    (entry) => entry.checkpoint === `provider answers`,
  )!.value as Array<AnswerFact>
  // Do not trust an emitted route label when the recorded actual transport
  // contradicts it. Missing encoding is a receiving-premise failure only;
  // public row comparisons above still permit a lawful no-cursor fallback.
  if (
    required.includes(`continuation provider strategy received`) &&
    !receivedContinuation(answers, history.strategy)
  )
    return {
      kind: `violation`,
      law: `constructed reach`,
      checkpoint: `provider answers`,
      difference: `The claimed continuation route lacks actual ${history.strategy} encoding`,
    }
  const entered = new Set(
    observations
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  const missing = required.filter((state) => !entered.has(state))
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: `completed window`,
        difference: `Missing receiving states: ${missing.join(`; `)}`,
      }
    : { kind: `pass` }
}

export function registerReversePrefixHistories(): void {
  const constructions = routes.map((route) => ({
    name: routeState(route),
    enters: [...sharedStates, routeState(route)],
    build: (base: History): History => {
      const history = { ...base, ...route, independentTail: true }
      requiredStates.set(history, [...sharedStates, routeState(route)])
      return history
    },
  }))
  oracleProperty({
    id: `pagination.reverse-prefix-continuation`,
    law: {
      statement: `After a complete initial acquisition and later independent tail delivery, a positive-offset public window equals independent source sort-and-slice under either authorized cursor or offset provider interpretation.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; ordered sort-column invalidation. LoadSubsetOptions.offset permits offset instead of cursor. Primary pagination referenceWindowRows supplies the existing window judgment.`,
      limits: `One native core on-demand Collection; finite unique numeric ranks, manual BTree, configured nulls first/last without actual nullish values, two completed public windows and one unchanged-window delivery cut. No index-choice, cursor-shape, adapter-conformance, transfer-quota, arbitrary mutation or intermediate-publication claim.`,
    },
    owns: [
      'src/query/live/ordered-source-loader.ts',
      'src/utils/index-optimization.ts#readOrderedPrefixKeys',
      'src/utils/index-optimization.ts#countOrderedPrefixRows',
      'src/collection/subscription.ts#CollectionSubscription.countSourceRows',
      'src/collection/ordered-snapshots.ts#countSourceRows',
    ],
    histories: {
      arbitrary,
      runs: 8,
      fixedSeeds: [20261203],
      states: [...sharedStates, ...routes.map(routeState)],
      constructed: constructions,
    },
    model,
    driver: drive,
    check,
    calibrations: [
      {
        name: `rejects a missing row in the completed public window`,
        history: {
          constructed: `asc query, opposite physical direction, nulls last, offset provider`,
        },
        law: `ordered window`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `completed window`
              ? { ...entry, value: [] }
              : entry,
          ),
      },
      {
        name: `rejects a claimed cursor route with omitted actual encoding`,
        history: {
          constructed: `asc query, opposite physical direction, nulls last, cursor provider`,
        },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `provider answers`
              ? {
                  ...entry,
                  value: (entry.value as Array<AnswerFact>).map((answer) => ({
                    ...answer,
                    usedEncoding: undefined,
                  })),
                }
              : entry,
          ),
      },
      {
        name: `rejects claimed cursor coverage from a legal offset fallback`,
        history: {
          constructed: `asc query, opposite physical direction, nulls last, cursor provider`,
        },
        law: `constructed reach`,
        // Keep correct public rows and every emitted reach label. Only actual
        // receiving facts change, so the shared check must inspect those facts.
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `provider answers`
              ? {
                  ...entry,
                  value: (entry.value as Array<AnswerFact>).map((answer) => ({
                    ...answer,
                    usedEncoding: `offset` as const,
                    cursorSupplied: false,
                  })),
                }
              : entry,
          ),
      },
      ...constructions.map((construction) => ({
        name: `rejects omitted receiving route ${construction.name}`,
        history: { constructed: construction.name },
        law: `constructed reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            (entry) =>
              entry.checkpoint !== `reach` || entry.value !== construction.name,
          ),
      })),
    ],
    timeout: 30_000,
  })
}
