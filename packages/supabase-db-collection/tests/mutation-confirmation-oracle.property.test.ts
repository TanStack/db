/**
 * This oracle owns a Supabase Collection's mutation confirmation, checked on
 * the PostgREST request, the Collection's rows while the response is held and
 * at settlement, and the transaction's outcome. It owns
 * `src/db.ts#supabaseCollectionOptions`, the `supabaseOnInsert`,
 * `supabaseOnUpdate` and `supabaseOnDelete` handlers in `src/functions.ts`,
 * and `src/realtime.ts#attachSupabaseListeners`.
 *
 * ```ts
 * collection.update(id, (draft) => { draft.name = 'edit' })
 *   // → the optimistic row stays visible while the HTTP response is held
 *   // → at settlement, the returned committed row; a refused write rolls back and the transaction rejects
 *   // → the same committed result and outcome when Realtime delivers the commit before or after the response
 *   // → rejects and rolls back when the response is lost after the commit; a later Realtime delivery publishes the committed rows
 * ```
 *
 * The shared mutation judgment receives the Supabase HTTP response: a held
 * response leaves the optimistic edit visible, a returned row confirms it,
 * and a refusal rolls it back. The provider applies the request to its own
 * rows before returning its representation. The same committed change may
 * arrive on the joined Realtime channel before or after the HTTP response.
 * Both paths owe one committed result and a fulfilled mutation. One eager
 * Collection and one write exercise this law through controlled transports.
 */
import { createClient } from '@supabase/supabase-js'
import { createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { z } from 'zod'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import {
  expectedMutationConfirmation,
  mutationConfirmationInputs,
  mutationConfirmationRows,
} from '../../db/tests/mutation-confirmation-oracle'
import { supabaseCollectionOptions } from '../src/index'
import { makeChannel } from './eager-receiving-driver'
import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  MutationConfirmationCut,
  MutationConfirmationHistory,
} from '../../db/tests/mutation-confirmation-oracle'

const schema = z.object({
  id: z.number(),
  name: z.string(),
  stable: z.string(),
})
type Row = z.infer<typeof schema>
type MutationRequest = {
  method: string
  path: string
  filters: Array<[string, string]>
  body: unknown
}

const operations = [`insert`, `update`, `delete`] as const
const events = { insert: `INSERT`, update: `UPDATE`, delete: `DELETE` } as const
const deliveryOrders = [`Realtime before HTTP`, `Realtime after HTTP`] as const
// The provider commits, but the response never arrives: the request fails
// after the server wrote. The handler rejects without a confirmation, so the
// transaction rolls back. A joined channel can still deliver the commit.
const lostDeliveries = [
  `lost response`,
  `lost response, Realtime after`,
] as const
// Refusal occurs before a commit and cannot produce its own Realtime event.
const arbitrary = fc.record({
  operation: fc.constantFrom(...operations),
  peer: fc.boolean(),
  delivery: fc.constantFrom(
    `refused`,
    `HTTP only`,
    ...deliveryOrders,
    ...lostDeliveries,
  ),
  convertKey: fc.boolean(),
  // The client's `db.schema`: PostgREST reads it, and Realtime must subscribe
  // to the same schema's changes.
  customSchema: fc.boolean(),
})
type History = typeof arbitrary extends fc.Arbitrary<infer T> ? T : never
type Delivery = History[`delivery`]
const echoCuts = [...deliveryOrders, `lost response, Realtime after`] as const
type EchoCut = (typeof echoCuts)[number]
const isEchoCut = (value: string): value is EchoCut =>
  echoCuts.some((cut) => cut === value)
const isLost = (delivery: Delivery) => delivery.startsWith(`lost response`)
const echoCases = operations.flatMap((operation) =>
  [...deliveryOrders, ...lostDeliveries].map((delivery) => ({
    name: `${operation}: ${delivery}`,
    enters: [`${operation}: ${delivery}`],
    build: (history: History) => ({ ...history, operation, delivery }),
  })),
)
type Cut = MutationConfirmationCut | EchoCut
const refusal = `The provider refused the write`
// postgrest-js reports a rejected fetch as `${error.name}: ${error.message}`.
const lostResponse = new TypeError(`fetch failed`)
const lostMessage = `TypeError: fetch failed`
const tablePath = `/rest/v1/rows`
const refused = () => Response.json({ message: refusal }, { status: 400 })
const serverKey = (id: number, convertKey: boolean) =>
  convertKey ? `row-${id}` : id
const serverRow = (row: Row, convertKey: boolean) => ({
  ...row,
  id: serverKey(row.id, convertKey),
})
let serial = 0

// Simulate only the writes in the history grammar. The primary-key filter
// selects rows from the provider's own storage. A server trigger changes
// name and stable in the returned representation.
// What the client asked for in its headers: PostgREST returns the written
// rows only under `Prefer: return=representation`, and one object instead of
// an array only under the object `Accept`, which fails unless exactly one row.
type Representation = { returnRows: boolean; single: boolean }

function represent(
  rows: Array<unknown>,
  { returnRows, single }: Representation,
  created: boolean,
): Response {
  if (!returnRows) return new Response(null, { status: created ? 201 : 204 })
  if (!single) return Response.json(rows, { status: created ? 201 : 200 })
  if (rows.length !== 1)
    return Response.json(
      { message: `JSON object requested, multiple (or no) rows returned` },
      { status: 406 },
    )
  return Response.json(rows[0], { status: created ? 201 : 200 })
}

function applyRequest(
  request: MutationRequest,
  rows: Map<number, Row>,
  convertKey: boolean,
  representation: Representation,
) {
  const reject = { affected: 0, response: refused() }
  if (request.path !== tablePath) return reject
  const matched = [...rows.values()].filter((row) =>
    request.filters.every(
      ([column, value]) =>
        column === `id` && value === `eq.${serverKey(row.id, convertKey)}`,
    ),
  )
  if (request.method === `DELETE`) {
    for (const row of matched) rows.delete(row.id)
    return {
      affected: matched.length,
      response: new Response(null, { status: 204 }),
    }
  }

  const original = request.method === `POST` ? {} : matched[0]
  if (
    request.method !== `POST` &&
    (request.method !== `PATCH` || matched.length !== 1)
  )
    return reject
  let body = request.body
  if (convertKey && body && typeof body === `object` && `id` in body) {
    const { id } = body
    if (typeof id !== `string` || !/^row-\d+$/.test(id)) return reject
    body = { ...body, id: Number(id.slice(4)) }
  }
  const patch = schema.partial().safeParse(body)
  if (!patch.success) return reject
  const row = schema.safeParse({ ...original, ...patch.data })
  if (!row.success || (request.method === `POST` && rows.has(row.data.id)))
    return reject
  const confirmed = {
    ...row.data,
    name: mutationConfirmationInputs.confirmed.name,
    stable: mutationConfirmationInputs.confirmed.stable,
  }
  rows.set(confirmed.id, confirmed)
  return {
    affected: 1,
    response: represent(
      [serverRow(confirmed, convertKey)],
      representation,
      request.method === `POST`,
    ),
  }
}

oracleProperty({
  id: `supabase.mutation-confirmation`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/functions.ts#supabaseOnInsert`,
    `src/functions.ts#supabaseOnUpdate`,
    `src/functions.ts#supabaseOnDelete`,
    `src/realtime.ts#attachSupabaseListeners`,
  ],
  law: {
    statement: `Supabase CRUD addresses the intended row and sends the intended edits. The optimistic view remains visible while the HTTP response is held, and settlement exposes the committed result or rolls back a refused write. Realtime delivery of the same commit before or after the response preserves that result and transaction outcome. A response lost after the provider committed rejects the transaction and rolls back the optimistic edit; a Realtime delivery of that commit then publishes the committed rows.`,
    authority: `docs/collections/supabase-collection.md#mutations-and-optimistic-updates, #real-time-subscriptions, and the shared explicit-confirmation mutation model.`,
    limits: `One eager Collection, one mutation, one optional untouched row and a numeric or converted text key. PostgREST and the catch-all Realtime channel are controlled. No overlapping commits, retries after a lost response, or generated primary key.`,
  },
  histories: {
    arbitrary,
    runs: 30,
    fixedSeeds: [2376],
    states: [
      ...operations,
      `converted key`,
      `custom schema`,
      ...echoCases.flatMap(({ enters }) => enters),
    ],
    constructed: [
      ...operations.map((operation) => ({
        name: operation,
        enters: [operation],
        build: (history: History) => ({ ...history, operation }),
      })),
      {
        name: `converted key`,
        enters: [`converted key`],
        build: (history: History) => ({ ...history, convertKey: true }),
      },
      {
        name: `custom schema`,
        enters: [`custom schema`],
        build: (history: History) => ({ ...history, customSchema: true }),
      },
      ...echoCases,
    ],
  },
  model: ({ operation, peer, delivery, convertKey }) => {
    const succeeds = delivery !== `refused`
    const lost = isLost(delivery)
    const hasEcho = isEchoCut(delivery)
    // A lost response is the shared model's rejection after the server wrote,
    // with no confirmation: the ledger holds the commit, the handler rejects.
    const history: MutationConfirmationHistory = {
      adapter: `supabase`,
      operation,
      peer,
      confirmation: succeeds && !lost ? `write` : `none`,
      outcome: lost
        ? `reject-after-write`
        : succeeds
          ? `fulfilled`
          : `reject-before-write`,
      returned: `void`,
    }
    const request = {
      method: { insert: `POST`, update: `PATCH`, delete: `DELETE` }[operation],
      path: tablePath,
      filters:
        operation === `insert`
          ? []
          : [[`id`, `eq.${serverKey(1, convertKey)}`]],
      body:
        operation === `insert`
          ? serverRow(mutationConfirmationInputs.optimistic, convertKey)
          : operation === `update`
            ? { name: mutationConfirmationInputs.optimistic.name }
            : null,
    }
    const cuts: Array<Cut> = [`entered`]
    if (succeeds) cuts.push(`server-written`)
    if (delivery === `Realtime before HTTP`) cuts.push(delivery)
    cuts.push(`settled`)
    if (delivery === `Realtime after HTTP` || hasEcho)
      cuts.push(delivery as Cut)
    return cuts.map((cut) => {
      // Either acknowledgement describes the same committed rows. A source
      // write can reach the Query cache while the optimistic overlay is held.
      const echo = isEchoCut(cut)
      const sharedCut =
        cut === `Realtime before HTTP`
          ? `server-written`
          : echo
            ? `settled`
            : cut
      const { confirmationCalls, confirmationStatus, ...expected } =
        expectedMutationConfirmation(
          history,
          sharedCut,
          new Error(lost ? lostMessage : refusal),
        )
      const serverRows = mutationConfirmationRows(
        operation,
        cut !== `entered` && succeeds ? `confirmed` : `initial`,
        peer,
      )
      return {
        cut,
        value: {
          ...expected,
          // After a rollback, the delivered commit is a source write: the
          // Collection publishes the committed rows the ledger holds.
          ...(echo && lost ? { rows: serverRows } : {}),
          request,
          serverRows,
          // Either path can confirm the commit. Do not require a second
          // manual write when the first delivery has already removed a row.
          ...(hasEcho ? {} : { confirmationCalls, confirmationStatus }),
          ...(echo ? { cachedRows: serverRows, deliveryErrors: [] } : {}),
          error: expected.error ? (lost ? lostMessage : refusal) : undefined,
        },
      }
    })
  },
  driver: async (
    { operation, peer, delivery, convertKey, customSchema },
    observe,
  ) => {
    const dbSchema = customSchema ? `app` : `public`
    const hasEcho = isEchoCut(delivery)
    const request = Promise.withResolvers<MutationRequest>()
    let representation: Representation = { returnRows: false, single: false }
    const reply = Promise.withResolvers<Response>()
    const initial = mutationConfirmationRows(operation, `initial`, peer)
    const serverRows = new Map(initial.map((row) => [row.id, row]))
    const stored = () => [...serverRows.values()].sort((a, b) => a.id - b.id)
    let fetches = 0
    let writes = 0
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: {
        persistSession: false,
        storageKey: `supabase-mutation-${serial++}`,
      },
      db: { schema: dbSchema },
      global: {
        async fetch(resource, options) {
          if (options?.method && options.method !== `GET`) {
            const url = new URL(
              resource instanceof Request ? resource.url : resource,
            )
            const headers = new Headers(options.headers)
            representation = {
              returnRows: (headers.get(`prefer`) ?? ``).includes(
                `return=representation`,
              ),
              single:
                headers.get(`accept`) === `application/vnd.pgrst.object+json`,
            }
            request.resolve({
              method: options.method,
              path: url.pathname,
              filters: [...url.searchParams].filter(
                ([column]) => column !== `select`,
              ),
              body:
                typeof options.body === `string`
                  ? (JSON.parse(options.body) as unknown)
                  : null,
            })
            return reply.promise
          }
          fetches++
          return Response.json(
            stored().map((row) => serverRow(row, convertKey)),
            {
              headers: { 'content-range': `*/${serverRows.size}` },
            },
          )
        },
      },
    }) as unknown as SupabaseClient
    let joined: ReturnType<typeof makeChannel> | undefined
    if (hasEcho) {
      supabase.channel = (() => {
        const channel = makeChannel()
        queueMicrotask(() => {
          joined = channel
          channel.report(`SUBSCRIBED`)
        })
        return channel
      }) as unknown as typeof supabase.channel
      supabase.removeChannel = ((channel: unknown) => {
        if (joined === channel) joined = undefined
        return Promise.resolve(`ok`)
      }) as typeof supabase.removeChannel
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const collection = createCollection(
      supabaseCollectionOptions({
        tableName: `rows`,
        keys: [`id`],
        schema,
        supabase,
        queryClient,
        syncMode: `eager`,
        realtime: hasEcho,
        parse: convertKey
          ? { id: (wire) => Number(String(wire).slice(4)) }
          : undefined,
        serialize: convertKey ? { id: (id) => `row-${id}` } : undefined,
      }),
    )
    let confirmationCalls = 0
    let confirmationStatus: `not-requested` | `pending` | `accepted` =
      `not-requested`
    const track = async (action: () => unknown) => {
      confirmationCalls++
      confirmationStatus = `pending`
      await action()
      confirmationStatus = `accepted`
    }
    const deliveryErrors: Array<string> = []
    const recordDeliveryError = (error: unknown) =>
      deliveryErrors.push(String(error))
    if (hasEcho) process.on(`unhandledRejection`, recordDeliveryError)
    const upsert = collection.utils.writeUpsert
    const update = collection.utils.writeUpdate
    const remove = collection.utils.writeDelete
    if (!hasEcho) {
      collection.utils.writeUpsert = (...args) => track(() => upsert(...args))
      collection.utils.writeUpdate = (...args) => track(() => update(...args))
      collection.utils.writeDelete = (...args) => track(() => remove(...args))
    }
    try {
      await collection.preload()
      const tx =
        operation === `insert`
          ? collection.insert(mutationConfirmationInputs.optimistic)
          : operation === `delete`
            ? collection.delete(`1`)
            : collection.update(`1`, (row) => {
                row.name = mutationConfirmationInputs.optimistic.name
              })
      let settlement: `pending` | `fulfilled` | `rejected` = `pending`
      let error: string | undefined
      const settled = tx.when(`settled`).then(
        () => {
          settlement = `fulfilled`
        },
        (cause: unknown) => {
          settlement = `rejected`
          error = cause instanceof Error ? cause.message : String(cause)
        },
      )
      const received = await Promise.race([
        request.promise,
        settled.then(() => undefined),
      ])
      if (!received) {
        observe(`before request`, { settlement, error })
        return
      }
      const rows = (items: Iterable<Row>) =>
        [...items]
          .map(({ id, name, stable }) => ({ id, name, stable }))
          .sort((a, b) => a.id - b.id)
      const record = (cut: Cut) =>
        observe(cut, {
          rows: rows(collection.values()),
          handlerWrites: writes,
          request: received,
          serverRows: stored(),
          ...(hasEcho ? {} : { confirmationCalls, confirmationStatus }),
          ...(isEchoCut(cut)
            ? {
                cachedRows: rows(
                  queryClient.getQueryData<Array<Row>>([`rows`]) ?? [],
                ),
                deliveryErrors: [...deliveryErrors],
              }
            : {}),
          providerRequests: 0,
          fetches,
          state: tx.state,
          settlement,
          error,
        })
      observe(`reach`, operation)
      if (convertKey) observe(`reach`, `converted key`)
      if (customSchema) observe(`reach`, `custom schema`)
      record(`entered`)
      const original = serverRows.get(1)
      const result =
        delivery === `refused`
          ? { affected: 0, response: refused() }
          : applyRequest(received, serverRows, convertKey, representation)
      writes = result.affected
      const echo = async (cut: EchoCut) => {
        const event = events[operation]
        const row = operation === `delete` ? original : serverRows.get(1)
        // Dispatch through the installed handler on the joined channel.
        // DELETE carries just the primary key under default replica identity.
        if (
          writes === 1 &&
          row &&
          joined
            ?.registrations()
            .some(
              (entry) =>
                entry.event === event &&
                entry.table === `rows` &&
                entry.schema === dbSchema &&
                entry.filter === undefined,
            )
        ) {
          try {
            joined.deliver(
              event,
              operation === `delete`
                ? { old: { id: serverKey(row.id, convertKey) } }
                : { new: serverRow(row, convertKey) },
            )
          } catch (synchronous) {
            recordDeliveryError(synchronous)
          }
          // The in-memory direct write has no external work to await. Drain
          // its continuations and detached rejections without polling rows.
          await new Promise<void>((resolve) => setImmediate(resolve))
          observe(`reach`, `${operation}: ${cut}`)
          record(cut)
        }
      }
      if (delivery !== `refused`) record(`server-written`)
      if (delivery === `Realtime before HTTP`) await echo(delivery)
      // A lost response fails the request after the provider committed.
      if (isLost(delivery)) reply.reject(lostResponse)
      else reply.resolve(result.response)
      await settled
      if (delivery === `lost response`)
        observe(`reach`, `${operation}: ${delivery}`)
      record(`settled`)
      if (
        delivery === `Realtime after HTTP` ||
        delivery === `lost response, Realtime after`
      )
        await echo(delivery)
    } catch (error) {
      observe(`before request`, String(error))
    } finally {
      reply.resolve(refused())
      try {
        await collection.cleanup()
      } finally {
        queryClient.clear()
        if (hasEcho) process.off(`unhandledRejection`, recordDeliveryError)
      }
    }
  },
  check: (_history, trace, expected) => {
    const premature = trace.find(
      ({ checkpoint }) => checkpoint === `before request`,
    )
    if (premature)
      return (
        differs(
          premature.checkpoint,
          `mutation sends a request`,
          premature.value,
          null,
        ) ?? pass
      )
    for (const { cut, value } of expected) {
      const problem = differs(
        cut,
        `mutation confirmation`,
        trace.find(({ checkpoint }) => checkpoint === cut)?.value,
        value,
      )
      if (problem) return problem
    }
    return pass
  },
})
