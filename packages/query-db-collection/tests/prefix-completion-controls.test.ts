// Ordinary instrument controls. These are not product-oracle judgments.
import { afterEach, expect, it, vi } from 'vitest'
import {
  compareAt,
  observeComparison,
  recordedComparison,
  rejectAt,
} from '../../db/tests/query/ordered-comparison-oracle'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createPrefixCompletion } from './refetch-prefix-completion'
import type { Observation } from '../../db/tests/oracle-property'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
const idle = () => ({
  sourceLoading: false,
  windowLoading: false,
  sourceSubscribers: 1,
  windowSubscribers: 1,
  queries: [{ fetchStatus: `idle`, status: `success`, hasPromise: true }],
})
function host() {
  const trace: Array<Observation> = []
  const completion = createPrefixCompletion((checkpoint, value) =>
    trace.push({ checkpoint, value }),
  )
  return { completion, trace }
}

it(`returns literal true without replacing the original result`, () => {
  const { completion } = host()
  let calls = 0
  expect(
    completion.result(`source applied`, () => {
      calls++
      return true
    }),
  ).toBe(true)
  expect(calls).toBe(1)
  expect(completion.snapshot().results[0]?.outcome).toBe(`fulfilled`)
})
it(`returns the exact original Promise and records its fulfillment`, async () => {
  const { completion } = host()
  const original = Promise.resolve(`original`)
  expect(completion.result(`provider`, () => original)).toBe(original)
  await original
  expect(completion.snapshot().results[0]?.outcome).toBe(`fulfilled`)
})
it(`preserves a synchronous thrown value by identity`, () => {
  const { completion } = host()
  const supplied = new Error(`original throw`)
  let caught: unknown
  try {
    completion.result(`adapter`, () => {
      throw supplied
    })
  } catch (error) {
    caught = error
  }
  expect(caught).toBe(supplied)
  expect(completion.snapshot().results[0]?.error).toBe(supplied)
})
it(`preserves the rejected Promise and rejection value by identity`, async () => {
  const { completion } = host()
  const supplied = new Error(`original rejection`)
  const original = Promise.reject(supplied)
  expect(completion.result(`source applied`, () => original)).toBe(original)
  await expect(original).rejects.toBe(supplied)
  expect(completion.snapshot().results[0]?.error).toBe(supplied)
})
it(`establishes a completed cut without requiring a report`, async () => {
  const { completion, trace } = host()
  completion.startClock(idle, () => [])
  await completion.operation(`utils refetch`, () => Promise.resolve())
  expect(completion.snapshot().notifications).toEqual([])
  expect(
    trace.some(
      (entry) =>
        entry.checkpoint === `diagnostic prefix completed utils refetch`,
    ),
  ).toBe(true)
})
it(`drains a target timeout that registers and fulfills original child work`, async () => {
  const { completion, trace } = host()
  completion.startClock(idle, () => [])
  await completion.operation(
    `public work`,
    () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          completion.result(
            `child source applied`,
            () => new Promise<void>((done) => setTimeout(done, 0)),
          )
          resolve()
        }, 0)
      }),
  )
  expect(
    completion.snapshot().results.every((fact) => fact.outcome === `fulfilled`),
  ).toBe(true)
  expect(completion.snapshot().timers).toBe(0)
  expect(
    trace.some(
      (entry) => entry.checkpoint === `diagnostic prefix completed public work`,
    ),
  ).toBe(true)
})
it(`refuses a pending original provider result`, async () => {
  const { completion, trace } = host()
  completion.result(`provider`, () => new Promise<void>(() => {}))
  completion.startClock(idle, () => [])
  await expect(completion.checkpoint(`provider pending`)).rejects.toThrow(
    `did not establish`,
  )
  expect(
    trace.some((entry) =>
      entry.checkpoint.startsWith(`diagnostic prefix completed`),
    ),
  ).toBe(false)
})
it(`refuses an accepted operation whose original applied receipt is pending`, async () => {
  const { completion, trace } = host()
  completion.result(`source applied`, () => new Promise<void>(() => {}))
  completion.startClock(idle, () => [])
  await expect(completion.checkpoint(`applied pending`)).rejects.toThrow(
    `did not establish`,
  )
  expect(
    trace.some((entry) =>
      entry.checkpoint.startsWith(`diagnostic prefix completed`),
    ),
  ).toBe(false)
})
it(`refuses a currently fetching Query with its original promise pending`, async () => {
  const { completion } = host()
  const original = new Promise<void>(() => {})
  completion.startClock(
    () => ({
      ...idle(),
      queries: [
        { fetchStatus: `fetching`, status: `pending`, hasPromise: true },
      ],
    }),
    () => [original],
  )
  await expect(completion.checkpoint(`query pending`)).rejects.toThrow(
    `did not establish`,
  )
})
it.each([`sourceLoading`, `windowLoading`] as const)(
  `refuses the public loading flag %s`,
  async (flag) => {
    const { completion } = host()
    completion.startClock(
      () => ({ ...idle(), [flag]: true }),
      () => [],
    )
    await expect(completion.checkpoint(`loading`)).rejects.toThrow(
      `did not establish`,
    )
  },
)
it(`refuses a called notification whose delivery is still queued`, async () => {
  const { completion } = host()
  completion.startClock(idle, () => [])
  completion.invalidate(() => {})
  await expect(completion.checkpoint(`notification pending`)).rejects.toThrow(
    `did not establish`,
  )
})
it(`does not certify a final host turn that registers new pending work`, async () => {
  const { completion, trace } = host()
  completion.startClock(idle, () => [])
  const originalTurn = vi.runAllTimersAsync.bind(vi)
  let turns = 0
  vi.spyOn(vi, `runAllTimersAsync`).mockImplementation(async () => {
    const originalResult = await originalTurn()
    if (++turns === 2)
      completion.result(
        `late source applied`,
        () => new Promise<void>(() => {}),
      )
    return originalResult
  })
  await expect(completion.checkpoint(`late work`)).rejects.toThrow(
    `did not establish`,
  )
  expect(turns).toBeGreaterThanOrEqual(3)
  expect(
    trace.some((entry) =>
      entry.checkpoint.startsWith(`diagnostic prefix completed`),
    ),
  ).toBe(false)
})
it(`keeps a mixed comparison and cleanup aggregate unqualified before recording`, async () => {
  const input = {}
  const trace: Array<Observation> = []
  const primary = new Error(`original missing prefix`)
  const secondary = new Error(`original cleanup rejection`)
  let aggregate: unknown
  let caught: unknown
  try {
    await observeComparison(
      input,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      () => {
        try {
          rejectAt(`source cache prefix actual cut`, primary, `source prefix`)
        } catch (error) {
          aggregate = new AggregateError(
            [error, secondary],
            `refetch prefix law and cleanup failed`,
            { cause: error },
          )
          throw aggregate
        }
      },
    )
  } catch (error) {
    caught = error
  }
  expect(caught).toBe(aggregate)
  expect((caught as AggregateError).cause).toBe(primary)
  expect((caught as AggregateError).errors[1]).toBe(secondary)
  const verdict = recordedComparison(input, trace)
  // No recorded envelope exists yet. Neutral pass leaves the original
  // mixed driver error unqualified; it does not accept that driver failure.
  expect(trace).toEqual([])
  expect(verdict).toEqual({ kind: `pass` })
})

it(`retains a recorded native assertion before actual outer cleanup fails`, async () => {
  const input = {}
  const trace: Array<Observation> = []
  const order: Array<string> = []
  const cut = `source cache prefix actual cut`
  const secondary = new Error(`original outer cleanup rejection`)
  let primary: Error | undefined
  let caught: unknown
  try {
    await withOracleCleanup(
      () =>
        observeComparison(
          input,
          (checkpoint, value) => {
            order.push(`comparison recorded`)
            trace.push({ checkpoint, value })
          },
          () => {
            try {
              compareAt(cut, () =>
                expect(`actual prefix`).toEqual(`expected prefix`),
              )
            } catch (error) {
              // Only the real matcher assertion is semantic. An arbitrary
              // runtime failure must keep the existing unmarked error path.
              if (!(error instanceof Error) || error.name !== `AssertionError`)
                throw error
              primary = error
              rejectAt(cut, error, `source prefix`)
            }
          },
        ),
      [
        () => {
          order.push(`cleanup`)
          throw secondary
        },
      ],
    )
  } catch (error) {
    caught = error
  }
  expect(primary?.name).toBe(`AssertionError`)
  expect(caught).toBeInstanceOf(AggregateError)
  const aggregate = caught as AggregateError
  expect(aggregate.cause).toBe(primary)
  expect(aggregate.errors).toHaveLength(2)
  expect(aggregate.errors[0]).toBe(primary)
  expect(aggregate.errors[1]).toBe(secondary)
  expect(order).toEqual([`comparison recorded`, `cleanup`])
  const verdict = recordedComparison(input, trace)
  expect(verdict.kind).toBe(`violation`)
  if (verdict.kind === `violation`) {
    expect(verdict.law).toBe(`source prefix at ${cut}`)
    expect(verdict.checkpoint).toBe(cut)
    // Recording predates the later AggregateError. Its original primary
    // cause remains distinct from the outer cleanup/driver error.
    expect(verdict.cause).toBe(primary)
  }
})
