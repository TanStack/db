/**
 * # Compiled lazy-join demand presence and caller isolation
 *
 * This oracle owns the demand that a compiled left or right join reports for
 * its lazy side, and its rows when no handler is given, checked after each D2
 * graph step on the `setDemand` snapshot and the accumulated output rows. It
 * owns `src/query/compiler/joins.ts`.
 *
 * ```ts
 * compileQuery({ from, join: [{ type: 'left', from: lazy, on: eq(left.key, right.key) }] }, inputs, ..., callbacks)
 *   // → after each graph step, callbacks[sourceId].setDemand(keys) gets exactly the active side's non-null join keys
 *   // → a keys.clear() inside setDemand leaves later notifications unchanged
 *   // → without setDemand, over an empty lazy side: every active row with its values and multiplicity, and no opposite alias
 * ```
 *
 * When `compileQuery` compiles a left or right join, the active side's
 * non-null join keys define the demanded key set for the lazy joined source.
 * After each D2 graph step:
 *
 * 1. The demanded key set delivered to `callbacks[sourceId].setDemand` equals
 *    the exact set of non-null join keys currently present on the active side,
 *    including across same-key updates (`[-1, +1]` in one message) and
 *    multi-delta batches (`1 -> 0 -> 1`).
 * 2. Public `compileQuery` callers own the `Set<unknown>` passed to
 *    `setDemand`: mutating that `Set` (for example calling `keys.clear()`)
 *    never corrupts subsequent demand notifications.
 * 3. `setDemand` is optional. Without it, an outer join over an empty lazy
 *    side still publishes every active row, with its values and multiplicity.
 *    The opposite alias is absent, as the live-query guide specifies.
 *
 * ## Independent model
 *
 * The model is a plain `Map<number, Row>` of active row IDs to their current
 * values. Each generated step applies a batch of row upserts,
 * retractions, or same-key updates to both the model and the compiled D2 graph,
 * then compares the observed `setDemand` snapshot against the model's active
 * non-null keys.
 * The handler-free receiver instead accumulates weighted output rows and
 * compares them with the complete input Map after every batch. It freezes
 * expected values before graph execution and makes no output-order promise.
 */
import { D2, output } from '@tanstack/db-ivm'
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../../src/collection/index.js'
import { compileQuery } from '../../../src/query/compiler/index.js'
import { CollectionRef, Func, PropRef } from '../../../src/query/ir.js'
import { oracleProperty } from '../../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
  rethrowOracleFailure,
} from '../../oracle-assertion-adapter.js'
import { withOracleCleanup } from '../../oracle-cleanup.js'
import type { LazyCollectionCallbacks } from '../../../src/query/compiler/joins.js'
import type { Verdict } from '../../oracle-config.js'

type Row = { id: number; key: string | null; rev: number }
type DemandStep =
  | { kind: `upsert`; id: number; key: string | null }
  | { kind: `delete`; id: number }
  | { kind: `same-key-update`; id: number }
  | { kind: `retract-and-reinsert`; id: number; key: string }
  | { kind: `shared-key-batch`; id: number; key: string }

const keyArb = fc.constantFrom<string | null>(`a`, `b`, `c`, null)
const idArb = fc.integer({ min: 1, max: 4 })

const stepArb: fc.Arbitrary<DemandStep> = fc.oneof(
  fc.record({ kind: fc.constant(`upsert` as const), id: idArb, key: keyArb }),
  fc.record({ kind: fc.constant(`delete` as const), id: idArb }),
  fc.record({ kind: fc.constant(`same-key-update` as const), id: idArb }),
  fc.record({
    kind: fc.constant(`retract-and-reinsert` as const),
    id: idArb,
    key: fc.constantFrom(`a`, `b`, `c`),
  }),
  fc.record({
    kind: fc.constant(`shared-key-batch` as const),
    id: idArb,
    key: fc.constantFrom(`a`, `b`, `c`),
  }),
)

type History = {
  joinType: `left` | `right`
  steps: Array<DemandStep>
  prepared: boolean
}
type Plan = { joinType: `left` | `right`; steps: Array<DemandStep> }
type DriverOptions = {
  handler?: `mutating` | `absent`
  recordDemand?: (keys: Array<unknown>) => Array<unknown>
  recordRows?: (rows: Array<[string, number]>) => Array<[string, number]>
}

const historyArb = fc.record({
  joinType: fc.constantFrom<`left` | `right`>(`left`, `right`),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 24 }),
  prepared: fc.boolean(),
})

// Both maximum-length tails must reconstruct inside the arbitrary. Preparation
// is a separate input axis, so it never trims the last generated action.
const boundaryHistories = [false, true].map((prepared) => ({
  name: `${prepared ? `prepared` : `unprepared`} maximum-length tail`,
  history: {
    joinType: prepared ? (`right` as const) : (`left` as const),
    prepared,
    steps: Array.from({ length: 24 }, (_, index): DemandStep => ({
      kind: `upsert`,
      id: (index % 4) + 1,
      key: index % 3 === 0 ? null : `a`,
    })),
  },
}))

// Preparation adds the distinguishing transitions without consuming or
// truncating the bounded generated tail. Unprepared histories retain small
// and deletion-only inputs; both forms reconstruct through the same arbitrary.
const resolveHistory = ({ joinType, steps, prepared }: History): Plan => ({
  joinType,
  steps: prepared
    ? [
        { kind: `upsert`, id: 1, key: `a` },
        { kind: `same-key-update`, id: 1 },
        { kind: `retract-and-reinsert`, id: 1, key: `a` },
        { kind: `upsert`, id: 1, key: `b` },
        { kind: `shared-key-batch`, id: 2, key: `a` },
        ...steps,
      ]
    : steps,
})

async function runCompiledDemandHistory(
  joinType: `left` | `right`,
  steps: ReadonlyArray<DemandStep>,
  reach: (state: string) => void,
  options: DriverOptions = {},
): Promise<void> {
  const source = (id: string) =>
    createCollection<Record<string, unknown>>({
      id,
      getKey: ({ id: key }) => Number(key),
      sync: { sync: () => {} },
    })
  const left = source(`oracle-demand-left`)
  const right = source(`oracle-demand-right`)
  return withOracleCleanup(() => {
    const graph = new D2()
    const leftInput = graph.newInput<[number, Row]>()
    const rightInput = graph.newInput<[number, Row]>()
    const callbacks: Record<string, LazyCollectionCallbacks> = {}
    const lazySources = new Set<string>()
    const { pipeline } = compileQuery(
      {
        from: new CollectionRef(left, `left`),
        join: [
          {
            type: joinType,
            from: new CollectionRef(right, `right`),
            on: new Func(`eq`, [
              new PropRef([`left`, `key`]),
              new PropRef([`right`, `key`]),
            ]),
          },
        ],
      },
      { left: leftInput, right: rightInput },
      { [left.id]: left, [right.id]: right },
      {},
      callbacks,
      lazySources,
      {},
      () => {},
    )

    let lastObserved: Array<unknown> | undefined
    const withoutHandler = options.handler === `absent`
    for (const state of Object.values(callbacks)) {
      if (withoutHandler) continue
      state.setDemand = (_plan, keys) => {
        lastObserved = options.recordDemand?.([...keys]) ?? [...keys]
        // Hostile public caller mutates the Set it received.
        keys.clear()
      }
    }
    // The other input receives no rows. Preserve every emitted row and weight,
    // including negative or duplicate multiplicities a broken join could leave.
    const activeAlias = joinType === `left` ? `left` : `right`
    const missingAlias = joinType === `left` ? `right` : `left`
    const rows = new Map<string, number>()
    pipeline.pipe(
      output((data) => {
        for (const [[, [row]], weight] of data.getInner()) {
          const value = JSON.stringify({
            active: row[activeAlias],
            missing: row[missingAlias],
          })
          const nextWeight = (rows.get(value) ?? 0) + weight
          if (nextWeight === 0) rows.delete(value)
          else rows.set(value, nextWeight)
        }
      }),
    )
    graph.finalize()

    const input = joinType === `right` ? rightInput : leftInput
    const model = new Map<number, Row>()
    let rev = 0

    for (const step of steps) {
      const batch: Array<[[number, Row], number]> = []
      const existing = model.get(step.id)

      if (step.kind === `upsert`) {
        if (existing) batch.push([[existing.id, existing], -1])
        const next: Row = { id: step.id, key: step.key, rev: ++rev }
        model.set(step.id, next)
        batch.push([[next.id, next], 1])
      } else if (step.kind === `delete`) {
        if (!existing) continue
        model.delete(step.id)
        batch.push([[existing.id, existing], -1])
      } else if (step.kind === `same-key-update`) {
        if (!existing) continue
        const next: Row = { id: existing.id, key: existing.key, rev: ++rev }
        model.set(existing.id, next)
        batch.push([[existing.id, existing], -1], [[next.id, next], 1])
        if (!withoutHandler && existing.key !== null) {
          reach(`same-key update after caller Set.clear()`)
        }
      } else if (step.kind === `retract-and-reinsert`) {
        // Multi-delta batch on one key: retract existing (if any), insert, retract, reinsert.
        if (existing) batch.push([[existing.id, existing], -1])
        const temp: Row = { id: step.id, key: step.key, rev: ++rev }
        const finalRow: Row = { id: step.id, key: step.key, rev: ++rev }
        model.set(step.id, finalRow)
        batch.push(
          [[temp.id, temp], 1],
          [[temp.id, temp], -1],
          [[finalRow.id, finalRow], 1],
        )
        if (existing?.key === step.key) reach(`multi-delta same-key transition`)
      } else {
        // Two distinct rows enter one previously absent key in the same D2
        // message. The first delta, not a later delta for the same key, owns
        // the pre-batch presence used to decide whether demand changed.
        const keyWasAbsent = ![...model.values()].some(
          (row) => row.key === step.key,
        )
        const otherId = (step.id % 4) + 1
        const existingOther = model.get(otherId)
        if (existing) batch.push([[existing.id, existing], -1])
        if (existingOther) batch.push([[existingOther.id, existingOther], -1])
        const first: Row = { id: step.id, key: step.key, rev: ++rev }
        const second: Row = { id: otherId, key: step.key, rev: ++rev }
        model.set(step.id, first)
        model.set(otherId, second)
        batch.push([[first.id, first], 1], [[second.id, second], 1])
        if (keyWasAbsent) reach(`two rows enter one absent key in one batch`)
      }

      if (batch.length === 0) continue
      const expectedRows: Array<[string, number]> = [...model.values()].map(
        (row) => [JSON.stringify({ active: row }), 1],
      )
      lastObserved = undefined
      try {
        input.sendData(batch)
        graph.run()
      } catch (error) {
        rethrowOracleFailure(error)
        rejectAt(
          `compiled-demand.execution`,
          error instanceof Error
            ? error
            : new Error(`A legal compiled batch threw`, { cause: error }),
        )
      }

      if (withoutHandler) {
        if (
          model.size > 0 &&
          Object.values(callbacks).some(
            (state) =>
              (state.plans?.length ?? 0) > 0 && state.setDemand === undefined,
          )
        )
          reach(`${joinType} outer join without demand handler`)
        oracleAssertion(`compiled-demand.rows`, () => {
          const actualRows = [...rows]
          expect(
            new Map(options.recordRows?.(actualRows) ?? actualRows),
          ).toEqual(new Map(expectedRows))
        })
        continue
      }

      const expected = new Set<string>()
      for (const row of model.values()) {
        if (row.key !== null) expected.add(row.key)
      }
      oracleAssertion(`compiled-demand.keys`, () => {
        expect(lastObserved).toBeDefined()
        expect(new Set(lastObserved)).toEqual(expected)
      })
    }
  }, [() => left.cleanup(), () => right.cleanup()])
}

describe(`compiled lazy demand oracle`, () => {
  oracleProperty<History, Verdict, Plan>({
    id: `lazy-demand.compiled-presence`,
    law: {
      statement: `Public compileQuery setDemand callbacks observe the exact active non-null join keys across single- and multi-delta batches even when the callback mutates its received Set.`,
      authority: `compileQuery public LazyCollectionCallbacks.setDemand contract in packages/db/src/query/compiler/joins.ts`,
      limits: `Single-column left/right equi-joins with up to 4 active rows and string keys a/b/c or null. No undefined, numeric, Date or other key classes, or SubsetDemandController network scheduling.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    // Cached key membership also owes a deterministic work law. Public Set
    // identity and iteration order remain outside the membership comparison.
    work: { ratio: 1 },
    histories: {
      arbitrary: historyArb,
      runs: 60,
      fixedSeeds: [20261213],
      fixed: boundaryHistories,
      states: [
        `same-key update after caller Set.clear()`,
        `multi-delta same-key transition`,
        `two rows enter one absent key in one batch`,
      ],
      constructed: [
        {
          name: `same-key update and multi-delta transition with caller Set.clear()`,
          enters: [
            `same-key update after caller Set.clear()`,
            `multi-delta same-key transition`,
            `two rows enter one absent key in one batch`,
          ],
          build: (generated): History => ({ ...generated, prepared: true }),
        },
      ],
    },
    resolve: resolveHistory,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`compiled lazy demand`, plan, observe, () =>
        runCompiledDemandHistory(plan.joinType, plan.steps, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `a callback loses an active demand key`,
        history: {
          constructed: `same-key update and multi-delta transition with caller Set.clear()`,
        },
        law: `compiled lazy demand`,
        driver: (plan, observe) =>
          recordAssertionJudgment(`compiled lazy demand`, plan, observe, () =>
            runCompiledDemandHistory(plan.joinType, plan.steps, () => {}, {
              recordDemand: () => [],
            }),
          ),
      },
    ],
  })

  oracleProperty<History, Verdict, Plan>({
    id: `lazy-demand.optional-handler`,
    owns: [`src/query/compiler/joins.ts`],
    law: {
      statement: `A compiled left or right outer join without the optional setDemand handler preserves every active-side row and its multiplicity after each graph batch when the opposite input is empty.`,
      authority: `LazyCollectionCallbacks.setDemand? in packages/db/src/query/compiler/joins.ts; docs/guides/live-queries.md Basic Joins and isUndefined join example`,
      limits: `An intact callback record, one empty opposite input, at most four active row IDs, keys a/b/c or null, up to 24 generated steps and an optional five-step prelude. No callback-record mutation, acquisition scheduling or ordering promise.`,
    },
    histories: {
      arbitrary: historyArb,
      runs: 60,
      fixedSeeds: [20261213],
      fixed: boundaryHistories,
      states: [
        `left outer join without demand handler`,
        `right outer join without demand handler`,
      ],
      constructed: ([`left`, `right`] as const).map((joinType) => ({
        name: `${joinType} batches without a handler`,
        enters: [`${joinType} outer join without demand handler`],
        build: (generated: History): History => ({
          ...generated,
          joinType,
          prepared: true,
        }),
      })),
    },
    resolve: resolveHistory,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optional demand handler`, plan, observe, () =>
        runCompiledDemandHistory(
          plan.joinType,
          plan.steps,
          (state) => {
            if (state === `${plan.joinType} outer join without demand handler`)
              observe(`reach`, state)
          },
          { handler: `absent` },
        ),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `an outer join omits its active rows`,
        history: { constructed: `left batches without a handler` },
        law: `optional demand handler`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `optional demand handler`,
            plan,
            observe,
            () =>
              runCompiledDemandHistory(plan.joinType, plan.steps, () => {}, {
                handler: `absent`,
                recordRows: () => [],
              }),
          ),
      },
    ],
  })
})
