/**
 * This oracle owns a Supabase Collection's promise that its Realtime
 * subscription covers the active queries, checked on the live query rows
 * after each change commits and on the channels the provider holds. It owns
 * the production entries that each receiver passes as `owns`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row: collection }).where(({ row }) => lt(row.name, 'a')))
 *   // → a committed change that matches an active query reaches its rows, once Realtime coverage is joined
 *   // → the predecessor channel keeps its coverage until the replacement joins
 *   // → an obsolete replacement is retired, and sufficient joined coverage is reused
 *   // → a catch-all channel, when the provider cannot evaluate the predicate
 * ```
 *
 * The active queries determine the coverage a table's Realtime subscription
 * owes. Keep the old channel until replacement coverage is joined. Matching
 * deliveries are judged at publication cuts after the change commits.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import type { OraclePropertyOptions } from '../../db/tests/oracle-property'

// The initial channel covers one ID. Every new demand in the history uses a
// distinct ID, so the required coverage follows from the demand changes.
export const handoffCases = [
  `SUBSCRIBED`,
  `CHANNEL_ERROR`,
  `CLOSED`,
  `failed catch-all replacement`,
  `join after timeout`,
  `superseded by new demand`,
  `return to joined coverage`,
  `sole catch-all connection error`,
  `catch-all still joining`,
  // The first demand leaves while the replacement joins, which supersedes it
  // with a replacement for the remaining demand; then that demand leaves too.
  // The joined channel and the pending replacement are both released, and
  // nothing reopens.
  `demand withdrawn while joining`,
  // The joined channel reports an outage; the replacement that retires it
  // clears the outage from health, since the retired channel never rejoins.
  `outage cleared on replacement`,
] as const
export const filterHistories = fc.record({
  firstId: fc.integer({ min: 1, max: 100 }),
  distance: fc.integer({ min: 1, max: 100 }),
  scenario: fc.constantFrom(...handoffCases),
  foreignObserver: fc.boolean(),
  staleStatus: fc.constantFrom(`SUBSCRIBED`, `CHANNEL_ERROR`, `CLOSED`),
})
export type FilterHistory =
  typeof filterHistories extends fc.Arbitrary<infer T> ? T : never
export const staleStates = [`SUBSCRIBED`, `CHANNEL_ERROR`, `CLOSED`].map(
  (status) => `superseded ${status}`,
)

// Each cut predicts provider-visible channel coverage and which channels
// have been released. Channel positions represent open order.
function modelControlledHandoff({
  firstId,
  distance,
  scenario,
}: FilterHistory) {
  const predicates = Array.from(
    { length: 3 },
    (_, index) => `id=eq.${firstId + index * distance}`,
  )
  const filters: Array<Array<string | null>> = [
    predicates.slice(0, 1),
    predicates.slice(0, 2).sort(),
  ]
  const joining = { filters, released: [] }
  switch (scenario) {
    case `sole catch-all connection error`:
    case `catch-all still joining`: {
      const catchAll = { filters: [[null]], released: [] }
      return { joining: catchAll, intermediate: catchAll, joined: catchAll }
    }
    case `CHANNEL_ERROR`:
    case `failed catch-all replacement`: {
      const fallback = [...filters, [null]]
      return {
        joining,
        intermediate: { filters: fallback, released: [1] },
        joined: {
          filters: fallback,
          released: scenario === `CHANNEL_ERROR` ? [1, 0] : [1, 2],
        },
      }
    }
    case `superseded by new demand`: {
      const expanded = [...filters, predicates.sort()]
      return {
        joining,
        intermediate: { filters: expanded, released: [1] },
        joined: { filters: expanded, released: [1, 0] },
      }
    }
    case `CLOSED`:
    case `return to joined coverage`:
      return {
        joining,
        intermediate: { filters, released: [1] },
        joined: { filters, released: [1] },
      }
    case `demand withdrawn while joining`: {
      const withdrawn = {
        filters: [...filters, predicates.slice(1, 2)],
        released: [1, 0, 2],
      }
      return { joining, intermediate: withdrawn, joined: withdrawn }
    }
    case `outage cleared on replacement`:
      return {
        joining: { ...joining, healthFailures: 1 },
        intermediate: { ...joining, healthFailures: 1 },
        joined: { filters, released: [0], healthFailures: 0 },
      }
    case `SUBSCRIBED`:
    case `join after timeout`:
      return {
        joining,
        intermediate: joining,
        joined: { filters, released: [0] },
      }
  }
}

export const deliveryCases = [
  `lexical range`,
  `parsed equality`,
  `numeric range`,
  `update enters demand`,
  `catch-all round trip`,
] as const

export const deliveryHistories = fc.record({
  predicate: fc.constantFrom(...deliveryCases),
  firstId: fc.integer({ min: 300, max: 700 }),
  suffix: fc.nat(1000),
  updateName: fc.boolean(),
})

export type DeliveryHistory =
  typeof deliveryHistories extends fc.Arbitrary<infer T> ? T : never

type HandoffHistory = FilterHistory | DeliveryHistory

// The controlled checkpoints judge the provider's coverage and lease release.
// The WebSocket checkpoints judge what those leases owe the active live
// queries. IDs follow authored commits, independently of the provider's
// filtering and channel choices.
function modelHandoff(history: HandoffHistory): Record<string, unknown> {
  if (`scenario` in history) {
    return Object.fromEntries(
      Object.entries(modelControlledHandoff(history)).map(
        ([checkpoint, state]) => [
          checkpoint,
          { healthFailures: 0, ...state, distinctTableTopics: true },
        ],
      ),
    )
  }

  const { firstId, predicate } = history
  if (predicate === `catch-all round trip`) {
    return {
      'while catch-all joins': {
        predecessorJoined: true,
        nativeIds: [firstId + 1],
      },
      'after broadening': { lexicalIds: [firstId + 2, firstId + 3] },
      'after narrowing': {
        nativeIds: [firstId + 1, firstId + 5],
        unrelatedDelivered: false,
      },
    }
  }

  return {
    'after the last change': {
      ids: [firstId + 1, firstId + 2],
      excludedRowDelivered: predicate === `numeric range` ? false : undefined,
      unseenBeforeUpdate:
        predicate === `update enters demand` ? true : undefined,
    },
  }
}

export function registerRealtimeFilterHandoff<H extends HandoffHistory>({
  limits,
  ...options
}: Pick<
  OraclePropertyOptions<H, Record<string, unknown>>,
  `id` | `owns` | `histories` | `driver` | `calibrations`
> & { limits: string }) {
  oracleProperty({
    ...options,
    law: {
      statement: `Joined Realtime coverage delivers changes matching active queries on Collection values. A replacement keeps predecessor coverage until it joins. Retire obsolete replacements, reuse sufficient joined coverage, and use catch-all coverage when the provider cannot evaluate the predicate. Native predicates can narrow provider delivery.`,
      authority: `Supabase collection guide, Real-time Subscriptions and Configuration Reference for parse; topic identity, channel swap, rejection and reconnect contracts; TanStack DB lexical string predicate semantics.`,
      limits,
    },
    model: modelHandoff,
    check: (_history, trace, expected) => {
      const failure = trace.find(
        ({ checkpoint }) =>
          checkpoint === `demand preload failed` ||
          checkpoint === `foreign query setup failed`,
      )
      if (failure)
        return (
          differs(
            failure.checkpoint,
            `channel filter handoff`,
            failure.value,
            null,
          ) ?? pass
        )

      for (const [checkpoint, value] of Object.entries(expected)) {
        const violation = differs(
          checkpoint,
          `channel filter handoff`,
          trace.find((record) => record.checkpoint === checkpoint)?.value,
          value,
        )
        if (violation) return violation
      }
      return pass
    },
  })
}
