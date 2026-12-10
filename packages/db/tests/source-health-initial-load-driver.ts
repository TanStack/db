/**
 * Raw production observations for the primary source-health initial-load law.
 * This module is browser-safe: it imports the history only as a type and never
 * computes an expected gate, row set or verdict. Node and real Chromium use it.
 */
import { createCollection, createLiveQueryCollection } from '../src/index.js'
import { CollectionConfigBuilder } from '../src/query/live/collection-config-builder.js'
import { retainOracleCleanupObservation } from './oracle-cleanup.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import type { InitialLoadHistory } from './source-health-initial-load-oracle.js'
import type { HealthNode, LoadSubsetOptions } from '../src/types.js'

type Cause = number | `unknown`
export type InitialPreload =
  | { kind: `pending` | `fulfilled` }
  | { kind: `rejected` | `threw`; cause: Cause }
  | { kind: `invalid`; type: string }

type Problem = { cause: Cause; errors: Array<Cause> } | null
type NodeObservation = {
  status: string
  error: Problem
  failureReason: Problem
}
type LoadObservation = {
  serial: number
  limit: number | undefined
  ordered: boolean
  aborted: boolean
  outcome: `pending` | `fulfilled` | `rejected`
}
export type InitialLoadEvent = {
  kind: `status` | `health` | `publication` | `preload`
  status: string
}
export type InitialFatalEntry = { fatal: boolean; status: string; cause: Cause }
export type NativeInitialLoadError = {
  kind: `error` | `unhandledrejection`
  cause: Cause
  name: string | null
  message: string | null
}

export function initialLoadEnvironment() {
  return {
    typeofProcess: typeof process,
    processInGlobal: `process` in globalThis,
    processOwn: Object.hasOwn(globalThis, `process`),
    descriptorPresent:
      Object.getOwnPropertyDescriptor(globalThis, `process`) !== undefined,
  }
}

export type InitialLoadSnapshot = {
  status: string
  sourceStatus: string
  preload: InitialPreload
  health: NodeObservation
  sourceHealth: NodeObservation
  querySourceHealth: NodeObservation | null
  rows: Array<number>
  events: Array<InitialLoadEvent>
  environment: ReturnType<typeof initialLoadEnvironment>
  loads: Array<LoadObservation>
  fatalEntries: Array<InitialFatalEntry>
}
export type InitialLoadTrace = {
  held: InitialLoadSnapshot
  settled: InitialLoadSnapshot
  later: InitialLoadSnapshot
  nativeErrors: Array<NativeInitialLoadError>
  cleanupErrors?: ReadonlyArray<string>
}

export type InitialLoadProjectionPremise = {
  query: Pick<
    InitialLoadSnapshot,
    | `status`
    | `preload`
    | `health`
    | `sourceStatus`
    | `sourceHealth`
    | `querySourceHealth`
  >
  replay: boolean
  pending: ReadonlyArray<{
    token: number
    current: boolean
    relevant: boolean
    aborted: boolean
  }>
}

/**
 * Applicability of the additive single-load comparison, measured before its
 * settlement. This is apparatus selection, not an expected product outcome.
 * The broad oracle still judges every history with all its original checks.
 */
export function selectInitialLoadProjection(
  premise: InitialLoadProjectionPremise,
): { applicable: true; token: number } | { applicable: false; reason: string } {
  const { query } = premise
  if (
    query.status !== `loading` ||
    query.preload.kind !== `pending` ||
    query.health.status !== `loading` ||
    query.health.error !== null ||
    query.health.failureReason !== null
  )
    return {
      applicable: false,
      reason: `the query is not a healthy pending initial load`,
    }
  const healthy = (node: NodeObservation | null) =>
    node !== null &&
    node.status === `ready` &&
    node.error === null &&
    node.failureReason === null
  if (
    query.sourceStatus !== `ready` ||
    !healthy(query.sourceHealth) ||
    !healthy(query.querySourceHealth)
  )
    return { applicable: false, reason: `the source is not ready and healthy` }
  if (premise.replay)
    return {
      applicable: false,
      reason: `a replay belongs to the broad demand model`,
    }
  const relevant = premise.pending.filter((load) => load.relevant)
  if (relevant.length !== 1)
    return {
      applicable: false,
      reason: `the projection needs one relevant pending load`,
    }
  const selected = relevant[0]!
  if (selected.aborted)
    return { applicable: false, reason: `the pending load was aborted` }
  if (!selected.current)
    return { applicable: false, reason: `the pending load was replaced` }
  return { applicable: true, token: selected.token }
}
type ReadableCollection = {
  readonly status: string
  readonly health: HealthNode
  readonly toArray: ReadonlyArray<{ id: number }>
}

function nodeObservation(
  node: HealthNode,
  cause: (error: unknown) => Cause,
): NodeObservation {
  const problem = (value: HealthNode[`error`]): Problem =>
    value === null
      ? null
      : {
          cause: cause(value.cause),
          errors: value.errors.map((failure) => cause(failure.cause)),
        }
  return {
    status: node.status,
    error: problem(node.error),
    failureReason: problem(node.failureReason),
  }
}

/** Retain every preload channel; an invalid value or actual throw is data. */
export function trackInitialPreload(
  call: () => unknown,
  cause: (error: unknown) => Cause,
  settled: () => void = () => {},
) {
  let state: InitialPreload = { kind: `pending` }
  try {
    const returned = call()
    if (
      returned === null ||
      (typeof returned !== `object` && typeof returned !== `function`) ||
      !(`then` in returned) ||
      typeof returned.then !== `function`
    ) {
      state = {
        kind: `invalid`,
        type: returned === null ? `null` : typeof returned,
      }
    } else {
      Promise.resolve(returned).then(
        () => {
          state = { kind: `fulfilled` }
          settled()
        },
        (error: unknown) => {
          state = { kind: `rejected`, cause: cause(error) }
          settled()
        },
      )
    }
  } catch (error) {
    state = { kind: `threw`, cause: cause(error) }
  }
  return () => ({ ...state })
}

export function captureInitialLoadSnapshot(
  query: ReadableCollection,
  source: ReadableCollection,
  preload: () => InitialPreload,
  cause: (error: unknown) => Cause,
  recorded: {
    events?: ReadonlyArray<InitialLoadEvent>
    loads?: ReadonlyArray<LoadObservation>
    fatalEntries?: ReadonlyArray<InitialFatalEntry>
  } = {},
): InitialLoadSnapshot {
  const health = query.health
  return {
    status: query.status,
    sourceStatus: source.status,
    preload: preload(),
    health: nodeObservation(health, cause),
    sourceHealth: nodeObservation(source.health, cause),
    querySourceHealth: health.sources[0]
      ? nodeObservation(health.sources[0], cause)
      : null,
    rows: query.toArray.map((row) => row.id),
    events: recorded.events?.map((event) => ({ ...event })) ?? [],
    environment: initialLoadEnvironment(),
    loads: recorded.loads?.map((load) => ({ ...load })) ?? [],
    fatalEntries: recorded.fatalEntries?.map((entry) => ({ ...entry })) ?? [],
  }
}

// One native browser task drains the load's Promise work without waiting for
// the possibly broken preload. Node uses the primary owner's timer-turn cut.
export function initialLoadTask(): Promise<void> {
  if (typeof window === `undefined` || typeof MessageChannel === `undefined`)
    return new Promise((resolve) => setTimeout(resolve, 0))
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      channel.port2.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

type Row = { id: number; parentId: number }

/** Honest finite provider: requested predicates/cursor/order precede the cap. */
export function initialLoadProviderRows(
  rows: ReadonlyArray<Row>,
  options: LoadSubsetOptions,
): Array<Row> {
  const matched = rows.filter(
    (row) =>
      (!options.where ||
        evaluateReferenceExpression(options.where, row) === true) &&
      (!options.cursor ||
        evaluateReferenceExpression(options.cursor.whereFrom, row) === true),
  )
  if (options.orderBy)
    matched.sort((left, right) => {
      for (const term of options.orderBy!) {
        const a = evaluateReferenceExpression(term.expression, left)
        const b = evaluateReferenceExpression(term.expression, right)
        if (typeof a !== `number` || typeof b !== `number`)
          throw new Error(
            `The initial-load provider supports numeric order terms`,
          )
        const compared = a - b
        if (compared)
          return term.compareOptions.direction === `desc` ? -compared : compared
      }
      return left.id - right.id
    })
  const offset = options.cursor ? 0 : (options.offset ?? 0)
  return matched.slice(
    offset,
    options.limit === undefined ? undefined : offset + options.limit,
  )
}

/**
 * Hold the real initial adapter request, then reject or fulfill it. Subsequent
 * honest tie/continuation requests fulfill from the same finite input source.
 * Native-entry instrumentation records only; it never supplies a model fact.
 */
export async function receiveInitialLoad(
  history: InitialLoadHistory,
  options: {
    probeFatalEntry?: boolean
    nativeErrors?: Array<NativeInitialLoadError>
    // Raw record completion, before any native cleanup; never an expected result.
    onRecorded?: (trace: InitialLoadTrace) => void
  } = {},
): Promise<InitialLoadTrace> {
  const adapterError = new Error(history.message)
  const cause = (error: unknown): Cause =>
    error === adapterError ? 1 : `unknown`
  const events: Array<InitialLoadEvent> = []
  const fatalEntries: Array<InitialFatalEntry> = []
  const loads: Array<
    LoadObservation & { resolve: () => void; reject: (error: unknown) => void }
  > = []
  const truth = Array.from(
    { length: history.width + history.extraRows },
    (_, index) => ({
      id: history.firstId + index,
      parentId: history.firstId + index,
    }),
  )
  let serveImmediately = false
  const source = createCollection<Row, number>({
    id: `source-health-initial-source`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 60_000,
    sync: {
      sync: (sync) => {
        const served = new Set<number>()
        sync.markReady()
        return {
          loadSubset: (request: LoadSubsetOptions) => {
            const rows = initialLoadProviderRows(truth, request)
            let resolve!: () => void
            let reject!: (error: unknown) => void
            const pending = new Promise<void>((yes, no) => {
              resolve = yes
              reject = no
            })
            const load = {
              serial: loads.length + 1,
              limit: request.limit,
              ordered: request.orderBy !== undefined,
              aborted: request.signal?.aborted ?? false,
              outcome: `pending` as LoadObservation[`outcome`],
              resolve,
              reject,
            }
            loads.push(load)
            request.signal?.addEventListener(
              `abort`,
              () => {
                load.aborted = true
              },
              { once: true },
            )
            if (serveImmediately) {
              load.outcome = `fulfilled`
              resolve()
            }
            return pending.then(() => {
              sync.begin()
              for (const row of rows) {
                if (served.has(row.id)) continue
                served.add(row.id)
                sync.write({ type: `insert`, value: row })
              }
              sync.commit()
            })
          },
        }
      },
    },
  })
  const query = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.id)
      .limit(history.width),
  )
  const nativeRecord = CollectionConfigBuilder.prototype.recordSubsetError
  if (options.probeFatalEntry)
    CollectionConfigBuilder.prototype.recordSubsetError = function (
      this: typeof CollectionConfigBuilder.prototype,
      ...args: Parameters<typeof nativeRecord>
    ) {
      fatalEntries.push({
        fatal: args[1] === true,
        status: query.status,
        cause: cause(args[0]),
      })
      return Reflect.apply(nativeRecord, this, args)
    }
  const stopStatus = query.on(`status:change`, () =>
    events.push({ kind: `status`, status: query.status }),
  )
  const stopHealth = query.on(`health:change`, () =>
    events.push({ kind: `health`, status: query.status }),
  )
  let subscription: ReturnType<typeof query.subscribeChanges> | undefined
  return retainOracleCleanupObservation<InitialLoadTrace>(async () => {
    const preload = trackInitialPreload(
      () => query.preload(),
      cause,
      () => events.push({ kind: `preload`, status: query.status }),
    )
    subscription = query.subscribeChanges(
      () => events.push({ kind: `publication`, status: query.status }),
      { includeInitialState: true },
    )
    // The request's existence is a measured premise, not an assumed result.
    for (let turn = 0; turn < 8 && loads.length === 0; turn++)
      await initialLoadTask()
    const capture = () =>
      captureInitialLoadSnapshot(query, source, preload, cause, {
        events,
        loads: loads.map(({ serial, limit, ordered, aborted, outcome }) => ({
          serial,
          limit,
          ordered,
          aborted,
          outcome,
        })),
        fatalEntries,
      })
    const held = capture()
    const selected = loads.filter(
      (load) => !load.aborted && load.outcome === `pending`,
    )
    serveImmediately = history.outcome === `fulfill`
    for (const load of selected) {
      load.outcome = history.outcome === `reject` ? `rejected` : `fulfilled`
      if (history.outcome === `reject`) load.reject(adapterError)
      else load.resolve()
    }
    await initialLoadTask()
    const settled = capture()
    // Retain any native rejection event and the earlier public cut separately.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const trace: InitialLoadTrace = {
      held,
      settled,
      later: capture(),
      nativeErrors: [...(options.nativeErrors ?? [])],
    }
    options.onRecorded?.(trace)
    return trace
  }, [
    () => subscription?.unsubscribe(),
    () => query.cleanup(),
    () => source.cleanup({ dependents: true }),
    () => {
      stopStatus()
      stopHealth()
      if (options.probeFatalEntry)
        CollectionConfigBuilder.prototype.recordSubsetError = nativeRecord
    },
  ])
}
