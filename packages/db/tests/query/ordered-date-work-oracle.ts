/**
 * This oracle owns a Date-ordered window over an indexed eager source, checked
 * on the rows it publishes and the source scans and work it causes. It owns
 * the ordered source loader, index optimization and `currentStateAsChanges`,
 * which `ordered-work-oracle.property.test.ts` passes as `owns` when it
 * registers these histories.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).where(sourcePredicate).orderBy(({ row }) => row.rank, direction).limit(width))
 *                              // → the rows, publication, scans and bounded work of the same window over numeric ranks
 * live.utils.setWindow({ offset: 0, limit: width + 1 }) // → the same laws for the widened window
 * write({ type: 'delete', value: visibleRow }) // → the same laws after a visible row leaves the window
 * ```
 *
 * A Date-valued ordered window owes the same bounded source work as the
 * ordered-work owner's numeric window. Standard finite Dates order by their
 * timestamp, so the existing eager row/window/work model remains authoritative.
 * Only the production driver's source representation changes: numeric model
 * ranks become Dates at one generated base timestamp plus that rank.
 *
 * Histories use one physical nulls-last BTree index, retain unrelated Date
 * filler rows, and delete a visible row either directly or after widening the
 * window. The native loader closes its Date boundary with GTE(t)/LT(t+1ms).
 * Actual snapshot options, configured index behavior and installed filler rows
 * establish reach. The shared driver's existing row, publication, scan and
 * bounded-work comparisons judge the resulting production observations.
 *
 * Limits: sync/local-only eager source Collections, one source-predicate
 * consumer, one Date order term, both directions, widths1–3 (widened to2–4),
 * finite integer timestamps, and one null row outside the window. No provider,
 * on-demand, framework, custom collation, accessor or invalid-Date claim.
 */
import fc from 'fast-check'
import { oracleProperty } from '../oracle-config.js'
import {
  observeComparison,
  recordedComparison,
} from './ordered-comparison-oracle.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { Observation } from '../oracle-config.js'
import type { EagerCase, EagerCommand } from './ordered-work-model-oracle.js'

export type DateIndexedWorkObservation = {
  visited: number
  maximumVisits: number
  unorderedSnapshots: number
  operation: EagerCommand['type'] | 'answer-boundary-selected'
  dateBoundaryRanges: ReadonlyArray<{ lower: number; upper: number }>
  physicalNullsLast: boolean
  storedDateFillers: number
}

// This parser records an actual request shape for reach. It computes no row,
// window or work expectation, and uses none of the production cursor helpers.
export function dateBoundaryRange(
  expression: BasicExpression | undefined,
): { lower: number; upper: number } | undefined {
  if (!expression || expression.type !== 'func') return
  const conjuncts = (value: BasicExpression): Array<BasicExpression> =>
    value.type === 'func' && value.name === 'and'
      ? value.args.flatMap(conjuncts)
      : [value]
  const bounds = conjuncts(expression).flatMap((value) => {
    if (
      value.type !== 'func' ||
      (value.name !== 'gte' && value.name !== 'lt') ||
      value.args.length !== 2
    )
      return []
    const [field, literal] = value.args
    if (
      field?.type !== 'ref' ||
      field.path.length !== 1 ||
      field.path[0] !== 'rank' ||
      literal?.type !== 'val' ||
      !(literal.value instanceof Date) ||
      !Number.isFinite(literal.value.getTime())
    )
      return []
    return [{ operation: value.name, milliseconds: literal.value.getTime() }]
  })
  const lower = bounds.find(
    ({ operation }) => operation === 'gte',
  )?.milliseconds
  const upper = bounds.find(({ operation }) => operation === 'lt')?.milliseconds
  if (lower !== undefined && upper === lower + 1) return { lower, upper }
  return undefined
}

const history = fc.record({
  path: fc.constantFrom('sync' as const, 'local-only' as const),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  cut: fc.constantFrom('delete' as const, 'refine then delete' as const),
  width: fc.integer({ min: 1, max: 3 }),
  fillers: fc.integer({ min: 24, max: 80 }),
  baseMilliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
const state = (h: Pick<History, 'path' | 'direction' | 'cut'>) =>
  `${h.path} ${h.direction} Date nulls-last boundary after ${h.cut}`
const routes = (['sync', 'local-only'] as const).flatMap((path) =>
  (['asc', 'desc'] as const).flatMap((direction) =>
    (['delete', 'refine then delete'] as const).map((cut) => ({
      path,
      direction,
      cut,
    })),
  ),
)
const constructions = routes.map((route) => ({
  name: state(route),
  enters: [state(route)],
  build: (base: History): History => ({ ...base, ...route }),
}))

export function registerDateIndexedWorkHistories(options: {
  owns: ReadonlyArray<string>
  run: (
    input: EagerCase,
    observe?: (scan: DateIndexedWorkObservation) => void,
    dateBaseMilliseconds?: number,
  ) => Promise<unknown>
}): void {
  oracleProperty({
    id: 'ordered-work.date-indexed-boundary',
    law: {
      statement:
        'A native Date-valued source-predicate window retains the eager ordered-window row, publication, scan and bounded-work laws through visible deletion and window refinement.',
      authority:
        'The primary ordered-work eager indexed-window Rows, Work and Scan laws; ARCHITECTURE.md Ordered requests, continuation, and recovery and normative Work law12; standard Date timestamp ordering.',
      limits:
        'One eager sync/local-only source, one source-predicate consumer, a physical nulls-last BTree index, one finite Date order term in either direction, widths1–3 (2–4 after refinement), 24–80 unrelated Date fillers and one null row outside the window. Existing shared comparisons, without an initial scan or window-move work bound. No provider, on-demand, framework, invalid Date, accessor or custom comparator claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261201],
      states: routes.map(state),
      constructed: constructions,
    },
    // The shared production driver already applies the independent eager
    // filter/sort/window model and existing deterministic work comparisons.
    // This registration forwards that judgment instead of defining another model.
    model: (h, observations) => recordedComparison(h, observations),
    driver: async (h, observe) =>
      observeComparison(h, observe, async () => {
        const rank = (index: number) => (h.direction === 'asc' ? index : -index)
        await options.run(
          {
            path: h.path,
            direction: h.direction,
            filter: 'source',
            indexed: true,
            terms: 1,
            nulls: 'last',
            offset: 0,
            limit: h.width,
            fillers: h.fillers,
            initial: [
              ...Array.from({ length: h.width + 3 }, (_, id) => ({
                id,
                rank: rank(id),
                eligible: true,
              })),
              { id: 900, rank: null as unknown as number, eligible: true },
            ],
            history: [
              ...(h.cut === 'refine then delete'
                ? [{ type: 'move' as const, offset: 0, limit: h.width + 1 }]
                : []),
              { type: 'delete-visible' },
            ],
          },
          (scan) => {
            observe('ready Date source scan', scan)
            if (
              scan.operation === 'delete' &&
              scan.dateBoundaryRanges.length > 0 &&
              scan.physicalNullsLast &&
              scan.storedDateFillers === h.fillers
            )
              observe('reach', state(h))
          },
          h.baseMilliseconds,
        )
      }),
    check: (h, observations, verdict) => {
      if (verdict.kind === 'violation') return verdict
      // This check covers every generated output of every construction. The
      // route-specific omission controls remove its actual witness below.
      return observations.some(
        (observation) =>
          observation.checkpoint === 'reach' && observation.value === state(h),
      )
        ? verdict
        : {
            kind: 'violation',
            law: 'constructed reach',
            checkpoint: 'ready Date source scan',
            difference: `No actual installed Date boundary/work witness for ${state(h)}`,
          }
    },
    calibrations: constructions.map(({ name, enters }) => ({
      name: `rejects missing ${name}`,
      history: { constructed: name },
      law: 'constructed reach',
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(
          (observation) =>
            observation.checkpoint !== 'reach' ||
            !enters.includes(observation.value as string),
        ),
    })),
    timeout: 60_000,
  })
}
