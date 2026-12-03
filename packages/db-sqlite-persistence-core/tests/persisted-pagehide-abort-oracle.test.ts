// @vitest-environment node
import './node-web-locks-setup'
import { vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection, createLiveQueryCollection } from '@tanstack/db'
import {
  SQLiteConnectionClosedError,
  isPageHideAbortError,
  markPageHideAbortError,
  persistedCollectionOptions,
  toPersistedCollectionDurabilityError,
} from '../src'
import { BroadcastCollectionCoordinator } from '../src/broadcast-coordinator'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { createNoopAdapter } from './persisted-support'
import type { PersistenceAdapter } from '../src'

/**
 * Who owns persisted-collection failure handling when pagehide aborts OPFS SQLite work?
 *
 * This oracle owns the local suppression and cross-tab isolation guarantees for
 * `persistedCollectionOptions`, `isPageHideAbortError`, and
 * `BroadcastCollectionCoordinator`, checked on collection status, error-report
 * forwarding, and surviving-follower hydration. It owns `src/persisted.ts`,
 * `src/errors.ts`, and `src/broadcast-coordinator.ts`.
 *
 * ```ts
 * isPageHideAbortError(markPageHideAbortError(abortError)) // → true
 * isPageHideAbortError(new AggregateError([abortError, realError], `mixed`, { cause: abortError })) // → false
 * collection.status // → stays non-crashed after a local pure pagehide abort
 * collection.status // → 'crashed' on a subsequent real persistence error or mixed aggregate
 * follower._sync.loadSubset({ limit: 1 }) // → rejects on a surviving follower after leader write fails during pagehide
 * ```
 *
 * When a browser tab enters pagehide, OPFS SQLite rejects active work synchronously.
 * Left unbranded, those rejections trip durability latches and crash collections and
 * live queries in the unloading tab. Worse, if `PERSISTENCE_ERROR` telemetry or
 * `AggregateError` checks treat a pagehide `cause` as overriding failing sibling
 * errors, real failures get dropped or masked across tabs.
 *
 * Pure pagehide shapes (a branded error, a wrapped error with no `errors` array,
 * or a non-empty `AggregateError` whose every element is pagehide) must classify
 * as pagehide and suppress terminal failure only on the local tab, without masking
 * any subsequent non-pagehide failure. Mixed or empty `AggregateError` values
 * remain non-pagehide failures even with a pagehide `cause`, and a surviving
 * follower tab must always surface durable write failures reported by a leader.
 *
 * An independent model derives expected classification, primary tab terminal state,
 * `reportError` forwarding count, and follower `loadSubset` rejection directly from
 * the generated history axes without consulting production helpers. Limits: adapter
 * persistence and coordinator broadcast are simulated in memory rather than on real
 * browser bfcache teardown.
 */

type PagehideBoundaryPhase =
  | `startup-load-subset`
  | `runtime-persist`
  | `source-report-error`
  | `coordinator-leader-vs-follower`

type PagehideErrorShape =
  | `direct-pagehide`
  | `durability-wrapped-pagehide`
  | `all-pagehide-aggregate`
  | `pagehide-aggregate-with-real-cause`
  | `mixed-aggregate-with-pagehide-cause`
  | `empty-aggregate-with-pagehide-cause`
  | `non-pagehide`

type PagehideFollowUp = `none` | `real-error`

interface PagehideCollectionHistory {
  phase: PagehideBoundaryPhase
  errorShape: PagehideErrorShape
  followUp: PagehideFollowUp
}

interface PagehideCollectionObservation {
  detectedAsPagehide: boolean
  crashed: boolean
  queryCrashed?: boolean
  loggedLocalPagehideError?: boolean
  reportedCount?: number
  reportedExactOrder?: boolean
  reportedPurePagehide?: boolean
  followUpCrashed?: boolean
  followerCommitRejected?: boolean
  followerDetectedAsPagehide?: boolean
  followerCrashed?: boolean
  followerHydrationRejected?: boolean
}

const ALL_STATES = [
  `startup-load-subset:pure-pagehide`,
  `startup-load-subset:non-pagehide`,
  `runtime-persist:pure-pagehide`,
  `runtime-persist:pure-pagehide+real-followup`,
  `source-report-error:pure-pagehide`,
  `source-report-error:mixed-aggregate-with-pagehide-cause`,
  `source-report-error:empty-aggregate-with-pagehide-cause`,
  `coordinator-leader-vs-follower:leader-pagehide-follower-fails`,
] as const

type DeclaredState = (typeof ALL_STATES)[number]

function isPurePageHideShape(shape: PagehideErrorShape): boolean {
  switch (shape) {
    case `direct-pagehide`:
    case `durability-wrapped-pagehide`:
    case `all-pagehide-aggregate`:
    case `pagehide-aggregate-with-real-cause`:
      return true
    case `mixed-aggregate-with-pagehide-cause`:
    case `empty-aggregate-with-pagehide-cause`:
    case `non-pagehide`:
      return false
  }
}

function historyStates(plan: PagehideCollectionHistory): Array<DeclaredState> {
  const pure = isPurePageHideShape(plan.errorShape)
  if (plan.phase === `startup-load-subset`) {
    return [
      pure
        ? `startup-load-subset:pure-pagehide`
        : `startup-load-subset:non-pagehide`,
    ]
  }
  if (plan.phase === `runtime-persist`) {
    if (!pure) return []
    return plan.followUp === `real-error`
      ? [`runtime-persist:pure-pagehide+real-followup`]
      : [`runtime-persist:pure-pagehide`]
  }
  if (plan.phase === `source-report-error`) {
    if (pure) return [`source-report-error:pure-pagehide`]
    if (plan.errorShape === `mixed-aggregate-with-pagehide-cause`) {
      return [`source-report-error:mixed-aggregate-with-pagehide-cause`]
    }
    if (plan.errorShape === `empty-aggregate-with-pagehide-cause`) {
      return [`source-report-error:empty-aggregate-with-pagehide-cause`]
    }
    return []
  }
  return pure
    ? [`coordinator-leader-vs-follower:leader-pagehide-follower-fails`]
    : []
}

function buildError(shape: PagehideErrorShape): Error {
  const pagehideAbort = markPageHideAbortError(
    new DOMException(`The page is closing its SQLite connection`, `AbortError`),
  )
  const closedAfterPageHide = markPageHideAbortError(
    new SQLiteConnectionClosedError(`Browser OPFS worker connection is closed`),
  )
  const diskFull = new Error(`disk full`)
  switch (shape) {
    case `direct-pagehide`:
      return pagehideAbort
    case `durability-wrapped-pagehide`:
      return toPersistedCollectionDurabilityError(`oracle-todos`, pagehideAbort)
    case `all-pagehide-aggregate`:
      return new AggregateError(
        [pagehideAbort, closedAfterPageHide],
        `all pagehide`,
      )
    case `pagehide-aggregate-with-real-cause`:
      return new AggregateError(
        [pagehideAbort, closedAfterPageHide],
        `pagehide agg`,
        {
          cause: diskFull,
        },
      )
    case `mixed-aggregate-with-pagehide-cause`:
      return new AggregateError([pagehideAbort, diskFull], `mixed agg`, {
        cause: pagehideAbort,
      })
    case `empty-aggregate-with-pagehide-cause`:
      return new AggregateError([], `empty agg`, { cause: pagehideAbort })
    case `non-pagehide`:
      return diskFull
  }
}

function expectedObservation(
  plan: PagehideCollectionHistory,
): PagehideCollectionObservation {
  const pure = isPurePageHideShape(plan.errorShape)
  switch (plan.phase) {
    case `startup-load-subset`:
      return {
        detectedAsPagehide: pure,
        crashed: !pure,
        queryCrashed: !pure,
        ...(pure ? { loggedLocalPagehideError: false } : {}),
      }
    case `runtime-persist`:
      return {
        detectedAsPagehide: pure,
        crashed: !pure,
        followUpCrashed: plan.followUp === `real-error` ? true : !pure,
        ...(pure && plan.followUp === `none`
          ? { loggedLocalPagehideError: false }
          : {}),
      }
    case `source-report-error`:
      return {
        detectedAsPagehide: pure,
        crashed: false,
        reportedCount:
          (pure ? 0 : 1) + (plan.followUp === `real-error` ? 1 : 0),
        reportedExactOrder: true,
        reportedPurePagehide: false,
        ...(pure && plan.followUp === `none`
          ? { loggedLocalPagehideError: false }
          : {}),
      }
    case `coordinator-leader-vs-follower`:
      return {
        detectedAsPagehide: pure,
        crashed: !pure,
        followerCommitRejected: true,
        followerDetectedAsPagehide: false,
        followerCrashed: true,
        followerHydrationRejected: true,
      }
  }
}

function createCoordinatorAdapter(
  overrides: Partial<PersistenceAdapter> = {},
): PersistenceAdapter {
  let term = 0
  return {
    ...createNoopAdapter(),
    reserveLeadershipTerm: () =>
      Promise.resolve({
        latestTerm: ++term,
        latestSeq: 0,
        latestRowVersion: 0,
      }),
    ...overrides,
  }
}

async function runPagehideCollectionHistory(
  plan: PagehideCollectionHistory,
): Promise<PagehideCollectionObservation> {
  type TodoRow = { id: string; title: string }
  const firstError = buildError(plan.errorShape)
  const detectedAsPagehide = isPageHideAbortError(firstError)
  const pure = isPurePageHideShape(plan.errorShape)
  const consoleError = vi.spyOn(console, `error`).mockImplementation(() => {})
  try {
    const loggedInjectedFailure = (): boolean =>
      consoleError.mock.calls.some((args) =>
        args.some(
          (arg) =>
            arg === firstError ||
            (arg instanceof Error && arg.message === firstError.message),
        ),
      )

    if (plan.phase === `startup-load-subset`) {
      let markLoadAttempted!: () => void
      const loadAttempted = new Promise<void>((resolve) => {
        markLoadAttempted = resolve
      })
      const adapter: PersistenceAdapter = {
        ...createNoopAdapter(),
        loadSubset: () => {
          markLoadAttempted()
          return Promise.reject(firstError)
        },
        loadResumeSnapshot: () => {
          markLoadAttempted()
          return Promise.reject(firstError)
        },
      }
      const todos = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: `oracle-pagehide-startup-${Math.random()}`,
          getKey: (row) => row.id,
          persistence: { adapter },
        }),
      )
      const query = createLiveQueryCollection((q) => q.from({ todo: todos }))
      const sub = query.subscribeChanges(() => {})
      await loadAttempted
      await new Promise((resolve) => setTimeout(resolve, 10))
      const crashed = todos.status === `crashed` || todos.status === `error`
      const queryCrashed = query.status === `crashed` || query.status === `error`
      const loggedLocalPagehideError = pure ? loggedInjectedFailure() : undefined
      sub.unsubscribe()
      await query.cleanup()
      await todos.cleanup()
      return {
        detectedAsPagehide,
        crashed,
        queryCrashed,
        ...(loggedLocalPagehideError !== undefined
          ? { loggedLocalPagehideError }
          : {}),
      }
    }

    if (plan.phase === `runtime-persist`) {
      let nextFailure: Error | null = firstError
      const adapter: PersistenceAdapter = {
        ...createNoopAdapter(),
        applyCommittedTx: () =>
          nextFailure ? Promise.reject(nextFailure) : Promise.resolve(),
      }
      let syncFns:
        | {
            begin: () => void
            write: (msg: { type: `insert`; value: TodoRow }) => void
            commit: () => unknown
          }
        | undefined
      const todos = createCollection(
        persistedCollectionOptions<TodoRow, string>({
          id: `oracle-pagehide-runtime-${Math.random()}`,
          getKey: (row) => row.id,
          persistence: { adapter },
          sync: {
            sync: (params) => {
              syncFns = {
                begin: params.begin,
                write: params.write,
                commit: params.commit,
              }
              params.markReady()
              return () => {}
            },
          },
        }),
      )
      await todos.stateWhenReady()
      syncFns!.begin()
      syncFns!.write({ type: `insert`, value: { id: `1`, title: `First` } })
      await Promise.resolve(syncFns!.commit()).catch(() => undefined)
      const crashed = todos.status === `crashed` || todos.status === `error`

      let followUpCrashed = crashed
      if (plan.followUp === `real-error`) {
        nextFailure = new Error(`follow-up disk full`)
        syncFns!.begin()
        syncFns!.write({ type: `insert`, value: { id: `2`, title: `Second` } })
        await Promise.resolve(syncFns!.commit()).catch(() => undefined)
        followUpCrashed = todos.status === `crashed` || todos.status === `error`
      }
      const loggedLocalPagehideError =
        pure && plan.followUp === `none` ? loggedInjectedFailure() : undefined
      await todos.cleanup()
      return {
        detectedAsPagehide,
        crashed,
        followUpCrashed,
        ...(loggedLocalPagehideError !== undefined
          ? { loggedLocalPagehideError }
          : {}),
      }
    }

    if (plan.phase === `source-report-error`) {
      const reported: Array<unknown> = []
      let reportErrorFn: ((error: unknown) => void) | undefined
      const baseOptions = persistedCollectionOptions<TodoRow, string>({
        id: `oracle-pagehide-report-${Math.random()}`,
        getKey: (row) => row.id,
        persistence: { adapter: createNoopAdapter() },
        sync: {
          sync: (params) => {
            reportErrorFn = params.reportError
            params.markReady()
            return () => {}
          },
        },
      })
      const origSync = baseOptions.sync.sync
      const collection = createCollection({
        ...baseOptions,
        sync: {
          ...baseOptions.sync,
          sync: (params) =>
            origSync({
              ...params,
              reportError: (error) => {
                reported.push(error)
                params.reportError(error)
              },
            }),
        },
      })
      await collection.stateWhenReady()
      reportErrorFn!(firstError)
      const followUpError = new Error(`follow-up report failure`)
      if (plan.followUp === `real-error`) {
        reportErrorFn!(followUpError)
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
      const expectedErrors: Array<unknown> = [
        ...(pure ? [] : [firstError]),
        ...(plan.followUp === `real-error` ? [followUpError] : []),
      ]
      const reportedExactOrder =
        reported.length === expectedErrors.length &&
        reported.every((err, index) => err === expectedErrors[index])
      const reportedPurePagehide = pure && reported.includes(firstError)
      const loggedLocalPagehideError =
        pure && plan.followUp === `none` ? loggedInjectedFailure() : undefined
      await collection.cleanup()
      return {
        detectedAsPagehide,
        crashed: false,
        reportedCount: reported.length,
        reportedExactOrder,
        reportedPurePagehide,
        ...(loggedLocalPagehideError !== undefined
          ? { loggedLocalPagehideError }
          : {}),
      }
    }

    // coordinator-leader-vs-follower
    const dbName = `oracle-coord-${Date.now()}-${Math.random()}`
    const collectionId = `oracle-coord-todos`
    let failWrites = false
    const leaderAdapter = createCoordinatorAdapter({
      applyCommittedTx: () =>
        failWrites ? Promise.reject(firstError) : Promise.resolve(),
    })
    const followerAdapter = createCoordinatorAdapter()
    const leaderCoordinator = new BroadcastCollectionCoordinator({
      dbName,
      adapter: leaderAdapter,
      coordinatorName: `OracleLeader`,
    })
    const followerCoordinator = new BroadcastCollectionCoordinator({
      dbName,
      adapter: followerAdapter,
      coordinatorName: `OracleFollower`,
    })
    let leaderSync:
      | {
          begin: () => void
          write: (msg: { type: `insert`; value: TodoRow }) => void
          commit: () => unknown
        }
      | undefined
    let followerSync:
      | {
          begin: () => void
          write: (msg: { type: `insert`; value: TodoRow }) => void
          commit: () => unknown
        }
      | undefined
    const leaderCollection = createCollection(
      persistedCollectionOptions<TodoRow, string>({
        id: collectionId,
        getKey: (row) => row.id,
        persistence: { adapter: leaderAdapter, coordinator: leaderCoordinator },
        sync: {
          sync: (params) => {
            leaderSync = {
              begin: params.begin,
              write: params.write,
              commit: params.commit,
            }
            params.markReady()
            return () => {}
          },
        },
      }),
    )
    await leaderCollection.stateWhenReady()
    const followerCollection = createCollection(
      persistedCollectionOptions<TodoRow, string>({
        id: collectionId,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        persistence: {
          adapter: followerAdapter,
          coordinator: followerCoordinator,
        },
        sync: {
          sync: (params) => {
            followerSync = {
              begin: params.begin,
              write: params.write,
              commit: params.commit,
            }
            params.markReady()
            return { cleanup: () => {}, loadSubset: async () => {} }
          },
        },
      }),
    )
    await followerCollection.stateWhenReady()

    try {
      failWrites = true
      leaderSync!.begin()
      leaderSync!.write({
        type: `insert`,
        value: { id: `l1`, title: `Leader op` },
      })
      await Promise.resolve(leaderSync!.commit()).catch(() => undefined)
      const crashed =
        leaderCollection.status === `crashed` ||
        leaderCollection.status === `error`

      followerSync!.begin()
      followerSync!.write({
        type: `insert`,
        value: { id: `f1`, title: `Follower op` },
      })
      let followerCommitRejected = false
      let followerErr: unknown
      try {
        await Promise.resolve(followerSync!.commit())
      } catch (error) {
        followerCommitRejected = true
        followerErr = error
      }
      const followerDetectedAsPagehide = isPageHideAbortError(followerErr)
      const followerCrashed =
        followerCollection.status === `crashed` ||
        followerCollection.status === `error`
      let followerHydrationRejected = false
      await Promise.resolve(
        followerCollection._sync.loadSubset({ limit: 1 }),
      ).catch(() => {
        followerHydrationRejected = true
      })
      return {
        detectedAsPagehide,
        crashed,
        followerCommitRejected,
        followerDetectedAsPagehide,
        followerCrashed,
        followerHydrationRejected,
      }
    } finally {
      await followerCollection.cleanup()
      await leaderCollection.cleanup()
      followerCoordinator.dispose()
      leaderCoordinator.dispose()
    }
  } finally {
    consoleError.mockRestore()
  }
}

const historyArbitrary = fc.record({
  phase: fc.constantFrom<PagehideBoundaryPhase>(
    `startup-load-subset`,
    `runtime-persist`,
    `source-report-error`,
    `coordinator-leader-vs-follower`,
  ),
  errorShape: fc.constantFrom<PagehideErrorShape>(
    `direct-pagehide`,
    `durability-wrapped-pagehide`,
    `all-pagehide-aggregate`,
    `pagehide-aggregate-with-real-cause`,
    `mixed-aggregate-with-pagehide-cause`,
    `empty-aggregate-with-pagehide-cause`,
    `non-pagehide`,
  ),
  followUp: fc.constantFrom<PagehideFollowUp>(`none`, `real-error`),
})

oracleProperty<
  PagehideCollectionHistory,
  PagehideCollectionObservation,
  PagehideCollectionHistory
>({
  id: `persistence.pagehide-abort-isolation`,
  law: {
    statement: `Pure pagehide aborts suppress collection terminal failure only on the local tab without masking subsequent real errors, while mixed/empty aggregates with a pagehide cause and cross-tab follower persistence failures always surface as terminal collection errors.`,
    authority: `PR #2518 collection durability and cross-tab isolation contract for pagehide OPFS aborts.`,
    limits: `Uses in-memory adapter mocks and synthetic BroadcastCollectionCoordinator channels rather than physical Chromium bfcache teardown.`,
  },
  owns: [`src/persisted.ts`, `src/errors.ts`, `src/broadcast-coordinator.ts`],
  histories: {
    arbitrary: historyArbitrary,
    runs: 48,
    fixedSeeds: [251801],
    states: [...ALL_STATES],
    constructed: [
      {
        name: `startup loadSubset with pure pagehide`,
        enters: [`startup-load-subset:pure-pagehide`],
        build: () => ({
          phase: `startup-load-subset`,
          errorShape: `direct-pagehide`,
          followUp: `none`,
        }),
      },
      {
        name: `startup loadSubset with non-pagehide error`,
        enters: [`startup-load-subset:non-pagehide`],
        build: () => ({
          phase: `startup-load-subset`,
          errorShape: `non-pagehide`,
          followUp: `none`,
        }),
      },
      {
        name: `runtime persist with pure pagehide and no followup`,
        enters: [`runtime-persist:pure-pagehide`],
        build: () => ({
          phase: `runtime-persist`,
          errorShape: `durability-wrapped-pagehide`,
          followUp: `none`,
        }),
      },
      {
        name: `runtime persist with pure pagehide followed by real error`,
        enters: [`runtime-persist:pure-pagehide+real-followup`],
        build: () => ({
          phase: `runtime-persist`,
          errorShape: `direct-pagehide`,
          followUp: `real-error`,
        }),
      },
      {
        name: `source reportError with pure pagehide`,
        enters: [`source-report-error:pure-pagehide`],
        build: () => ({
          phase: `source-report-error`,
          errorShape: `all-pagehide-aggregate`,
          followUp: `none`,
        }),
      },
      {
        name: `source reportError with mixed aggregate carrying pagehide cause`,
        enters: [`source-report-error:mixed-aggregate-with-pagehide-cause`],
        build: () => ({
          phase: `source-report-error`,
          errorShape: `mixed-aggregate-with-pagehide-cause`,
          followUp: `none`,
        }),
      },
      {
        name: `source reportError with empty aggregate carrying pagehide cause`,
        enters: [`source-report-error:empty-aggregate-with-pagehide-cause`],
        build: () => ({
          phase: `source-report-error`,
          errorShape: `empty-aggregate-with-pagehide-cause`,
          followUp: `none`,
        }),
      },
      {
        name: `coordinator leader pagehide keeps leader quiet while failing surviving follower`,
        enters: [
          `coordinator-leader-vs-follower:leader-pagehide-follower-fails`,
        ],
        build: () => ({
          phase: `coordinator-leader-vs-follower`,
          errorShape: `direct-pagehide`,
          followUp: `none`,
        }),
      },
    ],
  },
  resolve: (history) => history,
  model: expectedObservation,
  driver: async (plan, observe) => {
    const observation = await runPagehideCollectionHistory(plan)
    observe(`pagehide isolation`, observation)
  },
  check: (_plan, trace, expected) => {
    const observation = trace.find(
      ({ checkpoint }) => checkpoint === `pagehide isolation`,
    )?.value
    return (
      differs(
        `pagehide isolation`,
        `collection failure handling preserves local pagehide isolation and real/follower durability errors`,
        observation,
        expected,
      ) ?? pass
    )
  },
  reached: (plan) => historyStates(plan),
  timeout: 120_000,
})
