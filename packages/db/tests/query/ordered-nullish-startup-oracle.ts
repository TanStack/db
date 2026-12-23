/**
 * This oracle owns the completed ordered window of a live query whose source
 * applies its first page while a joined sibling's startup writes another row,
 * checked on the rows after `preload()` and after `setWindow` settle. In
 * ordered-work-oracle.property.test.ts it owns
 * `src/query/live/ordered-source-loader.ts` and the ordered source-row counts
 * and prefix reads it uses.
 *
 * ```ts
 * live.preload()                     // → the first `limit` rows in the authored order
 * live.utils.setWindow({ limit: 2 }) // → the first two authored ordered rows, including a tied row that a sibling's startup inserted
 * ```
 *
 * A completed ordered window includes the source rows that precede its end,
 * even when a later source's startup inserts another row in the leading tie.
 * This extends the primary ordered-work family through native Collection
 * startup and public setWindow. It owns the loader's completed-window promise.
 *
 * A literal first page can apply while the graph is still subscribing its
 * sources. A sibling can then write another root key before the first graph
 * turn. Installed keys do not prove that an unseen tied source row is absent.
 * ARCHITECTURE.md's ordered continuation and publication laws require the
 * completed public window to match independent filtering, sorting and slicing.
 * Explicit rank/id order owes exact ids. A single-term joined order retains
 * the existing model's freedom among rows that tie on every authored term.
 *
 * The existing eagerWindow/expectEagerWindow array model supplies judgment.
 * The grammar varies finite/null/undefined heads, query and physical directions,
 * reply form, a live same-tie/finite key, explicit secondary order and source size.
 * Native events qualify page application before the sibling write and public
 * move completion. Passive loader slots and count arguments are measurements,
 * never model answers or an acquisition-choice law. A missing optimized setup
 * is a receiving gap, distinct from a completed-window violation.
 *
 * Limits: native core numeric/nullish sources and one eager LEFT-joined sibling,
 * completed preload/move reads and recorded move callbacks. No arbitrary
 * initial-callback, Date, Query, remote-provider, quota or framework claim.
 */
import fc from 'fast-check'
import { expect } from 'vitest'
import { oracleProperty } from '../oracle-config.js'
import {
  compareAt,
  observeComparison,
  recordedComparison,
} from './ordered-comparison-oracle.js'
import { eagerWindow, expectEagerWindow } from './ordered-work-model-oracle.js'
import type { EagerCase } from './ordered-work-model-oracle.js'
import type { Row } from './ordered-work-support.js'
import type { Observation, Verdict } from '../oracle-property.js'
import type { PrimitivePrefixCountEntry } from './ordered-primitive-prefix-observation.js'

const arbitrary = fc.record({
  head: fc.constantFrom(
    `null` as const,
    `undefined` as const,
    `finite` as const,
  ),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  physicalDirection: fc.constantFrom(`asc` as const, `desc` as const),
  reply: fc.constantFrom(`literal` as const, `promise` as const),
  liveKeyClass: fc.constantFrom(`finite` as const, `same-tie` as const),
  terms: fc.constantFrom(1 as const, 2 as const),
  firstId: fc.integer({ min: 0, max: 30 }),
  keySpacing: fc.integer({ min: 1, max: 3 }),
  origin: fc.integer({ min: -5, max: 5 }),
  rankSpacing: fc.integer({ min: 1, max: 3 }),
  initialWidth: fc.integer({ min: 1, max: 2 }),
  hiddenTieRows: fc.integer({ min: 1, max: 4 }),
  finiteRows: fc.integer({ min: 2, max: 5 }),
})
export type NullishStartupHistory =
  typeof arbitrary extends fc.Arbitrary<infer H> ? H : never
export type NullishStartupPlan = {
  history: NullishStartupHistory
  initialRows: Array<Row>
  liveRow: Row
  testCase: EagerCase
  movedCase: EagerCase
}
export type NullishStartupEvent = {
  sequence: number
  kind:
    | `page-applied`
    | `sibling-start`
    | `live-write-applied`
    | `preload-fulfilled`
    | `move-entered`
    | `move-fulfilled`
  keys?: Array<number>
  receipt?: `literal` | `promise`
}
export type NullishStartupFacts = {
  events: Array<NullishStartupEvent>
  receivedOrderTerms: Array<Array<{ path: Array<string>; direction: string }>>
  physicalDirectionMatched: boolean
  physicalOptionsMatched: boolean
  countEntries: Array<PrimitivePrefixCountEntry>
  adapterResults: Array<{
    ordered: boolean
    cursor: boolean
    result: `literal` | `promise`
  }>
  // These are optional implementation measurements, not reach obligations.
  beforeSibling?: {
    boundaryPresent: boolean
    boundaryNullish: boolean
    stagedBoundary: boolean
    stagedFinite: boolean
  }
  afterSibling?: {
    boundaryPresent: boolean
    boundaryNullish: boolean
    stagedBoundary: boolean
    stagedFinite: boolean
  }
}
export type NullishStartupJudge = (
  cut: `initial public rows` | `completed public rows`,
  ids: Array<number>,
) => void

export function nullishStartupPlan(
  h: NullishStartupHistory,
): NullishStartupPlan {
  const sign = h.direction === `asc` ? 1 : -1
  const rank = (position: number) =>
    sign * (h.origin + h.rankSpacing * position) + 0
  // The primary model already represents nullish ranks behind Row's numeric
  // rank abstraction. Production receives those same authored primitive values.
  // A finite head uses the authored origin, with its suffix strictly later in
  // query order; this preserves the same leading-tie omission distinction.
  const head =
    h.head === `finite`
      ? rank(0)
      : ((h.head === `null` ? null : undefined) as unknown as number)
  const tieRows = h.initialWidth + h.hiddenTieRows
  const make = (position: number, value: number): Row => ({
    id: h.firstId + h.keySpacing * position,
    rank: value,
    eligible: true,
    label: `authored row`,
  })
  const initialRows = [
    ...Array.from({ length: tieRows }, (_, i) => make(i, head)),
    ...Array.from({ length: h.finiteRows }, (_, i) =>
      make(tieRows + 1 + i, rank(i + 1)),
    ),
  ]
  const liveRow = make(
    tieRows,
    h.liveKeyClass === `same-tie` ? head : rank(h.finiteRows + 20),
  )
  const testCase: EagerCase = {
    path: `on-demand`,
    provider: `forward`,
    filter: `joined`,
    indexed: true,
    direction: h.direction,
    nulls: `first`,
    terms: h.terms,
    offset: 0,
    limit: h.initialWidth,
    fillers: 0,
    initial: initialRows,
    history: [],
  }
  const movedCase = {
    ...testCase,
    limit: h.liveKeyClass === `same-tie` ? h.initialWidth + 1 : tieRows + 1,
  }
  return { history: h, initialRows, liveRow, testCase, movedCase }
}

const route = (
  h: Pick<
    NullishStartupHistory,
    | `head`
    | `direction`
    | `physicalDirection`
    | `reply`
    | `liveKeyClass`
    | `terms`
  >,
) =>
  `${h.head} ${h.direction} physical ${h.physicalDirection} ${h.reply} ${h.liveKeyClass} terms${h.terms} startup`
const routeParts = ([`null`, `undefined`, `finite`] as const).flatMap((head) =>
  ([`asc`, `desc`] as const).flatMap((direction) =>
    ([`asc`, `desc`] as const).flatMap((physicalDirection) =>
      ([`literal`, `promise`] as const).flatMap((reply) =>
        ([`finite`, `same-tie`] as const).flatMap((liveKeyClass) =>
          ([1, 2] as const).map((terms) => ({
            head,
            direction,
            physicalDirection,
            reply,
            liveKeyClass,
            terms,
          })),
        ),
      ),
    ),
  ),
)
const required = (h: Parameters<typeof route>[0]) => [
  `${route(h)}: applied page before sibling write`,
  `${route(h)}: sibling write before completed preload`,
  `${route(h)}: completed public move`,
]
const factsCut = `nullish startup receiving facts`
function facts(trace: ReadonlyArray<Observation>) {
  return trace.find((entry) => entry.checkpoint === factsCut)?.value as
    NullishStartupFacts | undefined
}
function entered(
  h: NullishStartupHistory,
  actual: NullishStartupFacts,
): Array<string> {
  const event = (kind: NullishStartupEvent[`kind`]) =>
    actual.events.find((entry) => entry.kind === kind)?.sequence
  const page = actual.events.find(
    (entry) =>
      entry.kind === `page-applied` && entry.keys?.length === h.initialWidth,
  )
  const sibling = event(`sibling-start`)
  const write = event(`live-write-applied`)
  const preload = event(`preload-fulfilled`)
  const move = event(`move-entered`)
  const complete = event(`move-fulfilled`)
  const names = required(h)
  return [
    ...(page &&
    sibling !== undefined &&
    write !== undefined &&
    page.sequence < sibling &&
    sibling < write
      ? [names[0]!]
      : []),
    ...(write !== undefined && preload !== undefined && write < preload
      ? [names[1]!]
      : []),
    ...(preload !== undefined &&
    move !== undefined &&
    complete !== undefined &&
    preload < move &&
    move < complete
      ? [names[2]!]
      : []),
  ]
}
function receiving(
  h: NullishStartupHistory,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const actual = facts(trace)
  const reached = actual ? entered(h, actual) : []
  if (!actual?.physicalDirectionMatched || !actual.physicalOptionsMatched)
    return {
      kind: `violation`,
      law: `nullish startup receiving premise`,
      checkpoint: factsCut,
      difference: `Missing native physical index direction/options`,
    }
  const actualOrder =
    actual.receivedOrderTerms.length > 0 &&
    actual.receivedOrderTerms.every(
      (order) =>
        order.length === h.terms &&
        order[0]?.path.join(`.`) === `rank` &&
        order[0].direction === h.direction &&
        (h.terms === 1 ||
          (order[1]?.path.join(`.`) === `id` && order[1].direction === `asc`)),
    )
  if (!actualOrder)
    return {
      kind: `violation`,
      law: `nullish startup receiving premise`,
      checkpoint: factsCut,
      difference: `Missing complete actual authored order`,
    }
  const initialReply = actual.adapterResults.find(
    (entry) => entry.ordered && !entry.cursor,
  )
  if (initialReply?.result !== h.reply)
    return {
      kind: `violation`,
      law: `nullish startup receiving premise`,
      checkpoint: factsCut,
      difference: `Missing actual ${h.reply} adapter result`,
    }
  const missing = required(h).filter(
    (name) =>
      !reached.includes(name) ||
      !trace.some(
        (entry) => entry.checkpoint === `reach` && entry.value === name,
      ),
  )
  return missing.length
    ? {
        kind: `violation`,
        law: `nullish startup receiving premise`,
        checkpoint: factsCut,
        difference: `Missing actual receiving premises: ${missing.join(`; `)}`,
      }
    : { kind: `pass` }
}

export function registerNullishStartupHistories(options: {
  // Receiving adapters may support one reply form. This selects only their
  // new campaigns; omitted options retain the complete primary grammar.
  id?: string
  receivingLimits?: string
  replyForms?: readonly [
    NullishStartupHistory[`reply`],
    ...Array<NullishStartupHistory[`reply`]>,
  ]
  owns: ReadonlyArray<string>
  run: (
    plan: NullishStartupPlan,
    observe: (cut: string, value: unknown) => void,
    judge: NullishStartupJudge,
  ) => Promise<void>
}): void {
  const selectedRoutes =
    options.replyForms === undefined
      ? routeParts
      : routeParts.filter((part) => options.replyForms!.includes(part.reply))
  const selectedArbitrary =
    options.replyForms === undefined
      ? arbitrary
      : arbitrary.filter((h) => options.replyForms!.includes(h.reply))
  const constructions = selectedRoutes.map((part) => ({
    name: route(part),
    enters: required(part),
    build: (base: NullishStartupHistory): NullishStartupHistory => ({
      ...base,
      ...part,
    }),
  }))
  const cleanCalibration = route({
    head: `null`,
    direction: `asc`,
    physicalDirection: `asc`,
    reply: options.replyForms?.[0] ?? `promise`,
    liveKeyClass: `finite`,
    terms: 2,
  })
  const run = async (
    h: NullishStartupHistory,
    observe: (cut: string, value: unknown) => void,
    corrupt?: (
      cut: `initial public rows` | `completed public rows`,
      ids: Array<number>,
    ) => Array<number>,
  ) => {
    const plan = nullishStartupPlan(h)
    const rows = new Map(
      [...plan.initialRows, plan.liveRow].map((row) => [row.id, { ...row }]),
    )
    await observeComparison(h, observe, () =>
      options.run(
        plan,
        (cut, value) => {
          observe(cut, value)
          if (cut === factsCut)
            for (const name of entered(h, value as NullishStartupFacts))
              observe(`reach`, name)
        },
        (cut, observed) => {
          const ids = corrupt?.(cut, observed) ?? observed
          const testCase =
            cut === `initial public rows` ? plan.testCase : plan.movedCase
          // Explicit id removes joined-key ambiguity. Reuse the array model,
          // never an opaque key decoder, for this exact complete-order judgment.
          if (h.terms === 2)
            compareAt(cut, () =>
              expect(ids).toEqual(eagerWindow(rows, testCase)),
            )
          else expectEagerWindow(ids, rows, testCase, cut)
        },
      ),
    )
  }
  oracleProperty({
    id: options.id ?? `ordered-work.nullish-startup-window`,
    law: {
      statement: `Completed ordered public windows match the existing independent array model when an applied first page is followed by a sibling-startup root insert, including an explicit ascending secondary id order.`,
      authority: `ARCHITECTURE.md Ordered requests, continuation, and recovery; Atomic window publication. The existing eagerWindow model supplies numeric/nullish rank order and ascending id for an explicit secondary term; single-term joined ties retain expectEagerWindow's allowed choices.`,
      limits:
        options.receivingLimits ??
        `Native indexed on-demand numeric/nullish root, one eager LEFT-joined source, completed preload and one public widening move. Setup reach records current lexical subscription order and honest applied page delivery; it is not a product acquisition-choice promise. Passive pending-continuation/count facts are measured only. No Date, Query, arbitrary initial publication, work quota, provider cap or framework claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: selectedArbitrary,
      runs: 100,
      fixedSeeds: [20261204],
      fixed: selectedRoutes
        .filter(
          (part) =>
            part.terms === 2 &&
            part.reply === `literal` &&
            part.liveKeyClass === `same-tie`,
        )
        .map((part) => ({
          name: `${route(part)} retains the reported missing earlier key`,
          history: {
            ...part,
            firstId: 30,
            keySpacing: 1,
            origin: 1,
            rankSpacing: 1,
            initialWidth: 1,
            hiddenTieRows: 1,
            finiteRows: 5,
          },
        })),
      states: selectedRoutes.flatMap(required),
      constructed: constructions,
    },
    label: route,
    model: (h, trace) => recordedComparison(h, trace),
    driver: run,
    check: (h, trace) => {
      const rows = recordedComparison(h, trace)
      return rows.kind === `violation`
        ? { ...rows, law: `ordered startup window at ${rows.checkpoint}` }
        : receiving(h, trace)
    },
    calibrations: [
      {
        name: `rejects a missing completed row with explicit secondary id`,
        history: { constructed: cleanCalibration },
        law: `ordered startup window at completed public rows`,
        driver: (h, observe) =>
          run(h, observe, (cut, ids) =>
            cut === `completed public rows` ? ids.slice(1) : ids,
          ),
      },
      {
        name: `rejects an ordered request missing the explicit secondary term`,
        history: { constructed: cleanCalibration },
        law: `nullish startup receiving premise`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint !== factsCut
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as NullishStartupFacts),
                    receivedOrderTerms: [
                      ...(entry.value as NullishStartupFacts)
                        .receivedOrderTerms,
                      [{ path: [`rank`], direction: `asc` }],
                    ],
                  },
                },
          ),
      },
      {
        name: `rejects a missing sibling application fact`,
        history: { constructed: cleanCalibration },
        law: `nullish startup receiving premise`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint !== factsCut
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as NullishStartupFacts),
                    events: (entry.value as NullishStartupFacts).events.filter(
                      (event) => event.kind !== `live-write-applied`,
                    ),
                  },
                },
          ),
      },
      {
        name: `rejects a reversed startup application order`,
        history: { constructed: cleanCalibration },
        law: `nullish startup receiving premise`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint !== factsCut
              ? entry
              : {
                  ...entry,
                  value: {
                    ...(entry.value as NullishStartupFacts),
                    events: (entry.value as NullishStartupFacts).events.map(
                      (event) =>
                        event.kind === `page-applied`
                          ? { ...event, sequence: Number.MAX_SAFE_INTEGER }
                          : event,
                    ),
                  },
                },
          ),
      },
      ...constructions.flatMap(({ name: construction, enters }) =>
        enters.map((name) => ({
          name: `rejects missing ${name}`,
          history: { constructed: construction },
          law: `nullish startup receiving premise`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== name,
            ),
        })),
      ),
    ],
  })
}
