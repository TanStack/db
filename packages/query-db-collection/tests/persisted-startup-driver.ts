/** Query receiving path for shared persisted-startup conformance.
 * The real QueryClient supplies fetch, initialData, and cached success results.
 * Only this driver knows Query hashes, row metadata, and fetching premises.
 * The shared model and comparison own replacement, peer survival and durability.
 */
import { QueryClient, hashKey } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import fc from 'fast-check'
import { persistedCollectionOptions } from '../../db-sqlite-persistence-core/src'
import { queryCollectionOptions } from '../src/query'
import {
  sortedStartupRows,
  startupRows,
  uniqueStartupHistories,
  withStartupMutations,
  withStartupRender,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import {
  startupInitialRender,
  trackStartupSync,
  untilStartup,
} from '../../db-adapter-conformance/tests/persisted-startup-driver'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import type {
  PersistedStartupHistory,
  StartupRow,
  StartupSnapshot,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import type { PersistedStartupAdapter } from '../../db-adapter-conformance/tests/persisted-startup-driver'

export type QueryStartupHistory = PersistedStartupHistory & {
  origin:
    | `fetch`
    | `initial-disabled`
    | `initial-pending`
    | `cached-disabled`
    | `cached-pending`
}
// The record states the same legal language as the former chained render
// grammar. A cached/initial answer is already available before restore, while
// only a held fetch can cross restore or reach network-first fallback. Optional
// fields are absent when that action was not authored, matching fixed replays.
export const queryStartupHistoryArb: fc.Arbitrary<QueryStartupHistory> = fc
  .record(
    {
      previous: fc.integer({ min: 0, max: 7 }),
      next: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 7 })),
      peer: fc.boolean(),
      origin: fc.constantFrom(
        `fetch` as const,
        `initial-disabled` as const,
        `initial-pending` as const,
        `cached-disabled` as const,
        `cached-pending` as const,
      ),
      response: fc.constantFrom(
        `before-restore` as const,
        `after-restore` as const,
        `after-deadline` as const,
      ),
      mutation: fc.constant(`persisting` as const),
      previousOwner: fc.constant(`none` as const),
      initialRender: fc.constant(`network-first` as const),
    },
    { requiredKeys: [`previous`, `next`, `peer`, `origin`, `response`] },
  )
  .filter(
    (h) =>
      (!h.peer || h.previous !== 0) &&
      (h.previousOwner === undefined || h.previous !== 0) &&
      (h.origin === `fetch` || h.response === `before-restore`) &&
      (h.response !== `after-deadline` ||
        (h.initialRender === `network-first` && h.previous !== 0)),
  )

const baseQueryStartupHistories: Array<QueryStartupHistory> = [
  {
    origin: `fetch`,
    previous: 0,
    next: 7,
    peer: false,
    response: `before-restore`,
  },
  {
    origin: `fetch`,
    previous: 1,
    next: 2,
    peer: false,
    response: `before-restore`,
  },
  {
    origin: `fetch`,
    previous: 1,
    next: 0,
    peer: false,
    response: `before-restore`,
  },
  {
    origin: `fetch`,
    previous: 3,
    next: 6,
    peer: true,
    response: `before-restore`,
  },
  {
    origin: `fetch`,
    previous: 3,
    next: 6,
    peer: false,
    response: `after-restore`,
  },
  {
    origin: `initial-disabled`,
    previous: 1,
    next: 2,
    peer: false,
    response: `before-restore`,
  },
  {
    origin: `initial-pending`,
    previous: 3,
    next: 6,
    peer: true,
    response: `before-restore`,
  },
  {
    origin: `cached-disabled`,
    previous: 1,
    next: 0,
    peer: false,
    response: `before-restore`,
  },
  {
    origin: `cached-pending`,
    previous: 3,
    next: 6,
    peer: true,
    response: `before-restore`,
  },
  ...(
    [
      `initial-disabled`,
      `initial-pending`,
      `cached-disabled`,
      `cached-pending`,
    ] as const
  ).map((origin): QueryStartupHistory => ({
    origin,
    previous: 3,
    next: 3,
    peer: true,
    response: `before-restore`,
  })),
]

export const queryStartupHistories = uniqueStartupHistories(
  withStartupMutations(
    baseQueryStartupHistories
      .flatMap((h): Array<QueryStartupHistory> => [
        h,
        ...(h.previous ? [{ ...h, previousOwner: `none` as const }] : []),
      ])
      .flatMap((h) => [
        h,
        withStartupRender(h, true, false),
        ...(h.origin === `fetch` ? [withStartupRender(h, true, true)] : []),
      ]),
  ),
)

type QueryMetadata =
  { queryCollection?: { owners?: Record<string, true> } } | undefined
const owners = (metadata: unknown, id: string) =>
  Object.keys((metadata as QueryMetadata)?.queryCollection?.owners ?? {})
    .map((owner) => (owner === hashKey([id]) ? `source` : owner))
    .sort()

interface StartupOptions {
  id: string
  client: QueryClient
  disabled: boolean
  pending: boolean
  initialData?: Array<StartupRow>
  queryFn: () => Promise<Array<StartupRow>>
}

function queryStartupOptions({
  id,
  client,
  disabled,
  pending,
  initialData,
  queryFn,
}: StartupOptions) {
  return queryCollectionOptions<StartupRow>({
    id,
    queryKey: [id],
    queryClient: client,
    getKey: (row) => row.id,
    enabled: !disabled,
    staleTime: pending ? 0 : Infinity,
    ...(initialData ? { initialData } : {}),
    queryFn,
  })
}

export function createQueryStartupAdapter(
  makeOptions: (
    options: StartupOptions,
  ) => ReturnType<typeof queryStartupOptions>,
): PersistedStartupAdapter<QueryStartupHistory> {
  return {
    scope: `scoped`,
    seedMetadata: (h, id, row) => ({
      queryCollection: {
        owners: {
          ...(h.previousOwner === `none` ? {} : { [hashKey([id])]: true }),
          ...(h.peer && row.id === startupRows(h.previous, 1)[0]!.id
            ? { peer: true }
            : {}),
        },
      },
    }),
    owners,
    async create(persistence, h, id) {
      let releaseResponse!: () => void
      const response = new Promise<void>((resolve) => {
        releaseResponse = resolve
      })
      const client = new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            gcTime: Infinity,
            staleTime: Infinity,
          },
        },
      })
      const pending = h.origin.endsWith(`pending`)
      const disabled = h.origin.endsWith(`disabled`)
      if (h.origin.startsWith(`cached`))
        await client.fetchQuery({
          queryKey: [id],
          queryFn: () => Promise.resolve(startupRows(h.next, 2)),
        })
      const fetch = { completed: false, calls: 0 }
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        if (event.type === `updated` && event.action.type === `success`)
          fetch.completed = true
      })
      const options = makeOptions({
        id,
        client,
        disabled,
        pending,
        initialData: h.origin.startsWith(`initial`)
          ? startupRows(h.next, 2)
          : undefined,
        queryFn: async () => {
          fetch.calls++
          if (pending || h.response !== `before-restore`) await response
          return startupRows(h.next, 2)
        },
      })
      const startup = trackStartupSync(options.sync)
      const collection = createCollection(
        persistedCollectionOptions({
          ...options,
          sync: startup.sync,
          ...startupInitialRender(h),
          persistence,
        }),
      )
      const snapshot = (): StartupSnapshot => ({
        rows: sortedStartupRows(collection.values()),
        owners: [...collection.keys()]
          .sort()
          .map((key) => [
            String(key),
            owners(collection._state.syncedMetadata.get(key), id),
          ]),
      })
      return {
        collection,
        initialResult: startup.initialResult,
        firstSubmission: startup.firstSubmission,
        waitForRestore: startup.waitForRestore,
        snapshot,
        deliver: async () => {
          if (h.origin === `fetch`) {
            if (h.response !== `before-restore`) releaseResponse()
            await untilStartup(() => fetch.completed)
          }
        },
        responseAvailable: () =>
          h.origin === `fetch`
            ? fetch.completed
            : client.getQueryData([id]) !== undefined,
        checkStartup: () => {
          const violations: Array<string> = []
          if (fetch.calls !== (disabled ? 0 : 1))
            violations.push(`startup fetch count did not match ${h.origin}`)
          if (
            (client.getQueryState([id])?.fetchStatus === `fetching`) !==
            pending
          )
            violations.push(`pending fetch premise did not match ${h.origin}`)
          return violations
        },
        refresh: () => {
          releaseResponse()
          return collection.utils.refetch()
        },
        dispose: () =>
          withOracleCleanup(async () => {}, [
            releaseResponse,
            unsubscribe,
            () => collection.cleanup(),
            () => client.clear(),
          ]),
      }
    },
  }
}

export const queryStartupAdapter =
  createQueryStartupAdapter(queryStartupOptions)
