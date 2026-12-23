/**
 * This oracle owns how a Query built over a Collection descriptor binds to the
 * DbClient that consumes it, checked on each hook's rows, the sync start
 * count, a hook's error and the client's dehydration snapshot. It owns
 * `src/DbProvider.tsx#DbProvider`, `src/useLiveQuery.ts#useLiveQuery`,
 * `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery` and
 * `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`.
 *
 * ```ts
 * new Query().from({ item: descriptor })        // → succeeds outside DbProvider
 * useLiveQuery({ query })                       // → that client's rows, following only its own writes, when mounted under its DbProvider
 *                                               // → throws an error naming DbProvider, when no client binds a descriptor source
 * client.preloadLiveQuery(sameHashOtherSource)  // → rejects, when a hook or preload already claimed other source objects for that hash
 * useLiveSuspenseQuery({ query })               // → starts no sync run, when its render never commits; a later independent reader starts one
 * ```
 *
 * A Query assembled with a Collection descriptor is a reusable query plan.
 * Its source Collection belongs to the DbClient that later consumes it, so
 * construction outside DbProvider succeeds and two providers can consume the
 * same plan without sharing rows. This follows the standalone Query contract
 * and the SSR guide's factory-descriptor promise. Concrete-config descriptors
 * are intentionally outside the two-client law. A committed Effect that first
 * acquires a descriptor Collection also makes that source eligible for the
 * DbClient's public dehydration snapshot.
 *
 * Model: each client owns a plain map of rows. A write to one map changes
 * only that client's expected result. An Effect reports that client's row on
 * entry, including after a mounted provider switch. The model never calls the
 * query builder, materializer, or live-query engine to calculate expected rows.
 *
 * Legal histories: one has disjoint row keys across clients; the other has the
 * same key with different values in both clients. Build once, mount under two
 * clients, write independently to each, then switch one mounted hook to the
 * other client and back. After an Effect switches providers, an old-source
 * write produces no update event, while a new-source write produces one. The
 * public observation at each settled cut is the
 * complete projected row bag and row key from each useLiveQuery hook. A separate
 * Effect history checks enter events from two clients with the same row key,
 * then switches one mounted Effect to the other client. The
 * colliding-key history rejects a row-ID-only cross-client cache that the
 * disjoint history could miss. This bounded driver does not prove every query
 * clause, on-demand load, or framework adapter. A separate Effect history
 * observes dehydration after the committed Effect has reported its first row.
 * A no-client history changes one mounted hook from a concrete query to a
 * descriptor query with the same semantic hash. It must reject the unbound
 * source before reusing the old live-query Collection. Both explicit identity
 * forms of the ordinary and Suspense hooks owe the same React error naming
 * DbProvider as the remedy; the core error remains framework neutral.
 * A server-streaming history begins with a pending concrete-source hook and
 * then preloads a descriptor with the same query hash over another source
 * object. The client must reject that local source substitution before the
 * stream's result can answer the second preload. This is one local hook-first
 * order. A separate hydration-first history receives a server result whose
 * Collection objects cannot cross the wire. The first committed browser hook
 * claims its local source objects while the browser source is still loading;
 * a later same-hash preload over another object must reject. The model expects
 * the server row before browser readiness and the browser row after handoff.
 * A mutant observer that omits the committed claim fails at the conflicting
 * preload assertion while the source remains unready.
 * A Suspense read is itself a preload, even if React abandons its render. With
 * a pending hydrated stream, that first local preload starts the source and
 * claims its object identity before commit. A later same-source preload is
 * accepted and a different same-hash source is rejected at that cut. This
 * demand is distinct from an ordinary hook's commit-owned subscription.
 * A finite two-source grammar places the same standalone parent and child
 * descriptors in a join, nested FROM, union, or include. Two clients supply
 * different values under equal row keys. A plain per-client value model
 * predicts the complete selected rows after initial publication, a first-
 * client child write, and a second-client parent write. This detects binding
 * either source to the wrong provider; it does not observe on-demand requests
 * or arbitrary interleavings of source writes.
 * A receiving include repeats those checkpoints with a child alias that
 * shadows the parent alias and a renamed control. The child's projection
 * includes the captured parent value, so alias-only lookup changes an
 * observable field even when the correlation still admits the child. Its
 * stable identity must also survive descriptor binding: changing source
 * binding IDs while retaining captured references changes the public hash.
 * A second receiving history combines descriptor binding with RIGHT/FULL
 * outer joins, both correlation sides, shadowed and renamed aliases, and
 * eager/on-demand source modes. Plain per-client maps predict joined rows,
 * including an undefined missing side. Both clients use equal row IDs but
 * distinct values. The public check runs after initial acquisition and each
 * authored source write; source starts and on-demand requests are observed
 * after acquisition. The finite grammar does not cover every join chain or
 * arbitrary write order.
 *
 * A prepared query is a bound snapshot, not a lasting render resolver. Adding
 * a descriptor source later changes the plan without starting a sync run. The
 * next client-aware consumer binds that source. The independent start model is
 * zero for an unconsumed continuation or a render that never commits, and one
 * for the source after a committed hook consumes it. A fixed history prepares
 * a base query, releases its render deferral, then extends and mounts it. A
 * neighboring Suspense history extends a query during a render that is never
 * committed. The sync callback count and public rows are checked at those
 * cuts. Another suspended render leaves a source shared with a later direct
 * reader. An ordinary subscription or preload is independent demand for data:
 * it starts the source even though the earlier render never committed. A
 * deferring subscription retains the zero-start cut. The finite grammar crosses
 * all four readers with startSync true/false and eager/on-demand sources. It
 * extends ordinary admission with loading/ready callback cleanup, including
 * held resource cleanup. The shared lifecycle judgment predicts adapter entries
 * and the complete status trace at admission return and cleanup settlement.
 * Later demand restarts a retired source or reuses its existing run. Rows are
 * checked only without callback cleanup; on-demand source preload alone does
 * not request rows. These histories do not cover arbitrary concurrent render
 * schedules or Electric transaction evidence.
 */
import { Writable } from 'node:stream'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import {
  BTreeIndex,
  DbClient,
  Query,
  collectionOptions,
  getLiveQueryHash,
  getStableQueryBuilderHash,
} from '@tanstack/db'
import { describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { Component, Suspense } from 'react'
import { renderToPipeableStream, renderToString } from 'react-dom/server'
import { hydrateRoot } from 'react-dom/client'
import { routerWithDbClient } from '../../react-router-with-db/src'
import {
  expectedSsrSnapshot,
  ssrSnapshotExamples,
  ssrSnapshotHistoryArbitrary,
} from '../../db/tests/ssr-snapshot-admission-oracle'
import { ssrStreamHydrationMismatches } from '../../db/tests/ssr-stream-view-oracle'
import { oracleCellId, oracleProperty } from '../../db/tests/oracle-config'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { useLiveInfiniteQuery } from '../src/useLiveInfiniteQuery'
import { DbProvider } from '../src/DbProvider'
import { useLiveQuery } from '../src/useLiveQuery'
import { useLiveSuspenseQuery } from '../src/useLiveSuspenseQuery'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import { createDeferred } from '../../db/src/deferred'
import {
  expectedStartHandoff,
  modelSubscriberStartCleanup,
  subscriberStartCleanupHistories,
} from '../../db/tests/collection-subscription-lifecycle-grammar-oracle'
import { renderSsr } from './descriptor-query-binding-support'
import type { Row } from './descriptor-query-binding-support'
import type { DehydratedRouterDbState } from '../../react-router-with-db/src'
import type { SsrSnapshotHistory } from '../../db/tests/ssr-snapshot-admission-oracle'
import type { SsrStreamHistory } from '../../db/tests/ssr-stream-view-oracle'
import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'

const histories = [
  {
    name: `disjoint keys`,
    initial: {
      first: { id: `a`, value: `first` },
      second: { id: `b`, value: `second` },
    },
    writes: {
      first: { id: `c`, value: `first write` },
      second: { id: `d`, value: `second write` },
    },
  },
  {
    name: `colliding keys`,
    initial: {
      first: { id: `shared`, value: `first` },
      second: { id: `shared`, value: `second` },
    },
    writes: {
      first: { id: `shared`, value: `first write` },
      second: { id: `shared`, value: `second write` },
    },
  },
] satisfies ReadonlyArray<{
  name: string
  initial: {
    first: Row
    second: Row
  }
  writes: {
    first: Row
    second: Row
  }
}>
function expectedRows(rows: ReadonlyMap<string, Row>): Array<Row> {
  return [...rows.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  )
}
// The model reducer for one write: the row keyed by `next.id` takes its value.
function applyModelWrite(model: Map<string, Row>, next: Row): void {
  model.set(next.id, { ...next })
}
describe(`standalone descriptor query binding`, () => {
  // A suspended render owns no provider demand. A later independent reader
  // does: ordinary subscriptions and preloads start exactly one sync run,
  // while a deferring subscription preserves the zero-start cut. Ordinary
  // admission also crosses startup cleanup: cleanup retires this start, and
  // only fresh later demand can restart it. Both startSync settings must work.
  const abandonedRenderReaderHistories = (
    [
      { reader: `preload`, startSync: true },
      { reader: `preload`, startSync: false },
      { reader: `subscriber`, startSync: true },
      { reader: `subscriber`, startSync: false },
      { reader: `resumed subscriber`, startSync: true },
      { reader: `resumed subscriber`, startSync: false },
      { reader: `deferring subscriber`, startSync: true },
      { reader: `deferring subscriber`, startSync: false },
    ] as const
  ).flatMap((history) =>
    ([`eager`, `on-demand`] as const).flatMap((syncMode) =>
      (history.reader === `subscriber` ||
      history.reader === `resumed subscriber`
        ? subscriberStartCleanupHistories
        : [subscriberStartCleanupHistories[0]]
      ).map((cleanupHistory) => ({
        ...history,
        syncMode,
        ...cleanupHistory,
      })),
    ),
  )
  type AbandonedRenderReaderHistory =
    (typeof abandonedRenderReaderHistories)[number]
  async function runAbandonedRenderReader(
    history: AbandonedRenderReaderHistory,
  ): Promise<void> {
    const { reader, startSync, syncMode, cleanupAt, cleanupPending } = history
    const expected = modelSubscriberStartCleanup(history)
    const pendingCleanup = createDeferred<void>()
    const client = new DbClient()
    let starts = 0
    let cleanups = 0
    const descriptor = collectionOptions(`suspended-direct-reader`, () => ({
      id: `suspended-direct-reader`,
      getKey: (row: Row) => row.id,
      startSync,
      syncMode,
      sync: {
        sync: ({ begin, write, commit, markReady }) => {
          starts++
          const publish = () => {
            begin()
            write({ type: `insert`, value: { id: `one`, value: `live` } })
            commit()
            return true as const
          }
          if (syncMode === `eager`) publish()
          markReady()
          return {
            loadSubset: publish,
            cleanup: () => {
              cleanups++
              return cleanupPending ? pendingCleanup.promise : undefined
            },
          }
        },
      },
    }))
    const query = new Query().from({ item: descriptor })
    const never = new Promise<void>(() => {})
    function Suspended(): ReactNode {
      useLiveQuery({ query })
      throw never
    }
    const mounted = render(
      <DbProvider client={client}>
        <Suspense fallback={<div>Waiting</div>}>
          <Suspended />
        </Suspense>
      </DbProvider>,
    )
    const source = client.collection(descriptor)
    const statuses: Array<string> = []
    let cleanup: Promise<void> | undefined
    let cleanupRequested = false
    const removeStatusListener = source.on(`status:change`, ({ status }) => {
      statuses.push(status)
      if (!cleanupRequested && status === cleanupAt) {
        cleanupRequested = true
        cleanup = source.cleanup()
      }
    })
    let directRead: Promise<void> | undefined
    let subscription: ReturnType<typeof source.subscribeChanges> | undefined
    let peer: ReturnType<typeof source.subscribeChanges> | undefined
    try {
      oracleAssertion(
        'expect(mounted.getByText(`Waiting`)).toBeDefined()',
        () => expect(mounted.getByText(`Waiting`)).toBeDefined(),
      )
      oracleAssertion(
        'expect(starts, `before commit or direct demand`).toBe(0)',
        () => expect(starts, `before commit or direct demand`).toBe(0),
      )
      if (reader === `preload`) {
        directRead = source.preload()
        void directRead.catch(() => {})
      } else {
        subscription = source.subscribeChanges(() => {}, {
          deferAcquisition:
            reader === `deferring subscriber` ||
            reader === `resumed subscriber`,
          includeInitialState: true,
        })
        if (reader === `resumed subscriber`) {
          oracleAssertion('expect(', () =>
            expect(
              starts,
              `deferred demand preserves the abandoned-render cut`,
            ).toBe(0),
          )
          subscription.resumeDeferredAcquisition()
        }
      }
      oracleAssertion(
        'expect(starts, `direct demand starts the source`).toBe(',
        () =>
          expect(starts, `direct demand starts the source`).toBe(
            reader === `deferring subscriber` ? 0 : expected.starts,
          ),
      )
      oracleAssertion('expect(cleanups).toBe(expected.cleanups)', () =>
        expect(cleanups).toBe(expected.cleanups),
      )
      oracleAssertion('expect(source.status).toBe(', () =>
        expect(source.status).toBe(
          reader === `deferring subscriber` ? `idle` : expected.statusOnReturn,
        ),
      )
      oracleAssertion('expect(statuses).toEqual(', () =>
        expect(statuses).toEqual(
          reader === `deferring subscriber` ? [] : expected.statusesOnReturn,
        ),
      )
      pendingCleanup.resolve()
      await cleanup
      await directRead
      oracleAssertion('expect(source.status).toBe(', () =>
        expect(source.status).toBe(
          reader === `deferring subscriber`
            ? `idle`
            : expected.statusAfterCleanup,
        ),
      )
      oracleAssertion('expect(statuses).toEqual(', () =>
        expect(statuses).toEqual(
          reader === `deferring subscriber`
            ? []
            : expected.statusesAfterCleanup,
        ),
      )
      if (cleanupAt === `none`) {
        const expectsRow =
          reader !== `deferring subscriber` &&
          (syncMode === `eager` ||
            reader === `subscriber` ||
            reader === `resumed subscriber`)
        oracleAssertion(
          'expect(source.get(`one`)?.value).toBe(expectsRow ? `live` : undefined)',
          () =>
            expect(source.get(`one`)?.value).toBe(
              expectsRow ? `live` : undefined,
            ),
        )
      }
      removeStatusListener()
      if (reader !== `deferring subscriber`) {
        peer = source.subscribeChanges(() => {})
        oracleAssertion(
          'expect(starts, `later demand reuses or restarts the source`).toBe(',
          () =>
            expect(starts, `later demand reuses or restarts the source`).toBe(
              expected.starts + (cleanupAt === `none` ? 0 : 1),
            ),
        )
        oracleAssertion('expect(source.status).toBe(`ready`)', () =>
          expect(source.status).toBe(`ready`),
        )
      }
    } finally {
      removeStatusListener()
      pendingCleanup.resolve()
      await cleanup
      peer?.unsubscribe()
      subscription?.unsubscribe()
      mounted.unmount()
      await client.cleanup()
      await directRead?.catch(() => {})
    }
  }
  oracleProperty({
    id: `react.descriptor-abandoned-render-reader`,
    law: {
      statement: `A suspended render owns no provider demand; a later independent preload or subscriber starts exactly one sync run, a deferring subscriber preserves the zero-start cut, and startup cleanup retires the start until fresh demand restarts it.`,
      authority: `The standalone Query contract and SSR factory-descriptor promise documented above; modelSubscriberStartCleanup.`,
      limits: `The unchanged reader, startSync, sync mode and subscriber cleanup-point histories through one abandoned DbProvider render.`,
    },
    owns: [
      `src/DbProvider.tsx#DbProvider`,
      `src/useLiveQuery.ts#useLiveQuery`,
      `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
      `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
    ],
    histories: abandonedRenderReaderHistories,
    label: (history) =>
      `${history.reader} after an abandoned render (startSync=${history.startSync}, ${history.syncMode}, cleanup=${history.cleanupAt}, pending=${history.cleanupPending})`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `abandoned render descriptor demand`,
        plan,
        observe,
        () => runAbandonedRenderReader(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
  async function runPrebuiltQueryBinding({
    name,
    initial,
    writes,
  }: (typeof histories)[number]): Promise<void> {
    const descriptor = collectionOptions(
      `standalone-descriptor-rows-${name}`,
      (client) =>
        mockSyncCollectionOptions<Row>({
          id: `standalone-descriptor-rows-${name}`,
          getKey: (row) => row.id,
          initialData: client.requireDependency<Array<Row>>(`rows`),
        }),
    )
    // Definition happens outside React and before either DbClient exists.
    const query = new Query()
      .from({ item: descriptor })
      .select(({ item }) => ({ id: item.id, value: item.value }))
    const firstModel = new Map<string, Row>([[initial.first.id, initial.first]])
    const secondModel = new Map<string, Row>([
      [initial.second.id, initial.second],
    ])
    const seedRows = (model: ReadonlyMap<string, Row>) =>
      expectedRows(model).map((row) => ({ ...row }))
    const firstClient = new DbClient({ rows: seedRows(firstModel) })
    const secondClient = new DbClient({ rows: seedRows(secondModel) })
    const planIdentity = getStableQueryBuilderHash(query)
    const boundShape = (client: DbClient) =>
      new Query()
        .from({ item: client.collection(descriptor) })
        .select(({ item }) => ({ id: item.id, value: item.value }))
    oracleAssertion('expect(planIdentity).toBe(', () =>
      expect(planIdentity).toBe(
        getStableQueryBuilderHash(boundShape(firstClient)),
      ),
    )
    oracleAssertion('expect(planIdentity).toBe(', () =>
      expect(planIdentity).toBe(
        getStableQueryBuilderHash(boundShape(secondClient)),
      ),
    )
    let firstReceivingClient = firstClient
    const first = renderHook(() => useLiveQuery({ query }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <DbProvider client={firstReceivingClient}>{children}</DbProvider>
      ),
    })
    const second = renderHook(() => useLiveQuery({ query }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <DbProvider client={secondClient}>{children}</DbProvider>
      ),
    })
    // Compare after each publication. The same descriptor ID and query shape
    // must not make either provider observe the other provider's Collection.
    const check = async (
      firstScopeModel: ReadonlyMap<string, Row> = firstModel,
    ) => {
      await waitFor(() => {
        for (const [observed, model] of [
          [first.result.current.data, firstScopeModel],
          [second.result.current.data, secondModel],
        ] as const) {
          oracleAssertion('expect(', () =>
            expect(
              observed
                .map(({ id, value }) => ({ id, value }))
                .sort((left, right) => left.id.localeCompare(right.id)),
            ).toEqual(expectedRows(model)),
          )
          for (const row of observed) {
            oracleAssertion('expect(row.$key).toBe(row.id)', () =>
              expect(row.$key).toBe(row.id),
            )
            oracleAssertion('expect(Object.keys(row).sort()).toEqual(', () =>
              expect(Object.keys(row).sort()).toEqual(
                [
                  `$collectionId`,
                  `$hasPendingWrites`,
                  `$key`,
                  `$origin`,
                  `id`,
                  `value`,
                ].sort(),
              ),
            )
          }
        }
      })
    }
    await check()
    oracleAssertion(
      'expect(firstClient.collection(descriptor)).not.toBe(',
      () =>
        expect(firstClient.collection(descriptor)).not.toBe(
          secondClient.collection(descriptor),
        ),
    )
    const write = (client: DbClient, model: Map<string, Row>, next: Row) => {
      act(() => {
        const collection = client.collection(descriptor)
        if (model.has(next.id)) {
          collection.update(next.id, (draft) => {
            draft.value = next.value
          })
        } else {
          collection.insert({ ...next })
        }
      })
      applyModelWrite(model, next)
    }
    write(firstClient, firstModel, writes.first)
    await check()
    write(secondClient, secondModel, writes.second)
    await check()
    firstReceivingClient = secondClient
    first.rerender()
    await check(secondModel)
    firstReceivingClient = firstClient
    first.rerender()
    await check()
    first.unmount()
    second.unmount()
  }
  oracleProperty({
    id: `react.descriptor-prebuilt-query-binding`,
    law: {
      statement: `One prebuilt descriptor Query binds to each receiving DbClient, and each client's rows follow only its own writes, including across a mounted provider switch.`,
      authority: `The standalone Query contract and SSR factory-descriptor promise documented above; the per-client row model expectedRows and applyModelWrite.`,
      limits: `The disjoint-key and colliding-key two-client histories; no on-demand load or other query clause.`,
    },
    owns: [
      `src/DbProvider.tsx#DbProvider`,
      `src/useLiveQuery.ts#useLiveQuery`,
      `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
      `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
    ],
    histories,
    label: ({ name }) =>
      `binds one prebuilt Query to each receiving DbClient with ${name}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `prebuilt descriptor Query binding`,
        plan,
        observe,
        () => runPrebuiltQueryBinding(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})
/**
 * React receives the source-error premise through actual descriptor startup.
 * The shared conformance contract exposes ordinary hook errors as a readable
 * status. The start-handoff judgment distinguishes a returned fail() (a loading
 * error) from a synchronous throw (a crash); neither permits a failed commit
 * to retain ownership. A readable result shows the model's status through
 * exactly one of `isLoadingError` and `isCrashed`.
 * Each hook has independent campaigns and reach checks. The grammar varies
 * defined/absent causes, callback return/throw, and failure before/during commit.
 * Before-commit failures come from independent DbClient startup, whose throw
 * belongs to that caller. We observe the boundary and result after commit,
 * and Collection ownership immediately after unmount, before GC can hide a leak.
 */
describe(`descriptor error handoff at React commit`, () => {
  class Boundary extends Component<
    {
      children: ReactNode
      caught: Array<unknown>
    },
    {
      failed: boolean
    }
  > {
    state = { failed: false }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    componentDidCatch(error: unknown) {
      this.props.caught.push(error)
    }
    render() {
      return this.state.failed ? null : this.props.children
    }
  }
  type ErrorHandoffHistory = {
    outcome: `fail` | `throw`
    cause: `error` | `undefined`
    timing: `before-release` | `during-release`
  }
  const properties = {
    'error-surface': `react.descriptor-error-surface`,
    ownership: `react.descriptor-ownership`,
  } as const
  const handoffStates = [
    `fail-before-release`,
    `fail-during-release`,
    `throw-before-release`,
    `throw-during-release`,
    `undefined-cause`,
  ] as const
  const handoffArbitrary = fc.record<ErrorHandoffHistory>({
    outcome: fc.constantFrom(`fail` as const, `throw` as const),
    cause: fc.constantFrom(`error` as const, `undefined` as const),
    timing: fc.constantFrom(
      `before-release` as const,
      `during-release` as const,
    ),
  })
  const handoffExamples = ([`fail`, `throw`] as const).flatMap((outcome) =>
    ([`error`, `undefined`] as const).flatMap((cause) =>
      ([`before-release`, `during-release`] as const).map((timing) => ({
        outcome,
        cause,
        timing,
      })),
    ),
  )
  async function checkErrorHandoff(
    history: ErrorHandoffHistory,
    hook: `ordinary` | `infinite`,
    observation: `error-surface` | `ownership`,
    reach: {
      reach: (state: (typeof handoffStates)[number]) => void
    },
  ) {
    const failure =
      history.cause === `error` ? new Error(`source startup`) : undefined
    const client = new DbClient()
    let starts = 0
    const descriptor = collectionOptions(`react-handoff-error`, () => ({
      id: `react-handoff-error`,
      syncMode: `eager`,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      getKey: (row: Row) => row.id,
      startSync: true,
      gcTime: 0,
      sync: {
        sync: ({ fail }) => {
          starts++
          if (history.outcome === `throw`) throw failure
          fail(failure)
        },
      },
    }))
    const query = new Query()
      .from({ item: descriptor })
      .orderBy(({ item }) => item.id)
    const caught: Array<unknown> = []
    let current:
      | {
          isLoadingError?: boolean
          isCrashed?: boolean
          status: string
          collection?: {
            subscriberCount: number
            cleanup: () => Promise<void>
          }
        }
      | undefined
    function Consumer() {
      current =
        hook === `ordinary`
          ? useLiveQuery({ query })
          : useLiveInfiniteQuery(() => query, { pageSize: 1 })
      return null
    }
    const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
    let mounted: ReturnType<typeof render> | undefined
    try {
      if (history.timing === `before-release`) {
        let threw = false
        try {
          client.collection(descriptor)
        } catch (error) {
          threw = true
          oracleAssertion('expect(error).toBe(failure)', () =>
            expect(error).toBe(failure),
          )
        }
        oracleAssertion('expect(', () =>
          expect(threw, `independent startup owns its exception`).toBe(
            history.outcome === `throw`,
          ),
        )
        oracleAssertion(
          'expect(client.collection(descriptor).status).toBe(',
          () =>
            expect(client.collection(descriptor).status).toBe(
              expectedStartHandoff(history).status,
            ),
        )
        oracleAssertion('expect(starts).toBe(1)', () => expect(starts).toBe(1))
      }
      mounted = render(
        <DbProvider client={client}>
          <Boundary caught={caught}>
            <Consumer />
          </Boundary>
        </DbProvider>,
      )
      await act(async () => {})
      oracleAssertion(
        'expect(starts, `commit does not repeat source startup`).toBe(',
        () =>
          expect(starts, `commit does not repeat source startup`).toBe(
            expectedStartHandoff(history).starts,
          ),
      )
      reach.reach(`${history.outcome}-${history.timing}`)
      if (history.cause === `undefined`) reach.reach(`undefined-cause`)
      if (observation === `error-surface`) {
        const expected = expectedStartHandoff(history)
        if (!expected.throws) {
          oracleAssertion(
            'expect(caught, `ordinary errors remain readable`).toEqual(',
            () => expect(caught, `ordinary errors remain readable`).toEqual([]),
          )
          oracleAssertion('expect(current?.status).toBe(expected.status)', () =>
            expect(current?.status).toBe(expected.status),
          )
          oracleAssertion('expect(current?.isLoadingError).toBe(', () =>
            expect(current?.isLoadingError).toBe(expected.status === `error`),
          )
          oracleAssertion('expect(current?.isCrashed).toBe(', () =>
            expect(current?.isCrashed).toBe(expected.status === `crashed`),
          )
        } else {
          oracleAssertion('expect(', () =>
            expect(caught, `a thrown start remains fail-fast`).toHaveLength(1),
          )
        }
      }
      mounted.unmount()
      oracleAssertion('expect(current?.collection).toBeDefined()', () =>
        expect(current?.collection).toBeDefined(),
      )
      if (current?.collection)
        oracleAssertion('expect(', () =>
          expect(
            current!.collection!.subscriberCount,
            `commit/unmount releases every hook owner`,
          ).toBe(0),
        )
    } finally {
      mounted?.unmount()
      consoleError.mockRestore()
      await current?.collection?.cleanup()
      await client.cleanup()
    }
  }
  for (const hook of [`ordinary`, `infinite`] as const)
    for (const observation of [`error-surface`, `ownership`] as const)
      describe(`${hook} ${observation} after descriptor failure`, () => {
        oracleProperty({
          // One law per hook and observation, each with its own cell id.
          id: oracleCellId(properties[observation], hook),
          law: {
            statement: `Descriptor startup fail remains a readable loading error, throw remains a crash, and commit/unmount releases every hook owner.`,
            authority: `Shared conformance readable ordinary errors contract and expectedStartHandoff from collection-subscription-lifecycle-grammar-oracle.ts.`,
            limits: `The unchanged ordinary/infinite, error-surface/ownership, before/during commit and defined/absent cause histories.`,
          },
          owns: [
            `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
            `src/DbProvider.tsx#DbProvider`,
            `src/useLiveQuery.ts#useLiveQuery`,
            `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
          ],
          histories: {
            arbitrary: handoffArbitrary,
            runs: 30,
            fixedSeeds: [2229],
            states: handoffStates,
            fixed: handoffExamples.map((history, index) => ({
              name: `handoff ${index}`,
              history,
            })),
            constructed: ([`fail`, `throw`] as const).flatMap((outcome) =>
              ([`before-release`, `during-release`] as const).map((timing) => ({
                name: `${outcome}-${timing}`,
                enters: [
                  `${outcome}-${timing}` as const,
                  `undefined-cause` as const,
                ],
                build: (history: ErrorHandoffHistory) => ({
                  ...history,
                  outcome,
                  timing,
                  cause: `undefined` as const,
                }),
              })),
            ),
          },
          resolve: (history) => ({ history }),
          model: recordedAssertionJudgment,
          driver: (plan, observe) =>
            recordAssertionJudgment(
              `descriptor startup handoff`,
              plan,
              observe,
              () =>
                checkErrorHandoff(plan.history, hook, observation, {
                  reach: (state) => observe(`reach`, state),
                }),
            ),
          check: forwardAssertionJudgment,
        })
      })
})
/**
 * The shared SSR admission judgment rejects server-only rows/readiness, while
 * cold loading, completed query results and normalized sources remain legal.
 * Each hook independently generates the same preparation histories. Both real
 * React server renders compare before browser commit; hydrateRoot must then
 * report no recovery, and committed sync must replace the seed normally.
 * Query-only infinite preparation includes its first-page peek-ahead window.
 * This driver supplies host scheduling, not another expected-result model.
 */
describe(`SSR snapshot admission`, () => {
  const properties = {
    ordinary: `react.ssr-ordinary`,
    infinite: `react.ssr-infinite`,
  } as const
  const exampleProperties = {
    ordinary: `react.ssr-ordinary-examples`,
    infinite: `react.ssr-infinite-examples`,
  } as const
  for (const hook of [`ordinary`, `infinite`] as const) {
    const snapshotStates = [
      `cold-loading`,
      `unbacked-ready-empty`,
      `unbacked-rows`,
      `query-result`,
      `normalized-ready`,
      `normalized-partial`,
      `pending-query`,
      `server-write`,
      `browser-write`,
      `same-query-preload`,
    ] as const
    const makeReach = (
      observe: (checkpoint: string, value: unknown) => void = () => {},
    ) => ({
      reach: (state: (typeof snapshotStates)[number]) =>
        observe(`reach`, state),
    })
    async function checkHistory(
      history: SsrSnapshotHistory,
      reach: ReturnType<typeof makeReach>,
    ) {
      const expected = expectedSsrSnapshot(history)
      const starts = { server: 0, browser: 0 }
      const writers = new Map<`server` | `browser`, (name: string) => void>()
      const descriptor = collectionOptions(`ssr-admission`, (client) => ({
        id: `ssr-admission`,
        getKey: (row: { id: string; name: string }) => row.id,
        autoIndex: `eager`,
        defaultIndexType: BTreeIndex,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            const runtime = client.requireDependency<`server` | `browser`>(
              `runtime`,
            )
            starts[runtime]++
            writers.set(runtime, (name) => {
              begin()
              write({ type: `insert`, value: { id: `late`, name } })
              commit()
            })
            begin()
            for (const row of history.rows)
              write({
                type: `insert`,
                value: {
                  ...row,
                  name: runtime === `server` ? row.name : `browser ${row.id}`,
                },
              })
            commit()
            if (runtime === `browser` || history.sourceState === `ready`)
              markReady()
          },
        },
      }))
      const query = new Query()
        .from({ person: descriptor })
        .orderBy(({ person }) => person.id)
        .select(({ person }) => ({ id: person.id, name: person.name }))
      const server = new DbClient({ runtime: `server` })
      const browser = new DbClient({ runtime: `browser` })
      server._setSsrServerCleanupEnabled(true)
      browser._setSsrServerCleanupEnabled(true)
      let root: Root | undefined
      const host = document.createElement(`div`)
      const recoveries: Array<unknown> = []
      let unmount: (() => void) | undefined
      const useResult = () =>
        hook === `ordinary`
          ? useLiveQuery({ query })
          : useLiveInfiniteQuery(() => query, { pageSize: 1 })
      function Consumer() {
        const result = useResult()
        return (
          <output
            data-status={result.status}
            data-ready={result.isReady}
            data-loading={result.isLoading}
            data-idle={result.isIdle}
            data-loading-error={result.isLoadingError}
            data-crashed={result.isCrashed}
          >
            {result.data.map((row) => (
              <span key={row.id}>{row.name}</span>
            ))}
          </output>
        )
      }
      const app = (client: DbClient) => (
        <DbProvider client={client}>
          <Consumer />
        </DbProvider>
      )
      try {
        if (history.sourceState !== `idle`) {
          const warming = server.preloadLiveQuery({
            query: new Query()
              .from({ person: descriptor })
              .select(({ person }) => ({ id: person.id })),
          })
          if (history.sourceState === `ready`) await warming
          else void warming.catch(() => {})
        }
        // Explicit materialization registers normalized source rows for
        // dehydration. The warming query established this fixture's rows;
        // registration, rather than a second preload, makes them portable.
        if (history.preparation === `source`) server.collection(descriptor)
        if (
          history.preparation === `query` ||
          history.preparation === `pending-query`
        ) {
          const preload = server.preloadLiveQuery({
            query: hook === `ordinary` ? query : query.limit(2).offset(0),
          })
          if (history.preparation === `query`) await preload
          else void preload.catch(() => {})
        }
        let html: string | undefined
        let failure: unknown
        try {
          html = renderSsr(app(server))
        } catch (error) {
          failure = error
        }
        if (expected.rejects) {
          oracleAssertion('expect(', () =>
            expect(
              failure,
              `SSR must reject untransported rows or readiness`,
            ).toBeInstanceOf(Error),
          )
          oracleAssertion(
            'expect(String(failure)).toMatch(/SSR.*(?:preload|hydrat)/i)',
            () => expect(String(failure)).toMatch(/SSR.*(?:preload|hydrat)/i),
          )
          // The same warm source is ordinary valid browser usage.
          const mounted = renderHook(useResult, {
            wrapper: ({ children }: { children: ReactNode }) => (
              <DbProvider client={server}>{children}</DbProvider>
            ),
          })
          unmount = mounted.unmount
          oracleAssertion('expect(', () =>
            expect(
              mounted.result.current.data.map((row) => ({
                id: row.id,
                name: row.name,
              })),
            ).toEqual(
              hook === `ordinary` ? history.rows : history.rows.slice(0, 1),
            ),
          )
          reach.reach(
            history.rows.length ? `unbacked-rows` : `unbacked-ready-empty`,
          )
        } else {
          oracleAssertion(
            'expect(failure, `prepared and cold SSR remain legal`).toBeUndefined()',
            () =>
              expect(
                failure,
                `prepared and cold SSR remain legal`,
              ).toBeUndefined(),
          )
          if (history.serverWrite && history.sourceState !== `idle`) {
            writers.get(`server`)!(`late server`)
            reach.reach(`server-write`)
          }
          browser.hydrate(server.dehydrate())
          if (history.browserWrite) {
            if (history.browserPreload) {
              await browser.preloadLiveQuery({
                query: hook === `infinite` ? query.limit(2).offset(0) : query,
              })
              reach.reach(`same-query-preload`)
            }
            await browser.collection(descriptor).preload()
            writers.get(`browser`)!(`late browser`)
            reach.reach(`browser-write`)
          }
          let initialBrowserHtml: string | undefined, hydrationError: unknown
          try {
            initialBrowserHtml = renderToString(app(browser))
          } catch (error) {
            hydrationError = error
          }
          host.innerHTML = html!
          oracleAssertion('expect(', () =>
            expect(
              host.querySelector(`output`)?.getAttribute(`data-status`),
            ).toBe(expected.status),
          )
          oracleAssertion('expect(', () =>
            expect(
              [...host.querySelectorAll(`span`)].map(
                (span) => span.textContent,
              ),
            ).toEqual(
              (hook === `ordinary`
                ? expected.rows
                : expected.rows.slice(0, 1)
              ).map((row) => row.name),
            ),
          )
          oracleAssertion('expect(', () =>
            expect(
              starts.browser,
              `hydration read starts no additional source`,
            ).toBe(history.browserWrite ? 1 : 0),
          )
          document.body.append(host)
          await act(async () => {
            root = hydrateRoot(host, app(browser), {
              onRecoverableError: (error) => recoveries.push(error),
            })
            await Promise.resolve()
          })
          oracleAssertion('expect(', () =>
            expect(
              hydrationError,
              `browser activity cannot become an SSR programming error`,
            ).toBeUndefined(),
          )
          oracleAssertion('expect(', () =>
            expect(
              initialBrowserHtml,
              `initial rows and every rendered status flag match`,
            ).toBe(html),
          )
          oracleAssertion('expect(', () =>
            expect(
              recoveries,
              `React receives the same snapshot without recovery`,
            ).toEqual([]),
          )
          oracleAssertion('expect(', () =>
            expect(
              starts.browser,
              `committed browser demand starts the source`,
            ).toBe(1),
          )
          oracleAssertion('expect(', () =>
            expect(
              host.querySelector(`output`)?.getAttribute(`data-status`),
            ).toBe(`ready`),
          )
          oracleAssertion('expect(', () =>
            expect(
              [...host.querySelectorAll(`span`)].map(
                (span) => span.textContent,
              ),
            ).toEqual(
              hook === `ordinary`
                ? [
                    ...history.rows.map((row) => `browser ${row.id}`),
                    ...(history.browserWrite
                      ? [`late browser`]
                      : history.preparation === `source` &&
                          history.serverWrite &&
                          history.sourceState !== `idle`
                        ? [`late server`]
                        : []),
                  ]
                : [
                    ...history.rows.map((row) => `browser ${row.id}`),
                    ...(history.browserWrite
                      ? [`late browser`]
                      : history.preparation === `source` &&
                          history.serverWrite &&
                          history.sourceState !== `idle`
                        ? [`late server`]
                        : []),
                  ].slice(0, 1),
            ),
          )
          if (history.preparation === `query`) reach.reach(`query-result`)
          else if (
            history.preparation === `source` &&
            history.sourceState !== `idle`
          )
            reach.reach(
              history.sourceState === `loading`
                ? `normalized-partial`
                : `normalized-ready`,
            )
          else reach.reach(`cold-loading`)
        }
        if (history.preparation === `pending-query`)
          reach.reach(`pending-query`)
      } finally {
        unmount?.()
        act(() => root?.unmount())
        host.remove()
        await browser.cleanup()
        await server.cleanup()
      }
    }
    // The shared examples replayed with a reach recorder that records
    // nothing, as the former per-example tests did. The generated property
    // below also runs them as fixed histories.
    oracleProperty({
      id: exampleProperties[hook],
      law: {
        statement: `Server rows and readiness are admitted only when the first browser hook can reproduce them; transported seeds give way to browser sync after commit.`,
        authority: `expectedSsrSnapshot from ssr-snapshot-admission-oracle.ts, maintainer server-only snapshot rejection decision and SSR guide rendered-view law.`,
        limits: `The shared ssrSnapshotExamples through the unchanged ordinary/infinite server render and hydrateRoot admission paths.`,
      },
      owns: [
        `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
        `src/DbProvider.tsx#DbProvider`,
        `src/useLiveQuery.ts#useLiveQuery`,
        `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
      ],
      histories: ssrSnapshotExamples,
      label: (history) =>
        `replays ${hook} SSR ${history.preparation}/${history.sourceState}/${history.rows.length}`,
      resolve: (history) => ({ history }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(`SSR snapshot admission`, plan, observe, () =>
          checkHistory(plan.history, makeReach()),
        ),
      check: forwardAssertionJudgment,
    })
    oracleProperty({
      id: properties[hook],
      law: {
        statement: `Server rows and readiness are admitted only when the first browser hook can reproduce them; transported seeds give way to browser sync after commit.`,
        authority: `expectedSsrSnapshot from ssr-snapshot-admission-oracle.ts, maintainer server-only snapshot rejection decision and SSR guide rendered-view law.`,
        limits: `The unchanged ordinary/infinite server render and hydrateRoot admission paths with finite eager source histories and declared browser/server writes.`,
      },
      owns: [
        `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
        `src/DbProvider.tsx#DbProvider`,
        `src/useLiveQuery.ts#useLiveQuery`,
        `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
      ],
      histories: {
        arbitrary: ssrSnapshotHistoryArbitrary,
        runs: 120,
        fixedSeeds: [2229],
        states: snapshotStates,
        fixed: ssrSnapshotExamples.map((history, index) => ({
          name: `snapshot ${index}`,
          history,
        })),
        constructed: [
          {
            name: `cold loading`,
            enters: [`cold-loading`],
            build: (history) => ({
              ...history,
              preparation: `none` as const,
              sourceState: `idle` as const,
              rows: [],
            }),
          },
          {
            name: `unbacked empty readiness`,
            enters: [`unbacked-ready-empty`],
            build: (history) => ({
              ...history,
              preparation: `none` as const,
              sourceState: `ready` as const,
              rows: [],
            }),
          },
          {
            name: `unbacked rows`,
            enters: [`unbacked-rows`],
            build: (history) => ({
              ...history,
              preparation: `none` as const,
              sourceState: `ready` as const,
              rows: history.rows.length
                ? history.rows
                : [{ id: `1`, name: `server 1` }],
            }),
          },
          {
            name: `completed query and same-query preload`,
            enters: [
              `query-result`,
              `server-write`,
              `browser-write`,
              `same-query-preload`,
            ],
            build: (history) => ({
              ...history,
              preparation: `query` as const,
              sourceState: `ready` as const,
              serverWrite: true,
              browserWrite: true,
              browserPreload: true,
            }),
          },
          {
            name: `normalized ready source`,
            enters: [`normalized-ready`],
            build: (history) => ({
              ...history,
              preparation: `source` as const,
              sourceState: `ready` as const,
            }),
          },
          {
            name: `normalized partial source`,
            enters: [`normalized-partial`],
            build: (history) => ({
              ...history,
              preparation: `source` as const,
              sourceState: `loading` as const,
            }),
          },
          {
            name: `pending query`,
            enters: [`pending-query`, `cold-loading`],
            build: (history) => ({
              ...history,
              preparation: `pending-query` as const,
              sourceState: `loading` as const,
              rows: [],
            }),
          },
        ],
      },
      resolve: (history) => ({ history }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(`SSR snapshot admission`, plan, observe, () =>
          checkHistory(plan.history, makeReach(observe)),
        ),
      check: forwardAssertionJudgment,
    })
  }
})
// Streaming must capture the view it actually renders, even when the adapter
// publishes again in the microtask before its preload promise captures a result.
// This metamorphic observation compares the final host markup with transport.
// An ordinary sibling may already have rendered loading before Suspense starts
// the same query. Each reader owes its own rendered view during hydration;
// preserving the earlier view cannot prevent the explicit preload completing.
// Synchronous act permits the ordinary sibling's effects before React hydrates
// its Suspense boundary. That sibling must not consume another reader's seed.
// The readiness schedule also holds source writes and markReady until an ordinary
// server read occurs. With Suspense first, the Router has already queued a pending
// stream before that ordinary reader contributes its loading view. Both reader
// orders must transfer each hook's own view; a final direct dehydrate is not a
// substitute for the actual queued Router chunks. The provider and Router render
// callback are controlled premises, not a deployed Start or Electric witness.
// A held source may instead report an initial-sync error. The ordinary reader
// already rendered loading, while Suspense renders its server fallback. Error
// object fidelity is outside this relation; the ordinary first-view status is
// still owed before browser commit, and the Suspense boundary may recover.
async function checkStreamCut(
  history: SsrStreamHistory,
  reach: ReturnType<typeof createStreamReach>,
) {
  const authoredRows = Array.from({ length: history.count }, (_, i) => ({
    id: String(i),
    name: `first ${i}`,
  }))
  const client = new DbClient({ runtime: `server` })
  const ordinaryRendered = createDeferred<void>()
  let releaseServerSource: (() => void) | undefined
  const sourceError = new Error(`stream source unavailable`)
  const descriptor = collectionOptions(`stream-render-cut`, (owner) => ({
    id: `stream-render-cut`,
    getKey: (row: { id: string; name: string }) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady, fail }) => {
        const rows =
          owner !== client && history.browserWrite
            ? [{ id: `0`, name: `browser only` }]
            : authoredRows
        const publish = () => {
          if (owner === client && history.sourceError) {
            fail(sourceError)
            return
          }
          begin()
          for (const row of rows) write({ type: `insert`, value: row })
          commit()
          markReady()
          queueMicrotask(() => {
            for (let i = 0; i < history.writes; i++) {
              begin()
              write({
                type: rows.length || i ? `update` : `insert`,
                value: { id: `0`, name: `later ${i}` },
              })
              commit()
            }
          })
        }
        if (owner === client && history.holdSourceReadiness)
          releaseServerSource = publish
        else publish()
      },
    },
  }))
  client._setSsrStreamingEnabled(true)
  let finishRouterRender = () => {}
  const router: {
    isServer: boolean
    options: {
      context: {
        dbClient: DbClient
      }
      dehydrate?: () => Promise<DehydratedRouterDbState>
    }
    serverSsr: {
      isDehydrated: () => boolean
      onRenderFinished: (callback: () => void) => void
    }
  } = {
    isServer: true,
    options: { context: { dbClient: client } },
    serverSsr: {
      isDehydrated: () => true,
      onRenderFinished: (callback) => {
        finishRouterRender = callback
      },
    },
  }
  // The real Router adapter supplies the transport for the same generated law.
  // Its SSR callback is controlled; this is not a deployed Start host witness.
  Reflect.apply(routerWithDbClient, undefined, [router, client])
  const initialRouterState = await router.options.dehydrate!()
  const query = new Query()
    .from({ row: descriptor })
    .select(({ row }) => ({ name: row.name }))
  const ordinaryReads: Array<{
    status: string
    names: Array<string>
  }> = []
  const suspenseReads: Array<Array<string>> = []
  function Consumer() {
    const result = useLiveSuspenseQuery({ query })
    suspenseReads.push(result.data.map((row) => row.name))
    return <span>{result.data.map((row) => row.name).join(`,`)}</span>
  }
  function OrdinaryConsumer() {
    const result = useLiveQuery({ query })
    ordinaryReads.push({
      status: result.status,
      names: result.data.map((row) => row.name),
    })
    if (typeof window === `undefined`) ordinaryRendered.resolve()
    return (
      <output data-status={result.status}>
        {result.data.map((row) => row.name).join(`,`)}
      </output>
    )
  }
  class StreamBoundary extends Component<
    {
      children: ReactNode
    },
    {
      failed: boolean
    }
  > {
    state = { failed: false }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    render() {
      return this.state.failed ? <b>query failed</b> : this.props.children
    }
  }
  const browserWindow = globalThis.window
  vi.stubGlobal(`window`, undefined)
  try {
    const errors: Array<unknown> = []
    const renderedHtml = new Promise<string>((resolve, reject) => {
      let text = ``
      const sink = new Writable({
        write(chunk, _encoding, done) {
          text += chunk.toString()
          done()
        },
      })
      sink.on(`finish`, () => resolve(text))
      sink.on(`error`, reject)
      const stream = renderToPipeableStream(
        <DbProvider client={client}>
          {history.ordinaryFirst && <OrdinaryConsumer />}
          <StreamBoundary>
            <Suspense fallback={<span>loading</span>}>
              <Consumer />
            </Suspense>
          </StreamBoundary>
          {history.ordinaryLast && <OrdinaryConsumer />}
        </DbProvider>,
        {
          onAllReady() {
            stream.pipe(sink)
          },
          onError(error) {
            errors.push(error)
          },
        },
      )
    })
    if (history.holdSourceReadiness) {
      // Holding readiness is legal only with an ordinary sibling. Its actual
      // public read, rather than a delay, proves this source-loading cut ran.
      await ordinaryRendered.promise
      oracleAssertion(
        'expect(ordinaryReads[0], `held source renders ordinary loading`).toEqual({',
        () =>
          expect(
            ordinaryReads[0],
            `held source renders ordinary loading`,
          ).toEqual({
            status: `loading`,
            names: [],
          }),
      )
      oracleAssertion('expect(', () =>
        expect(
          releaseServerSource,
          `Suspense entered the held source`,
        ).toBeTypeOf(`function`),
      )
      reach.reach(
        history.ordinaryFirst ? `held-ordinary-first` : `held-suspense-first`,
      )
      releaseServerSource!()
      releaseServerSource = undefined
    } else {
      reach.reach(`synchronous-readiness`)
    }
    const html = await renderedHtml
    if (history.sourceError) {
      // Live-query startup may wrap the provider's error. The receiving
      // premise is failure before readiness, not cross-boundary error identity.
      oracleAssertion('expect(', () =>
        expect(
          errors.length,
          `Suspense received the held provider failure`,
        ).toBeGreaterThan(0),
      )
      reach.reach(`held-source-error`)
    } else {
      oracleAssertion('expect(errors).toEqual([])', () =>
        expect(errors).toEqual([]),
      )
      const rendered = html.match(/<span>([^<]*)<\/span>/)?.[1]
      oracleAssertion(
        'expect(rendered).toBe(authoredRows.map((row) => row.name).join(`,`))',
        () =>
          expect(rendered).toBe(authoredRows.map((row) => row.name).join(`,`)),
      )
      const transport = client
        .dehydrate({ shouldDehydrateLiveQuery: () => true })
        .liveQueries!.find(
          (result) => result.queryHash === getLiveQueryHash({ query }),
        )!
      const snapshot = transport.snapshot ?? (await transport.promise)
      oracleAssertion('expect(', () =>
        expect(
          snapshot?.rows.map(
            (row) =>
              (
                row.value as {
                  name: string
                }
              ).name,
          ),
          `stream transport reproduces its rendered view`,
        ).toEqual(authoredRows.map((row) => row.name)),
      )
    }
    if (history.ordinaryFirst || history.ordinaryLast) {
      const firstServerRead = ordinaryReads[0]
      oracleAssertion('expect(', () =>
        expect(
          firstServerRead,
          `ordinary server hook returned a view`,
        ).toBeDefined(),
      )
      ordinaryReads.length = 0
      const firstSuspenseRead = suspenseReads[0]
      if (!history.sourceError)
        oracleAssertion('expect(', () =>
          expect(
            firstSuspenseRead,
            `Suspense server hook returned its ready view`,
          ).toBeDefined(),
        )
      suspenseReads.length = 0
      vi.stubGlobal(`window`, browserWindow)
      const browser = new DbClient({ runtime: `browser` })
      browser.hydrate(initialRouterState.dehydratedDbClient)
      const reader = initialRouterState.dbStream.getReader()
      finishRouterRender()
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          browser.hydrate({
            ...chunk.value,
            liveQueries: chunk.value.liveQueries?.map(
              ({ promise, ...data }) => ({
                ...JSON.parse(JSON.stringify(data)),
                ...(promise
                  ? {
                      promise: promise.then((value) =>
                        JSON.parse(JSON.stringify(value)),
                      ),
                    }
                  : {}),
              }),
            ),
          })
        }
      } finally {
        reader.releaseLock()
      }
      const host = document.createElement(`div`)
      host.innerHTML = html
      let root: Root | undefined
      const hydrationErrors: Array<unknown> = []
      try {
        const hydrate = () => {
          root = hydrateRoot(
            host,
            <DbProvider client={browser}>
              {history.ordinaryFirst && <OrdinaryConsumer />}
              <StreamBoundary>
                <Suspense fallback={<span>loading</span>}>
                  <Consumer />
                </Suspense>
              </StreamBoundary>
              {history.ordinaryLast && <OrdinaryConsumer />}
            </DbProvider>,
            { onRecoverableError: (error) => hydrationErrors.push(error) },
          )
        }
        await act(
          history.splitHydration
            ? hydrate
            : async () => {
                hydrate()
                await Promise.resolve()
              },
        )
        reach.reach(
          history.holdSourceReadiness
            ? `held-router-browser-handoff`
            : `synchronous-router-browser-handoff`,
        )
        const firstBrowserSuspenseRead = suspenseReads[0]
        oracleAssertion('expect(', () =>
          expect(
            ssrStreamHydrationMismatches([
              {
                reader: `ordinary`,
                server: firstServerRead!,
                hydration: ordinaryReads[0],
              },
              ...(history.sourceError
                ? []
                : [
                    {
                      reader: `Suspense`,
                      server: { status: `ready`, names: firstSuspenseRead! },
                      hydration: firstBrowserSuspenseRead
                        ? { status: `ready`, names: firstBrowserSuspenseRead }
                        : undefined,
                    },
                  ]),
            ]),
            `each reader's first hydration view matches its own server view`,
          ).toEqual([]),
        )
        if (!history.sourceError) {
          oracleAssertion('expect(hydrationErrors).toEqual([])', () =>
            expect(hydrationErrors).toEqual([]),
          )
        }
      } finally {
        await act(async () => {
          root?.unmount()
          await Promise.resolve()
        })
        await browser.cleanup()
      }
    }
    reach.reach(history.count ? `nonempty` : `empty`)
    reach.reach(history.writes ? `later-publication` : `unchanged`)
    reach.reach(
      history.ordinaryFirst
        ? `ordinary-first`
        : history.ordinaryLast
          ? `suspense-first`
          : `suspense-only`,
    )
    if (history.ordinaryFirst || history.ordinaryLast) {
      reach.reach(
        history.splitHydration ? `split-hydration` : `together-hydration`,
      )
      reach.reach(history.browserWrite ? `browser-different` : `browser-same`)
    }
  } finally {
    releaseServerSource?.()
    vi.stubGlobal(`window`, browserWindow)
    finishRouterRender()
    await client.cleanup()
  }
}
const streamStates = [
  `empty`,
  `nonempty`,
  `later-publication`,
  `unchanged`,
  `ordinary-first`,
  `suspense-first`,
  `suspense-only`,
  `browser-different`,
  `browser-same`,
  `split-hydration`,
  `together-hydration`,
  `synchronous-readiness`,
  `held-ordinary-first`,
  `held-suspense-first`,
  `held-router-browser-handoff`,
  `synchronous-router-browser-handoff`,
  `held-source-error`,
] as const
const createStreamReach = (
  observe: (checkpoint: string, value: unknown) => void = () => {},
) => ({
  reach: (state: (typeof streamStates)[number]) => observe(`reach`, state),
})
describe(`stream render snapshot cut`, () => {
  // Named histories that the generated stream grammar cannot take back: each
  // omits fields that the grammar always supplies. They replay through the
  // same checkStreamCut driver with a reach recorder that records nothing, as
  // the former per-history tests did.
  const streamFixedHistories: Array<{
    name: string
    history: SsrStreamHistory
  }> = [
    ...[false, true].flatMap((ordinaryFirst) =>
      [false, true].map((splitHydration) => ({
        name: `retains an ordinary loading view when its stream later fails, ordinaryFirst=${ordinaryFirst}, split=${splitHydration}`,
        history: {
          count: 0,
          writes: 0,
          ordinaryFirst,
          ordinaryLast: !ordinaryFirst,
          holdSourceReadiness: true,
          sourceError: true,
          splitHydration,
        },
      })),
    ),
    ...[0, 1].flatMap((count) =>
      [false, true].flatMap((ordinaryFirst) =>
        [false, true].map((splitHydration) => ({
          name: `hydrates each held-source view with count=${count}, ordinaryFirst=${ordinaryFirst}, split=${splitHydration}`,
          history: {
            count,
            writes: 0,
            ordinaryFirst,
            ordinaryLast: !ordinaryFirst,
            holdSourceReadiness: true,
            browserWrite: true,
            splitHydration,
          },
        })),
      ),
    ),
    {
      name: `keeps an ordinary reader from blocking a shared Suspense preload`,
      history: { count: 1, writes: 0, ordinaryFirst: true, browserWrite: true },
    },
    {
      name: `hydrates an ordinary reader rendered after its Suspense sibling`,
      history: { count: 1, writes: 0, ordinaryLast: true, browserWrite: true },
    },
    {
      name: `retains the Suspense view after its ordinary sibling commits`,
      history: {
        count: 1,
        writes: 0,
        ordinaryFirst: true,
        browserWrite: true,
        splitHydration: true,
      },
    },
    ...[
      { count: 0, writes: 1 },
      { count: 1, writes: 1 },
      { count: 1, writes: 0 },
    ].map((history) => ({
      name: `replays count=${history.count} later-writes=${history.writes}`,
      history,
    })),
  ]
  oracleProperty({
    id: `react.ssr-stream-cut-fixed`,
    law: {
      statement: `Each first browser reader reproduces its own rendered server view, including ordinary loading beside a pending or failed Suspense stream.`,
      authority: `SSR guide per-reader hydration promise and ssrStreamHydrationMismatches independent metamorphic comparison.`,
      limits: `Named regressions that the generated stream grammar cannot produce; each is replayed through the same driver and comparison.`,
    },
    owns: [
      `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
      `src/DbProvider.tsx#DbProvider`,
      `src/useLiveQuery.ts#useLiveQuery`,
      `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
    ],
    histories: streamFixedHistories,
    label: ({ name }) => name,
    resolve: ({ history }) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `SSR stream first-view transport`,
        plan,
        observe,
        () => checkStreamCut(plan.history, createStreamReach()),
      ),
    check: forwardAssertionJudgment,
  })
  const streamArbitrary = fc
    .record({
      count: fc.integer({ min: 0, max: 3 }),
      writes: fc.integer({ min: 0, max: 3 }),
      ordinaryFirst: fc.boolean(),
      ordinaryLast: fc.boolean(),
      browserWrite: fc.boolean(),
      splitHydration: fc.boolean(),
      holdSourceReadiness: fc.boolean(),
      sourceError: fc.boolean(),
    })
    .map(
      (history) => {
        // A held provider needs an ordinary read to release it; a
        // Suspense-only history retains synchronous source readiness.
        const holdSourceReadiness =
          history.holdSourceReadiness &&
          (history.ordinaryFirst || history.ordinaryLast)
        // Failure is held until a real ordinary loading read. Empty
        // sources isolate lifecycle status from error-row retention.
        const sourceError = history.sourceError && holdSourceReadiness
        return {
          ...history,
          ordinaryLast: !history.ordinaryFirst && history.ordinaryLast,
          holdSourceReadiness,
          sourceError,
          count: sourceError ? 0 : history.count,
          writes: sourceError ? 0 : history.writes,
        }
      },
      (history) => history as Required<SsrStreamHistory>,
    )
  oracleProperty({
    id: `react.ssr-stream-cut`,
    law: {
      statement: `Each first browser reader reproduces its own rendered server view, including ordinary loading beside a pending or failed Suspense stream.`,
      authority: `SSR guide per-reader hydration promise and ssrStreamHydrationMismatches independent metamorphic comparison.`,
      limits: `The unchanged bounded ordinary-first/last/Suspense-only, held/synchronous readiness, source failure, source publication and Router browser-handoff histories.`,
    },
    owns: [
      `src/useLiveInfiniteQuery.ts#useLiveInfiniteQuery`,
      `src/DbProvider.tsx#DbProvider`,
      `src/useLiveQuery.ts#useLiveQuery`,
      `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`,
    ],
    histories: {
      arbitrary: streamArbitrary,
      runs: 40,
      fixedSeeds: [2229],
      states: streamStates,
      constructed: [
        {
          name: `synchronous empty unchanged Suspense-only`,
          enters: [
            `empty`,
            `unchanged`,
            `suspense-only`,
            `synchronous-readiness`,
          ],
          build: (history) => ({
            ...history,
            count: 0,
            writes: 0,
            ordinaryFirst: false,
            ordinaryLast: false,
            holdSourceReadiness: false,
            sourceError: false,
          }),
        },
        {
          name: `synchronous ordinary first publication`,
          enters: [
            `nonempty`,
            `later-publication`,
            `ordinary-first`,
            `browser-different`,
            `together-hydration`,
            `synchronous-readiness`,
            `synchronous-router-browser-handoff`,
          ],
          build: (history) => ({
            ...history,
            count: Math.max(1, history.count),
            writes: Math.max(1, history.writes),
            ordinaryFirst: true,
            ordinaryLast: false,
            browserWrite: true,
            splitHydration: false,
            holdSourceReadiness: false,
            sourceError: false,
          }),
        },
        {
          name: `synchronous Suspense first split`,
          enters: [
            `suspense-first`,
            `browser-same`,
            `split-hydration`,
            `synchronous-router-browser-handoff`,
          ],
          build: (history) => ({
            ...history,
            ordinaryFirst: false,
            ordinaryLast: true,
            browserWrite: false,
            splitHydration: true,
            holdSourceReadiness: false,
            sourceError: false,
          }),
        },
        {
          name: `held ordinary first`,
          enters: [`held-ordinary-first`, `held-router-browser-handoff`],
          build: (history) => ({
            ...history,
            ordinaryFirst: true,
            ordinaryLast: false,
            holdSourceReadiness: true,
            sourceError: false,
          }),
        },
        {
          name: `held Suspense first`,
          enters: [`held-suspense-first`, `held-router-browser-handoff`],
          build: (history) => ({
            ...history,
            ordinaryFirst: false,
            ordinaryLast: true,
            holdSourceReadiness: true,
            sourceError: false,
          }),
        },
        {
          name: `held provider failure`,
          enters: [`held-source-error`, `held-router-browser-handoff`],
          build: (history) => ({
            ...history,
            count: 0,
            writes: 0,
            ordinaryFirst: true,
            ordinaryLast: false,
            holdSourceReadiness: true,
            sourceError: true,
          }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `SSR stream first-view transport`,
        plan,
        observe,
        () => checkStreamCut(plan.history, createStreamReach(observe)),
      ),
    check: forwardAssertionJudgment,
  })
})
