import { describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { BTree } from '../src/utils/btree.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter.js'
import { clean, rejection } from './calibration-rejection.js'

import {
  applyAction,
  arbitraryAction,
  expectRange,
  expectRefinement,
  modelTotalNumberHistory,
  observeTotalNumberHistory,
  resolveTotalNumberHistory,
  runMapHistory,
  totalNumberHistory,
  totalNumberReachState,
} from './btree-map-oracle.js'
import type { Verdict } from './oracle-config.js'
import type {
  Action,
  Payload,
  ReferenceModel,
  TotalNumberHistory,
  TotalNumberObservation,
} from './btree-map-oracle.js'

/**
 * # When does the B+ tree behave like a sorted Map?
 *
 * The B+ tree can split, merge, collapse, and reuse private nodes. None of
 * those shapes are public. The public contract is a Map whose traversal uses
 * the caller's consistent comparator. The finite-key properties below use
 * numeric order; the total-number property declares its order explicitly to
 * include NaN in ascending and descending histories.
 *
 * After each action, this oracle checks four laws:
 *
 * 1. Point operations return the same result as the Map model.
 * 2. A range scan returns each modeled key in `[low, high]` once in sorted
 *    order. When `includeHigh` is false, the range is `[low, high)`. A range
 *    with `low > high` is empty. `BTreeIndex.rangeQuery` uses arbitrary
 *    bounds in both modes, so the oracle checks partial and boundary ranges
 *    as well as the full scan.
 * 3. Neighbor operations return the closest strict key and its exact payload.
 * 4. A missing lookup returns the fallback object supplied by the caller.
 *
 * The model stores both the payload reference and its original value. This
 * detects a wrong payload and later mutation of a shared payload. A key-only
 * model would miss both faults.
 *
 * Generated histories vary puts, overwrites, deletes, reads, and clears. Small
 * node sizes force structural changes. A fixed long campaign gives stable
 * depth, while matched fixed-seed and random fast-check campaigns supply
 * shrinkable histories. The constructor separately documents a maximum number
 * of entries or children per node. The object-key histories check that bound,
 * without requiring any particular packing, split or merge arrangement.
 */

// The tree trusts its comparator to return a valid order; BTreeIndex rejects
// invalid custom-comparator results before they reach the tree, so that law
// lives in index-update-oracle.property.test.ts.

// Splitting already determines the new child's position from the insertion
// index. A redundant comparison after mutation must not misplace it. Each
// fixture returns NaN only for the pair such a comparison would use, so the
// split must succeed without consulting it. Observe inserted-key reads and
// whole ranges; the invalid pair is not a lookup order.
function runSplitComparator([size, rightKey]: [number, number]): void {
  const insertedKey = size * 2
  const tree = new BTree<number, Payload>(
    (left, right) =>
      left === insertedKey && right === rightKey ? NaN : left - right,
    4,
  )
  const model: ReferenceModel = new Map()
  for (let key = 0; key < insertedKey; key += 2)
    applyAction(tree, model, { type: `put`, key, v: key })
  for (const key of [insertedKey, insertedKey + 2]) {
    applyAction(tree, model, { type: `put`, key, v: key })
    const sorted = [...model.keys()].sort((left, right) => left - right)
    expectRange(tree, model, sorted, -Infinity, Infinity, true)
    expect(tree.minKey()).toBe(sorted[0])
    expect(tree.maxKey()).toBe(sorted.at(-1))
  }
}

const btreeAuthority = `BTree public API numeric Map contract stated above`

// Comparator equality, rather than JavaScript ===, decides point membership.
// A declared caller order places NaN first, between finite keys, or last and
// may reverse that order. Filtering the order by an independent Map predicts
// every point return, complete scan, endpoint and size after every operation.
// Empty/leaf/multi-leaf absence and present/repeated deletion need separate
// constructions in all six order cells. The generated action tail survives
// each construction and explores reuse, overwrites, infinities and signed zero.
const totalNumberConstructions = ([`asc`, `desc`] as const).flatMap(
  (direction) =>
    ([`first`, `middle`, `last`] as const).flatMap((nanPosition) =>
      ([`empty`, `leaf`, `multi-level`, `present`] as const).map((regime) => {
        const name = totalNumberReachState({ direction, nanPosition }, regime)
        return {
          name,
          enters: [name],
          build: (base: TotalNumberHistory): TotalNumberHistory => ({
            ...base,
            direction,
            nanPosition,
            initialNaN: regime === `present`,
            finiteCount:
              regime === `empty`
                ? 0
                : regime === `leaf`
                  ? 1 + (base.finiteCount % base.nodeSize)
                  : regime === `multi-level`
                    ? base.nodeSize * 2 + 3
                    : base.finiteCount,
          }),
        }
      }),
    ),
)

oracleProperty({
  id: `btree-map.total-number-history`,
  law: {
    statement: `BTree point returns, complete ordered entries, endpoints and size agree with a Map under the caller's total numeric order, including NaN keys. Deleting an absent key preserves every entry and size.`,
    authority: `${btreeAuthority}; the supplied total-order comparator and point-operation contracts in src/utils/btree.ts; deterministic speed-shortcut work law, decision 2026-11-12.`,
    limits: `Integer keys -8..31, NaN, signed zero and infinities; node sizes 4..8, initial finite counts 0..20 and at most 24 generated tail actions. Signed zero shares Map key zero. NaN can be first, middle or last in either direction. Payload identity, arbitrary comparator validation and other key classes remain with the existing owners.`,
  },
  owns: [`src/utils/btree.ts`],
  // Range and deletion shortcuts preserve deterministic work as well as rows.
  work: { ratio: 1 },
  histories: {
    arbitrary: totalNumberHistory,
    runs: 100,
    fixedSeeds: [20261215],
    states: totalNumberConstructions.map(({ name }) => name),
    constructed: totalNumberConstructions,
    fixed: [
      {
        name: `absent NaN before a six-key descending tree`,
        history: {
          nodeSize: 4,
          direction: `desc`,
          nanPosition: `first`,
          finiteCount: 6,
          initialNaN: false,
          valueSeed: 0,
          tail: [],
        },
      },
    ],
  },
  resolve: resolveTotalNumberHistory,
  model: modelTotalNumberHistory,
  driver: (plan, observe) => {
    const actual = observeTotalNumberHistory(plan, (state) =>
      observe(`reach`, state),
    )
    observe(`total-number history`, actual)
  },
  check: (_plan, trace, expected) =>
    differs(
      `total-number history`,
      `total-number Map refinement`,
      trace.find(({ checkpoint }) => checkpoint === `total-number history`)
        ?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: `absent deletion changes size`,
      history: { constructed: `empty asc NaN first` },
      law: `total-number Map refinement`,
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `total-number history`) return entry
          const value = entry.value as TotalNumberObservation
          return {
            ...entry,
            value: {
              ...value,
              cuts: value.cuts.map((cut, index) =>
                index === 1 ? { ...cut, size: cut.size + 1 } : cut,
              ),
            },
          }
        }),
    },
    {
      name: `a scan omits a retained row`,
      history: { constructed: `multi-level desc NaN first` },
      law: `total-number Map refinement`,
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `total-number history`) return entry
          const value = entry.value as TotalNumberObservation
          return {
            ...entry,
            value: {
              ...value,
              cuts: value.cuts.map((cut) =>
                cut.entries.length
                  ? { ...cut, entries: cut.entries.slice(1) }
                  : cut,
              ),
            },
          }
        }),
    },
  ],
})

oracleProperty({
  id: `btree-map.split-comparator`,
  law: {
    statement: `A split determines the new child's position from the insertion index, so the tree stays a sorted Map without consulting the comparator pair that a redundant comparison would use.`,
    authority: btreeAuthority,
    limits: `Node size 4 after 16 and 32 accepted entries, with NaN returned only for the pair such a comparison would use.`,
  },
  owns: [`src/utils/btree.ts`],
  // A read must retain its shortcuts as well as its exact Map result.
  work: { ratio: 1 },
  histories: [
    [16, 14],
    [32, 46],
  ] as Array<[number, number]>,
  label: ([size]) =>
    `preserves the Map across a split after ${size} accepted entries`,
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`btree-map.split-comparator`, plan, observe, () =>
      runSplitComparator(plan.history),
    ),
  check: forwardAssertionJudgment,
})

function runInfiniteComparator(): void {
  const tree = new BTree<number, Payload>((left, right) =>
    left === right ? 0 : left < right ? -Infinity : Infinity,
  )
  const model: ReferenceModel = new Map()
  for (const key of [2, 0, 1]) {
    applyAction(tree, model, { type: `put`, key, v: key })
    expectRefinement(tree, model, key)
  }
}

oracleProperty({
  id: `btree-map.infinite-comparator`,
  law: {
    statement: `Numeric BTree observations agree with the sorted Map when the comparator returns infinite results that still provide an order.`,
    authority: btreeAuthority,
    limits: `One fixed history of three puts under a comparator that returns -Infinity, 0 or Infinity.`,
  },
  owns: [`src/utils/btree.ts`],
  histories: [
    `accepts infinite comparison results that still provide an order`,
  ],
  label: (name) => name,
  resolve: (name) => ({ name }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `btree-map.infinite-comparator`,
      plan,
      observe,
      () => runInfiniteComparator(),
    ),
  check: forwardAssertionJudgment,
})

describe(`BTree Map oracle`, () => {
  // The 120,000-operation corpus takes about nine seconds with CI coverage.
  // This fixed-seed campaign is a stable depth campaign, not random discovery. Keep
  // every operation and assertion. This is not a five-second performance budget.
  oracleProperty({
    id: `btree-map.long-campaign`,
    law: {
      statement: `Numeric BTree point, range, fallback and neighbor observations agree with the independent sorted Map after every action.`,
      authority: `${btreeAuthority}; deterministic speed-shortcut work law, decision 2026-11-12.`,
      limits: `One deterministic depth campaign: 40 rounds of 3,000 random puts, deletes, clears and reads over 200 keys with node sizes 4 through 8, from seed 12345.`,
    },
    owns: [`src/utils/btree.ts`],
    work: { ratio: 1 },
    histories: [
      `matches a Map oracle under random insert/delete/overwrite with small nodes`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`BTree Map refinement`, plan, observe, () => {
        let seed = 12345
        const rnd = () =>
          (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
        for (let round = 0; round < 40; round++) {
          const nodeSize = 4 + Math.floor(rnd() * 5)
          const tree = new BTree<number, Payload>((a, b) => a - b, nodeSize)
          const model: ReferenceModel = new Map()
          const history: Array<Action> = []
          try {
            expectRefinement(tree, model, 0)
            for (let step = 0; step < 3000; step++) {
              const key = Math.floor(rnd() * 200)
              const op = rnd()
              const action: Action =
                op < 0.5
                  ? { type: `put`, key, v: step }
                  : {
                      type: op < 0.85 ? `delete` : op < 0.9 ? `clear` : `read`,
                      key,
                    }
              history.push(action)
              applyAction(tree, model, action)
              if (step % 97 === 0)
                expectRefinement(tree, model, Math.floor(rnd() * 200))
            }
            expectRefinement(tree, model, 100)
          } catch (cause) {
            throw new Error(
              JSON.stringify({
                law: `BT-map`,
                initialSeed: 12345,
                seed,
                round,
                nodeSize,
                history,
              }),
              { cause },
            )
          }
        }
      }),
    check: forwardAssertionJudgment,
    timeout: 30_000,
  })

  oracleProperty<
    [number, Array<Action>],
    Verdict,
    { nodeSize: number; actions: Array<Action> }
  >({
    id: `btree-map.history`,
    law: {
      statement: `Numeric BTree point, range, fallback and neighbor observations agree with the independent sorted Map after every action.`,
      authority: `BTree public API numeric Map contract stated above`,
      limits: `Numeric keys, plain payloads and node sizes 4 through 8; comparator validation belongs to the index-update oracle.`,
    },
    // What this oracle owns: the gap report judges the B+ tree in
    // utils/btree.ts by this file's tests. The refinement check and the Map model
    // judge every public observation of the tree.
    owns: [`src/utils/btree.ts`],
    histories: {
      arbitrary: fc.tuple(
        fc.integer({ min: 4, max: 8 }),
        fc.array(arbitraryAction, { minLength: 1, maxLength: 64 }),
      ),
      runs: 100,
      fixedSeeds: [20260930],
      states: [`overwrite false on existing key`],
      constructed: [
        {
          name: `overwrite: false on an existing key`,
          enters: [`overwrite false on existing key`],
          build: ([nodeSize, actions]) => {
            const key = actions[0]?.key ?? 0
            return [
              nodeSize,
              [
                { type: `put`, key, v: 1, overwrite: true },
                { type: `put`, key, v: 2, overwrite: false },
                ...actions,
              ],
            ]
          },
        },
      ],
    },
    resolve: ([nodeSize, actions]) => ({ nodeSize, actions }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`BTree Map refinement`, plan, observe, () =>
        runMapHistory(plan.nodeSize, plan.actions, () =>
          observe(`reach`, `overwrite false on existing key`),
        ),
      ),
    check: forwardAssertionJudgment,
    // Each calibration replays its old body. The refinement check must reject
    // every wrong answer with an error that the old matcher accepted, and
    // every clean check in the body must still pass.
    calibrations: [
      {
        name: `rejects wrong pair payloads, shared payload mutation and transient stale state`,
        law: `BTree Map refinement`,
        driver: (plan, observe) =>
          recordAssertionJudgment(`BTree Map refinement`, plan, observe, () => {
            const expected = (error: Error) => /expected/.test(error.message)
            const rejections: Array<Error> = []
            const tree = new BTree<number, Payload>((a, b) => a - b, 4)
            const value = { v: 1 }
            const model: ReferenceModel = new Map([
              [1, Object.freeze({ reference: value, v: 1 })],
            ])
            tree.set(1, value)
            clean(() => expectRefinement(tree, model, 0))
            const wrongPair = vi
              .spyOn(tree, `nextHigherPair`)
              .mockReturnValue([1, { v: 2 }])
            try {
              rejections.push(
                rejection(expected, () => expectRefinement(tree, model, 0)),
              )
            } finally {
              wrongPair.mockRestore()
            }
            value.v = 2
            expect(tree.get(1)).toBe(value) // The former identity-only check stays green.
            rejections.push(
              rejection(expected, () => expectRefinement(tree, model, 0)),
            )
            value.v = 1
            clean(() => expectRefinement(tree, model, 0))
            // A stale delete result can vanish at a later clear. Judge the earlier cut.
            rejections.push(
              rejection(expected, () => expectRefinement(tree, new Map(), 0)),
            )
            tree.clear()
            clean(() => expectRefinement(tree, new Map(), 0))
            const staleScan = vi
              .spyOn(tree, `forRange`)
              .mockImplementation((_low, _high, _inclusive, callback) => {
                callback(1, value)
              })
            try {
              rejections.push(
                rejection(expected, () => expectRefinement(tree, new Map(), 0)),
              )
            } finally {
              staleScan.mockRestore()
            }
            clean(() => expectRefinement(tree, new Map(), 0))
            rejectAt(
              `calibration: wrong pair payloads, shared payload mutation and transient stale state`,
              rejections[0]!,
            )
          }),
      },
      // Law 2 calibration. Each wrapper keeps the full scan correct, so only
      // the partial and boundary range checks can reject it.
      ...[
        {
          design: `ignores includeHigh`,
          wrap: (scan: BTree<number, Payload>[`forRange`]) =>
            ((low, high, _includeHigh, onFound) =>
              scan(low, high, true, onFound)) as typeof scan,
        },
        {
          design: `ignores the low bound`,
          wrap: (scan: BTree<number, Payload>[`forRange`]) =>
            ((_low, high, includeHigh, onFound) =>
              scan(-Infinity, high, includeHigh, onFound)) as typeof scan,
        },
      ].map(({ design, wrap }) => ({
        name: `rejects a range scan that ${design}`,
        law: `BTree Map refinement`,
        driver: (
          plan: { nodeSize: number; actions: Array<Action> },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(`BTree Map refinement`, plan, observe, () => {
            const tree = new BTree<number, Payload>((a, b) => a - b, 4)
            const model: ReferenceModel = new Map()
            for (let key = 0; key < 40; key += 2)
              applyAction(tree, model, { type: `put`, key, v: key })
            clean(() => expectRefinement(tree, model, 21))
            const scan = tree.forRange.bind(tree)
            const wrongScan = vi
              .spyOn(tree, `forRange`)
              .mockImplementation(wrap(scan))
            let rejected: Error
            try {
              rejected = rejection(
                (error) => /forRange\(/.test(error.message),
                () => expectRefinement(tree, model, 21),
              )
            } finally {
              wrongScan.mockRestore()
            }
            clean(() => expectRefinement(tree, model, 21))
            rejectAt(`calibration: range scan that ${design}`, rejected)
          }),
      })),
    ],
  })

  const aboveMaximumNeighbor = `strict neighbor above a multi-leaf maximum`
  const runDenseCuts = (nodeSize: number, onAboveMaximum: () => void) => {
    // 64 entries exceed every selected leaf capacity. Deleting all then
    // reinserting exercises collapse/reuse without asserting private shape.
    const keys = Array.from({ length: 64 }, (_, key) => key)
    const actions: Array<Action> = [
      ...keys.map((key): Action => ({ type: `put`, key, v: key })),
      ...[...keys].reverse().map((key): Action => ({ type: `delete`, key })),
      ...keys.flatMap((key): Array<Action> => [
        { type: `put`, key, v: key + 100 },
        { type: `put`, key, v: key + 200 },
      ]),
      { type: `clear`, key: 0 },
      { type: `put`, key: 0, v: 500 },
    ]
    // Reuse every Map comparison and its production-error observation. The
    // reverse deletions request strict neighbors above the retained maximum
    // while more than one leaf capacity remains; no private node is inspected.
    runMapHistory(nodeSize, actions, undefined, onAboveMaximum)
  }
  oracleProperty({
    id: `btree-map.dense-cuts`,
    law: {
      statement: `Numeric BTree point, range, fallback and neighbor observations agree with the independent sorted Map after every action.`,
      authority: `${btreeAuthority}; deterministic speed-shortcut work law, decision 2026-11-12.`,
      limits: `64 dense puts, reverse deletes, reinsertion with overwrite, clear and one put, at node sizes 4 through 8.`,
    },
    owns: [`src/utils/btree.ts`],
    work: { ratio: 1 },
    histories: {
      enumerated: [4, 5, 6, 7, 8],
      states: [aboveMaximumNeighbor],
    },
    label: (nodeSize) =>
      `preserves every cut through dense growth, retirement and reuse with node size ${nodeSize}`,
    resolve: (nodeSize) => ({ nodeSize }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`BTree Map refinement`, plan, observe, () =>
        runDenseCuts(plan.nodeSize, () =>
          observe(`reach`, aboveMaximumNeighbor),
        ),
      ),
    check: forwardAssertionJudgment,
  })

  // Comparator-equal object keys distinguish key replacement from key
  // preservation across internal router nodes: overwriting the maximum key in a
  // multi-level tree must update internal router maxKey() as well as leaf data.
  type KeyedObject = { key: number; rev: number }
  type ObjectKeyAction =
    | { type: `put`; key: number; overwrite: boolean }
    | { type: `delete`; key: number }

  const objectKey = fc.integer({ min: 0, max: 63 })
  const arbitraryObjectKeyAction: fc.Arbitrary<ObjectKeyAction> = fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        type: fc.constant(`put` as const),
        key: objectKey,
        overwrite: fc.boolean(),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        type: fc.constant(`delete` as const),
        key: objectKey,
      }),
    },
  )
  type ObjectKeyHistory = {
    nodeSize: number
    prepared: boolean
    actions: Array<ObjectKeyAction>
  }
  type ObjectKeyNode = {
    isLeaf: boolean
    keys: ReadonlyArray<KeyedObject>
    children?: ReadonlyArray<ObjectKeyNode>
  }
  // Node occupancy is a production observation. Its only expected constraint
  // is the constructor's documented input maximum, not a copied tree layout.
  const greatestOccupancy = (node: ObjectKeyNode): number =>
    Math.max(node.keys.length, ...(node.children?.map(greatestOccupancy) ?? []))
  // Count native insert-result allocations on the empty-leaf shortcut. Site
  // work cannot see them. Other arrays and retained split arrays are excluded.
  const emptyLeafInsert = (
    tree: BTree<KeyedObject, Payload>,
    key: KeyedObject,
    value: Payload,
    overwrite: boolean,
  ) => {
    const root = Reflect.get(tree, `_root`) as {
      keys: Array<KeyedObject>
      values: Array<Payload>
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      Array.prototype,
      `splice`,
    )!
    const splice = Array.prototype.splice
    let temporaryArrays = 0
    try {
      Object.defineProperty(Array.prototype, `splice`, {
        ...descriptor,
        value: function (this: Array<unknown>, ...args: Array<unknown>) {
          const result: Array<unknown> = Reflect.apply(splice, this, args)
          if (
            (this === root.keys || this === root.values) &&
            args.length > 2 &&
            args[1] === 0
          )
            temporaryArrays++
          return result
        },
      })
      return { inserted: tree.set(key, value, overwrite), temporaryArrays }
    } finally {
      Object.defineProperty(Array.prototype, `splice`, descriptor)
    }
  }
  // Preparation is an optional history prelude, not part of the Map model.
  // Unprepared histories can stay empty or in one leaf and shrink that far.
  const overwriteReachPrelude = (nodeSize: number): Array<ObjectKeyAction> => {
    const count = nodeSize * 2 + 1
    const prefix = Array.from({ length: count }, (_, key): ObjectKeyAction => ({
      type: `put`,
      key,
      overwrite: true,
    }))
    prefix.push(
      { type: `put`, key: count - 1, overwrite: true },
      { type: `put`, key: count - 1, overwrite: false },
    )
    const interior = nodeSize + Math.floor(nodeSize / 2) - 1
    prefix.push({ type: `put`, key: interior, overwrite: true })
    for (let key = count - 1; key > interior; key--)
      prefix.push({ type: `delete`, key })
    // Preserve the preceding endpoint cuts, then fill an internal node even
    // at the largest selected capacity. The generated tail remains intact.
    for (let key = 0; key < nodeSize * nodeSize + nodeSize + 1; key++)
      prefix.push({ type: `put`, key, overwrite: true })
    return prefix
  }

  const recordObjectKeyHistory = (
    plan: { nodeSize: number; actions: Array<ObjectKeyAction> },
    observe: (checkpoint: string, value: unknown) => void,
    recordKey: (key: KeyedObject) => KeyedObject = (key) => key,
    recordTemporaryArrays: (count: number) => number = (count) => count,
  ) =>
    recordAssertionJudgment(
      `BTree comparator-equal overwrite`,
      plan,
      observe,
      () => {
        const tree = new BTree<KeyedObject, Payload>(
          (a, b) => a.key - b.key,
          plan.nodeSize,
        )
        const model = new Map<number, { key: KeyedObject; value: Payload }>()
        const overwrittenInteriorKeys = new Set<KeyedObject>()
        let rev = 0
        for (const action of plan.actions) {
          if (action.type === `put`) {
            const nextKey: KeyedObject = { key: action.key, rev: ++rev }
            const nextVal: Payload = { v: rev }
            const existing = model.get(action.key)
            // This private-shape observation measures reach only. Expected
            // keys and values still come solely from the independent Map.
            const root = Reflect.get(tree, `_root`) as ObjectKeyNode
            if (
              existing &&
              action.overwrite &&
              !root.isLeaf &&
              root.keys.slice(1, -1).some((key) => key.key === action.key)
            )
              overwrittenInteriorKeys.add(nextKey)
            const currentMax =
              model.size > 0 ? Math.max(...model.keys()) : undefined
            if (existing && !action.overwrite) {
              observe(`reach`, `overwrite false on existing key`)
            }
            if (
              existing &&
              action.overwrite &&
              model.size > plan.nodeSize &&
              action.key === currentMax
            ) {
              observe(`reach`, `overwrite max key in multi-level tree`)
            }
            const inserted = !existing
            if (inserted || action.overwrite) {
              model.set(action.key, { key: nextKey, value: nextVal })
            }
            const allocation =
              tree.size === 0
                ? emptyLeafInsert(tree, nextKey, nextVal, action.overwrite)
                : undefined
            const actualInserted = allocation
              ? allocation.inserted
              : tree.set(nextKey, nextVal, action.overwrite)
            oracleAssertion(`comparator-equal.set`, () =>
              expect(actualInserted).toBe(inserted),
            )
            if (allocation) {
              oracleAssertion(`comparator-equal.empty-append-work`, () =>
                expect(recordTemporaryArrays(allocation.temporaryArrays)).toBe(
                  0,
                ),
              )
              if (tree.size === 1) observe(`reach`, `empty leaf append`)
            }
          } else {
            const expectedDeleted = model.delete(action.key)
            const actualDeleted = tree.delete({ key: action.key, rev: 0 })
            oracleAssertion(`comparator-equal.delete`, () =>
              expect(actualDeleted).toBe(expectedDeleted),
            )
          }
          oracleAssertion(`comparator-equal.node-capacity`, () =>
            expect(
              greatestOccupancy(Reflect.get(tree, `_root`) as ObjectKeyNode),
            ).toBeLessThanOrEqual(plan.nodeSize),
          )
          const root = Reflect.get(tree, `_root`) as ObjectKeyNode
          if (root.children?.some((child) => !child.isLeaf))
            observe(`reach`, `internal child after bounded growth`)
          const sortedKeys = [...model.keys()].sort((a, b) => a - b)
          const minEntry =
            sortedKeys.length > 0 ? model.get(sortedKeys[0]!) : undefined
          const maxEntry =
            sortedKeys.length > 0
              ? model.get(sortedKeys[sortedKeys.length - 1]!)
              : undefined
          oracleAssertion(`comparator-equal.minKey`, () =>
            expect(tree.minKey()).toBe(minEntry?.key),
          )
          oracleAssertion(`comparator-equal.maxKey`, () =>
            expect(tree.maxKey()).toBe(maxEntry?.key),
          )
          oracleAssertion(`comparator-equal.nextLowerPair`, () =>
            expect(tree.nextLowerPair(undefined)).toEqual(
              maxEntry ? [maxEntry.key, maxEntry.value] : undefined,
            ),
          )
          const actualEntries: Array<[KeyedObject, Payload]> = []
          tree.forRange(
            { key: Number.NEGATIVE_INFINITY, rev: 0 },
            { key: Number.POSITIVE_INFINITY, rev: 0 },
            true,
            (key, value) => actualEntries.push([recordKey(key), value]),
          )
          oracleAssertion(`comparator-equal.entries.length`, () =>
            expect(actualEntries).toHaveLength(sortedKeys.length),
          )
          for (let index = 0; index < sortedKeys.length; index++) {
            const expected = model.get(sortedKeys[index]!)!
            oracleAssertion(`comparator-equal.entries.key`, () =>
              expect(actualEntries[index]![0]).toBe(expected.key),
            )
            oracleAssertion(`comparator-equal.entries.value`, () =>
              expect(actualEntries[index]![1]).toBe(expected.value),
            )
            oracleAssertion(`comparator-equal.get`, () =>
              expect(tree.get(expected.key)).toBe(expected.value),
            )
          }
          if (maxEntry && overwrittenInteriorKeys.has(maxEntry.key))
            observe(`reach`, `interior child overwrite becomes maximum`)
        }
      },
    )

  oracleProperty<
    ObjectKeyHistory,
    Verdict,
    { nodeSize: number; actions: Array<ObjectKeyAction> }
  >({
    id: `btree-map.comparator-equal-overwrite`,
    law: {
      statement: `When a comparator treats two distinct key objects as equal, set(..., overwrite = true) replaces both the stored key object and payload across leaf and internal router observations (including maxKey() and nextLowerPair(undefined)), whereas overwrite = false preserves both. Each node respects the constructor's maximum entries or children, and an empty-leaf append creates no temporary native insert-result arrays.`,
      authority: `${btreeAuthority}; BTree constructor JSDoc: maxNodeSize is the maximum items or children per node; speed-shortcut cost law, maintainer decision 2026-11-12.`,
      limits: `Object keys { key: 0..63, rev } ordered by key with node sizes 4 through 6. Native allocation count covers only splice insert-result arrays from the two preexisting empty-leaf arrays during set; no total heap, retained split-array, elapsed-time or exact packing claim.`,
    },
    owns: [`src/utils/btree.ts`],
    histories: {
      arbitrary: fc.record({
        nodeSize: fc.integer({ min: 4, max: 6 }),
        prepared: fc.boolean(),
        actions: fc.array(arbitraryObjectKeyAction, {
          minLength: 1,
          maxLength: 64,
        }),
      }),
      runs: 60,
      fixedSeeds: [20261213],
      states: [
        `overwrite max key in multi-level tree`,
        `overwrite false on existing key`,
        `interior child overwrite becomes maximum`,
        `internal child after bounded growth`,
        `empty leaf append`,
      ],
      constructed: [
        {
          name: `overwrite endpoint and interior child maxima in a multi-level tree`,
          enters: [
            `overwrite max key in multi-level tree`,
            `overwrite false on existing key`,
            `interior child overwrite becomes maximum`,
            `internal child after bounded growth`,
            `empty leaf append`,
          ],
          build: (base) => ({ ...base, prepared: true }),
        },
      ],
      fixed: [
        {
          name: `an unprepared tree stays empty after an absent delete`,
          history: {
            nodeSize: 4,
            prepared: false,
            actions: [{ type: `delete`, key: 0 }],
          },
        },
        {
          name: `an unprepared leaf replaces and preserves equal key objects`,
          history: {
            nodeSize: 4,
            prepared: false,
            actions: [
              { type: `put`, key: 1, overwrite: true },
              { type: `put`, key: 1, overwrite: true },
              { type: `put`, key: 1, overwrite: false },
            ],
          },
        },
      ],
    },
    resolve: ({ nodeSize, prepared, actions }) => ({
      nodeSize,
      actions: prepared
        ? [...overwriteReachPrelude(nodeSize), ...actions]
        : actions,
    }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) => recordObjectKeyHistory(plan, observe),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `an empty append creates discarded splice-result arrays`,
        history: {
          constructed: `overwrite endpoint and interior child maxima in a multi-level tree`,
        },
        law: `BTree comparator-equal overwrite`,
        driver: (plan, observe) =>
          recordObjectKeyHistory(
            plan,
            observe,
            undefined,
            (count) => count + 1,
          ),
      },
      {
        name: `a scan keeps an equal key copy instead of its exact object`,
        history: {
          constructed: `overwrite endpoint and interior child maxima in a multi-level tree`,
        },
        law: `BTree comparator-equal overwrite`,
        driver: (plan, observe) =>
          recordObjectKeyHistory(plan, observe, (key) => ({ ...key })),
      },
    ],
  })

  /**
   * `BTreeIndex.take*` must seek once from the root (O(log N)) and then walk
   * entries sequentially across leaves (O(k)), never re-seeking from the root
   * per returned key (O(k log N)).
   */
  type BTreeTakeWorkHistory = {
    size: number
    takeCount: number
    fromOffset: number | null
    reversed: boolean
    tiedNanRemoval: boolean
  }

  type BTreeTakeWorkObs = {
    keys: Array<number>
    comparisons: number
  }

  const btreeTakeStates = [
    `asc-from-start`,
    `asc-from-cursor`,
    `desc-from-end`,
    `desc-from-cursor`,
    `tied-nan-removal`,
  ] as const

  oracleProperty<
    BTreeTakeWorkHistory,
    { keys: Array<number>; maxComparisons: number }
  >({
    id: `btree-map.take-sequential-work`,
    law: {
      statement: `For every BTreeIndex take/takeFromStart/takeReversed/takeReversedFromEnd call returning k keys from an N-key index (including tied groups after removing a NaN representative key), the returned keys match live sorted order and comparator invocations stay O(log N) rather than O(k log N) root re-seeks.`,
      authority: `AGENTS.md Algorithm Efficiency rule and src/indexes/btree-index.ts take contract.`,
      limits: `Numeric keys 1..N (N=200..500), k=30..80, both directions with and without cursor, plus tied NaN key removal.`,
    },
    owns: [`src/utils/btree.ts`, `src/indexes/btree-index.ts`],
    histories: {
      arbitrary: fc.record({
        size: fc.integer({ min: 200, max: 500 }),
        takeCount: fc.integer({ min: 30, max: 80 }),
        fromOffset: fc.oneof(
          fc.constant(null),
          fc.integer({ min: 20, max: 120 }),
        ),
        reversed: fc.boolean(),
        tiedNanRemoval: fc.boolean(),
      }),
      runs: 40,
      fixedSeeds: [20261214],
      states: btreeTakeStates,
      constructed: [
        {
          name: `ascending take from start`,
          enters: [`asc-from-start`],
          build: (base) => ({
            ...base,
            size: 400,
            takeCount: 60,
            fromOffset: null,
            reversed: false,
            tiedNanRemoval: false,
          }),
        },
        {
          name: `ascending take after cursor`,
          enters: [`asc-from-cursor`],
          build: (base) => ({
            ...base,
            size: 400,
            takeCount: 60,
            fromOffset: 100,
            reversed: false,
            tiedNanRemoval: false,
          }),
        },
        {
          name: `descending take from end`,
          enters: [`desc-from-end`],
          build: (base) => ({
            ...base,
            size: 400,
            takeCount: 60,
            fromOffset: null,
            reversed: true,
            tiedNanRemoval: false,
          }),
        },
        {
          name: `descending take before cursor`,
          enters: [`desc-from-cursor`],
          build: (base) => ({
            ...base,
            size: 400,
            takeCount: 60,
            fromOffset: 100,
            reversed: true,
            tiedNanRemoval: false,
          }),
        },
        {
          name: `tied NaN key removed before singleton takeFromStart`,
          enters: [`tied-nan-removal`],
          build: (base) => ({
            ...base,
            tiedNanRemoval: true,
          }),
        },
      ],
    },
    model: (history) => {
      if (history.tiedNanRemoval) {
        return { keys: [2], maxComparisons: 20 }
      }
      const all = Array.from({ length: history.size }, (_, i) => i + 1)
      let slice: Array<number>
      if (!history.reversed) {
        const start = history.fromOffset === null ? 0 : history.fromOffset
        slice = all.slice(start, start + history.takeCount)
      } else {
        const end =
          history.fromOffset === null
            ? history.size
            : history.size - history.fromOffset
        slice = all.slice(Math.max(0, end - history.takeCount), end).reverse()
      }
      // Single root-to-leaf seek uses at most ~2 * log2(N) comparisons;
      // root re-seeking per item uses ~k * 10+ comparisons (>600 at k=60).
      return {
        keys: slice,
        maxComparisons: 80,
      }
    },
    driver: (history, observe) => {
      if (history.tiedNanRemoval) {
        observe(`reach`, `tied-nan-removal`)
        const nanIdx = new BTreeIndex<number>(
          0,
          new PropRef([`score`]),
          `score`,
        )
        nanIdx.add(Number.NaN, { id: Number.NaN, score: 1 })
        nanIdx.add(2, { id: 2, score: 1 })
        nanIdx.remove(Number.NaN, { id: Number.NaN, score: 1 })
        const nanKeys = nanIdx.takeFromStart(1)

        // SameValueZero representative update for opposite-sign zero deletion:
        // insert -0 and 2 at the same rank, remove +0, both directions must return [2].
        const negZeroIdx = new BTreeIndex<number>(
          1,
          new PropRef([`score`]),
          `score`,
        )
        negZeroIdx.add(-0, { id: -0, score: 1 })
        negZeroIdx.add(2, { id: 2, score: 1 })
        negZeroIdx.remove(+0, { id: +0, score: 1 })
        const ascKeys = negZeroIdx.takeFromStart(1)
        const descKeys = negZeroIdx.takeReversedFromEnd(1)
        const keys =
          JSON.stringify(nanKeys) === `[2]` &&
          JSON.stringify(ascKeys) === `[2]` &&
          JSON.stringify(descKeys) === `[2]`
            ? [2]
            : [...nanKeys, ...ascKeys, ...descKeys]
        observe(`result`, { keys, comparisons: 0 } satisfies BTreeTakeWorkObs)
        return
      }
      observe(
        `reach`,
        history.reversed
          ? history.fromOffset === null
            ? `desc-from-end`
            : `desc-from-cursor`
          : history.fromOffset === null
            ? `asc-from-start`
            : `asc-from-cursor`,
      )
      let comparisons = 0
      let counting = false
      const index = new BTreeIndex<number>(0, new PropRef([`score`]), `score`, {
        compareFn: (a: number, b: number) => {
          if (counting) comparisons++
          return a - b
        },
      })
      for (let i = 1; i <= history.size; i++) {
        index.add(i, { id: i, score: i })
      }
      counting = true
      let keys: Array<number>
      if (!history.reversed) {
        keys =
          history.fromOffset === null
            ? index.takeFromStart(history.takeCount)
            : index.take(history.takeCount, history.fromOffset)
      } else {
        keys =
          history.fromOffset === null
            ? index.takeReversedFromEnd(history.takeCount)
            : index.takeReversed(
                history.takeCount,
                history.size - history.fromOffset + 1,
              )
      }
      counting = false
      observe(`result`, { keys, comparisons } satisfies BTreeTakeWorkObs)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(`result`, `missing result`, `btree take keys`)
      }
      const actual = entry.value as BTreeTakeWorkObs
      if (JSON.stringify(actual.keys) !== JSON.stringify(expected.keys)) {
        return violation(
          `result.keys`,
          `expected keys ${JSON.stringify(expected.keys.slice(0, 5))}, got ${JSON.stringify(actual.keys.slice(0, 5))}`,
          `btree take keys`,
        )
      }
      if (actual.comparisons > expected.maxComparisons) {
        return violation(
          `result.comparisons`,
          `expected at most ${expected.maxComparisons} comparisons, observed ${actual.comparisons}`,
          `btree take sequential work`,
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects wrong returned keys`,
        history: { constructed: `ascending take after cursor` },
        law: `btree take keys`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: { ...(entry.value as BTreeTakeWorkObs), keys: [-1] },
                }
              : entry,
          ),
      },
      {
        name: `rejects root re-seek per returned key`,
        history: { constructed: `ascending take after cursor` },
        law: `btree take sequential work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as BTreeTakeWorkObs),
                    comparisons: 1000,
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
