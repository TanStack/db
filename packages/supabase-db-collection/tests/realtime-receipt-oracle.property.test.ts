/**
 * This oracle owns how a Supabase Collection applies Realtime events while a
 * source commit is pending, checked on the Collection's rows after the commit
 * is accepted and after retirement, and on the host's rejection events. It
 * owns `src/db.ts#supabaseCollectionOptions` and
 * `src/realtime.ts#attachSupabaseListeners`.
 *
 * ```ts
 * collection.get(id)   // → a queued Realtime event's row, published after the earlier commit, while the sync run is active
 *                      // → unchanged, when an unfiltered UPDATE on a filtered subscription, or a DELETE, names a row it does not hold
 *                      // → the event's value converted by `parse`
 * collection.cleanup() // → cancels a queued event: it never applies, and no detached rejection escapes
 * process.on('unhandledRejection', listener) // → an active write's schema validation rejection, unchanged
 * ```
 *
 * Realtime delivery and a pending source commit share one sync run.
 * An event accepted by the live run must publish after the earlier commit.
 * Retirement cancels the queued event without a detached rejection.
 * Unfiltered UPDATE on a filtered subscription, and DELETE, affect only rows
 * the Collection already knows. The provider sees the requested registrations.
 * If a known-row UPDATE fails schema validation while the run is active, its
 * rejection reaches the host. Retiring first cancels that write.
 */
import { createClient } from '@supabase/supabase-js'
import { createCollection, createLiveQueryCollection, eq } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { z } from 'zod'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { supabaseCollectionOptions } from '../src/index'
import { makeChannel } from './eager-receiving-driver'

const arbitrary = fc.record({
  event: fc.constantFrom(
    `INSERT` as const,
    `UPDATE` as const,
    `DELETE` as const,
    `known UPDATE` as const,
    `schema-rejected UPDATE` as const,
    `unknown UPDATE` as const,
    `unknown DELETE` as const,
  ),
  retire: fc.boolean(),
  targetsSnapshotRow: fc.boolean(),
  convertValue: fc.boolean(),
  value: fc.integer({ min: 1 }),
})
type History = typeof arbitrary extends fc.Arbitrary<infer T> ? T : never
const cases = [
  { event: `INSERT`, retire: false },
  { event: `UPDATE`, retire: false },
  { event: `INSERT`, retire: true },
  { event: `UPDATE`, retire: true },
  { event: `DELETE`, retire: false },
  { event: `DELETE`, retire: true },
] as const
const stateOf = ({
  event,
  retire,
  targetsSnapshotRow,
}: Pick<History, `event` | `retire` | `targetsSnapshotRow`>) =>
  `${event} ${retire ? `retired` : `active`}${
    event === `UPDATE` && targetsSnapshotRow ? ` snapshot row` : ``
  }`
const receiptCases = [
  ...cases.map((entry) => ({ ...entry, targetsSnapshotRow: false })),
  { event: `UPDATE`, retire: false, targetsSnapshotRow: true },
  { event: `UPDATE`, retire: true, targetsSnapshotRow: true },
  { event: `known UPDATE`, retire: false, targetsSnapshotRow: false },
  { event: `known UPDATE`, retire: true, targetsSnapshotRow: false },
  { event: `schema-rejected UPDATE`, retire: false, targetsSnapshotRow: false },
  { event: `schema-rejected UPDATE`, retire: true, targetsSnapshotRow: false },
  { event: `unknown UPDATE`, retire: false, targetsSnapshotRow: false },
  { event: `unknown UPDATE`, retire: true, targetsSnapshotRow: false },
  { event: `unknown DELETE`, retire: false, targetsSnapshotRow: false },
  { event: `unknown DELETE`, retire: true, targetsSnapshotRow: false },
] as const
const schema = z.object({
  id: z.number(),
  value: z.number(),
  active: z.boolean(),
})

oracleProperty({
  id: `supabase.realtime-receipt`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/realtime.ts#attachSupabaseListeners`,
  ],
  law: {
    statement: `A queued Realtime write applies after acceptance while the run is active. Retirement prevents application and handles its cancellation without a detached rejection. An unfiltered UPDATE on a filtered subscription and a DELETE each need a synced row to write. A schema validation rejection from an active write reaches the Node host unchanged. Realtime values use the Collection's parse conversion.`,
    authority: `Collection commit and cleanup contract, shared eager lifecycle LIFE-2 and HEALTH-5, realtime.test.ts listener registration and known-row contracts, the Realtime callback's cancellation-only error handling contract, and Supabase Collection guide Configuration Reference for parse.`,
    limits: `Controlled PostgREST and Realtime delivery in Node. A held initial acceptance with an insert or update, or a held refresh acceptance with DELETE in a catch-all subscription or an unfiltered UPDATE on a filtered subscription. Filtered registrations use a native boolean predicate on a separate field from the converted value. A generated UPDATE may violate the Collection schema while remaining a valid Realtime payload.`,
  },
  histories: {
    arbitrary,
    runs: 12,
    fixedSeeds: [2413],
    states: [
      ...receiptCases.map(stateOf),
      `parsed Realtime value`,
      `parsed value on a filtered channel`,
    ],
    constructed: [
      ...receiptCases.map((entry) => ({
        name: stateOf(entry),
        enters: [stateOf(entry)],
        build: (history: History) => ({ ...history, ...entry }),
      })),
      {
        name: `parsed Realtime value`,
        enters: [`parsed Realtime value`],
        build: (history: History): History => ({
          ...history,
          event: `INSERT`,
          retire: false,
          convertValue: true,
        }),
      },
      {
        name: `parsed value on a filtered channel`,
        enters: [`parsed value on a filtered channel`],
        build: (history: History): History => ({
          ...history,
          event: `known UPDATE`,
          retire: false,
          convertValue: true,
        }),
      },
    ],
  },
  // An UPDATE targeting the pending snapshot row must win over the snapshot.
  model: ({ event, retire, targetsSnapshotRow, value }) => {
    const ignored = event === `unknown UPDATE` || event === `unknown DELETE`
    const rejects = event === `schema-rejected UPDATE`
    const filtered =
      rejects || event === `known UPDATE` || event === `unknown UPDATE`
    const filter = filtered ? `active=eq.true` : undefined
    const registration = (event: string, filter?: string) => ({
      event,
      filter,
      schema: `public`,
      table: `rows`,
    })
    const rows =
      ignored || rejects || event === `DELETE`
        ? [{ id: 1, value: -1 }]
        : event === `known UPDATE` || (event === `UPDATE` && targetsSnapshotRow)
          ? [{ id: 1, value }]
          : [
              { id: 1, value: 0 },
              { id: 2, value },
            ]
    return {
      registrations: [
        registration(`INSERT`, filter),
        registration(`UPDATE`, filter),
        ...(filtered ? [registration(`UPDATE`)] : []),
        registration(`DELETE`),
      ],
      scheduledWrites: ignored ? 0 : 1,
      beforeApplication: true,
      synchronousError: null,
      status: retire ? `cleaned-up` : `ready`,
      rows: retire ? [] : rows,
      writeSettlement: ignored
        ? `none`
        : retire
          ? `AbortError`
          : rejects
            ? `SchemaValidationError`
            : `fulfilled`,
      detached: rejects && !retire ? [`write rejection`] : [],
    }
  },
  driver: async (history, observe) => {
    const { event, retire, targetsSnapshotRow, convertValue, value } = history
    const rejects = event === `schema-rejected UPDATE`
    const knownUpdate = rejects || event === `known UPDATE`
    const filtered = knownUpdate || event === `unknown UPDATE`
    const delivery = filtered
      ? `UPDATE`
      : event === `unknown DELETE`
        ? `DELETE`
        : event
    const deletion = delivery === `DELETE`
    const holdRefresh = filtered || deletion
    const targetSynced = knownUpdate || event === `DELETE`
    const deliveredId =
      knownUpdate || (event === `UPDATE` && targetsSnapshotRow) ? 1 : 2
    const channel = makeChannel()
    const wireRow = (row: { id: number; value: number; active?: boolean }) => ({
      active: true,
      ...row,
      value: convertValue ? String(row.value) : row.value,
    })
    let snapshot = [{ id: 1, value: 0 }]
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: { persistSession: false },
      global: {
        fetch: async () =>
          Response.json(snapshot.map(wireRow), {
            headers: { 'content-range': `*/${snapshot.length}` },
          }),
      },
    })
    supabase.channel = (() => channel) as unknown as typeof supabase.channel
    supabase.removeChannel = () => Promise.resolve(`ok`)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const config = supabaseCollectionOptions({
      tableName: `rows`,
      keys: [`id`],
      // The initial snapshot and refresh satisfy both schemas. Only the
      // Realtime payload exceeds the generated bound in the rejection case.
      schema: rejects ? schema.extend({ value: z.number().lt(value) }) : schema,
      supabase,
      queryClient,
      realtime: true,
      parse: convertValue ? { value: Number } : undefined,
      realtimeUseFilter: filtered,
      syncMode: filtered ? `on-demand` : `eager`,
    })
    const sync = config.sync.sync
    const heldCommit = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    let release = async () => {}
    let commits = 0
    const holdAt = holdRefresh ? 2 : 1
    config.sync.sync = (params) =>
      sync({
        ...params,
        commit(signal) {
          if (++commits !== holdAt) return params.commit(signal)
          release = async () => {
            await params.commit(signal)
            receipt.resolve()
          }
          heldCommit.resolve()
          return receipt.promise
        },
      })
    const collection = createCollection(config)
    // The filtered channel has a second UPDATE listener for previously synced
    // rows. The UPDATE changes active to false, so the provider only delivers
    // it through the unfiltered listener. Conversion applies to value.
    const live = filtered
      ? createLiveQueryCollection((q) =>
          q.from({ row: collection }).where(({ row }) => eq(row.active, true)),
        )
      : undefined
    const detached: Array<unknown> = []
    const record = (error: unknown) => detached.push(error)
    process.on(`unhandledRejection`, record)
    let deliveries = 0
    let write: Promise<void> | undefined
    const upsert = collection.utils.writeUpsert
    collection.utils.writeUpsert = (...args) => {
      deliveries++
      return (write = upsert(...args))
    }
    const update = collection.utils.writeUpdate
    collection.utils.writeUpdate = (...args) => {
      deliveries++
      return (write = update(...args))
    }
    const remove = collection.utils.writeDelete
    collection.utils.writeDelete = (...args) => {
      deliveries++
      return (write = remove(...args))
    }
    if (event === `DELETE`) snapshot.push({ id: 2, value: 0 })
    const preload = (live ?? collection).preload().catch(() => undefined)
    let committed = false
    void heldCommit.promise.then(() => {
      committed = true
    })
    // A read that settles before the commit it should hold is a failed
    // premise, not a wait.
    const awaitHeldCommit = (read: Promise<unknown>) =>
      Promise.race([
        heldCommit.promise,
        read.then(() => {
          if (!committed)
            throw new Error(`The read settled without the held commit`)
        }),
      ])
    try {
      let refresh: Promise<unknown> | undefined
      if (holdRefresh) {
        await preload
        if (collection.has(String(deliveredId)) !== targetSynced)
          throw new Error(
            `Initial read did not establish the intended target membership`,
          )
        snapshot = [{ id: 1, value: -1 }]
        if (event === `DELETE`) snapshot.push({ id: 2, value: 0 })
        refresh = collection.utils.refetch().catch(() => undefined)
      }
      // The held commit belongs to the refresh when one was started, else to
      // the initial read.
      await awaitHeldCommit(refresh ?? preload)
      channel.report(`SUBSCRIBED`)
      const registrations = channel
        .registrations()
        .map(({ event, schema, table, filter }) => ({
          event,
          schema,
          table,
          filter,
        }))
      let synchronousError: string | null = null
      try {
        channel.deliver(
          delivery,
          deletion
            ? { old: { id: deliveredId } }
            : { new: wireRow({ id: deliveredId, value, active: !filtered }) },
        )
      } catch (error) {
        synchronousError = String(error)
      }
      const beforeApplication =
        commits === holdAt &&
        collection.has(String(deliveredId)) === targetSynced
      const scheduledWrites = deliveries
      observe(`reach`, stateOf(history))
      if (convertValue && !deletion) observe(`reach`, `parsed Realtime value`)
      if (
        convertValue &&
        deliveries > 0 &&
        registrations.some(({ event, filter }) => event === `UPDATE` && filter)
      ) {
        observe(`reach`, `parsed value on a filtered channel`)
      }
      if (retire) {
        await collection.cleanup()
        receipt.resolve()
      } else {
        await release()
      }
      await preload
      await refresh
      for (let turn = 0; turn < 4; turn++)
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      // Install the receipt observer only after the host has reported any
      // unhandled rejection, so the observer cannot hide a detached write.
      let writeRejection: unknown
      const writeSettlement =
        (await write?.then(
          () => `fulfilled`,
          (error: unknown) => {
            writeRejection = error
            return error instanceof Error ? error.name : String(error)
          },
        )) ?? `none`
      observe(`after release`, {
        registrations,
        scheduledWrites,
        beforeApplication,
        synchronousError,
        writeSettlement,
        status: collection.status,
        rows: [...collection.values()]
          .map(({ id, value: rowValue }) => ({ id, value: rowValue }))
          .sort((a, b) => a.id - b.id),
        detached: detached.map((error) =>
          error === writeRejection ? `write rejection` : String(error),
        ),
      })
    } finally {
      receipt.resolve()
      await live?.cleanup()
      await collection.cleanup()
      queryClient.clear()
      process.off(`unhandledRejection`, record)
    }
  },
  check: (_history, trace, expected) =>
    differs(
      `after release`,
      `queued Realtime settlement`,
      trace.find(({ checkpoint }) => checkpoint === `after release`)?.value,
      expected,
    ) ?? pass,
})
