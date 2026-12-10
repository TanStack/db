import { expect, it } from 'vitest'
import {
  causalOutageFaultHooks,
  recordCausalOutageBody,
} from './electric-causal-outage-recording'
import { createCausalOutageObservations } from './electric-causal-outage-observations'
import type {
  CausalOutageCut,
  CausalOutageHealthEvent,
} from '../../electric-db-collection/tests/electric-causal-outage-oracle'

// Receiving-mechanics controls only. Real source, SDK and SQLite faults are
// calibrations of the shared causal outage property, rather than these fixtures.
function fixture() {
  const facts: Omit<CausalOutageCut, `phase` | `healthEvents` | `durableRows`> =
    {
      rows: [{ id: 1, label: `initial` }],
      status: `ready`,
      terminalError: false,
      frame: {
        present: true,
        value: `A`,
        at: 11,
        entries: [{ value: `A`, at: 11 }],
      },
      reports: [`A`],
      failuresRejected: { A: 5, B: 0 },
      laterFailuresProcessed: 0,
      holdEntered: false,
      optimisticPersisting: false,
      u1Received: false,
      u1Framing: [],
      u2Received: false,
    }
  let listener: (() => void) | undefined
  let stopped = false
  const host = {
    publicSnapshot: () => structuredClone(facts),
    healthSnapshot: (): CausalOutageHealthEvent => structuredClone(facts),
    subscribeHealth: (record: () => void) => {
      listener = record
      return () => {
        stopped = true
      }
    },
    readDurable: async () => [...facts.rows],
  }
  return { host, facts, announce: () => listener?.(), stopped: () => stopped }
}

it(`keeps public facts and announcements when their following durable read fails`, async () => {
  const receiving = fixture()
  const result = await recordCausalOutageBody(
    {
      ...receiving.host,
      readDurable: async () => {
        throw new Error(`durable read failed`)
      },
    },
    async (sample) => {
      receiving.announce()
      await sample(`outage A`)
    },
  )
  expect(result.trace).toMatchObject([
    {
      phase: `outage A`,
      frame: receiving.facts.frame,
      healthEvents: [{ frame: receiving.facts.frame }],
    },
  ])
  expect(result.trace[0]?.durableRows).toBeUndefined()
  expect(result.bodyFailure).toContain(`durable read failed`)
  expect(receiving.stopped()).toBe(true)
})

it(`keeps trailing announcements when the receiving body later throws`, async () => {
  const receiving = fixture()
  const result = await recordCausalOutageBody(
    receiving.host,
    async (sample) => {
      await sample(`outage A`)
      receiving.facts.frame = { present: false, entries: [] }
      receiving.announce()
      throw new Error(`later body failed`)
    },
  )
  expect(result.trace).toMatchObject([
    { phase: `outage A`, durableRows: receiving.facts.rows },
  ])
  expect(result.tail).toMatchObject({
    phase: `U1 held`,
    healthEvents: [{ frame: { present: false, entries: [] } }],
  })
  expect(result.bodyFailure).toContain(`later body failed`)
})

it(`retains the final public cut before an actual completed read's post-read fault`, async () => {
  const receiving = fixture()
  let reads = 0
  const result = await recordCausalOutageBody(
    {
      ...receiving.host,
      readDurable: async () => {
        reads++
        return [...receiving.facts.rows]
      },
      afterRead: (phase) => {
        if (phase === `U2 applied`) throw new Error(`after completed read`)
      },
    },
    async (sample) => {
      for (const phase of [
        `outage A`,
        `U1 held`,
        `later failures`,
        `U1 applied`,
        `U2 applied`,
      ] as const)
        await sample(phase)
    },
  )
  expect(reads).toBe(5)
  expect(result.trace).toHaveLength(5)
  expect(result.trace[4]?.durableRows).toBeUndefined()
  expect(result.bodyFailure).toContain(`after completed read`)
  expect(result.bodyFailure).toContain(`after U2 applied public/source capture`)
})

it(`retains unsubscribe failure beside the recorded body failure`, async () => {
  const receiving = fixture()
  const result = await recordCausalOutageBody(
    {
      ...receiving.host,
      subscribeHealth: () => () => {
        throw new Error(`unsubscribe failed`)
      },
    },
    async (sample) => {
      await sample(`outage A`)
      throw new Error(`body failed first`)
    },
  )
  expect(result.bodyFailure).toContain(`body failed first`)
  expect(result.cleanupErrors.join(` `)).toContain(`unsubscribe failed`)
})

it(`retains duplicate source receipts without substituting for the original held receipt`, async () => {
  const observed = createCausalOutageObservations({
    hold: `application`,
    laterFailures: 4,
    errorValues: `distinct`,
    paged: false,
    key: 1,
    label: `receipt control`,
  })
  observed.receipt(Promise.resolve(), [observed.initial])
  let release!: () => void
  const original = new Promise<void>((resolve) => {
    release = resolve
  })
  observed.u1Response(true)
  observed.receipt(original, [observed.older])
  observed.receipt(Promise.resolve(), [observed.older])
  await Promise.resolve()
  const held = observed.snapshot(null)
  expect(held.u1).toMatchObject({ id: 2, applied: `pending` })
  expect(held.receipts).toMatchObject([
    { id: 1 },
    { id: 2, applied: `pending` },
    { id: 3, applied: `fulfilled` },
  ])
  release()
  await observed.applied(`U1`)
  expect(observed.snapshot(null).u1).toMatchObject({
    id: 2,
    applied: `fulfilled`,
  })
})

it(`restores the real clock after transient-health calibration hooks`, () => {
  const originalNow = Date.now
  let mutations = 0
  const faults = causalOutageFaultHooks(`transient health`, () => {
    mutations++
  })
  try {
    expect(Date.now()).toBe(Date.now())
    faults.afterOutage()
    expect(mutations).toBe(1)
  } finally {
    faults.restoreClock()
  }
  expect(Date.now).toBe(originalNow)
})
