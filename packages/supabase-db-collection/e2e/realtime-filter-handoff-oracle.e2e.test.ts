/**
 * This oracle owns a Supabase Collection's Realtime filter handoff on a local
 * Supabase stack, checked on the live query rows after a later matching
 * change publishes. It owns `src/db.ts#supabaseCollectionOptions`,
 * `src/realtime.ts#syncTableSubscription` and
 * `src/postgrest-filters/realtime-filters-to-search.ts#realtimeFiltersToSearch`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row: collection }).where(({ row }) => eq(row.active, true)))
 *   // → each committed change that matches the query reaches its rows, also an unseen row that an UPDATE moves into it
 *   // → a row that a native numeric filter excludes is not delivered
 *   // → the filtered channel keeps delivering while a catch-all replacement joins
 * ```
 *
 * The shared module `../tests/realtime-filter-handoff-oracle.ts` states the
 * law, the model and the check.
 *
 * This receiver supplies provider commits and WebSocket statuses to the
 * existing handoff law. Earlier commits are judged after a later matching
 * change publishes on the same subscription.
 */
import { createLiveQueryCollection, eq, gt, lt } from '@tanstack/db'
import { vi } from 'vitest'
import {
  deliveryCases,
  deliveryHistories,
  registerRealtimeFilterHandoff,
} from '../tests/realtime-filter-handoff-oracle'
import {
  WAIT,
  makeFilteredRealtimeUsers,
  makeUsersCollection,
  waitForChannel,
} from './e2e.utils'
import { makeAdminClient, resetE2e } from './setup'
import type { DeliveryHistory } from '../tests/realtime-filter-handoff-oracle'

type Observe = (checkpoint: string, value: unknown) => void
type UserRow = { id: number }

function ids(collection: { toArray: Array<UserRow> }, minimum: number) {
  return collection.toArray
    .map(({ id }) => id)
    .filter((id) => id >= minimum)
    .sort((a, b) => a - b)
}

const waitForRow = (collection: { toArray: Array<UserRow> }, id: number) =>
  vi.waitFor(() => {
    if (!collection.toArray.some((row) => row.id === id))
      throw new Error(`Waiting for committed row ${id}`)
  }, WAIT)

function writes(admin: ReturnType<typeof makeAdminClient>) {
  return {
    async insert(id: number, name: string, active = true) {
      const { error } = await admin.from(`users`).insert({
        id,
        name,
        email: `user-${id}@test.com`,
        active,
      })
      if (error) throw error
    },
    async update(id: number, patch: { active?: boolean; name?: string }) {
      const { error } = await admin.from(`users`).update(patch).eq(`id`, id)
      if (error) throw error
    },
  }
}

async function receiveHandoff(
  { firstId, suffix }: DeliveryHistory,
  insert: ReturnType<typeof writes>[`insert`],
  observe: Observe,
) {
  const { collection, supabase } = makeFilteredRealtimeUsers()
  const native = createLiveQueryCollection((q) =>
    q.from({ row: collection }).where(({ row }) => eq(row.active, true)),
  )
  const lexical = createLiveQueryCollection((q) =>
    q.from({ row: collection }).where(({ row }) => lt(row.name, `a`)),
  )
  const nativeSubscription = native.subscribeChanges(() => {})
  let lexicalSubscription:
    ReturnType<typeof lexical.subscribeChanges> | undefined
  try {
    await native.preload()
    await waitForChannel(supabase, `users`)
    const predecessor = supabase.getChannels()[0]!
    const openChannel = supabase.channel.bind(supabase)
    let releaseJoin: (() => void) | undefined
    const gate = vi.spyOn(supabase, `channel`).mockImplementation((...args) => {
      const channel = openChannel(...args)
      const subscribe = channel.subscribe.bind(channel)
      const hold = vi
        .spyOn(channel, `subscribe`)
        .mockImplementation((...subscribeArgs) => {
          releaseJoin = () => {
            hold.mockRestore()
            subscribe(...subscribeArgs)
          }
          return channel
        })
      return channel
    })
    try {
      lexicalSubscription = lexical.subscribeChanges(() => {})
      await lexical.preload()
      const predecessorJoined =
        supabase.getChannels().includes(predecessor) &&
        predecessor.state === `joined`
      if (predecessorJoined) {
        await insert(firstId + 1, `same${suffix}`)
        await waitForRow(native, firstId + 1)
      }
      observe(`while catch-all joins`, {
        predecessorJoined,
        nativeIds: ids(native, firstId),
      })
    } finally {
      gate.mockRestore()
      releaseJoin?.()
    }
    try {
      await vi.waitFor(() => {
        if (supabase.getChannels().includes(predecessor))
          throw new Error(`Waiting for retired filtered channel`)
      }, WAIT)
      await waitForChannel(supabase, `users`)
      const catchAll = supabase.getChannels()[0]!
      await insert(firstId + 2, `Z${suffix}`, false)
      await insert(firstId + 3, `0${suffix}`, false)
      await waitForRow(lexical, firstId + 3)
      observe(`after broadening`, { lexicalIds: ids(lexical, firstId) })

      lexicalSubscription.unsubscribe()
      lexicalSubscription = undefined
      await lexical.cleanup()
      await vi.waitFor(() => {
        if (supabase.getChannels().includes(catchAll))
          throw new Error(`Waiting for retired catch-all channel`)
      }, WAIT)
      await waitForChannel(supabase, `users`)
      await insert(firstId + 4, `outside${suffix}`, false)
      await insert(firstId + 5, `same${suffix}`)
      await waitForRow(native, firstId + 5)
      observe(`after narrowing`, {
        nativeIds: ids(native, firstId),
        unrelatedDelivered: collection.has(String(firstId + 4)),
      })
      if (releaseJoin) observe(`reach`, `catch-all round trip`)
    } finally {
      lexicalSubscription?.unsubscribe()
    }
  } finally {
    nativeSubscription.unsubscribe()
    await lexical.cleanup()
    await native.cleanup()
    await collection.cleanup()
    await supabase.removeAllChannels()
  }
}

const changedNamePredicates = [`lexical range`, `parsed equality`] as const
const nameUpdateState = (predicate: (typeof changedNamePredicates)[number]) =>
  `${predicate} by UPDATE`

registerRealtimeFilterHandoff({
  id: `supabase.realtime-filter-handoff.local-supabase`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/realtime.ts#syncTableSubscription`,
    `src/postgrest-filters/realtime-filters-to-search.ts#realtimeFiltersToSearch`,
  ],
  limits: `One table and up to two live queries over the local Supabase stack. External inserts and an unseen row entering a native filtered query by UPDATE. One replacement join is held before the real SDK subscribes. Reconnect and multiple tables use other receiving paths.`,
  histories: {
    arbitrary: deliveryHistories,
    runs: 6,
    fixedSeeds: [2413],
    states: [...deliveryCases, ...changedNamePredicates.map(nameUpdateState)],
    constructed: [
      ...deliveryCases.map((predicate) => ({
        name: predicate,
        enters: [predicate],
        build: (history: DeliveryHistory) => ({
          ...history,
          predicate,
          updateName: false,
        }),
      })),
      ...changedNamePredicates.map((predicate) => ({
        name: nameUpdateState(predicate),
        enters: [predicate, nameUpdateState(predicate)],
        build: (history: DeliveryHistory) => ({
          ...history,
          predicate,
          updateName: true,
        }),
      })),
    ],
  },
  driver: async (history, observe) => {
    const { predicate, firstId, suffix, updateName } = history
    const admin = makeAdminClient()
    await resetE2e(admin)
    const { insert, update } = writes(admin)
    if (predicate === `catch-all round trip`) {
      await receiveHandoff(history, insert, observe)
      return
    }
    const match = `match${suffix}`
    const { collection, supabase } = makeUsersCollection({
      realtime: true,
      realtimeUseFilter: true,
      parseName:
        predicate === `parsed equality`
          ? (value) => String(value).replace(/^wire:/, ``)
          : undefined,
    })
    const live = createLiveQueryCollection((q) =>
      q.from({ row: collection }).where(({ row }) => {
        if (predicate === `lexical range`) return lt(row.name, `a`)
        if (predicate === `parsed equality`) return eq(row.name, match)
        if (predicate === `update enters demand`) return eq(row.active, true)
        return gt(row.id, firstId)
      }),
    )
    if (predicate === `update enters demand`)
      await insert(firstId + 1, match, false)
    const subscription = live.subscribeChanges(() => {})
    const endId = firstId + 2
    try {
      await live.preload()
      await waitForChannel(supabase, `users`)
      let unseenBeforeUpdate: boolean | undefined
      if (predicate === `update enters demand`) {
        unseenBeforeUpdate = !collection.has(String(firstId + 1))
        await update(firstId + 1, { active: true })
      } else {
        await insert(firstId, `outside${suffix}`)
        const name =
          predicate === `lexical range` ? `Z${suffix}` : `wire:${match}`
        if (
          updateName &&
          (predicate === `lexical range` || predicate === `parsed equality`)
        ) {
          await insert(firstId + 1, `outside${suffix}`)
          await update(firstId + 1, { name })
          observe(`reach`, nameUpdateState(predicate))
        } else {
          await insert(firstId + 1, name)
        }
      }
      await insert(endId, predicate === `lexical range` ? `0${suffix}` : match)
      await waitForRow(live, endId)
      observe(`reach`, predicate)
      observe(`after the last change`, {
        ids: ids(live, firstId),
        excludedRowDelivered:
          predicate === `numeric range`
            ? collection.has(String(firstId))
            : undefined,
        unseenBeforeUpdate,
      })
    } finally {
      subscription.unsubscribe()
      await live.cleanup()
      await collection.cleanup()
      await supabase.removeAllChannels()
    }
  },
})
