/**
 * # Compiled lazy-join demand presence and caller isolation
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
 *
 * ## Independent model
 *
 * The model is a plain `Map<number, string | null>` of active row IDs to their
 * current join key. Each generated step applies a batch of row upserts,
 * retractions, or same-key updates to both the model and the compiled D2 graph,
 * then compares the observed `setDemand` snapshot against the model's active
 * non-null keys.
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
} from '../../oracle-assertion-adapter.js'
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

type History = [`left` | `right`, Array<DemandStep>]

async function runCompiledDemandHistory(
  joinType: `left` | `right`,
  steps: ReadonlyArray<DemandStep>,
  reach: (state: string) => void,
  recordDemand: (keys: Array<unknown>) => Array<unknown> = (keys) => keys,
): Promise<void> {
  const source = (id: string) =>
    createCollection<Record<string, unknown>>({
      id,
      getKey: ({ id: key }) => Number(key),
      sync: { sync: () => {} },
    })
  const left = source(`oracle-demand-left`)
  const right = source(`oracle-demand-right`)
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
  for (const state of Object.values(callbacks)) {
    state.setDemand = (_plan, keys) => {
      lastObserved = recordDemand([...keys])
      // Hostile public caller mutates the Set it received.
      keys.clear()
    }
  }
  pipeline.pipe(output(() => {}))
  graph.finalize()

  const input = joinType === `right` ? rightInput : leftInput
  const model = new Map<number, Row>()
  let rev = 0

  try {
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
        if (existing.key !== null) {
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
      lastObserved = undefined
      input.sendData(batch)
      graph.run()

      const expected = new Set<string>()
      for (const row of model.values()) {
        if (row.key !== null) expected.add(row.key)
      }
      oracleAssertion(`compiled-demand.keys`, () => {
        expect(lastObserved).toBeDefined()
        expect(new Set(lastObserved)).toEqual(expected)
      })
    }
  } finally {
    await left.cleanup()
    await right.cleanup()
  }
}

describe(`compiled lazy demand oracle`, () => {
  oracleProperty<
    History,
    Verdict,
    { joinType: `left` | `right`; steps: Array<DemandStep> }
  >({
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
      arbitrary: fc.tuple(
        fc.constantFrom<`left` | `right`>(`left`, `right`),
        fc.array(stepArb, { minLength: 1, maxLength: 24 }),
      ),
      runs: 60,
      fixedSeeds: [20261213],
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
          build: ([joinType, steps]) => [
            joinType,
            [
              { kind: `upsert`, id: 1, key: `a` },
              { kind: `same-key-update`, id: 1 },
              { kind: `retract-and-reinsert`, id: 1, key: `a` },
              { kind: `upsert`, id: 1, key: `b` },
              { kind: `shared-key-batch`, id: 2, key: `a` },
              ...steps,
            ],
          ],
        },
      ],
    },
    resolve: ([joinType, steps]) => ({ joinType, steps }),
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
            runCompiledDemandHistory(
              plan.joinType,
              plan.steps,
              () => {},
              () => [],
            ),
          ),
      },
    ],
  })
})
