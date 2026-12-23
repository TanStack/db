/**
 * Provider response, acceptance and application are independent boundaries.
 * LoadSubsetFn and LoadSubsetOptions.signal in db/src/types.ts require success
 * to await every establishing receipt; cancellation preserves earlier accepted
 * writes without acquiring the surviving peer's future receipt obligations.
 *
 * The grammar has deliver, accept, apply and abort actions. Enabled actions
 * depend only on authored facts/establishment edges, not pages or a sync queue.
 * Choices select legal topological orders. Actual Collection commit receipts
 * and real optimistic transactions implement acceptance/application separation.
 * The same LazyReceiptModel used by the native receiver judges caller outcomes.
 * A constructive prefix guarantees acceptance before provider completion,
 * partial application before another acceptance, and cancellation before a
 * peer-only batch. Random legal suffixes explore neighboring orders.
 * Limits: six stable disjoint facts, two shared callers, one independent peer,
 * finite responses/batches, and no cleanup abandonment in this receiver.
 *
 * ```ts
 * source._sync.loadSubset({ limit, signal })                        // → a promise that settles after every establishing receipt, or rejects once its signal aborts
 * operations.commit()                                               // → true when applied at once, else a receipt that carries its acceptance moment
 * createTransaction({ mutationFn }).mutate(() => source.insert(row)) // → holds an accepted receipt's application until the transaction settles
 * ```
 */
import fc from 'fast-check'
import { expect } from 'vitest'
import { createCollection, createTransaction } from '@tanstack/db'
import { withTestCleanup } from '../../convex-db-collection/tests/helpers'
import { LazyReceiptModel } from '../../convex-db-collection/tests/lazy-paging-receipt-model'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter'
import { oracleProperty } from './oracle-property'
import { rejectsAs } from './calibration-rejection'
import type { SyncAppliedReceipt, SyncConfig } from '@tanstack/db'

type AssertionHistory<T> = T extends fc.Arbitrary<infer H> ? H : never
type AssertionReach = {
  beginHistory: () => void
  reach: (state: string) => void
}

type Row = { id: string }
const gate = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const drain = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
type Action =
  { type: `deliver` | `accept`; index: number } | { type: `apply` | `abort` }
type Fault = `none` | `borrow-peer` | `first-only` | `premature-inflight-cancel`

async function runInterleaving(
  h: {
    responses: number
    batches: number
    choices: Array<number>
    cancelAt: number
    constructive: boolean
    uncancelable: boolean
  },
  fault: Fault = process.env.CONVEX_LAZY_INTERLEAVING_FAULT ===
  `premature-inflight-cancel`
    ? `premature-inflight-cancel`
    : `none`,
) {
  const model = new LazyReceiptModel()
  const facts = Array.from({ length: 6 }, (_, i) => `fact${i}`)
  const responses = Array.from({ length: h.responses }, (_response, i) =>
    facts.filter((_fact, j) => j % h.responses === i),
  )
  const partitions = Array.from({ length: h.batches }, (_batch, i) =>
    facts.filter((_fact, j) => j % h.batches === i),
  )
  const available = new Set<string>()
  const delivered = new Set<number>()
  const accepted = new Set<number>()
  const applied = new Set<number>()
  const allAccepted = gate()
  const canceled = gate()
  const receiptSets: Record<string, Array<SyncAppliedReceipt>> = {
    a: [],
    c: [],
    peer: [],
  }
  const outcomes = new Map<string, `success` | `canceled`>()
  const failures: Array<unknown> = []
  let operations!: Parameters<SyncConfig<Row>[`sync`]>[0]
  let aborted = false
  let baselineFinished = false
  let actionNumber = 0
  const trace: Array<string> = []
  const reaches = new Set<string>()
  const controller = new AbortController()
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (controls) => {
        operations = controls
        controls.markReady()
        return {
          loadSubset: (request) => {
            const id =
              request.limit === 1 ? `peer` : request.limit === 2 ? `a` : `c`
            return (
              id === `peer`
                ? Promise.resolve()
                : id === `a` &&
                    (!h.uncancelable || fault === `premature-inflight-cancel`)
                  ? Promise.race([allAccepted.promise, canceled.promise])
                  : allAccepted.promise
            ).then(async () => {
              const owed =
                fault === `borrow-peer` && id === `a`
                  ? receiptSets.peer!
                  : fault === `first-only` && id === `a`
                    ? receiptSets.a!.slice(0, 1)
                    : receiptSets[id]!
              await Promise.all(owed)
              if (request.signal?.aborted)
                throw Object.assign(new Error(`canceled`), {
                  name: `AbortError`,
                })
            })
          },
        }
      },
    },
  })
  source.startSyncImmediate()
  const load = (
    id: string,
    limit: number,
    required: Array<string>,
    signal?: AbortSignal,
  ) => {
    model.acquire(id, required)
    if (id === `a` && h.uncancelable) model.initiate(id, `baseline`)
    const result = source._sync.loadSubset({ limit, signal })
    void Promise.resolve(result).then(
      () => {
        outcomes.set(id, `success`)
        try {
          model.observe(id, `success`)
        } catch (error) {
          failures.push(error)
        }
      },
      (error: unknown) => {
        const outcome =
          error instanceof Error && error.name === `AbortError`
            ? `canceled`
            : `rejected`
        if (outcome !== `rejected`) outcomes.set(id, outcome)
        try {
          model.observe(id, outcome)
        } catch (failure) {
          failures.push(failure)
        }
      },
    )
  }
  const commit = (
    id: string,
    values: Array<string>,
    owners: Array<string>,
    index?: number,
  ) => {
    operations.begin()
    for (const fact of values)
      operations.write({ type: `insert`, value: { id: fact } })
    const receipt = operations.commit()
    model.accept(id, values, owners)
    for (const owner of owners) receiptSets[owner]!.push(receipt)
    const application = () => {
      try {
        oracleAssertion(
          `collection-load-interleaving-oracle.property.test.ts:173:toBe`,
          () =>
            expect(
              values.every((fact) => source.base.has(fact)),
              `receipt before base visibility`,
            ).toBe(true),
        )
        model.apply(id)
        if (index !== undefined) applied.add(index)
      } catch (error) {
        failures.push(error)
      }
    }
    if (receipt === true) application()
    else
      void receipt.then(application, (error: unknown) => failures.push(error))
  }
  let held: { release: () => void; persisted: Promise<unknown> } | undefined
  const hold = () => {
    const pending = gate()
    const transaction = createTransaction({ mutationFn: () => pending.promise })
    transaction.mutate(() => source.insert({ id: `overlay-${actionNumber}` }))
    held = {
      release: pending.resolve,
      persisted: transaction.when('settled'),
    }
  }
  const release = async () => {
    if (!held) return
    const pending = held
    held = undefined
    pending.release()
    await pending.persisted
    await drain()
  }
  const checkpoint = () => {
    if (failures.length) throw failures[0]
    // Independent provider facts also constrain the applied source base.
    for (const row of source.base.values())
      oracleAssertion(
        `collection-load-interleaving-oracle.property.test.ts:209:toBe`,
        () =>
          expect(
            row.id === `peer` || available.has(row.id),
            `undelivered source fact`,
          ).toBe(true),
      )
  }
  const act = async (action: Action) => {
    actionNumber++
    trace.push(`${action.type}${`index` in action ? action.index : ``}`)
    switch (action.type) {
      case `deliver`:
        delivered.add(action.index)
        for (const fact of responses[action.index]!) available.add(fact)
        break
      case `accept`: {
        const owners = aborted && !h.uncancelable ? [`c`] : [`a`, `c`]
        commit(
          `batch${action.index}`,
          partitions[action.index]!,
          owners,
          action.index,
        )
        accepted.add(action.index)
        if (delivered.size < responses.length)
          reaches.add(`accept-before-last-response`)
        if (aborted) reaches.add(`peer-accept-after-abort`)
        if (aborted && h.uncancelable)
          reaches.add(`uncancelable-accept-after-abort`)
        break
      }
      case `apply`:
        await release()
        if (accepted.size < partitions.length) {
          reaches.add(`apply-before-next-accept`)
          hold()
        }
        break
      case `abort`:
        model.abort(`a`)
        aborted = true
        controller.abort()
        canceled.resolve()
        if (applied.size < accepted.size) reaches.add(`abort-with-held-receipt`)
        if (
          h.uncancelable &&
          applied.size === accepted.size &&
          accepted.size < partitions.length
        )
          reaches.add(`abort-with-only-inflight-work`)
        break
    }
    if (accepted.size === partitions.length && aborted) {
      if (h.uncancelable && !baselineFinished) {
        model.finish(`a`, `baseline`)
        baselineFinished = true
      }
      allAccepted.resolve()
    }
    await drain()
    checkpoint()
  }
  await withTestCleanup(
    async () => {
      load(`peer`, 1, [`peer`])
      commit(`peer-batch`, [`peer`], [`peer`])
      load(`a`, 2, facts, controller.signal)
      load(`c`, 3, facts)
      hold()
      if (h.constructive) {
        // Same fact partition for this prefix; the generated suffix and the
        // second profile vary response/batch cardinalities independently.
        await act({ type: `deliver`, index: 0 })
        await act({ type: `accept`, index: 0 })
        await act({ type: `apply` })
        if (h.cancelAt === 1) await act({ type: `abort` })
        await act({ type: `deliver`, index: 1 })
        await act({ type: `accept`, index: 1 })
        if (!aborted) await act({ type: `abort` })
      }
      // Every action consumes one previously outstanding delivery/acceptance,
      // cancellation, or actual application. This finite scheduler needs no
      // artificial bound on provider calls or knowledge of a production queue.
      while (
        delivered.size < responses.length ||
        accepted.size < partitions.length ||
        applied.size < accepted.size ||
        !aborted
      ) {
        const enabled: Array<Action> = []
        for (let i = 0; i < responses.length; i++)
          if (!delivered.has(i)) enabled.push({ type: `deliver`, index: i })
        for (let i = 0; i < partitions.length; i++)
          if (
            !accepted.has(i) &&
            partitions[i]!.every((fact) => available.has(fact))
          )
            enabled.push({ type: `accept`, index: i })
        if (applied.size < accepted.size) enabled.push({ type: `apply` })
        if (
          !aborted &&
          accepted.size >= Math.min(h.cancelAt, partitions.length)
        )
          enabled.push({ type: `abort` })
        if (!enabled.length)
          throw new Error(
            `illegal authored receipt schedule ${trace.join(`,`)}`,
          )
        const choice = h.choices[actionNumber % h.choices.length]!
        await act(enabled[choice % enabled.length]!)
      }
      await release()
      await drain()
      checkpoint()
      oracleAssertion(
        `collection-load-interleaving-oracle.property.test.ts:321:toBe`,
        () => expect(outcomes.get(`a`)).toBe(`canceled`),
      )
      oracleAssertion(
        `collection-load-interleaving-oracle.property.test.ts:322:toBe`,
        () => expect(outcomes.get(`c`)).toBe(`success`),
      )
      oracleAssertion(
        `collection-load-interleaving-oracle.property.test.ts:323:toBe`,
        () => expect(outcomes.get(`peer`)).toBe(`success`),
      )
      model.complete()
    },
    () => release(),
    () => source.cleanup(),
  )
  return reaches
}

const convex_lazy_interleavingHistory = fc.record({
  responses: fc.integer({ min: 1, max: 3 }),
  batches: fc.integer({ min: 2, max: 3 }),
  choices: fc.array(fc.nat({ max: 100 }), {
    minLength: 1,
    maxLength: 24,
  }),
  cancelAt: fc.integer({ min: 1, max: 3 }),
  uncancelable: fc.boolean(),
})
// This existing helper retains the independent reference, production lifecycle,
// comparison cuts and assertions. The native adapter only transports its judgment.
async function convex_lazy_interleavingJudgment(
  h: AssertionHistory<typeof convex_lazy_interleavingHistory>,
  reach: AssertionReach,
) {
  reach.beginHistory()
  await runInterleaving({
    ...h,
    responses: 3,
    batches: 3,
    constructive: true,
    uncancelable: false,
    cancelAt: 2,
  })
  const observed = await runInterleaving({
    ...h,
    responses: 3,
    batches: 3,
    constructive: true,
    uncancelable: true,
    cancelAt: 2,
  })
  const early = await runInterleaving({
    ...h,
    responses: 3,
    batches: 3,
    constructive: true,
    uncancelable: true,
    cancelAt: 1,
  })
  await runInterleaving({ ...h, constructive: false })
  for (const state of [
    `accept-before-last-response`,
    `apply-before-next-accept`,
    `abort-with-held-receipt`,
    `peer-accept-after-abort`,
    `uncancelable-accept-after-abort`,
    `abort-with-only-inflight-work`,
  ] as const) {
    oracleAssertion(
      `collection-load-interleaving-oracle.property.test.ts:380:toBe`,
      () => expect(observed.has(state) || early.has(state)).toBe(true),
    )
    reach.reach(state)
  }
}

oracleProperty({
  id: `convex.lazy-interleaving`,
  owns: [
    'src/collection/sync.ts#CollectionSyncManager.loadSubset',
    'src/collection/sync.ts#CollectionSyncManager.callLoadSubset',
    'src/collection/sync.ts#CollectionSyncManager.enterSync',
    'src/sync-receipt.ts#withAcceptedReceipt',
  ],
  law: {
    statement: `generates legal response/receipt/application/cancellation interleavings`,
    authority: `docs/collections/convex-collection.md; the existing model and contract stated above and named in docs/contributing/oracle-coverage.md.`,
    limits: `The unchanged bounded grammar, receiving paths and observation cuts described above; registration migration adds no product coverage.`,
  },
  histories: {
    arbitrary: convex_lazy_interleavingHistory,
    runs: 60,
    fixedSeeds: [20261027],
    states: [
      `accept-before-last-response`,
      `apply-before-next-accept`,
      `abort-with-held-receipt`,
      `peer-accept-after-abort`,
      `uncancelable-accept-after-abort`,
      `abort-with-only-inflight-work`,
    ] as const,
    // The fault calibrations below corrupt these authored interleavings: the
    // premature in-flight cancellation needs the cancel at the first response.
    fixed: [
      {
        name: `three responses and batches, cancel at the second`,
        history: {
          responses: 3,
          batches: 3,
          choices: [0],
          cancelAt: 2,
          uncancelable: true,
        },
      },
      {
        name: `three responses and batches, cancel at the first`,
        history: {
          responses: 3,
          batches: 3,
          choices: [0],
          cancelAt: 1,
          uncancelable: true,
        },
      },
    ],
    constructed: [
      {
        name: `existing constructive history`,
        enters: [
          `accept-before-last-response`,
          `apply-before-next-accept`,
          `abort-with-held-receipt`,
          `peer-accept-after-abort`,
          `uncancelable-accept-after-abort`,
          `abort-with-only-inflight-work`,
        ] as const,
        build: (generated) => generated,
      },
    ],
  },
  resolve: (generated) => ({ history: generated }),
  model: recordedAssertionJudgment,
  check: forwardAssertionJudgment,
  driver: async (plan, observe) =>
    recordAssertionJudgment(`convex.lazy-interleaving`, plan, observe, () =>
      convex_lazy_interleavingJudgment(plan.history, {
        beginHistory: () => {},
        reach: (state) => observe(`reach`, state),
      }),
    ),
  calibrations: (
    [`borrow-peer`, `first-only`, `premature-inflight-cancel`] as const
  ).map((fault) => ({
    name: `rejects ${fault} under interleaving`,
    law: `convex.lazy-interleaving`,
    driver: async (
      plan: {
        history: AssertionHistory<typeof convex_lazy_interleavingHistory>
      },
      observe: (checkpoint: string, value: unknown) => void,
    ) =>
      recordAssertionJudgment(`convex.lazy-interleaving`, plan, observe, () =>
        rejectsAs(
          `collection-load-interleaving-oracle.property.test.ts:414:toThrow`,
          () => runInterleaving({ ...plan.history, constructive: true }, fault),
          (failure) =>
            expect(() => {
              throw failure
            }).toThrow(/receipt (law|model)/),
        ),
      ),
  })),
  timeout: 60000,
})
