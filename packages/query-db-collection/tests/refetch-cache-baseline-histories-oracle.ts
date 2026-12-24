/**
 * This oracle owns an on-demand Query Collection's promises for retained
 * Query baselines: which cached or full result serves an ordered live query's
 * demand, checked on the public window and the source rows at each settled
 * cut. It owns `src/query.ts`, `src/query-sync.ts` and
 * `src/query-extensions.ts`.
 *
 * ```ts
 * createLiveQueryCollection(exactQuery).preload()    // → the exact retained cache result, when a released Query is reacquired from its retained cache
 *                                                    // → that baseline revised by active revalidation; settled demand keeps its cached source rows and complete marker window
 * createLiveQueryCollection(narrowerQuery).preload() // → served by an applied static full Query, which stays pinned through a held full revalidation
 *                                                    // → its own exact Query, when the Query key is a function or the demand refetches
 * ```
 *
 * Retained Query baselines supplement the backend-current ordered-prefix law.
 * These histories share the primary production driver and baseline comparison.
 * They preserve exact cache projection, static full-Query serving, immutable
 * retained bindings and both legal pending-full serving choices. They do not
 * infer freshness from ordinary reacquisition or early promise settlement. */
import fc from 'fast-check'
import { IR } from '@tanstack/db'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import {
  observeComparison,
  recordedComparison,
  rejectAt,
} from '../../db/tests/query/ordered-comparison-oracle.js'
import { CacheAccount } from './refetch-ordered-prefix-baseline-oracle'
import {
  checkCase,
  startRun,
  withDeadline,
} from './refetch-ordered-prefix-driver-oracle'
import {
  resolveRetainedCacheHistory as resolveTiming,
  retainedCacheHistory as timingHistory,
} from './refetch-retained-cache-grammar-oracle'
import type { RetainedCacheHistory as TimingHistory } from './refetch-retained-cache-grammar-oracle'
import type { LoadSubsetOptions } from '@tanstack/db'
import type {
  Case,
  Command,
  Item,
  Scenario,
} from './refetch-ordered-prefix-driver-oracle'

export function registerRetainedCacheBaselines(): void {
  /** Generated receiving evidence for the strict-cursor retained-cache
   * account. The real QueryClient/Query Collection path uses the same shared
   * driver/model/check as the captured regression. This does not establish the
   * model's synthetic interval reference for offset/tie or arbitrary overlap. */

  const staleState = 'ordinary reacquisition projects older exact continuation'
  const freshState = 'revalidated cached continuation retains latent row'
  const settledState =
    'cached continuation and forward refill settle marker window'
  const required = (h: TimingHistory) => [
    h.fresh ? freshState : staleState,
    settledState,
  ]

  type Fault =
    | 'missing0'
    | 'missing3'
    | 'missing2'
    | 'value'
    | 'extra2'
    | 'wrong-scope'
    | 'missing-read'
    | 'missing-refetch-read'
    | 'stopped-continuation'
  async function execute(
    h: TimingHistory,
    observe: (checkpoint: string, value: unknown) => void,
    omit?: 'timing' | 'reacquisition',
    fault?: Fault,
  ): Promise<void> {
    const history = resolveTiming(
      omit === 'timing' ? { ...h, fresh: !h.fresh } : h,
    )
    if (omit === 'reacquisition') history.history = history.history.slice(0, 13)
    let omittedRead = false
    let refreshing = false
    let stopArmed = false
    let stopped = false
    class CalibratedAccount extends CacheAccount {
      override before(command: Command): void {
        super.before(command)
        if (command.type === 'refetch') refreshing = true
      }
      override acquire(options: LoadSubsetOptions): void {
        if (
          fault === 'stopped-continuation' &&
          stopArmed &&
          options.orderBy &&
          (options.offset ?? 0) === 2
        )
          stopped = true
        if (!stopped) super.acquire(options)
      }
      override read(
        options: LoadSubsetOptions,
        backend: ReadonlyMap<number, Item>,
        encoding: Scenario['encoding'],
      ): void {
        if (stopped) return
        if (
          (fault === 'missing-read' && !omittedRead) ||
          (fault === 'missing-refetch-read' && refreshing)
        ) {
          omittedRead = true
          return
        }
        super.read(options, backend, encoding)
      }
    }
    const account = new CalibratedAccount(history.scenario)
    let previousEvents = 0
    await observeComparison(h, observe, () =>
      withDeadline(
        checkCase(
          history,
          (run, checkpoint) => {
            const events = account.events.slice(previousEvents) as Array<{
              type: string
              key?: string
              cached?: boolean
            }>
            previousEvents = account.events.length
            if (checkpoint === 'after hold at step 12') stopArmed = true
            if (checkpoint !== 'after flip at step 13') return
            const shifted = (n: number) => n + h.idShift
            if (
              fault === 'stopped-continuation' &&
              account.projected.has(shifted(0))
            )
              rejectAt(
                'stopped continuation control',
                new Error(
                  'Stopped continuation must leave row0 outside the owed-cache union',
                ),
                'comparison control premise',
              )
            if (
              fault &&
              !fault.startsWith('missing-read') &&
              fault !== 'missing-refetch-read'
            ) {
              const originalRows = run.loadedRows
              run.loadedRows = () => {
                const rows = new Map(originalRows())
                if (
                  fault === 'missing0' ||
                  fault === 'wrong-scope' ||
                  fault === 'stopped-continuation'
                )
                  rows.delete(shifted(0))
                if (fault === 'missing3') rows.delete(shifted(3))
                if (fault === 'missing2') rows.delete(shifted(2))
                if (fault === 'value')
                  rows.set(shifted(0), {
                    ...rows.get(shifted(0))!,
                    label: 'wrong cached value',
                  })
                if (fault === 'extra2' || fault === 'wrong-scope')
                  rows.set(shifted(2), { ...run.backend.get(shifted(2))! })
                return rows
              }
              if (fault === 'stopped-continuation') run.windowIds = () => []
            }
            const retained = events.some(
              (event, index) =>
                event.type === 'acquire' &&
                event.cached &&
                !events
                  .slice(index + 1)
                  .some(
                    (later) => later.type === 'read' && later.key === event.key,
                  ),
            )
            if (!retained) return
            const id = (n: number) => n + h.idShift
            const rows = run.loadedRows()
            const emit = (state: string) => {
              observe('reach', state)
            }
            if (
              rows.has(id(0)) &&
              rows.has(id(3)) &&
              run.windowIds().length === 1 &&
              run.windowIds()[0] === id(0)
            )
              emit(settledState)
            if (!run.markers.has(id(2)) && rows.has(id(2))) emit(freshState)
            if (!run.markers.has(id(2)) && !rows.has(id(2)) && rows.has(id(0)))
              emit(staleState)
          },
          account,
        ),
      ),
    )
  }

  oracleProperty({
    id: 'query-db.refetch-retained-cache-baselines',
    law: {
      statement:
        'An ordinary reacquisition projects its exact retained cache; active revalidation revises that exact baseline, and settled demand still owes its cached source rows and complete marker window.',
      authority:
        'Query Collection guide1219–1224; ownership-lifecycle overlapModel; LoadSubset applied settlement and exact demand fulfillment; ARCHITECTURE ordered window/prefix.',
      limits:
        'Bounded strict-numeric cursor timing construction only; no offset ties, asynchronous provider failure, general synthetic mixed-snapshot reference or full-class closure.',
    },
    owns: ['src/query.ts', 'src/query-sync.ts', 'src/query-extensions.ts'],
    histories: {
      arbitrary: timingHistory,
      runs: 12,
      fixedSeeds: [20261203],
      states: [staleState, freshState, settledState],
      constructed: [false, true].map((fresh) => ({
        name: fresh ? freshState : staleState,
        enters: [fresh ? freshState : staleState, settledState],
        build: (h: TimingHistory) => ({ ...h, fresh }),
      })),
      fixed: [
        {
          name: 'captured retained-cache timing',
          history: {
            fresh: false,
            idShift: 0,
            rankShift: 0,
            functionKey: false,
            pageCap: undefined,
          },
        },
        {
          name: 'active-revalidation timing neighbor',
          history: {
            fresh: true,
            idShift: 0,
            rankShift: 0,
            functionKey: false,
            pageCap: undefined,
          },
        },
      ],
    },
    model: (h, observations) => recordedComparison(h, observations),
    driver: (h, observe) => execute(h, observe),
    check: (h, observations, verdict) => {
      if (verdict.kind === 'violation') return verdict
      const reached = new Set(
        observations
          .filter((o) => o.checkpoint === 'reach')
          .map((o) => o.value),
      )
      const missing = required(h).filter((state) => !reached.has(state))
      return missing.length
        ? {
            kind: 'violation',
            law: 'constructed reach',
            checkpoint: 'cached continuation after marker change',
            difference: `Missing ${missing.join('; ')}`,
          }
        : verdict
    },
    calibrations: [
      ...(
        [
          'missing0',
          'missing3',
          'missing2',
          'value',
          'extra2',
          'wrong-scope',
          'missing-read',
          'missing-refetch-read',
          'stopped-continuation',
        ] as const
      ).map((fault) => ({
        name: `rejects ${fault}`,
        history: {
          constructed: fault === 'missing2' ? freshState : staleState,
        },
        law:
          fault === 'extra2'
            ? 'cached source fidelity at cached source absence after flip at step 13'
            : fault === 'missing-read'
              ? 'exact-demand revalidation at cache required read after preload'
              : fault === 'missing-refetch-read'
                ? 'exact-demand revalidation at cache required read after refetch at step 10'
                : fault === 'stopped-continuation'
                  ? 'ordered window at ordered cache window after flip at step 13'
                  : 'cached source fidelity at cached source fidelity after flip at step 13',
        driver: (
          h: TimingHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(h, observe, undefined, fault),
      })),
      ...[false, true].map((fresh) => ({
        name: `rejects omitted ${fresh ? 'fresh' : 'stale'} timing`,
        history: { constructed: fresh ? freshState : staleState },
        law: 'constructed reach',
        driver: (
          h: TimingHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(h, observe, 'timing'),
      })),
      {
        name: 'rejects omitted cached reacquisition and refill',
        history: { constructed: staleState },
        law: 'constructed reach',
        driver: (
          h: TimingHistory,
          observe: (checkpoint: string, value: unknown) => void,
        ) => execute(h, observe, 'reacquisition'),
      },
    ],
    timeout: 120000,
  })
}

export function registerFullSourceServingBaselines(): void {
  /** The existing static full-Query refinement is a second serving route, not
   * an exact-demand cache miss. ARCHITECTURE External boundaries permits it only
   * after application, pins the narrower lease past original-owner release,
   * and keeps refetch:true/function keys exact. This receiving property uses
   * the same baseline model/source check and the real shared production driver.
   * Incomplete/failed and asynchronous application are owned by the existing
   * load-subset-lifecycle receiving histories; this property awaits full preload.
   */

  const history = fc.record({
    id: fc.integer({ min: 0, max: 12 }),
    functionKey: fc.boolean(),
    refetch: fc.boolean(),
  })
  type H = typeof history extends fc.Arbitrary<infer R> ? R : never
  const pin = 'applied static full Query serves narrower acquisition'
  const released =
    'narrower acquisition retains full Query after original release'
  const exact = 'function key retains narrower exact acquisition'
  const refetch = 'explicit subset refetch retains exact demand'
  const needs = (h: H) => [
    ...(h.functionKey ? [exact] : [pin, released]),
    ...(h.refetch ? [refetch] : []),
  ]

  async function execute(
    h: H,
    observe: (checkpoint: string, value: unknown) => void,
    omit?: 'route' | 'release' | 'refetch',
  ): Promise<void> {
    const functionKey = omit === 'route' ? !h.functionKey : h.functionKey
    const plan: Case = {
      scenario: {
        encoding: 'cursor',
        functionKey,
        terms: 1,
        orderKey: 'label',
        pageCap: undefined,
        limit: 1,
        offset: 0,
      },
      initial: [
        { id: h.id, rank: 0, marked: false },
        { id: h.id + 1, rank: 1, marked: false },
      ],
      history: [],
    }
    const account = new CacheAccount(plan.scenario)
    const run = await startRun(plan, account)
    const extras: Array<{
      options: LoadSubsetOptions
      controller: AbortController
    }> = []
    let primary: unknown
    const emit = (state: string) => {
      observe('reach', state)
    }
    try {
      account.appliedSourceCheckpoint(false, 'full preload applied')
      account.check(run, 'full preload')
      const before = run.requests.length
      await run.apply({ type: 'observe', id: h.id })
      account.appliedSourceCheckpoint(false, 'narrower preload settled')
      account.checkSource(run, 'narrower acquisition')
      const routes = account.events as Array<{
        type: string
        coveredByAppliedFullSource?: boolean
      }>
      const pinned = routes.some(
        (e) => e.type === 'acquire' && e.coveredByAppliedFullSource,
      )
      if (pinned && run.activeQueries() === 1 && run.requests.length === before)
        emit(pin)
      if (
        !pinned &&
        functionKey &&
        run.activeQueries() === 2 &&
        run.requests.length > before
      )
        emit(exact)
      if (h.refetch && omit !== 'refetch') {
        const controller = new AbortController()
        const options: LoadSubsetOptions = {
          where: new IR.Func('eq', [
            new IR.PropRef(['id']),
            new IR.Value(h.id),
          ]),
          refetch: true,
          signal: controller.signal,
        }
        extras.push({ options, controller })
        const reads = run.requests.length
        await run.loadExactSubset(options)
        account.appliedSourceCheckpoint(false, 'exact refetch applied')
        account.checkSource(run, 'exact refetch')
        if (
          run.requests.length > reads &&
          run.acquisitions.at(-1)?.refetch === true &&
          run.requests.at(-1)?.where !== undefined
        )
          emit(refetch)
      }
      if (omit !== 'release') {
        await run.retireOrderedConsumer()
        account.appliedSourceCheckpoint(
          false,
          'original ordered consumer retired',
        )
        account.checkSource(run, 'original full owner release')
        if (
          pinned &&
          run.activeQueries() >= 1 &&
          account.acquisitions.size >= 1
        )
          emit(released)
      }
    } catch (error) {
      primary = error
    }
    const cleanup: Array<unknown> = []
    for (const { options, controller } of extras) {
      try {
        run.unloadExactSubset(options)
        controller.abort()
      } catch (error) {
        cleanup.push(error)
      }
    }
    cleanup.push(...(await run.cleanup()))
    if (primary !== undefined) {
      if (cleanup.length)
        throw new AggregateError(
          [primary, ...cleanup],
          'full-source judgment and cleanup failed',
          { cause: primary },
        )
      throw primary
    }
    if (cleanup.length)
      throw new AggregateError(cleanup, 'full-source cleanup failed')
  }

  oracleProperty({
    id: 'query-db.refetch-full-source-serving',
    law: {
      statement:
        'An applied active static full Query may serve and remain pinned by a narrower acquisition; function keys and explicit refetch retain exact-demand semantics.',
      authority:
        'ARCHITECTURE External boundaries/Query-db ownership; load-subset-lifecycle full-source refinement and application receiving laws.',
      limits:
        'Successful synchronous provider; full preload completes before narrower acquisition. No new pending/failed-full or asynchronous application claim.',
    },
    owns: ['src/query.ts', 'src/query-sync.ts', 'src/query-extensions.ts'],
    histories: {
      arbitrary: history,
      runs: 12,
      fixedSeeds: [20261203],
      states: [pin, released, exact, refetch],
      constructed: [
        {
          name: pin,
          enters: [pin, released],
          build: (h: H) => ({ ...h, functionKey: false, refetch: false }),
        },
        {
          name: exact,
          enters: [exact],
          build: (h: H) => ({ ...h, functionKey: true, refetch: false }),
        },
        {
          name: refetch,
          enters: [refetch],
          build: (h: H) => ({ ...h, functionKey: false, refetch: true }),
        },
      ],
    },
    model: (h, observations) => recordedComparison(h, observations),
    driver: (h, observe) =>
      observeComparison(h, observe, () => execute(h, observe)),
    check: (h, observations, verdict) => {
      if (verdict.kind === 'violation') return verdict
      const found = new Set(
        observations
          .filter((o) => o.checkpoint === 'reach')
          .map((o) => o.value),
      )
      const missing = needs(h).filter((s) => !found.has(s))
      return missing.length
        ? {
            kind: 'violation',
            law: 'constructed reach',
            checkpoint: 'full-source serving route',
            difference: `Missing ${missing.join('; ')}`,
          }
        : verdict
    },
    calibrations: [
      ...[pin, exact].map((state) => ({
        name: `rejects omitted ${state}`,
        history: { constructed: state },
        law: 'constructed reach',
        driver: (h: H, observe: (checkpoint: string, value: unknown) => void) =>
          observeComparison(h, observe, () => execute(h, observe, 'route')),
      })),
      {
        name: 'rejects omitted original full owner release',
        history: { constructed: pin },
        law: 'constructed reach',
        driver: (h: H, observe: (checkpoint: string, value: unknown) => void) =>
          observeComparison(h, observe, () => execute(h, observe, 'release')),
      },
      {
        name: 'rejects omitted exact subset refetch',
        history: { constructed: refetch },
        law: 'constructed reach',
        driver: (h: H, observe: (checkpoint: string, value: unknown) => void) =>
          observeComparison(h, observe, () => execute(h, observe, 'refetch')),
      },
    ],
    timeout: 120000,
  })
}

export function registerHeldFullBindingBaselines(): void {
  /**
   * An existing narrower binding and a new narrower scope differ while a newer
   * full-source result awaits application. The existing binding keeps its full
   * Query until its own final release. A new scope may select its own exact
   * result or eligible full application; the shared source comparison runs at
   * the named applied cut. Run does not expose the new preload's pending state,
   * so this property makes no promise-settlement observation during the hold.
   *
   * Authority: ARCHITECTURE External boundaries / Query-db ownership; Query
   * Collection guide, on-demand reuse; load-subset-lifecycle's applied-full,
   * pending-full and previousFullResult application receiving histories.
   *
   * This companion uses the shared CacheAccount and actual checkCase.
   * It does not compute source/window expectations from observations. The two
   * binding facts below measure real provider scopes, acquisitions, held source
   * rows and Query counts, corroborated by model binding events. New demand may
   * read its own exact scope or wait for eligible full application. Required
   * reach records held admission and a later compared applied result, not one
   * implementation's route or unobserved narrow-preload promise timing.
   * Its declared reach does not replace the shared comparison after release.
   *
   * A separate comparison control omits only the new exact-read observation
   * supplied to the account. Real provider behavior stays unchanged. The shared
   * judgment must accept its legal full-wait representation and must reject that
   * representation when the named applied checkpoint is withheld. This is not
   * evidence that the production adapter exercised a waiting route.
   *
   * Limits: static keys, synchronous successful controlled provider, a label
   * order forcing initial full-source loading, and optimistic update holds.
   * No pending transport, failed refresh, arbitrary overlap, function-key or
   * persisted ownership claim. The existing full-coverage companion owns its
   * function-key, explicit-refetch and original-owner-release neighbors.
   */

  const retained =
    'existing narrower full binding survives held full revalidation'
  const newDemand =
    'new demand admitted during held full application reaches compared result'
  const actualExact =
    'actual receiver reads new exact scope while full rows are held'
  const arbitrary = fc.record({
    retained: fc.boolean(),
    id: fc.integer({ min: 0, max: 12 }),
    rankShift: fc.integer({ min: 0, max: 2 }),
    pageCap: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
  })
  type History = typeof arbitrary extends fc.Arbitrary<infer H> ? H : never
  type Omission = 'earlier-binding' | 'new-acquisition' | 'hold'
  type BindingEvent = {
    type: string
    retainedFullBinding?: boolean
    coveredByAppliedFullSource?: boolean
    eligiblePendingFullSource?: boolean
  }

  function planFor(h: History, omit?: Omission): Case {
    const history: Array<Command> = [
      ...(h.retained && omit !== 'earlier-binding'
        ? [{ type: 'observe' as const, id: h.id }]
        : []),
      ...(omit === 'hold'
        ? []
        : [{ type: 'hold' as const, kind: 'update' as const, id: h.id }]),
      { type: 'upsert', id: h.id + 2, rank: h.rankShift + 2 },
      { type: 'refetch' },
      ...(!h.retained && omit === 'new-acquisition'
        ? []
        : [{ type: 'observe' as const, id: h.retained ? h.id : h.id + 2 }]),
      { type: 'release' },
    ]
    return {
      scenario: {
        encoding: 'cursor',
        functionKey: false,
        terms: 1,
        orderKey: 'label',
        pageCap: h.pageCap,
        limit: 1,
        offset: 0,
      },
      initial: [
        { id: h.id, rank: h.rankShift, marked: false },
        { id: h.id + 1, rank: h.rankShift + 1, marked: false },
      ],
      history,
    }
  }

  function fullRequest(options: LoadSubsetOptions): boolean {
    return (
      options.where === undefined &&
      options.orderBy === undefined &&
      options.limit === undefined &&
      options.cursor === undefined &&
      (options.offset ?? 0) === 0
    )
  }

  // This is an observation identity for the repeated real acquisition, not an
  // expected cache-key algorithm. Ignore live resource/control fields only.
  function observedScope(options: LoadSubsetOptions): string {
    return JSON.stringify({
      where: options.where,
      orderBy: options.orderBy,
      limit: options.limit,
      offset: options.offset ?? 0,
      cursor: options.cursor,
    })
  }

  type Representation = 'actual' | 'wait-full' | 'wait-full-without-application'

  function isInsertedIdScope(options: LoadSubsetOptions, id: number): boolean {
    const expression = options.where as
      | {
          type?: string
          name?: string
          args?: Array<{ type?: string; path?: Array<string>; value?: unknown }>
        }
      | undefined
    return (
      expression?.type === 'func' &&
      expression.name === 'eq' &&
      expression.args?.length === 2 &&
      expression.args.some(
        (arg) =>
          arg.type === 'ref' && arg.path?.length === 1 && arg.path[0] === 'id',
      ) &&
      expression.args.some((arg) => arg.type === 'val' && arg.value === id)
    )
  }

  // This control varies only the account's observation of the first new exact
  // read. It retains the real full read, source rows, provider calls and window.
  // A full baseline is already an eligible unresolved alternative at that cut.
  class WaitingRepresentation extends CacheAccount {
    omittedExactReads = 0
    constructor(
      scenario: Scenario,
      readonly insertedId: number,
      readonly omitApplication: boolean,
    ) {
      super(scenario)
    }
    override read(
      options: LoadSubsetOptions,
      backend: ReadonlyMap<number, Item>,
      encoding: Scenario['encoding'],
    ): void {
      if (
        this.omittedExactReads === 0 &&
        !options.refetch &&
        isInsertedIdScope(options, this.insertedId)
      ) {
        this.omittedExactReads++
        this.events.push({
          type: 'comparison control omitted new exact-read observation',
        })
        return
      }
      super.read(options, backend, encoding)
    }
    override appliedSourceCheckpoint(held: boolean, checkpoint: string): void {
      if (
        this.omitApplication &&
        !held &&
        checkpoint.startsWith('after release at step ')
      ) {
        this.events.push({
          type: 'comparison control omitted applied checkpoint',
          checkpoint,
        })
        return
      }
      super.appliedSourceCheckpoint(held, checkpoint)
    }
  }

  async function execute(
    h: History,
    observe: (checkpoint: string, value: unknown) => void,
    omit?: Omission,
    representation: Representation = 'actual',
  ): Promise<void> {
    const plan = planFor(h, omit)
    const account =
      representation === 'actual'
        ? new CacheAccount(plan.scenario)
        : new WaitingRepresentation(
            plan.scenario,
            h.id + 2,
            representation === 'wait-full-without-application',
          )
    let previousRequests = 0
    let previousAcquisitions = 0
    let previousAnswers = 0
    let previousEvents = 0
    let initialAppliedFull = false
    let firstBindingScope: string | undefined
    let fullReanswerHeld = false
    let newDemandHeld = false
    const emit = (state: string) => {
      observe('reach', state)
    }
    await withDeadline(
      checkCase(
        plan,
        (run, checkpoint, command) => {
          const requests = run.requests.slice(previousRequests)
          const acquisitions = run.acquisitions.slice(previousAcquisitions)
          const answers = run.providerAnswers.slice(previousAnswers)
          const events = account.events.slice(
            previousEvents,
          ) as Array<BindingEvent>
          previousRequests = run.requests.length
          previousAcquisitions = run.acquisitions.length
          previousAnswers = run.providerAnswers.length
          previousEvents = account.events.length

          if (checkpoint === 'after preload') {
            initialAppliedFull =
              run.initialLoad.outcome === 'fulfilled' &&
              run.initialLoad.windowStatus === 'ready' &&
              !run.holding() &&
              answers.some(
                (answer) =>
                  fullRequest(answer.options) &&
                  answer.rows.some((row) => row.id === h.id) &&
                  answer.rows.some((row) => row.id === h.id + 1),
              )
          }
          if (
            command?.type === 'observe' &&
            h.retained &&
            !run.holding() &&
            firstBindingScope === undefined &&
            initialAppliedFull &&
            command.id === h.id &&
            acquisitions.length === 1 &&
            requests.length === 0 &&
            run.activeQueries() === 1 &&
            events.some(
              (event) =>
                event.type === 'acquire' &&
                event.coveredByAppliedFullSource === true,
            )
          ) {
            firstBindingScope = observedScope(acquisitions[0]!)
          }
          if (
            command?.type === 'refetch' &&
            initialAppliedFull &&
            run.holding()
          ) {
            fullReanswerHeld =
              answers.some(
                (answer) =>
                  fullRequest(answer.options) &&
                  answer.rows.some((row) => row.id === h.id + 2),
              ) && !run.loadedRows().has(h.id + 2)
          }
          if (
            command?.type === 'release' &&
            !h.retained &&
            newDemandHeld &&
            !run.holding() &&
            run.loadedRows().has(h.id + 2) &&
            events.some((event) => event.type === 'applied source checkpoint')
          ) {
            emit(newDemand)
          }
          if (
            command?.type !== 'observe' ||
            !initialAppliedFull ||
            !fullReanswerHeld ||
            !run.holding() ||
            run.loadedRows().has(h.id + 2)
          )
            return

          if (
            h.retained &&
            command.id === h.id &&
            firstBindingScope !== undefined &&
            acquisitions.length === 1 &&
            observedScope(acquisitions[0]!) === firstBindingScope &&
            requests.length === 0 &&
            run.activeQueries() === 1 &&
            events.some(
              (event) =>
                event.type === 'acquire' && event.retainedFullBinding === true,
            )
          ) {
            emit(retained)
          }
          if (
            !h.retained &&
            command.id === h.id + 2 &&
            acquisitions.length === 1 &&
            isInsertedIdScope(acquisitions[0]!, h.id + 2) &&
            events.some(
              (event) =>
                event.type === 'acquire' &&
                event.eligiblePendingFullSource === true &&
                event.retainedFullBinding !== true,
            )
          ) {
            const ownExact =
              requests.length === 1 &&
              isInsertedIdScope(requests[0]!, h.id + 2) &&
              answers.some(
                (answer) =>
                  isInsertedIdScope(answer.options, h.id + 2) &&
                  answer.rows.some((row) => row.id === h.id + 2),
              ) &&
              run.activeQueries() === 2
            const waitsForFull =
              requests.length === 0 && run.activeQueries() === 1
            newDemandHeld = ownExact || waitsForFull
            if (ownExact) emit(actualExact)
          }
        },
        account,
      ),
    )
    if (account instanceof WaitingRepresentation) {
      if (account.omittedExactReads !== 1) {
        rejectAt(
          'waiting representation control',
          new Error(
            `Expected to omit one real new-scope exact-read observation; omitted ${account.omittedExactReads}`,
          ),
          'comparison control premise',
        )
      }
      observe('comparison representation', {
        route: 'allowed pending-full wait',
        omittedExactReadObservations: 1,
        productionWaitingRouteClaim: false,
      })
    }
  }

  oracleProperty({
    id: 'query-db.refetch-held-full-binding',
    law: {
      statement:
        'A retained narrower full-source binding stays pinned during held full revalidation; a new ordinary acquisition compares at the applied cut using its exact result or eligible full serving.',
      authority:
        'ARCHITECTURE Query-db ownership; Query Collection on-demand full-source refinement; load-subset-lifecycle applied/pending/previous-full-result receiving laws.',
      limits:
        'Static-key synchronous-success histories with actual held source rows and after-release comparison; no narrow-preload promise timing, failure, pending-transport, persisted, function-key or arbitrary scheduling claim.',
    },
    owns: ['src/query.ts', 'src/query-sync.ts', 'src/query-extensions.ts'],
    histories: {
      arbitrary,
      runs: 12,
      fixedSeeds: [20261203],
      states: [retained, newDemand],
      measured: [actualExact],
      constructed: [
        {
          name: retained,
          enters: [retained],
          build: (h: History) => ({ ...h, retained: true }),
        },
        {
          name: newDemand,
          enters: [newDemand],
          build: (h: History) => ({ ...h, retained: false }),
        },
      ],
      fixed: [
        {
          name: 'retained same-scope binding during held full result',
          history: { retained: true, id: 0, rankShift: 0, pageCap: undefined },
        },
        {
          name: 'new-scope acquisition during held full result',
          history: { retained: false, id: 0, rankShift: 0, pageCap: undefined },
        },
      ],
    },
    model: (h, observations) => recordedComparison(h, observations),
    driver: (h, observe) =>
      observeComparison(h, observe, () => execute(h, observe)),
    check: (h, observations, verdict) => {
      if (verdict.kind === 'violation') return verdict
      const state = h.retained ? retained : newDemand
      const reached = observations.some(
        (o) => o.checkpoint === 'reach' && o.value === state,
      )
      return reached
        ? verdict
        : {
            kind: 'violation',
            law: 'constructed reach',
            checkpoint: 'held full-source binding',
            difference: `Missing ${state}`,
          }
    },
    calibrations: [
      {
        name: 'rejects omitted earlier same-demand binding',
        history: { constructed: retained },
        law: 'constructed reach',
        driver: (
          h: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(h, observe, () =>
            execute(h, observe, 'earlier-binding'),
          ),
      },
      {
        name: 'rejects omitted new-scope acquisition',
        history: { constructed: newDemand },
        law: 'constructed reach',
        driver: (
          h: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(h, observe, () =>
            execute(h, observe, 'new-acquisition'),
          ),
      },
      ...[retained, newDemand].map((state) => ({
        name: `rejects omitted application hold for ${state}`,
        history: { constructed: state },
        law: 'constructed reach',
        driver: (
          h: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) => observeComparison(h, observe, () => execute(h, observe, 'hold')),
      })),
    ],
    timeout: 120_000,
  })

  /** Positive and negative controls judge the same held input through the same
   * production driver and comparison. Only the model's receipt of one optional
   * exact-read observation differs. No provider response is changed or hidden
   * from the real adapter. The missing-application variant must fail before a
   * later refresh can supply the absent named checkpoint.
   */
  oracleProperty({
    id: 'query-db.refetch-held-full-wait-comparison',
    law: {
      statement:
        'The shared source judgment admits a pending-full representation after authoritative application and rejects omission of its named applied evidence.',
      authority:
        'load-subset-lifecycle pending-full and previousFullResult application laws; ARCHITECTURE applied settlement and Query-db full coverage.',
      limits:
        'Comparison-representation control over real held source data and later comparison; no actual production wait route, narrow-preload promise timing or provider-behavior claim.',
    },
    owns: ['src/query.ts', 'src/query-sync.ts', 'src/query-extensions.ts'],
    histories: {
      enumerated: [
        { retained: false, id: 0, rankShift: 0, pageCap: undefined } as History,
      ],
      states: [newDemand],
      measured: [actualExact],
    },
    label: () => 'new scope represented as waiting for the held full result',
    model: (h, observations) => recordedComparison(h, observations),
    driver: (h, observe) =>
      observeComparison(h, observe, () =>
        execute(h, observe, undefined, 'wait-full'),
      ),
    check: (_h, observations, verdict) => {
      if (verdict.kind === 'violation') return verdict
      return observations.some(
        (o) => o.checkpoint === 'reach' && o.value === newDemand,
      )
        ? verdict
        : {
            kind: 'violation',
            law: 'constructed reach',
            checkpoint: 'held full-source application control',
            difference: `Missing ${newDemand}`,
          }
    },
    calibrations: [
      {
        name: 'rejects waiting representation without named full application',
        history: { enumerated: 0 },
        law: 'applied settlement at baseline application after release at step 4',
        difference: 'serving baselines have not applied',
        driver: (
          h: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(h, observe, () =>
            execute(h, observe, undefined, 'wait-full-without-application'),
          ),
      },
    ],
    timeout: 120_000,
  })
}
