/**
 * # Reload before first-demand activation cannot open an Effect's initial gate
 *
 * ARCHITECTURE laws 10 and 16 make settled current demand the evidence for an
 * on-demand Effect's initial readiness. Collection readiness and available rows
 * supply neither that evidence nor permission to end skipInitial suppression.
 * A reload from the public loading notification is legal: adapter entry has
 * returned, although core has not finished admitting its first acquisition.
 * A reload inside the adapter instead rejects at the documented entry guard.
 * Public cleanup with dependents at the same loading cut ends the Effect and
 * retires its demand. It must not acquire a replacement for that ended reader.
 *
 * The model keeps one logical need: the authored first window. It is uncovered
 * until the current run's provider answers have applied and fulfilled. A source
 * row applied earlier is data, not demand coverage. Ordinary initial work can
 * deliver it progressively; an active reload replacement keeps it private
 * under publication law 9, including for a non-skip Effect. Health pulses
 * before coverage produce no Effect health notice; after coverage each pulse
 * does. skipInitial suppresses only callbacks before that same coverage cut.
 *
 * The grammar crosses finite/full-source ordered acquisition, both skipInitial
 * values, no reload/adapter reload/public-loading reload, and held/fulfilled
 * current coverage. The real Effect receives native abortable Promises. This
 * controlled Node receiver makes no framework or remote-provider claim and
 * promises no particular microtask count or event order within one batch.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { CollectionReloadDuringSyncEntryError } from '../src/errors.js'
import { createDeferred } from '../src/deferred.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { createEffect } from '../src/query/effect.js'
import { withHistoryCleanup } from './optimistic-history-oracle.js'
import { pass, violation } from './oracle-property.js'
import { flushPromises } from './utils.js'
import { rowsForLoadSubset } from './query/pagination-fixtures.js'
import type { Effect } from '../src/query/effect.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'
import type { Observation } from './oracle-property.js'

type Row = { id: number; rank: number; tag: number }
type Value = { id: number; tag: number }
type Event = {
  type: `enter` | `update` | `exit`
  value: Value
  previousValue: Value | null
}
type Fact = { weight: -1 | 1; value: Value }
type ErrorDiagnostic = {
  identity: number | null
  name: string
  message: string
  ownCause: boolean
  causeIdentity: number | null
}
type Request = {
  run: number
  options: LoadSubsetOptions
  held: ReturnType<typeof createDeferred<void>>
  outcome: `pending` | `fulfilled` | `rejected`
  error?: unknown
  errorName?: string
}
export type EffectReloadGateHistory = {
  acquisition: `finite` | `full-source`
  reloadAt: `ordinary` | `adapter` | `loading event` | `loading cleanup`
  coverage: `held` | `fulfilled`
  skipInitial: boolean
  width: 1 | 2 | 3
  first: number
  tag: number
  requiredState?: string
}
type Expected = {
  lifecycle: true
  disposed: boolean
  beforeHealth: number
  initialFacts: Array<Fact>
  coveredFacts: Array<Fact>
  nextFacts: Array<Fact>
  afterHealth: number
  reload: `absent` | `entry rejected` | `fulfilled` | `cleaned-up`
  runs: number
  firstAcquisitionPath: EffectReloadGateHistory[`acquisition`]
}
type Cut = {
  admitted: boolean
  disposed: boolean
  events: Array<Event>
  healthNotices: number
  errors: Array<ErrorDiagnostic | null>
}

const authoredRows = (history: EffectReloadGateHistory): Array<Row> =>
  Array.from({ length: history.width }, (_, rank) => ({
    id: history.first + rank,
    rank,
    tag: history.tag + rank,
  }))
const copyValue = ({ id, tag }: Value): Value => ({ id, tag })
const copyPreviousValue = (value: Value | undefined): Value | null =>
  value === undefined ? null : copyValue(value)
const positive = (values: ReadonlyArray<Value>): Array<Fact> =>
  values.map((value): Fact => ({ weight: 1, value: copyValue(value) }))
// Public key formats can differ: one value transition may be an update or an
// exit plus enter. Their signed value facts agree. Keep every fact; cancelling
// an extra negative/positive pair would hide duplicate public callbacks.
const signedFacts = (events: ReadonlyArray<Event>): Array<Fact> =>
  events.flatMap((event): Array<Fact> => {
    if (event.type === `exit`)
      return [{ weight: -1, value: copyValue(event.value) }]
    if (event.type === `update` && event.previousValue)
      return [
        { weight: -1, value: copyValue(event.previousValue) },
        { weight: 1, value: copyValue(event.value) },
      ]
    return positive([event.value])
  })
const orderedFacts = (facts: ReadonlyArray<Fact>) =>
  facts
    .map((fact) => ({ weight: fact.weight, value: copyValue(fact.value) }))
    .sort(
      (a, b) =>
        a.weight - b.weight ||
        a.value.id - b.value.id ||
        a.value.tag - b.value.tag,
    )
const state = ({
  acquisition,
  skipInitial,
  reloadAt,
  coverage,
}: Pick<
  EffectReloadGateHistory,
  `acquisition` | `skipInitial` | `reloadAt` | `coverage`
>) =>
  reloadAt === `loading cleanup`
    ? `${acquisition} Effect skipInitial=${skipInitial}: cleanup at first loading notification retires demand`
    : `${acquisition} Effect skipInitial=${skipInitial}: ${reloadAt} first-load reload, ${coverage} current demand`
const cells = ([`finite`, `full-source`] as const)
  .flatMap((acquisition) =>
    [false, true].flatMap((skipInitial) =>
      (
        [`ordinary`, `adapter`, `loading event`, `loading cleanup`] as const
      ).flatMap((reloadAt) =>
        ([`held`, `fulfilled`] as const).map((coverage) => ({
          acquisition,
          skipInitial,
          reloadAt,
          coverage,
        })),
      ),
    ),
  )
  .filter(
    ({ reloadAt, coverage }) =>
      reloadAt !== `loading cleanup` || coverage === `held`,
  )
const required = new WeakMap<EffectReloadGateHistory, string>()
const constructions = cells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state(cell)}/${index}`,
    enters: [state(cell)],
    build(sample: EffectReloadGateHistory): EffectReloadGateHistory {
      const history = { ...sample, ...cell }
      required.set(history, state(cell))
      return history
    },
  })),
)

export const effectReloadGate = {
  state,
  histories: {
    arbitrary: fc
      .record({
        acquisition: fc.constantFrom(`finite` as const, `full-source` as const),
        reloadAt: fc.constantFrom(
          `ordinary` as const,
          `adapter` as const,
          `loading event` as const,
          `loading cleanup` as const,
        ),
        coverage: fc.constantFrom(`held` as const, `fulfilled` as const),
        skipInitial: fc.boolean(),
        width: fc.constantFrom(1 as const, 2 as const, 3 as const),
        first: fc.integer({ min: 1, max: 100 }),
        tag: fc.integer({ min: -100, max: 100 }),
      })
      .filter(
        ({ reloadAt, coverage }) =>
          reloadAt !== `loading cleanup` || coverage === `held`,
      ),
    runs: 40,
    fixedSeeds: [2326],
    fixed: [
      {
        name: `reload during first loading notification retains initial demand`,
        history: {
          acquisition: `finite`,
          reloadAt: `loading event`,
          coverage: `held`,
          skipInitial: false,
          width: 1,
          first: 1,
          tag: 0,
        } satisfies EffectReloadGateHistory,
      },
    ],
    states: cells.map(state),
    constructed: constructions,
  },
  resolve(history: EffectReloadGateHistory): EffectReloadGateHistory {
    return { ...history, requiredState: required.get(history) }
  },
  model(history: EffectReloadGateHistory): Expected {
    const authored = authoredRows(history)
    const first = authored[0]!
    // Current applied-and-fulfilled coverage opens one gate. An earlier
    // ordinary row write leaves that gate closed. This rule knows no loader
    // latch, tentative acquisition state, or subscription replay bookkeeping.
    const covered = history.coverage === `fulfilled`
    const replacementHold = history.reloadAt === `loading event`
    const cleanup = history.reloadAt === `loading cleanup`
    return {
      lifecycle: true,
      disposed: cleanup,
      beforeHealth: 0,
      initialFacts:
        cleanup || history.skipInitial || replacementHold
          ? []
          : positive([first]),
      coveredFacts:
        !cleanup && covered && !history.skipInitial ? positive(authored) : [],
      nextFacts:
        !cleanup && (covered || (!history.skipInitial && !replacementHold))
          ? [
              { weight: -1, value: copyValue(first) },
              { weight: 1, value: { id: first.id, tag: first.tag + 1000 } },
            ]
          : [],
      afterHealth: !cleanup && covered ? 2 : 0,
      reload: cleanup
        ? `cleaned-up`
        : history.reloadAt === `ordinary`
          ? `absent`
          : history.reloadAt === `adapter`
            ? `entry rejected`
            : `fulfilled`,
      runs: history.reloadAt === `loading event` ? 2 : 1,
      firstAcquisitionPath: history.acquisition,
    }
  },
  async driver(
    history: EffectReloadGateHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const authored = authoredRows(history)
    const requests: Array<Request> = []
    const events: Array<Event> = []
    const errors: Array<unknown> = []
    const identities = new WeakMap<object, number>()
    let nextIdentity = 1
    const identity = (value: unknown): number | null => {
      if (
        (typeof value !== `object` || value === null) &&
        typeof value !== `function`
      )
        return null
      let id = identities.get(value)
      if (id === undefined) {
        id = nextIdentity++
        identities.set(value, id)
      }
      return id
    }
    const diagnostic = (error: unknown): ErrorDiagnostic | null => {
      if (error === undefined) return null
      let name: string = typeof error
      let message = String(error)
      let ownCause = false
      let causeIdentity: number | null = null
      if (
        (typeof error === `object` && error !== null) ||
        typeof error === `function`
      ) {
        if (`name` in error && typeof error.name === `string`) name = error.name
        if (`message` in error && typeof error.message === `string`)
          message = error.message
        const cause = Object.getOwnPropertyDescriptor(error, `cause`)
        ownCause = cause !== undefined
        if (cause && `value` in cause) causeIdentity = identity(cause.value)
      }
      return {
        identity: identity(error),
        name,
        message,
        ownCause,
        causeIdentity,
      }
    }
    let sync: Parameters<SyncConfig<Row, number>[`sync`]>[0] | undefined
    let effect: Effect | undefined
    let constructorError: unknown
    let runs = 0
    let adapterActive = false
    let boundaryReached = false
    let reloadStarted = false
    let reloadResult: Expected[`reload`] | `pending` | `other rejection` =
      `absent`
    let reloadError: unknown
    let healthNotices = 0
    let firstAcquisitionPath: EffectReloadGateHistory[`acquisition`] | `other` =
      `other`
    const current = () =>
      requests.filter(
        (request) =>
          request.run === runs &&
          request.held.isPending() &&
          request.options.signal?.aborted === false,
      )
    const source = createCollection<Row, number>({
      id: `effect-initial-reload-source`,
      getKey: (row) => row.id,
      gcTime: 0,
      syncMode: `on-demand`,
      sync: {
        sync(params) {
          sync = params
          const run = ++runs
          params.markReady()
          return {
            loadSubset(options) {
              adapterActive = true
              try {
                // Judge the receiving path from the first real request,
                // before any reentry changes its ownership. A successor may
                // legitimately choose broader recovery after cancellation.
                if (requests.length === 0)
                  firstAcquisitionPath =
                    options.orderBy !== undefined &&
                    typeof options.limit === `number` &&
                    Number.isFinite(options.limit) &&
                    options.limit > 0
                      ? `finite`
                      : options.orderBy === undefined &&
                          options.limit === undefined &&
                          options.cursor === undefined
                        ? `full-source`
                        : `other`
                const held = createDeferred<void>()
                const request: Request = {
                  run,
                  options,
                  held,
                  outcome: `pending`,
                }
                const abort = () =>
                  held.reject(new DOMException(`retired run`, `AbortError`))
                options.signal?.addEventListener(`abort`, abort, { once: true })
                void held.promise.then(
                  () => {
                    request.outcome = `fulfilled`
                    options.signal?.removeEventListener(`abort`, abort)
                  },
                  (error: unknown) => {
                    request.outcome = `rejected`
                    request.error = error
                    // jsdom's native DOMException can come from another
                    // realm. Settlement and the actual signal establish
                    // retirement; the original value and name stay diagnostic.
                    if (
                      typeof error === `object` &&
                      error !== null &&
                      `name` in error &&
                      typeof error.name === `string`
                    )
                      request.errorName = error.name
                    options.signal?.removeEventListener(`abort`, abort)
                  },
                )
                requests.push(request)
                if (history.reloadAt === `adapter` && !reloadStarted)
                  requestReload()
                return held.promise
              } finally {
                adapterActive = false
              }
            },
          }
        },
      },
    })
    source.createIndex((row) => row.rank, { indexType: BTreeIndex })
    function requestReload() {
      boundaryReached =
        history.reloadAt === `adapter` ? adapterActive : !adapterActive
      reloadStarted = true
      reloadResult = `pending`
      const reset =
        history.reloadAt === `loading cleanup`
          ? source.cleanup({ dependents: true })
          : source.reload()
      void reset.then(
        () => {
          reloadResult =
            history.reloadAt === `loading cleanup` ? `cleaned-up` : `fulfilled`
        },
        (error: unknown) => {
          reloadError = error
          reloadResult =
            error instanceof CollectionReloadDuringSyncEntryError
              ? `entry rejected`
              : `other rejection`
        },
      )
    }
    const unwatch = source.on(`loadingSubset:change`, ({ isLoadingSubset }) => {
      if (
        isLoadingSubset &&
        (history.reloadAt === `loading event` ||
          history.reloadAt === `loading cleanup`) &&
        !reloadStarted
      )
        requestReload()
    })
    const cut = (offset = 0): Cut => ({
      admitted: effect !== undefined && constructorError === undefined,
      disposed: effect?.disposed ?? true,
      events: events.slice(offset).map((event) => ({
        ...event,
        value: copyValue(event.value),
        previousValue: event.previousValue && copyValue(event.previousValue),
      })),
      healthNotices,
      errors: errors.map(diagnostic),
    })
    const pulse = () => {
      const params = sync
      if (!params) throw new Error(`Initial reload receiver has no sync run`)
      params.reportError(new Error(`Effect current-demand gate witness`))
      params.reportHealthy()
    }
    await withHistoryCleanup(
      async () => {
        try {
          effect = createEffect<Value>({
            skipInitial: history.skipInitial,
            query: (q) => {
              const from = q.from({ row: source })
              return (
                history.acquisition === `full-source` ? from.distinct() : from
              )
                .orderBy(({ row }) => row.rank)
                .limit(history.width)
                .select(({ row }) => ({ id: row.id, tag: row.tag }))
            },
            onBatch(batch) {
              for (const event of batch)
                events.push({
                  type: event.type,
                  value: copyValue(event.value),
                  previousValue:
                    event.type === `update`
                      ? copyPreviousValue(event.previousValue)
                      : null,
                })
            },
            onSourceError: (error) => errors.push(error),
            onError: (error) => errors.push(error),
            onHealthChange: () => healthNotices++,
          })
        } catch (error) {
          constructorError = error
        }
        await flushPromises()
        await flushPromises()
        const params = sync
        if (!params) {
          observe(`reload gate admission`, {
            ...cut(),
            constructorError: diagnostic(constructorError),
          })
          return
        }
        observe(`reload gate admission`, {
          ...cut(),
          constructorError: diagnostic(constructorError),
        })
        const pending = current()
        observe(`reload gate receiving`, {
          boundaryReached:
            history.reloadAt === `ordinary`
              ? requests.length > 0 && !reloadStarted
              : boundaryReached,
          reload: reloadResult,
          reloadError: diagnostic(reloadError),
          runs,
          retired:
            history.reloadAt !== `loading event` ||
            requests.some(
              (request) =>
                request.run === 1 &&
                request.options.signal?.aborted === true &&
                request.outcome !== `pending`,
            ),
          heldCurrent: pending.length > 0,
          firstAcquisitionPath,
          sourceStatus: source.status,
          requestOutcomes: requests.map((request) => ({
            run: request.run,
            aborted: request.options.signal?.aborted,
            outcome: request.outcome,
            error: diagnostic(request.error),
            errorName: request.errorName,
          })),
        })
        if (history.reloadAt === `loading cleanup`) {
          // Cleanup ends the reader at this cut. Source writes after cleanup
          // would belong to a different history; no replacement is owed here.
          for (const checkpoint of [
            `reload gate before coverage`,
            `reload gate initial row`,
            `reload gate coverage`,
            `reload gate after coverage`,
            `reload gate next write`,
          ])
            observe(checkpoint, cut())
          if (
            boundaryReached &&
            firstAcquisitionPath === history.acquisition &&
            reloadResult === `cleaned-up` &&
            source.status === `cleaned-up` &&
            effect?.disposed === true &&
            runs === 1 &&
            pending.length === 0 &&
            requests.length > 0 &&
            requests.every(
              (request) =>
                request.options.signal?.aborted === true &&
                request.outcome !== `pending`,
            )
          )
            observe(`reach`, history.requiredState ?? state(history))
          return
        }
        pulse()
        observe(`reload gate before coverage`, cut())

        // Available source data is deliberately separated from provider
        // fulfillment. It cannot turn initial callbacks into later callbacks.
        const first = authored[0]!
        params.begin()
        params.write({ type: `insert`, value: { ...first } })
        await params.commit()
        await flushPromises()
        observe(`reload gate initial row`, cut())

        if (history.coverage === `fulfilled`) {
          // Answer actual current requests. A missing successor is never
          // repaired by a fixture-only unsolicited provider completion.
          const delivered = new Set<number>([first.id])
          for (let step = 0; step < authored.length * 3 + 3; step++) {
            const held = current()
            if (held.length === 0) break
            params.begin()
            for (const request of held)
              for (const row of rowsForLoadSubset(authored, request.options)) {
                if (delivered.has(row.id)) continue
                delivered.add(row.id)
                params.write({ type: `insert`, value: { ...row } })
              }
            await params.commit()
            for (const request of held) request.held.resolve()
            await flushPromises()
            await flushPromises()
          }
        }
        observe(`reload gate coverage`, cut())
        const healthBefore = healthNotices
        pulse()
        observe(`reload gate after coverage`, {
          ...cut(),
          healthNotices: healthNotices - healthBefore,
        })
        const eventOffset = events.length
        params.begin()
        params.write({
          type: `update`,
          value: { ...first, tag: first.tag + 1000 },
        })
        await params.commit()
        await flushPromises()
        observe(`reload gate next write`, cut(eventOffset))
        const actualBoundary =
          history.reloadAt === `ordinary`
            ? requests.length > 0 && !reloadStarted
            : boundaryReached
        if (
          actualBoundary &&
          firstAcquisitionPath === history.acquisition &&
          pending.length > 0 &&
          (history.coverage === `held`
            ? current().length > 0
            : current().length === 0 &&
              requests.some(
                (request) =>
                  request.run === runs && request.outcome === `fulfilled`,
              )) &&
          reloadResult ===
            (history.reloadAt === `ordinary`
              ? `absent`
              : history.reloadAt === `adapter`
                ? `entry rejected`
                : `fulfilled`) &&
          runs === (history.reloadAt === `loading event` ? 2 : 1) &&
          (history.reloadAt !== `loading event` ||
            requests.some(
              (request) =>
                request.run === 1 &&
                request.options.signal?.aborted === true &&
                request.outcome !== `pending`,
            ))
        )
          observe(`reach`, history.requiredState ?? state(history))
      },
      () => [
        unwatch,
        () => effect?.dispose(),
        () => {
          for (const request of requests) request.held.resolve()
        },
        () => source.cleanup(),
      ],
    )
  },
  check(
    history: EffectReloadGateHistory,
    trace: ReadonlyArray<Observation>,
    expected: Expected,
    law: string,
    reachLaw: string,
  ) {
    const get = (checkpoint: string) =>
      trace.find((entry) => entry.checkpoint === checkpoint)?.value
    const admission = get(`reload gate admission`) as Cut | undefined
    const before = get(`reload gate before coverage`) as Cut | undefined
    const initial = get(`reload gate initial row`) as Cut | undefined
    const covered = get(`reload gate coverage`) as Cut | undefined
    const after = get(`reload gate after coverage`) as Cut | undefined
    const next = get(`reload gate next write`) as Cut | undefined
    const receiving = get(`reload gate receiving`) as
      | {
          reload: Expected[`reload`]
          runs: number
          retired: boolean
          heldCurrent: boolean
          firstAcquisitionPath: EffectReloadGateHistory[`acquisition`] | `other`
        }
      | undefined
    for (const actual of [admission, before, initial, covered, after, next])
      if (
        !actual?.admitted ||
        actual.disposed !== expected.disposed ||
        actual.errors.length > 0
      )
        return violation(
          `Effect reload lifetime`,
          `A legal initial reload ended the Effect or reported a source error.`,
          law,
          {
            actual,
            expected: {
              admitted: true,
              disposed: expected.disposed,
              errors: [],
            },
          },
        )
      else if (
        actual.events.some(
          (event) => event.type === `update` && event.previousValue === null,
        )
      )
        return violation(
          `Effect delta previous value`,
          `An update omitted the prior public value needed for its signed delta.`,
          law,
          {
            actual: actual.events,
            expected: `Every update has its prior value`,
          },
        )
    const comparisons: Array<[string, unknown, unknown]> = [
      [
        `Effect initial readiness`,
        before?.healthNotices,
        expected.beforeHealth,
      ],
      [
        `current initial demand retained`,
        receiving?.heldCurrent,
        !expected.disposed,
      ],
      [
        `first ordered acquisition path`,
        receiving?.firstAcquisitionPath,
        expected.firstAcquisitionPath,
      ],
      [`reload boundary verdict`, receiving?.reload, expected.reload],
      [`reload sync runs`, receiving?.runs, expected.runs],
      [`reload retired old acquisition`, receiving?.retired, true],
      [`Effect admitted`, admission?.admitted, true],
      [
        `initial callback suppression`,
        orderedFacts(signedFacts(initial?.events ?? [])),
        orderedFacts(expected.initialFacts),
      ],
      [
        `current coverage callbacks`,
        orderedFacts(signedFacts(covered?.events ?? [])),
        orderedFacts(
          history.coverage === `fulfilled`
            ? expected.coveredFacts
            : expected.initialFacts,
        ),
      ],
      [`settled current gate`, after?.healthNotices, expected.afterHealth],
      [
        `next callback after initial demand`,
        orderedFacts(signedFacts(next?.events ?? [])),
        orderedFacts(expected.nextFacts),
      ],
    ]
    for (const [checkpoint, actual, prediction] of comparisons)
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `Effect readiness or callback suppression differs from current demand coverage.`,
          law,
          { actual, expected: prediction },
        )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (history.requiredState ?? state(history)),
    )
      ? pass
      : violation(
          `Effect reload gate reach`,
          `The actual reload boundary, outcome, or old acquisition retirement was not reached.`,
          reachLaw,
        )
  },
  calibrations(law: string, reachLaw: string) {
    return [
      ...constructions.flatMap(({ name }) => [
        {
          name: `${name}: missing native reload boundary`,
          law: reachLaw,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(({ checkpoint }) => checkpoint !== `reach`),
        },
        {
          name: `${name}: health delivered before current coverage`,
          law,
          history: { constructed: name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) =>
              entry.checkpoint === `reload gate before coverage`
                ? {
                    ...entry,
                    value: { ...(entry.value as Cut), healthNotices: 2 },
                  }
                : entry,
            ),
        },
      ]),
      ...cells.map((cell) => ({
        name: `${state(cell)}: extra balancing callbacks remain observable`,
        law,
        history: { constructed: `${state(cell)}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `reload gate initial row`) return entry
            const actual = entry.value as Cut
            const extra: Array<Event> = [
              { type: `exit`, value: { id: 0, tag: 0 }, previousValue: null },
              { type: `enter`, value: { id: 0, tag: 0 }, previousValue: null },
            ]
            return {
              ...entry,
              value: { ...actual, events: [...actual.events, ...extra] },
            }
          }),
      })),
      ...cells
        .filter(
          ({ coverage, reloadAt }) =>
            coverage === `fulfilled` && reloadAt !== `loading cleanup`,
        )
        .map((cell) => ({
          name: `${state(cell)}: next update requires its old value retraction`,
          law,
          history: { constructed: `${state(cell)}/0` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => {
              if (entry.checkpoint !== `reload gate next write`) return entry
              const actual = entry.value as Cut
              return {
                ...entry,
                value: {
                  ...actual,
                  events: actual.events
                    .filter((event) => event.type !== `exit`)
                    .map((event): Event => ({
                      type: `enter`,
                      value: copyValue(event.value),
                      previousValue: null,
                    })),
                },
              }
            }),
        })),
    ]
  },
}
