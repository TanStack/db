import { writeSync } from 'node:fs'
import { beforeEach, describe, expect } from 'vitest'
import fc from 'fast-check'
import { D2 } from '../../src/d2.js'
import { MultiSet } from '../../src/multiset.js'
import { output } from '../../src/operators/index.js'
import {
  GroupedTopKWithFractionalIndexOperator,
  TopKWithFractionalIndexOperator,
  topKWithFractionalIndex,
} from '../../src/operators/topKWithFractionalIndex.js'
import { unaryOperator } from '../../src/unary-operator.js'
import { groupedTopKWithFractionalIndex } from '../../src/operators/groupedTopKWithFractionalIndex.js'
import { groupedOrderByWithFractionalIndex } from '../../src/operators/groupedOrderBy.js'
import { orderByWithFractionalIndex } from '../../src/operators/orderBy.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../../db/tests/oracle-property.js'
import { atOracleCheckpoint } from '../../../db/tests/oracle-failure-fidelity.js'
import {
  checkTopKComparisons,
  topKRecorder,
  topKReferences,
} from './topk-property-oracle.js'
import { TopKRelation } from './topk-relation-oracle.js'
import {
  keys,
  orderedKeys,
  selectedWindowKeys,
} from './topk-window-model-oracle.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../../db/tests/oracle-property.js'
import type { Key, RowTopKFactory, Window } from './topk-window-model-oracle.js'
import type { TopKComparisonRecorder } from './topk-relation-oracle.js'
import type { TopKWithFractionalIndexOptions } from '../../src/operators/topKWithFractionalIndex.js'

/**
 * A top-K window selects support from a signed, typed-key relation.
 *
 * The top-K operator APIs and existing window tests establish selection of
 * present relation rows in key order within an offset/limit window.
 * Fractional-index top-K emits one indexed row for positive support. The
 * model below integrates signed input weights by typed key and selects from a
 * fixed, independently ordered key domain. `TopKRelation` only
 * checks accumulated signed fractional-index output; its companion tests
 * calibrate that checker without exercising production.
 *
 * The grammar covers five finite scalar keys, one fixed payload per key,
 * support 0..3, and offset/limit 0..6. The numeric-window grammar also reaches
 * safe-integer offsets and widths near Number.MAX_SAFE_INTEGER. Every input turn and window move has
 * a graph-run checkpoint for output rows and reported window size.
 * The fixed 0/1/2 support crossing and boundary history distinguish presence
 * from raw multiplicity and inclusive from displaced window cuts. Row replacements,
 * negative net support and downstream lazy acquisition are
 * outside this owner. The numeric-window grammar does observe the empty output message
 * that lets a downstream graph respond to changed requested demand.
 * The row-key tie rule is published in db-ivm's changelog for #957.
 * Equal-time Dates receive the established natural Date value order from
 * the shared comparison laws; their distinct objects do not break ties.
 * A same-reference opaque value needs no ordering conversion to establish
 * equality. The raw and grouped ordered receivers exercise these ties.
 * A default-comparator receiving dimension checks full-window membership
 * across mixed scalar, equal-time Date, boxed, nonfinite and nullish sort values,
 * including occupied bulk updates. It defines no mixed-value relative order.
 * All four properties also bound mutation work at instrumented source sites
 * against unmodified execution of the same history. This comparison promises
 * neither elapsed/JIT time nor complexity inside builtin calls.
 */

// The key domain and the window selection model are in
// topk-window-model-oracle.ts.
type Row = { id: number; value: string }
type Step = { slot: number; support: number; offset: number; limit: number }
type SupportHistory = {
  steps: Array<Step>
  batch: { count: number; offset: number; moveDuringCompare: boolean } | null
}

const supportHistoryArbitrary = fc.record({
  steps: fc.array(
    fc.record({
      slot: fc.integer({ min: 0, max: keys.length - 1 }),
      support: fc.integer({ min: 0, max: 3 }),
      offset: fc.integer({ min: 0, max: 6 }),
      limit: fc.integer({ min: 0, max: 6 }),
    }),
    { minLength: 1, maxLength: 35 },
  ),
  batch: fc.option(
    fc.record({
      count: fc.integer({ min: 16, max: 24 }),
      offset: fc.integer({ min: 0, max: 6 }),
      moveDuringCompare: fc.boolean(),
    }),
  ),
})

// Construction obligations are test-only provenance. Keep them on every fresh
// builder output, including generated and shrunk histories, so the same check
// rejects a construction that misses a declared receiving state.
const requiredSupportStates = new WeakMap<object, ReadonlyArray<string>>()
function requireSupportReach(
  builders: ReadonlyArray<ConstructedHistory<SupportHistory>>,
) {
  return {
    constructed: builders.map((builder) => ({
      ...builder,
      build: (base: SupportHistory) => {
        const history = builder.build(base)
        // Native probe reach remains with the framework's independent predict
        // agreement. Only explicit driver observations enter this trace check.
        requiredSupportStates.set(
          history,
          builder.enters.filter(
            (state) => state !== `mixed batch at or above cutoff`,
          ),
        )
        return history
      },
    })),
    calibrations: builders.flatMap((builder) =>
      builder.enters
        .filter((state) => state !== `mixed batch at or above cutoff`)
        .map((state) => ({
          name: `rejects ${builder.name} without ${state}`,
          law: `constructed support receiving reach`,
          history: { constructed: builder.name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) => entry.checkpoint !== `reach` || entry.value !== state,
            ),
        })),
    ),
  }
}

function checkSupportComparisons(
  history: SupportHistory,
  trace: ReadonlyArray<Observation>,
  references: Array<unknown>,
): Verdict {
  const result = checkTopKComparisons(history, trace, references)
  if (result.kind !== `pass`) return result
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  for (const state of requiredSupportStates.get(history) ?? []) {
    const mismatch = differs(
      `constructed states`,
      `constructed support receiving reach`,
      reached.has(state),
      true,
    )
    if (mismatch) return mismatch
  }
  return pass
}
// The raw and ordered factories accept omitted options. Together with the public
// subclass hook, they receive the same support law through the original typed-key
// histories and signed relation check; none supplies a separate expected answer.
function checkRawReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  for (const mode of [
    `omitted options`,
    `ordered omitted options`,
    `default equal-time Date ties`,
    `grouped default equal-time Date ties`,
    `default same-reference ties`,
    `custom hook`,
    `grouped hook isolation`,
    `window move work`,
  ] as const) {
    const recorder = topKRecorder(observe)
    recorder.at(`${mode}: construction`)
    try {
      const graph = new D2()
      const input = graph.newInput<[Key, Row]>()
      const relation = new TopKRelation<Key>(recorder.record)
      const counts = new Map<Key, number>()
      const calls: Array<[Key, number, number]> = []
      let delivered = 0
      const time = (steps[0]!.offset - steps[0]!.limit) * 86_400_000
      // Identity itself establishes this tie. Ordering conversion is neither
      // needed nor valid for this otherwise opaque value.
      const opaque = {
        [Symbol.toPrimitive]() {
          throw new Error(`same-reference tie was coerced`)
        },
      }
      let move!: (window: Partial<Window>) => void
      class ObservedTopK extends TopKWithFractionalIndexOperator<Key, Row> {
        override processElement(
          ...args: Parameters<
            TopKWithFractionalIndexOperator<Key, Row>[`processElement`]
          >
        ) {
          calls.push([args[0], args[2], args.length])
          super.processElement(...args)
        }
      }
      class IsolatedGroupedTopK extends GroupedTopKWithFractionalIndexOperator<
        Key,
        Row
      > {
        override processElement(): void {
          throw new Error(`grouped execution called ungrouped hook`)
        }
      }
      input.pipe(
        mode === `omitted options`
          ? topKWithFractionalIndex<Key, Row>(() => 0)
          : mode === `ordered omitted options`
            ? orderByWithFractionalIndex<[Key, Row], number>(() => 0)
            : mode === `default equal-time Date ties`
              ? orderByWithFractionalIndex<[Key, Row], Date>(
                  () => new Date(time),
                )
              : mode === `grouped default equal-time Date ties`
                ? groupedOrderByWithFractionalIndex<[Key, Row], Date>(
                    () => new Date(time),
                    { groupKeyFn: () => `one` },
                  )
                : mode === `default same-reference ties`
                  ? orderByWithFractionalIndex<[Key, Row]>(() => opaque)
                  : mode === `custom hook`
                    ? unaryOperator(ObservedTopK, () => 0, {})
                    : mode === `grouped hook isolation`
                      ? unaryOperator(IsolatedGroupedTopK, () => 0, {
                          groupKeyFn: () => `one`,
                        })
                      : topKWithFractionalIndex<Key, Row>(() => 0, {
                          setWindowFn: (fn) => {
                            move = fn
                          },
                        }),
        output((message) => {
          delivered += message.getInner().length
          relation.add(message.getInner())
        }),
      )
      graph.finalize()
      for (const [step, action] of steps.entries()) {
        recorder.at(`${mode}: input ${step}`)
        const key = keys[action.slot]!
        const weight = action.support - (counts.get(key) ?? 0)
        counts.set(key, action.support)
        const row = { id: 10 - keys.indexOf(key), value: `tie` }
        calls.length = 0
        // Consolidation owes one hook call for the net nonzero keyed change.
        input.sendData(
          new MultiSet([
            [[key, row], weight + 1],
            [[key, row], -1],
          ]),
        )
        graph.run()
        relation.expectRows(
          orderedKeys
            .filter((candidateKey) => (counts.get(candidateKey) ?? 0) > 0)
            .map((selectedKey) => [
              selectedKey,
              10 - keys.indexOf(selectedKey),
              `tie`,
            ]),
        )
        if (mode === `custom hook`)
          recorder.record(
            `consolidated hook dispatch and original arity`,
            calls,
            weight === 0 ? [] : [[key, weight, 4]],
            true,
          )
      }
      if (mode === `window move work`) {
        recorder.at(`window move work`)
        input.sendData(
          new MultiSet(
            keys.map((key) => [
              [key, { id: 10 - keys.indexOf(key), value: `tie` }],
              1 - (counts.get(key) ?? 0),
            ]),
          ),
        )
        graph.run()
        const width = 2 + (steps.length % 3)
        move({ offset: 0, limit: width })
        graph.run()
        const before = orderedKeys.slice(0, width)
        relation.expectRows(
          before.map((key) => [key, 10 - keys.indexOf(key), `tie`]),
        )
        delivered = 0
        move({ offset: 1 })
        graph.run()
        relation.expectRows(
          orderedKeys
            .slice(1, 1 + width)
            .map((key) => [key, 10 - keys.indexOf(key), `tie`]),
        )
        const after = orderedKeys.slice(1, 1 + width)
        const crossed =
          before.filter((key) => !after.includes(key)).length +
          after.filter((key) => !before.includes(key)).length
        recorder.record(
          `crossed ranks bound emitted delta work`,
          delivered,
          crossed,
        )
      }
      observe(`reach`, mode)
    } catch (error) {
      recorder.record(`legal receiver completed`, String(error), `completed`)
    }
  }
}

// Default ordering receives values whose comparison domains overlap. The
// full-window support law still owes every present key; it prescribes no
// relative order for these unlike values. A numeric tag supplies each source
// row's unchanged payload; rich sort values stay inside the extractor.
const defaultMembershipKinds = [
  `numeric string`,
  `cyclic scalar`,
  `equal date`,
  `boxed number`,
  `nonfinite number`,
  `nullish scalar`,
] as const

function checkDefaultMembershipReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const base = 1 + steps[steps.length - 1]!.offset
  const scale = 10 ** steps[0]!.limit
  const time = (base - steps[0]!.limit) * 86_400_000
  const sortValues: Record<
    (typeof defaultMembershipKinds)[number],
    Array<unknown>
  > = {
    [`numeric string`]: [base, String(base), base - 1, base + 1, base + 2],
    [`cyclic scalar`]: [
      String(2 * scale),
      0,
      2 * scale,
      String(10 * scale),
      3 * scale,
    ],
    [`equal date`]: [
      new Date(time),
      new Date(time),
      new Date(time - 1),
      new Date(time + 1),
      new Date(time + 2),
    ],
    [`boxed number`]: [
      Object(base),
      Object(base),
      Object(base - 1),
      Object(base + 1),
      Object(base + 2),
    ],
    [`nonfinite number`]: [Number.NaN, base, base - 1, Number.NaN, Infinity],
    [`nullish scalar`]: [undefined, null, 0, false, base],
  }
  for (const kind of [
    defaultMembershipKinds[steps[0]!.offset % defaultMembershipKinds.length]!,
  ]) {
    for (const grouped of [false, true]) {
      const mode = `default ${kind} ${grouped ? `grouped ` : ``}membership`
      const recorder = topKRecorder(observe)
      recorder.at(`${mode}: construction`)
      try {
        const graph = new D2()
        const input = graph.newInput<[number, Row]>()
        const relation = new TopKRelation<number>(recorder.record)
        const counts = new Map<number, number>()
        const row = (key: number): Row => ({
          id: key,
          value: `retained:${key}`,
        })
        const extract = (value: Row) => sortValues[kind][value.id % 5]
        input.pipe(
          grouped
            ? groupedOrderByWithFractionalIndex<[number, Row]>(extract, {
                groupKeyFn: () => `one`,
              })
            : orderByWithFractionalIndex<[number, Row]>(extract),
          output((message) => relation.add(message.getInner())),
        )
        graph.finalize()
        const check = () =>
          relation.expectMembers(
            [...counts]
              .filter(([, support]) => support > 0)
              .map(([key]) => [key, key, `retained:${key}`]),
          )
        const apply = (
          changes: Array<[number, number]>,
          checkpoint: string,
        ) => {
          recorder.at(`${mode}: ${checkpoint}`)
          const anchors = relation.indicesByKey()
          const supported = new Set(
            [...counts]
              .filter(([, support]) => support > 0)
              .map(([key]) => key),
          )
          const data = changes.map(
            ([key, support]): [[number, Row], number] => {
              const weight = support - (counts.get(key) ?? 0)
              counts.set(key, support)
              return [[key, row(key)], weight]
            },
          )
          input.sendData(new MultiSet(data))
          graph.run()
          check()
          const after = relation.indicesByKey()
          for (const key of supported) {
            if ((counts.get(key) ?? 0) > 0) {
              recorder.record(
                `retained fractional index`,
                after.get(key),
                anchors.get(key),
              )
              expect(after.get(key)).toBe(anchors.get(key))
            }
          }
        }
        for (const [at, step] of steps.entries())
          apply([[step.slot, step.support]], `input ${at}`)
        // Reconstruct an occupied comparison domain, remove one retained row,
        // then cross the bulk cutoff. The cyclic family includes the earlier
        // ['2', 0, 2, '10'] prefix, scaled by a generated decimal power.
        for (let key = 0; key < 5; key++) apply([[key, 0]], `retire ${key}`)
        for (let key = 0; key < 4; key++) apply([[key, 1]], `retain ${key}`)
        apply([[0, 0]], `delete before occupied bulk`)
        const count = 16 + (steps.length % 9)
        apply(
          Array.from({ length: count }, (_, index) => [5 + index, 1]),
          `occupied bulk after deletion`,
        )
        // A later turn removes both an original and an added row. Its next
        // batch retracts retained rows and admits another 16..24 distinct keys.
        // The same graph and signed output relation retain every old anchor.
        apply(
          [
            [1, 0],
            [5 + (steps[0]!.slot % count), 0],
          ],
          `delete before subsequent bulk`,
        )
        apply(
          [
            [2, 0],
            [3, 0],
            ...Array.from({ length: count }, (_, index): [number, number] => [
              5 + count + index,
              1,
            ]),
          ],
          `mixed subsequent occupied bulk`,
        )
        observe(`reach`, mode)
        for (const [at, step] of steps.entries())
          apply(
            [[5 + ((step.slot + at) % (2 * count)), step.support]],
            `bulk input ${at}`,
          )
        for (let key = 0; key < 5 + 2 * count; key++)
          apply([[key, 0]], `drain ${key}`)
      } catch (error) {
        recorder.record(
          `legal default receiver completed`,
          String(error),
          `completed`,
        )
      }
    }
  }
}

// Authored accessor options use the same selected-row judgment. Grouping is
// read when a grouped operator is piped. Ordered bounds are captured before
// comparator construction can mutate the authored object, as before this refactor.
function checkAccessorReceivers(
  steps: Array<Step>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const count = 3 + (steps.length % 7)
  const width = 1 + (steps[0]!.limit % (count - 1))
  const offset = steps[0]!.offset % (count - width)
  for (const mode of [
    `raw grouped bound accessors`,
    `raw ungrouped unrelated getter`,
    `ordered accessor`,
    `grouped ordered accessor`,
    `grouped accessor`,
  ] as const) {
    const recorder = topKRecorder(observe)
    recorder.at(mode)
    try {
      const graph = new D2()
      const input = graph.newInput<[number, Row]>()
      const groups = mode === `grouped accessor` ? [0, 1] : [0]
      const relations = groups.map(
        () => new TopKRelation<number>(recorder.record),
      )
      let groupReads = 0
      let limitReads = 0
      let authoredWidth = width
      const compare = (a: Row, b: Row) => a.id - b.id
      const groupedOptions = {
        limit: 1,
        offset: 0,
        get groupKeyFn() {
          groupReads++
          return groupReads === 1
            ? (key: number) => key % groups.length
            : (key: number) => key
        },
      }
      const orderedOptions = {
        get limit() {
          limitReads++
          return authoredWidth
        },
        offset,
        get comparator() {
          authoredWidth = count
          return (a: number, b: number) => a - b
        },
        groupKeyFn: mode === `grouped ordered accessor` ? () => 0 : undefined,
      }
      let groupedOffset = 0
      const rawBounds = {
        get groupKeyFn() {
          return (_key: number) => 0
        },
        get limit() {
          limitReads++
          groupedOffset = 1
          return width
        },
        get offset() {
          return groupedOffset
        },
      }
      const unrelatedOptions = {
        limit: width,
        offset,
        get groupKeyFn(): never {
          throw new Error(`unrelated group getter read`)
        },
      }
      const operator =
        mode === `raw grouped bound accessors`
          ? groupedTopKWithFractionalIndex<number, Row>(compare, rawBounds)
          : mode === `raw ungrouped unrelated getter`
            ? topKWithFractionalIndex<number, Row>(compare, unrelatedOptions)
            : mode === `grouped accessor`
              ? groupedTopKWithFractionalIndex<number, Row>(
                  compare,
                  groupedOptions,
                )
              : mode === `ordered accessor`
                ? orderByWithFractionalIndex<[number, Row], number>(
                    (row) => row.id,
                    orderedOptions,
                  )
                : groupedOrderByWithFractionalIndex<[number, Row], number>(
                    (row) => row.id,
                    orderedOptions as typeof orderedOptions & {
                      groupKeyFn: () => number
                    },
                  )
      if (mode === `grouped accessor`)
        recorder.record(`group option deferred until pipe`, groupReads, 0)
      input.pipe(
        operator,
        output((message) => {
          for (const entry of message.getInner())
            relations[entry[0][0] % groups.length]!.add([entry])
        }),
      )
      graph.finalize()
      const rows = Array.from({ length: count }, (_, key): [number, Row] => [
        key,
        { id: key, value: `row` },
      ])
      input.sendData(new MultiSet(rows.map((row) => [row, 1])))
      graph.run()
      const selectedOffset =
        mode === `raw grouped bound accessors`
          ? 1
          : mode === `grouped accessor`
            ? 0
            : offset
      const selectedWidth = mode === `grouped accessor` ? 1 : width
      for (const group of groups) {
        const selected = Array.from({ length: count }, (_, key) => key)
          .filter((key) => key % groups.length === group)
          .slice(selectedOffset, selectedOffset + selectedWidth)
        relations[group]!.expectRows(selected.map((key) => [key, key, `row`]))
      }
      if (mode !== `raw ungrouped unrelated getter`)
        recorder.record(
          `authored option read once`,
          mode === `grouped accessor` ? groupReads : limitReads,
          1,
        )
      observe(`reach`, mode)
    } catch (error) {
      recorder.record(
        `legal accessor receiver completed`,
        String(error),
        `completed`,
      )
    }
  }
}

// A requested window is a set of ranks, independently of installed rows.
// Distinct nonempty windows differ even when both currently select no row.
// Two zero-width windows both request the empty set.
function requestedWindowChanged(before: Window, after: Window): boolean {
  return (
    (before.limit > 0 || after.limit > 0) &&
    (before.offset !== after.offset || before.limit !== after.limit)
  )
}

// The fixed and random campaigns share the same property, recorder, checks,
// and run budget. A path replay of this property selects only its random
// campaign; a seed without a path reseeds it.
// Slot chooses typed identity and rank; support chooses the presence crossing;
// offset chooses the first selected rank; limit chooses window width. Removing
// any of these axes loses its corresponding distinction. The grammar rejects
// out-of-range slots, negative net support, and negative or fractional windows.
// The fixed example reaches a zero-width window on present rows, a one-row
// window, an offset beyond all rows, and a return to the original window. The
// same history holds all five keys present and then withdraws support
// partially and finally. A shifted start or inclusive end selects a
// different row at the one-row boundary checkpoint.
const boundaryHistory: Array<Step> = [
  { slot: 0, support: 2, offset: 0, limit: 3 },
  { slot: 0, support: 3, offset: 0, limit: 3 },
  { slot: 1, support: 1, offset: 0, limit: 1 },
  { slot: 2, support: 1, offset: 1, limit: 1 },
  { slot: 3, support: 1, offset: 2, limit: 1 },
  { slot: 4, support: 1, offset: 4, limit: 1 },
  { slot: 0, support: 2, offset: 0, limit: 0 },
  { slot: 0, support: 1, offset: 6, limit: 1 },
  { slot: 0, support: 0, offset: 0, limit: 3 },
  { slot: 1, support: 0, offset: 1, limit: 1 },
]
const grouped: RowTopKFactory = (compare, options) =>
  groupedTopKWithFractionalIndex(compare, {
    ...options,
    groupKeyFn: () => `one`,
  })

describe.each([
  { name: `array`, operator: topKWithFractionalIndex },
  { name: `grouped`, operator: grouped },
])(`Signed support and window oracle: $name`, ({ name, operator }) => {
  let firstFailure:
    | {
        observation: `rows` | `size`
        checkpoint: `input` | `move`
        step: number
        steps: Array<Step>
        message: string
      }
    | undefined
  beforeEach(() => {
    firstFailure = undefined
  })
  const supportConstructions = requireSupportReach([
    {
      name: `load and interleave signed batches`,
      enters: [
        `load empty window`,
        `raw grouped bound accessors`,
        `raw ungrouped unrelated getter`,
        `grouped accessor`,
        `ordered accessor`,
        `grouped ordered accessor`,
        `multiple new rows in an occupied gap`,
        `omitted options`,
        `ordered omitted options`,
        ...(name === `grouped` ? [`grouped size ignores predicates`] : []),
        `custom hook`,
        `grouped hook isolation`,
        `window move work`,
        `mixed batch below cutoff`,
        `mixed batch at or above cutoff`,
      ],
      build: ({ steps }) => ({
        steps,
        batch: {
          count: 16 + (steps.length % 9),
          offset: steps[0]!.offset,
          moveDuringCompare: false,
        },
      }),
    },
    {
      name: `move during occupied comparison and return`,
      enters: [
        `comparator moved window`,
        `retained rows reentered`,
        `occupied tail batch`,
      ],
      build: ({ steps }) => ({
        steps,
        batch: {
          count: 16 + (steps.length % 9),
          offset: steps[0]!.offset,
          moveDuringCompare: true,
        },
      }),
    },
    {
      name: `default value ties use row-key order`,
      enters: [
        `default equal-time Date ties`,
        `grouped default equal-time Date ties`,
        `default same-reference ties`,
      ],
      build: ({ steps, batch }) => ({
        steps: [
          ...[0, 1, 2].map((slot) => ({
            ...steps[0]!,
            slot,
            support: 1,
          })),
          ...steps.slice(0, 32),
        ],
        batch,
      }),
    },
  ])
  oracleProperty<SupportHistory, Array<unknown>>({
    id: `ivm.topk-support-window`,
    law: {
      statement: `Select positive typed-key support at every input and window-move cut, with unit indexed output and the reported selected size.`,
      authority: `The existing top-K support/window contract; db-ivm CHANGELOG #957 row-key tie-breaking; the established same-type Date value-order law in comparison-laws-oracle.ts.`,
      limits: `Five typed keys for window moves and larger numeric-key batches. One payload per key, with two groups on the grouped batch path.`,
    },
    work: { ratio: 1 },
    // What this oracle owns: the gap report judges these entries, and their
    // reference trees within the package, by this file's tests.
    owns: [
      `src/operators/topKState.ts`,
      `src/operators/topKWithFractionalIndex.ts`,
      `src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex`,
      `src/operators/groupedTopKWithFractionalIndex.ts#groupedTopKWithFractionalIndex`,
      `src/operators/orderBy.ts#orderByWithFractionalIndex`,
    ],
    histories: {
      arbitrary: supportHistoryArbitrary,
      runs: 100,
      fixedSeeds: [409033],
      states: [
        `load empty window`,
        `mixed batch below cutoff`,
        {
          name: `mixed batch at or above cutoff`,
          probe: `db-ivm#topk-occupied-merge`,
        },
        `retained rows reentered`,
        `multiple new rows in an occupied gap`,
        `occupied tail batch`,
        `comparator moved window`,
        `omitted options`,
        `ordered omitted options`,
        `default equal-time Date ties`,
        `grouped default equal-time Date ties`,
        `default same-reference ties`,
        ...(name === `grouped` ? [`grouped size ignores predicates`] : []),
        `custom hook`,
        `grouped hook isolation`,
        `window move work`,
        `raw grouped bound accessors`,
        `raw ungrouped unrelated getter`,
        `grouped accessor`,
        `ordered accessor`,
        `grouped ordered accessor`,
      ],
      constructed: supportConstructions.constructed,
      fixed: [
        {
          name: `support and boundary history`,
          history: { steps: boundaryHistory, batch: null },
        },
      ],
    },
    model: topKReferences,
    predict: ({ batch }) => ({
      [`mixed batch at or above cutoff`]: batch !== null,
    }),
    driver: ({ steps, batch: batchInput }, observe) => {
      checkAccessorReceivers(steps, observe)
      checkRawReceivers(steps, observe)
      if (batchInput) {
        const { count, offset } = batchInput
        const graph = new D2()
        const input = graph.newInput<[number, Row]>()
        const recorder = topKRecorder(observe)
        const groups = name === `grouped` ? [0, 1] : [0]
        const groupOf = (key: number) =>
          ((key % groups.length) + groups.length) % groups.length
        const relations = groups.map(
          () => new TopKRelation<number>(recorder.record),
        )
        const present = new Set<number>()
        let size!: (counts?: (row: unknown) => boolean) => number
        let extractions = 0
        let comparisons = 0
        let window: Window = { offset, limit: 24 }
        let move!: (options: Partial<Window>) => void
        let moveDuringCompare = false
        // Remember an index while source support remains positive, including
        // cuts where that row is outside the selected window.
        const knownIndices = groups.map(() => new Map<number, string>())
        const extract = (row: Row) => {
          extractions++
          return row.id
        }
        const options = {
          offset,
          limit: 24,
          comparator: (left: number, right: number) => {
            comparisons++
            if (
              moveDuringCompare &&
              (left <= -170 * groups.length || right <= -170 * groups.length)
            ) {
              moveDuringCompare = false
              window = { ...window, offset: window.offset + 1 }
              move({ offset: window.offset })
              observe(`reach`, `comparator moved window`)
            }
            return left - right
          },
          setSizeCallback: (getSize: () => number) => {
            size = getSize
          },
          setWindowFn: (fn: typeof move) => {
            move = fn
          },
        }
        const ordered =
          name === `grouped`
            ? groupedOrderByWithFractionalIndex<[number, Row], number>(
                extract,
                { ...options, groupKeyFn: groupOf },
              )
            : orderByWithFractionalIndex<[number, Row], number>(
                extract,
                options,
              )
        input.pipe(
          ordered,
          output((message) => {
            for (const entry of message.getInner()) {
              relations[groupOf(entry[0][0])]!.add([entry])
            }
          }),
        )
        graph.finalize()

        // A legal graph input must drain successfully. Record runtime failures
        // as an observation so the comparison judges the completion law too.
        const drain = () => {
          try {
            graph.run()
            return true
          } catch (error) {
            recorder.record(
              `legal graph drain completed`,
              String(error),
              `completed`,
            )
            return false
          }
        }
        const batch = (add: Array<number>, remove: Array<number>) => {
          const priorExtractions = extractions
          const changes: Array<[[number, Row], number]> = []
          for (const key of add) {
            present.add(key)
            changes.push([[key, { id: -key, value: `row` }], 1])
          }
          for (const key of remove) {
            present.delete(key)
            knownIndices[groupOf(key)]!.delete(key)
            changes.push([[key, { id: -key, value: `row` }], -1])
          }
          input.sendData(new MultiSet(changes))
          if (!drain()) return false
          checkSelected()
          recorder.record(
            `extract only admitted and retracted rows`,
            extractions - priorExtractions,
            add.length + remove.length,
          )
          return true
        }
        const readSize = (counts?: (row: unknown) => boolean): unknown => {
          try {
            return size(counts)
          } catch (error) {
            return { error: String(error) }
          }
        }
        const checkSelected = () => {
          let expectedSize = 0
          for (const group of groups) {
            const relation = relations[group]!
            const selected = [...present]
              .filter((key) => groupOf(key) === group)
              .sort((a, b) => b - a)
              .slice(window.offset, window.offset + window.limit)
            expectedSize += selected.length
            if (name === `array`) {
              const leading = Math.floor(selected.length / 2)
              const boundary = selected[leading]
              recorder.record(
                `empty leading prefix`,
                readSize(() => false),
                0,
              )
              recorder.record(
                `complete leading prefix`,
                readSize(() => true),
                selected.length,
              )
              recorder.record(
                `leading window size`,
                readSize(
                  (row) =>
                    boundary !== undefined && (row as Row).id < -boundary,
                ),
                leading,
              )
            }
            relation.expectRows(selected.map((key) => [key, -key, `row`]))
            const indices = relation.indicesByKey()
            for (const key of selected) {
              const previous = knownIndices[group]!.get(key)
              if (previous !== undefined) {
                recorder.record(
                  `surviving fractional index`,
                  indices.get(key),
                  previous,
                )
              }
              knownIndices[group]!.set(key, indices.get(key)!)
            }
          }
          recorder.record(`reported window size`, readSize(), expectedSize)
          if (name === `grouped`) {
            // The grouped API supplies a parameterless aggregate getter. Extra
            // JavaScript predicates therefore leave both groups' selected count
            // unchanged, unlike the ungrouped getter's leading-prefix contract.
            recorder.record(
              `grouped size ignores false predicate`,
              readSize(() => false),
              expectedSize,
            )
            recorder.record(
              `grouped size ignores partial predicate`,
              readSize((row) => (row as Row).id % groups.length === 0),
              expectedSize,
            )
            if (expectedSize > 0 && groups.length === 2)
              observe(`reach`, `grouped size ignores predicates`)
          }
        }

        const keysFor = (ranks: Array<number>) =>
          ranks.flatMap((rank) =>
            groups.map((group) => rank * groups.length + group),
          )
        const initial = Array.from(
          { length: count },
          (_, i) => 100 + 2 * i + (i >= 5 ? 2 + 2 * (count % 3) : 0),
        )
        recorder.at(`initial batch`)
        const initialBatchKeys = keysFor(initial)
        if (batch(initialBatchKeys, []) === false) return
        observe(`reach`, `load empty window`)
        recorder.record(
          `monotone initial load comparison budget`,
          comparisons <= initialBatchKeys.length * 2,
          true,
        )
        recorder.at(`small mixed batch`)
        if (batch(keysFor([101, 103]), keysFor([100])) === false) return
        observe(`reach`, `mixed batch below cutoff`)
        recorder.at(`large mixed batch`)
        moveDuringCompare = batchInput.moveDuringCompare
        if (
          batch(
            keysFor([
              ...Array.from({ length: 5 }, (_, i) => 170 + i),
              ...Array.from({ length: 6 }, (_, i) => 105 + 2 * i),
              ...Array.from({ length: 5 }, (_, i) => 80 + i),
            ]),
            keysFor([102]),
          ) === false
        )
          return
        observe(`reach`, `multiple new rows in an occupied gap`)
        // Keep a later occupied batch larger than the mixed batch. Moving the
        // internal cutoff must still permit genuine bulk-merge reach; the row,
        // extraction and mutation-work laws judge the earlier batch's result.
        recorder.at(`subsequent occupied batch`)
        if (
          batch(
            keysFor(Array.from({ length: 17 }, (_, rank) => 180 + rank)),
            [],
          ) === false
        )
          return
        // Reveal every retained row on the same graph. A fresh graph cannot
        // observe index churn that happened while a row was hidden.
        recorder.at(`retained rows reentered`)
        window = { offset: 0, limit: Infinity }
        move(window)
        if (!drain()) return
        checkSelected()
        observe(`reach`, `retained rows reentered`)
        window = { offset, limit: 24 }
        move(window)
        if (!drain()) return
        checkSelected()
        recorder.at(`grow occupied tail`)
        const tailStart = -512 - count
        if (
          batch(
            keysFor(Array.from({ length: -tailStart }, (_, i) => -i - 1)),
            [],
          ) === false
        )
          return
        recorder.at(`occupied tail batch`)
        const before = comparisons
        const tail = keysFor(
          Array.from({ length: 16 + (count % 9) }, (_, i) => tailStart - i - 1),
        )
        if (batch(tail, []) === false) return
        // A tail append owes work for the new rows and their positions, not
        // another full scan of retained rows. This is a work observation,
        // separate from the selected-row law above.
        recorder.record(
          `tail comparison work`,
          comparisons - before <=
            tail.length * (Math.ceil(Math.log2(present.size)) + 2),
          true,
        )
        observe(`reach`, `occupied tail batch`)
        // The front window cannot judge newly appended hidden rows. Reveal
        // them before this graph is discarded, using the same model and check.
        recorder.at(`tail rows revealed`)
        window = { offset: 0, limit: Infinity }
        move(window)
        if (!drain()) return
        checkSelected()
      }
      const graph = new D2()
      const input = graph.newInput<[Key, Row]>()
      const recorder = topKRecorder(observe)
      const relation = new TopKRelation<Key>(recorder.record)
      const counts = new Map<Key, number>()
      let window = { offset: 0, limit: 3 }
      let size!: () => number
      let move!: (options: typeof window) => void
      const rowFor = (key: Key): Row => ({
        id: 10 - keys.indexOf(key),
        value: `tie`,
      })
      input.pipe(
        operator(() => 0, {
          ...window,
          setSizeCallback: (getSize) => {
            size = getSize
          },
          setWindowFn: (setWindow) => {
            move = setWindow
          },
        }),
        output((message) => relation.add(message.getInner())),
      )
      graph.finalize()
      recorder.record(`size callback installed`, typeof size, `function`)
      expect(size).toBeTypeOf(`function`)
      recorder.record(`move callback installed`, typeof move, `function`)
      expect(move).toBeTypeOf(`function`)
      const check = (checkpoint: `input` | `move`, step: number): boolean => {
        recorder.at(checkpoint)
        const selected = selectedWindowKeys(
          orderedKeys.filter((key) => (counts.get(key) ?? 0) > 0),
          window,
        )
        const assertAt = (
          observation: `rows` | `size`,
          assertion: () => void,
        ): boolean => {
          try {
            assertion()
            return true
          } catch (error) {
            firstFailure ??= {
              observation,
              checkpoint,
              step,
              steps: [...steps],
              message: error instanceof Error ? error.message : String(error),
            }
            // A smaller history is a replay only if it violates the
            // same observation at the same graph-run checkpoint.
            if (
              firstFailure.observation === observation &&
              firstFailure.checkpoint === checkpoint
            ) {
              if (error instanceof Error)
                error.message += `\nOriginal ${firstFailure.observation} mismatch after ${firstFailure.checkpoint} run at step ${firstFailure.step}: ${firstFailure.message}; generated history: ${JSON.stringify(firstFailure.steps)}`
              throw error
            }
            return false
          }
        }
        if (
          !assertAt(`rows`, () =>
            relation.expectRows(
              selected.map((key) => [key, rowFor(key).id, `tie`]),
            ),
          )
        )
          return false
        return assertAt(`size`, () => {
          const actualSize = size()
          recorder.record(`size`, actualSize, selected.length)
          expect(actualSize).toBe(selected.length)
        })
      }
      // Fix positivity crossings before every generated history.
      const history = [1, 2, 1, 0, 2, 1, 0].map((support) => ({
        slot: 0,
        support,
        offset: 0,
        limit: 3,
      }))
      for (const [index, action] of [...history, ...steps].entries()) {
        const key = keys[action.slot]!
        const weight = action.support - (counts.get(key) ?? 0)
        counts.set(key, action.support)
        input.sendData(new MultiSet([[[key, rowFor(key)], weight]]))
        graph.run()
        if (!check(`input`, index)) return
        window = { offset: action.offset, limit: action.limit }
        move(window)
        graph.run()
        if (!check(`move`, index)) return
      }
    },
    check: checkSupportComparisons,
    calibrations: [
      ...supportConstructions.calibrations,
      {
        name: `rejects reversed equal-time Date ties`,
        law: `selected rows at default equal-time Date ties: input 1`,
        history: { constructed: `default value ties use row-key order` },
        corrupt: (trace) =>
          trace.map((entry) => {
            const comparison = entry.value as {
              law?: string
              actual?: unknown
            }
            return comparison.law ===
              `selected rows at default equal-time Date ties: input 1`
              ? {
                  ...entry,
                  value: {
                    ...comparison,
                    actual: [
                      ...(comparison.actual as Array<unknown>),
                    ].reverse(),
                  },
                }
              : entry
          }),
      },
    ],
  })
})

// The default-comparator receiver shares the signed support model and the
// unchanged history grammar. Its occupied batches are independent of the
// original property's batch option and probe prediction, so they register a
// separate receiving property in this same oracle owner.
const defaultConstructions = requireSupportReach([
  ...defaultMembershipKinds.map((kind, selected) => ({
    name: `default ${kind} preserves support`,
    enters: [
      `default ${kind} membership`,
      `default ${kind} grouped membership`,
    ],
    build: ({
      steps,
      batch,
    }: {
      steps: Array<Step>
      batch: {
        count: number
        offset: number
        moveDuringCompare: boolean
      } | null
    }) => ({
      steps: [
        ...[0, 1, 2, 0].map((slot, index) => ({
          slot,
          support: index === 3 ? 0 : 1,
          offset: selected,
          limit: steps[0]!.limit,
        })),
        ...steps.slice(0, 31),
      ],
      batch,
    }),
  })),
])
oracleProperty<SupportHistory, Array<unknown>>({
  id: `ivm.topk-default-support`,
  law: {
    statement: `Every full-window default-order graph cut contains exactly the positive-support keyed rows with unit indexed output, and each continuously supported row retains its fractional index.`,
    authority: `The existing top-K signed support/window contract and stable fractional-index law; db-ivm CHANGELOG #957; pr-2116-confirmed-fixes.md's key-conservation rule without a mixed-kind ordering policy.`,
    limits: `Six bounded sort-value families, ungrouped and one-group orderBy factories, five starting keys, two occupied batches of 16..24 new keys, and generated support changes. No mixed-kind relative order is prescribed.`,
  },
  work: { ratio: 1 },
  owns: [
    `src/operators/topKState.ts`,
    `src/operators/topKWithFractionalIndex.ts`,
    `src/operators/orderBy.ts#orderByWithFractionalIndex`,
    `src/operators/groupedOrderBy.ts`,
  ],
  histories: {
    arbitrary: supportHistoryArbitrary,
    runs: 100,
    fixedSeeds: [409033],
    states: defaultMembershipKinds.flatMap((kind) => [
      `default ${kind} membership`,
      `default ${kind} grouped membership`,
    ]),
    constructed: defaultConstructions.constructed,
    fixed: [
      {
        name: `coercively equal values retain the other source key`,
        history: {
          steps: [
            { slot: 0, support: 1, offset: 0, limit: 0 },
            { slot: 1, support: 1, offset: 0, limit: 0 },
            { slot: 2, support: 1, offset: 0, limit: 0 },
            { slot: 0, support: 0, offset: 0, limit: 0 },
          ],
          batch: null,
        },
      },
    ],
  },
  model: topKReferences,
  driver: ({ steps }, observe) =>
    checkDefaultMembershipReceivers(steps, observe),
  check: checkSupportComparisons,
  calibrations: [
    ...defaultConstructions.calibrations,
    {
      name: `rejects a missing default-order supported row`,
      law: `supported members at default numeric string membership: input 0`,
      history: { constructed: `default numeric string preserves support` },
      corrupt: (trace) =>
        trace.map((entry) => {
          const comparison = entry.value as {
            law?: string
            actual?: unknown
          }
          return comparison.law ===
            `supported members at default numeric string membership: input 0`
            ? { ...entry, value: { ...comparison, actual: [] } }
            : entry
        }),
    },
    {
      name: `rejects churn of a continuously supported row index`,
      law: `retained fractional index at default numeric string membership: input 1`,
      history: { constructed: `default numeric string preserves support` },
      corrupt: (trace) =>
        trace.map((entry) => {
          const comparison = entry.value as { law?: string; actual?: unknown }
          return comparison.law ===
            `retained fractional index at default numeric string membership: input 1`
            ? { ...entry, value: { ...comparison, actual: `changed index` } }
            : entry
        }),
    },
  ],
})

/**
 * Finite authored bounds select installed support and each move must return.
 * The operator's offset/limit API supplies that law; the live-query architecture's
 * ordered-demand contract requires graph work when a requested window changes,
 * including when the source has not supplied any selected row. An empty output
 * message is this operator boundary's demand signal, not source completeness.
 * Extra graph messages remain permitted, including for unchanged requested sets.
 *
 * This grammar keeps three to five positive typed keys installed. It varies the
 * installed size, near-maximum offset, finite width, and empty-range gap.
 * The four profiles distinguish overflowing arithmetic, work proportional to
 * absent ranks, exact width retention after a partial move, and lost demand
 * signals when installed ranges agree. Negative, fractional and unsafe authored
 * bounds are excluded. It does not impose a CPU threshold or claim real provider
 * acquisition; the external RED watchdog classifies nontermination separately.
 */
type NumericWindowInput = {
  installed: number
  nearMaximum: number
  width: number
  gap: number
}
const numericWindowInput = fc.record({
  installed: fc.integer({ min: 3, max: keys.length }),
  nearMaximum: fc.integer({ min: 0, max: 2 }),
  width: fc.integer({ min: 2, max: 4 }),
  gap: fc.integer({ min: 1, max: 3 }),
})
const numericWindowExample: NumericWindowInput = {
  installed: 3,
  nearMaximum: 0,
  width: 3,
  gap: 2,
}
type NumericProfile = `offset` | `width` | `partial` | `demand`

// Every fixed regression is an input to this same history builder and model.
// Removing nearMaximum loses overflow neighbors; removing partial options loses
// width retention; removing the empty-range gap loses changed-but-uninstalled
// demand. Width zero distinguishes empty requested sets from nonempty ones.
function numericWindowHistory(
  profile: NumericProfile,
  input: NumericWindowInput,
): Array<Partial<Window>> {
  const emptyOffset = input.installed + input.gap
  const first: Window =
    profile === `offset`
      ? {
          offset: Number.MAX_SAFE_INTEGER - input.nearMaximum,
          limit: input.width,
        }
      : profile === `width`
        ? { offset: 0, limit: Number.MAX_SAFE_INTEGER - input.nearMaximum }
        : profile === `partial`
          ? { offset: Number.MAX_SAFE_INTEGER - input.nearMaximum, limit: 2 }
          : { offset: emptyOffset, limit: input.width }
  return [
    first,
    { offset: 0 },
    { offset: emptyOffset, limit: input.width },
    { offset: emptyOffset + 1 },
    { limit: input.width + 1 },
    { limit: 0 },
    { offset: emptyOffset + 2 },
    { offset: 0, limit: input.width },
  ]
}

function checkNumericWindow(
  relation: TopKRelation<Key>,
  present: ReadonlyArray<Key>,
  window: Window,
  size: number,
  moveSignals: number,
  before?: Window,
  record?: TopKComparisonRecorder,
) {
  const selected = selectedWindowKeys(present, window)
  const checks = [
    [
      `rows`,
      () =>
        relation.expectRows(
          selected.map((key) => [key, 10 - keys.indexOf(key), `tie`]),
        ),
    ],
    [
      `size`,
      () => {
        record?.(`size`, size, selected.length)
        expect(size).toBe(selected.length)
      },
    ],
    [
      `demand`,
      () => {
        if (before && requestedWindowChanged(before, window)) {
          record?.(`demand`, moveSignals > 0, true)
          expect(
            moveSignals,
            `changed requested window must drive graph demand`,
          ).toBeGreaterThan(0)
        }
      },
    ],
  ] as const
  for (const [observation, check] of checks) {
    try {
      check()
    } catch (error) {
      throw new NumericWindowMismatch(observation, error)
    }
  }
}

class NumericWindowMismatch extends Error {
  constructor(
    readonly observation: `rows` | `size` | `demand`,
    cause: unknown,
  ) {
    super(
      `${observation}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
}

describe.each([
  { name: `array`, operator: topKWithFractionalIndex },
  { name: `grouped`, operator: grouped },
])(`Numeric window oracle: $name`, ({ operator }) => {
  for (const profile of [`offset`, `width`, `partial`, `demand`] as const) {
    describe(profile, () => {
      const profileState =
        profile === `offset`
          ? `large offset move returned`
          : profile === `width`
            ? `large width move returned`
            : profile === `partial`
              ? `partial move returned to installed rows`
              : `empty installed range changed demand`
      const states = [profileState, `returned to installed rows`]
      let firstFailure:
        { step: number; error: NumericWindowMismatch } | undefined
      beforeEach(() => {
        firstFailure = undefined
      })
      oracleProperty<NumericWindowInput, Array<unknown>>({
        id: `ivm.topk-numeric-window`,
        law: {
          statement: `Finite authored bounds preserve selected rows, reported size, partial bounds and changed-window demand.`,
          authority: `The existing numeric-window and demand contracts documented above.`,
          limits: `The original three-to-five-key safe-integer numeric profiles; no CPU threshold or provider-acquisition claim.`,
        },
        work: { ratio: 1 },
        owns: [
          `src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex`,
          `src/operators/groupedTopKWithFractionalIndex.ts#groupedTopKWithFractionalIndex`,
          `src/operators/orderBy.ts#orderByWithFractionalIndex`,
        ],
        histories: {
          arbitrary: numericWindowInput,
          runs: 100,
          fixedSeeds: [2291],
          states,
          constructed: [
            {
              name: `numeric profile and return`,
              enters: states,
              build: (generated) => generated,
            },
          ],
          fixed: [
            {
              name: `numeric window regression`,
              history: numericWindowExample,
              enters: states,
            },
          ],
        },
        model: topKReferences,
        driver: (generated, observe) => {
          const recorder = topKRecorder(observe)
          const reach = { reach: (state: string) => observe(`reach`, state) }
          const begun = generated === numericWindowExample ? 1 : 2
          const graph = new D2()
          const input = graph.newInput<[Key, Row]>()
          const relation = new TopKRelation<Key>(recorder.record)
          const present = orderedKeys.slice(0, generated.installed)
          let window: Window = { offset: 0, limit: 1 }
          let size!: () => number
          let move!: (options: Partial<Window>) => void
          let signals = 0
          input.pipe(
            operator(() => 0, {
              ...window,
              setSizeCallback: (getSize) => {
                size = getSize
              },
              setWindowFn: (setWindow) => {
                move = setWindow
              },
            }),
            output((message) => {
              signals++
              relation.add(message.getInner())
            }),
          )
          graph.finalize()
          input.sendData(
            new MultiSet(
              present.map((key) => [
                [key, { id: 10 - keys.indexOf(key), value: `tie` }],
                1,
              ]),
            ),
          )
          graph.run()
          const checkAt = (step: number, before?: Window): boolean => {
            recorder.at(`move ${step}`)
            try {
              checkNumericWindow(
                relation,
                present,
                window,
                size(),
                signals,
                before,
                recorder.record,
              )
              return true
            } catch (error) {
              if (!(error instanceof NumericWindowMismatch)) throw error
              firstFailure ??= { step, error }
              // Reject reductions that switch observation or move boundary.
              if (
                firstFailure.step !== step ||
                firstFailure.error.observation !== error.observation
              )
                return false
              error.message += `\nOriginal ${firstFailure.error.observation} mismatch at move ${firstFailure.step}: ${firstFailure.error.message}`
              throw error
            }
          }
          if (!checkAt(-1)) return
          for (const [index, options] of numericWindowHistory(
            profile,
            generated,
          ).entries()) {
            const before = window
            window = { ...window, ...options }
            signals = 0
            // Log only the fixed history. An external watchdog can then
            // distinguish a move that never returns from setup failure.
            if (begun === 1)
              writeSync(
                1,
                `numeric-window ${profile} move ${index} entered ${JSON.stringify(options)}\n`,
              )
            move(options)
            graph.run()
            if (!checkAt(index, before)) return
            if (
              index ===
              (profile === `partial` ? 1 : profile === `demand` ? 3 : 0)
            )
              reach.reach(profileState)
            if (index === 7) reach.reach(`returned to installed rows`)
          }
        },
        check: checkTopKComparisons,
      })
    })
  }
})

/**
 * Negative offsets still name absolute ranks. Existing public top-K and
 * orderBy tests select nothing when the whole interval precedes rank zero
 * (topKWithFractionalIndex.test.ts and orderByWithFractionalIndex.test.ts).
 * The maintainer accepted the absolute-rank oracle proposal on 2026-11-02,
 * including negative offsets, crossing zero and nonnegative widths. The older
 * examples alone establish only the wholly-before-zero part of that decision.
 * The same rank-membership rule above intersects a crossing-zero interval
 * with installed ranks; clamping its offset before applying width changes it.
 * Negative limits and fractional bounds have no authority here and stay out.
 *
 * This grammar adds the missing offset domain without replacing the support or
 * large-numeric campaigns. Installed cardinality, negative depth, width and gap
 * distinguish absolute intervals from JavaScript's end-relative slice indices.
 * A legal support tail adds nearby edits and moves. A constructive prefix
 * reaches empty-to-empty movement, both sides of zero, partial moves, return
 * moves and source edits while a negative window is active in every history.
 * All comparisons retain signed residue, row values, order and reported size.
 *
 * The three real D2 paths use the same model and comparison: direct top-K,
 * one-group top-K and the public orderBy wrapper. Where the public size getter
 * accepts a predicate, an always-true predicate must count the same selected
 * rows. Multiple groups, varying prefix predicates and downstream acquisition
 * remain outside this grammar. Mismatches
 * accumulate through the history so a size defect cannot hide row movement or
 * a source-edit defect. A runtime interruption remains a separate failure.
 */
type NegativeWindowHistory = {
  installed: number
  depth: number
  width: number
  gap: number
  tail: Array<Step>
}
const negativeWindowHistory = fc.record({
  installed: fc.integer({ min: 3, max: keys.length }),
  depth: fc.integer({ min: 2, max: 4 }),
  width: fc.integer({ min: 1, max: 2 }),
  gap: fc.integer({ min: 1, max: 3 }),
  tail: fc.array(
    fc.record({
      slot: fc.integer({ min: 0, max: keys.length - 1 }),
      support: fc.integer({ min: 0, max: 3 }),
      offset: fc.integer({ min: -6, max: 6 }),
      limit: fc.integer({ min: 0, max: 6 }),
    }),
    { maxLength: 12 },
  ),
})
const negativeWindowExamples: Array<[NegativeWindowHistory]> = [
  [
    {
      installed: 3,
      depth: 2,
      width: 1,
      gap: 2,
      tail: [],
    },
  ],
]
const negativeStates = [
  `empty to wholly negative window`,
  `negative zero width`,
  `crossed rank zero`,
  `source deletion under negative offset`,
  `source insertion under negative offset`,
  `returned to nonnegative window`,
  `offset below negative cardinality`,
  `partial move retained width`,
] as const
const ordered: RowTopKFactory = <K extends string | number, T>(
  compare: (a: T, b: T) => number,
  options?: TopKWithFractionalIndexOptions<K, T>,
) =>
  orderByWithFractionalIndex<[K, T], T>((row) => row, {
    ...options,
    comparator: compare,
  })

function checkNegativeWindowHistory(
  operator: RowTopKFactory,
  generated: NegativeWindowHistory,
  reach: { reach: (state: (typeof negativeStates)[number]) => void },
  countsLeading: boolean,
  observe?: (checkpoint: string, value: unknown) => void,
) {
  const graph = new D2()
  const input = graph.newInput<[Key, Row]>()
  const recorder = observe ? topKRecorder(observe) : undefined
  const relation = new TopKRelation<Key>(recorder?.record)
  const counts = new Map<Key, number>()
  let window: Window = {
    offset: generated.installed + generated.gap,
    limit: generated.width,
  }
  let size!: (counts?: (value: unknown) => boolean) => number
  let move!: (options: Partial<Window>) => void
  const rowFor = (key: Key): Row => ({
    id: 10 - keys.indexOf(key),
    value: `tie`,
  })
  input.pipe(
    operator(() => 0, {
      ...window,
      setSizeCallback: (getSize) => {
        size = getSize
      },
      setWindowFn: (setWindow) => {
        move = setWindow
      },
    }),
    output((message) => relation.add(message.getInner())),
  )
  graph.finalize()
  const failures: Array<unknown> = []
  const compare = (law: string, checkpoint: string, check: () => void) => {
    try {
      atOracleCheckpoint(law, checkpoint, check)
    } catch (error) {
      failures.push(error)
    }
  }
  const check = (checkpoint: string) => {
    recorder?.at(checkpoint)
    const present = orderedKeys.filter((key) => (counts.get(key) ?? 0) > 0)
    const selected = selectedWindowKeys(present, window)
    compare(`absolute-rank rows`, checkpoint, () =>
      relation.expectRows(selected.map((key) => [key, rowFor(key).id, `tie`])),
    )
    compare(`selected window size`, checkpoint, () => {
      const actualSize = size()
      recorder?.record(`selected window size`, actualSize, selected.length)
      expect(actualSize).toBe(selected.length)
    })
    if (countsLeading)
      compare(`leading window size`, checkpoint, () => {
        const actualSize = size(() => true)
        recorder?.record(`leading window size`, actualSize, selected.length)
        expect(actualSize).toBe(selected.length)
      })
  }
  const setSupport = (key: Key, support: number, checkpoint: string) => {
    const weight = support - (counts.get(key) ?? 0)
    counts.set(key, support)
    input.sendData(new MultiSet([[[key, rowFor(key)], weight]]))
    graph.run()
    check(checkpoint)
  }
  try {
    for (const key of orderedKeys.slice(0, generated.installed))
      setSupport(key, 1, `initial installed rows`)

    const depth = Math.min(generated.depth, generated.installed - 1)
    const width = Math.min(generated.width, depth - 1)
    const moveAt = (
      options: Partial<Window>,
      state: (typeof negativeStates)[number],
    ) => {
      window = { ...window, ...options }
      move(options)
      graph.run()
      reach.reach(state)
      check(state)
    }
    moveAt({ offset: -depth, limit: width }, `empty to wholly negative window`)
    moveAt({ limit: 0 }, `negative zero width`)
    moveAt({ offset: -1, limit: 2 }, `crossed rank zero`)
    setSupport(orderedKeys[0], 0, `source deletion under negative offset`)
    reach.reach(`source deletion under negative offset`)
    setSupport(orderedKeys[0], 1, `source insertion under negative offset`)
    reach.reach(`source insertion under negative offset`)
    moveAt({ offset: 0 }, `partial move retained width`)
    reach.reach(`returned to nonnegative window`)
    moveAt(
      { offset: -generated.installed - generated.gap, limit: 1 },
      `offset below negative cardinality`,
    )
    moveAt(
      { offset: 0, limit: generated.width },
      `returned to nonnegative window`,
    )
    for (const action of generated.tail) {
      setSupport(keys[action.slot]!, action.support, `generated source edit`)
      window = { offset: action.offset, limit: action.limit }
      move(window)
      graph.run()
      check(`generated move`)
    }
  } catch (error) {
    // Retain a later graph/runtime interruption after the original comparison.
    failures.push(error)
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map(String).join(`\n`), {
      cause: failures[0],
    })
}

describe.each([
  {
    name: `array`,
    operator: topKWithFractionalIndex,
    property: `ivm.topk-negative-window-array`,
  },
  {
    name: `grouped`,
    operator: grouped,
    property: `ivm.topk-negative-window-grouped`,
  },
  {
    name: `orderBy`,
    operator: ordered,
    property: `ivm.topk-negative-window-orderBy`,
  },
])(
  `Absolute-rank negative window oracle: $name`,
  ({ name, operator, property }) => {
    oracleProperty<NegativeWindowHistory, Array<unknown>>({
      id: property,
      law: {
        statement: `Negative offsets select absolute rank intersections and retain signed row, size and source-edit fidelity.`,
        authority: `The maintainer's 2026-11-02 absolute-rank decision documented above.`,
        limits: `The original negative-depth, installed-cardinality, width, gap and legal support-tail grammar; multiple groups and downstream acquisition remain outside this owner.`,
      },
      work: { ratio: 1 },
      owns: [
        `src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex`,
        `src/operators/groupedTopKWithFractionalIndex.ts#groupedTopKWithFractionalIndex`,
        `src/operators/orderBy.ts#orderByWithFractionalIndex`,
      ],
      histories: {
        arbitrary: negativeWindowHistory,
        runs: 100,
        fixedSeeds: [2316],
        states: negativeStates,
        constructed: [
          {
            name: `negative-window transitions`,
            enters: negativeStates,
            build: (history) => history,
          },
        ],
        fixed: negativeWindowExamples.map(([history], index) => ({
          name: `negative window regression ${index}`,
          history,
          enters: negativeStates,
        })),
      },
      model: topKReferences,
      driver: (history, observe) =>
        checkNegativeWindowHistory(
          operator,
          history,
          { reach: (state) => observe(`reach`, state) },
          name !== `grouped`,
          observe,
        ),
      check: checkTopKComparisons,
    })
  },
)
