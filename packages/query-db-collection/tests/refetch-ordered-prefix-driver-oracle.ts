// The model, production driver and refinement check of the ordered-prefix
// refetch oracle in refetch-ordered-prefix-oracle.test.ts, which states the
// contract. This module registers no tests.
import {
  BTreeIndex,
  createCollection,
  createLiveQueryCollection,
  eq,
  getLoadSubsetDemandKey,
  isUndefined,
  not,
} from '@tanstack/db'
import { QueryClient, QueryObserver, hashKey } from '@tanstack/query-core'
import { rejectAt } from '../../db/tests/query/ordered-comparison-oracle.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle'
import { queryCollectionOptions } from '../src/query'
import { sameOrderedIds, settle } from './refetch-ordered-prefix-support'
import { CacheAccount } from './refetch-ordered-prefix-baseline-oracle'
import type { PrefixCompletion } from './refetch-prefix-completion'
import type { LoadSubsetOptions, SyncConfig } from '@tanstack/db'

export type Item = { id: number; rank: number; label: string }
export type Marker = { id: number; itemId: number }

// ## Model
//
// The window is a pure function of the backend rows, the local markers, and
// the query's order and window. A LEFT-joined marker filters rows after the
// provider's order and limit, so the loader must page past a filtered row.
// The model sorts the current backend rows with an independent comparator.
// It shares no production cursor, comparator, or ordering code.
export type Scenario = {
  // Without a root order index, the loader grows whole finite prefixes.
  // Omission preserves the indexed path used by the existing histories.
  loadingMode?: `indexed` | `unindexed`
  // `ignore` is explicit fault injection, never a conforming provider: it
  // honors neither cursor nor offset. Only the invalid-provider progress
  // history uses it; that history judges termination, not correct rows.
  encoding: `cursor` | `offset` | `ignore`
  // A function Query key derives each key from the request data.
  functionKey: boolean
  // One order term uses unique ranks. Two terms allow rank ties, which the
  // loader resolves with separate tie requests.
  terms: 1 | 2
  // The leading order term: a number, or a mixed-case string under the
  // default locale collation, whose order differs from code-unit order.
  orderKey: `rank` | `label`
  // The most rows one physical provider page returns. The query function
  // drains pages until the semantic request is fulfilled or exhausted.
  pageCap: number | undefined
  limit: number
  offset: number
}

export function compareRows(a: Item, b: Item, scenario: Scenario): number {
  const leading =
    scenario.orderKey === `rank`
      ? b.rank - a.rank
      : b.label.localeCompare(a.label)
  return leading || (scenario.terms === 2 ? a.id - b.id : 0)
}

export function expectedWindow(
  backend: ReadonlyMap<number, Item>,
  markers: ReadonlySet<number>,
  scenario: Scenario,
): Array<number> {
  return [...backend.values()]
    .filter((row) => markers.has(row.id))
    .sort((a, b) => compareRows(a, b, scenario))
    .slice(scenario.offset, scenario.offset + scenario.limit)
    .map((row) => row.id)
}

// The loader treats every row through its boundary as loaded, and its
// boundary is at or after the window's last row. So every backend row from
// the start of the order through that row must be in the source Collection,
// with its current values. A window shorter than its limit read the whole
// source, so then every backend row must be. The window law alone sees a
// missing row only once a marker makes it a window row; this law sees it
// while it is still latent.
export function expectedCoverage(
  backend: ReadonlyMap<number, Item>,
  markers: ReadonlySet<number>,
  scenario: Scenario,
): Array<Item> {
  const rows = [...backend.values()].sort((a, b) => compareRows(a, b, scenario))
  const window = expectedWindow(backend, markers, scenario)
  if (window.length < scenario.limit) return rows
  const end = backend.get(window.at(-1)!)!
  return rows.filter((row) => compareRows(row, end, scenario) <= 0)
}

// The commands of a history and a case; the oracle's history grammar
// generates them.
export type Command =
  | { type: `upsert`; id: number; rank: number }
  | { type: `label`; id: number; label: string }
  | { type: `delete`; id: number }
  | { type: `flip`; id: number }
  | { type: `observe`; id: number }
  | { type: `invalidate` }
  | { type: `refetch` }
  | { type: `shared-refetch`; metadata: `omitted` | `preserved` }
  | { type: `hold`; kind: `update` | `delete`; id: number }
  | { type: `release` }

export type Case = {
  scenario: Scenario
  initial: Array<{ id: number; rank: number; marked: boolean }>
  history: Array<Command>
}

// The controlled provider drains physical pages before fulfilling one exact
// demand. This exported driver helper also lets ordinary controls challenge
// its transport interpretation without adding expectations to the oracle.
function compareProviderValue(
  left: unknown,
  right: unknown,
  options: NonNullable<LoadSubsetOptions[`orderBy`]>[number][`compareOptions`],
): number {
  if (left === right) return 0
  if (left == null || right == null) {
    if (left == null && right == null) return 0
    const first = options.nulls === `first`
    return left == null ? (first ? -1 : 1) : first ? 1 : -1
  }
  let compared: number
  if (typeof left === `number` && typeof right === `number`)
    compared = left < right ? -1 : 1
  else if (typeof left === `string` && typeof right === `string`) {
    if (options.stringSort === `custom`) compared = options.compare(left, right)
    else if (options.stringSort === `lexical`) compared = left < right ? -1 : 1
    else
      compared = new Intl.Collator(
        `locale` in options ? options.locale : undefined,
        `localeOptions` in options ? options.localeOptions : undefined,
      ).compare(left, right)
  } else
    throw new Error(
      `The primary provider supports homogeneous numeric and string order values`,
    )
  return options.direction === `desc` ? -compared : compared
}

export function answerOrderedPrefixProvider(
  backend: ReadonlyMap<number, Item>,
  options: LoadSubsetOptions,
  scenario: Pick<Scenario, `pageCap`>,
  encoding: Scenario[`encoding`],
): { rows: Array<Item>; physicalPages: number; exhausted: boolean } {
  const providerPage = (
    from: number,
    remaining: number | undefined,
  ): { rows: Array<Item>; next: number | undefined } => {
    const usesCursor = encoding === `cursor` && options.cursor
    const predicates = [
      options.where,
      usesCursor ? options.cursor!.whereFrom : undefined,
    ].filter((where) => where !== undefined)
    let page = [...backend.values()].filter((row) =>
      predicates.every(
        (where) => evaluateReferenceExpression(where, row) === true,
      ),
    )
    // The endpoint follows actual request data, independently of the
    // authored Scenario used by the public-window model. A wrong requested
    // expression or direction must not be repaired by the test provider.
    if (options.orderBy?.length)
      page.sort((a, b) => {
        for (const term of options.orderBy!) {
          const compared = compareProviderValue(
            evaluateReferenceExpression(term.expression, a),
            evaluateReferenceExpression(term.expression, b),
            term.compareOptions,
          )
          if (compared !== 0) return compared
        }
        return 0
      })
    if (!usesCursor && encoding !== `ignore`)
      page = page.slice(options.offset ?? 0)
    const size = Math.min(scenario.pageCap ?? Infinity, remaining ?? Infinity)
    const rows = page.slice(from, from + size)
    const after = from + rows.length
    return {
      rows: rows.map((row) => ({ ...row })),
      next: after < page.length ? after : undefined,
    }
  }
  const limit = options.limit
  const rows: Array<Item> = []
  let from = 0
  let physicalPages = 0
  let exhausted = false
  while (limit === undefined || rows.length < limit) {
    const page = providerPage(
      from,
      limit === undefined ? undefined : limit - rows.length,
    )
    physicalPages++
    rows.push(...page.rows)
    exhausted = page.next === undefined
    if (page.next === undefined) break
    from = page.next
  }
  return { rows, physicalPages, exhausted }
}

// ## Production driver
//
// A real QueryClient backs an on-demand Query Collection, indexed by default
// or explicitly unindexed. Its query function serves each request from the
// current backend:
// `where` (including tie requests), then the encoding's continuation, then
// order and limit. A `cursor` provider applies `cursor.whereFrom` and ignores
// `offset` when a cursor is present. An `offset` provider ignores the cursor
// and skips `offset` rows. The marker Collection is a local eager source.
// Physical pages may cap, but a successful query function returns the whole
// requested subset. It drains them as required by query-collection.md,
// "Server pagination with live queries" (maintainer decision, 2026-11-24).
export type Run = {
  // The public preload outcome is data, including when it rejects before
  // the first window comparison. Successful controlled requests owe initial
  // query readiness; they do not require source Collection readiness.
  initialLoad: {
    outcome: `fulfilled` | `rejected`
    error: string | null
    windowStatus: string
    windowIds: Array<number>
  }
  windowIds: () => Array<number>
  retireOrderedConsumer: () => Promise<void>
  loadExactSubset: (options: LoadSubsetOptions) => true | Promise<void>
  unloadExactSubset: (options: LoadSubsetOptions) => void
  backend: Map<number, Item>
  markers: Set<number>
  apply: (command: Command) => Promise<void>
  requests: Array<LoadSubsetOptions>
  // Actual provider answers, including duplicates that made no Collection
  // change. These establish history reach, never expected window contents.
  providerAnswers: Array<{
    options: LoadSubsetOptions
    encoding: Scenario[`encoding`]
    actualEncoding: Scenario[`encoding`]
    rows: Array<Item>
    physicalPages: number
    exhausted: boolean
    acquisitionCountAtAnswer: number
  }>
  // Reanswers of retained empty continuation demand during the public refresh,
  // before a new loader acquisition can repair it. Query key mode comes from
  // actual configured function invocations, not a grammar label.
  emptyContinuationReanswers: () => number
  emptyContinuationRoutes: () => ReadonlyArray<{
    refresh: `refetch` | `invalidate`
    functionKey: boolean
  }>
  // Calls at the public adapter boundary, before Query metadata normalization.
  acquisitions: Array<LoadSubsetOptions>
  // Rows returned by the provider so far.
  servedRows: () => number
  // Requests whose Query key does not match their request data.
  keyMismatches: () => number
  queryKeyBuilderCalls: () => number
  setEncoding: (encoding: Scenario[`encoding`]) => void
  // Fail every provider request after the next `count` requests, until
  // cleared. A failed request rejects its Query function.
  failAfter: (count: number | undefined) => void
  // The Query cache entries this Collection owns: one per tracked request.
  cachedQueries: () => number
  // Queries an observer still holds. A refetch re-runs only these; a released
  // Query stays cached until its gcTime.
  activeQueries: () => number
  // Reports that served pages may have shifted (`loadedSubsets:invalidated`
  // events on the source Collection) so far.
  reports: () => number
  // Ordered reanswers with changed key membership or an earlier end, so far.
  // A report needs one of these; unrelated value edits do not qualify.
  changedReanswers: () => number
  // Reanswers with the same keys whose last row moves earlier in the order.
  sameKeyEarlierEnds: () => number
  // Same-key earlier ends on the deleted held boundary with an omitted gap.
  deleteHeldGaps: () => number
  // Request offsets at which the public report reached the core receiver.
  reportRequestOffsets: () => ReadonlyArray<number>
  // Independent qualifying-reanswer count when each notification arrived.
  // A delivery consumes the changes already received. Another delivery needs
  // a later qualifying reply, even within one public refetch action.
  reportChangeCounts: () => ReadonlyArray<number>
  // Make the next change application fail once: a change subscriber throws
  // while the refetched rows commit. The uncaught report that follows is
  // captured, and `restoreApplicationCapture` releases the capture.
  failNextApplication: () => void
  applicationFailures: () => ReadonlyArray<unknown>
  restoreApplicationCapture: () => void
  // Start an optimistic update of a loaded row whose handler waits until the
  // returned release is called. While it persists, the Collection holds
  // every sync transaction back.
  holdUpdate: (id: number) => () => Promise<void>
  // Whether a hold is running. No window is owed until its release.
  holding: () => boolean
  // The source Collection's rows, which the coverage law checks.
  loadedRows: () => ReadonlyMap<number, Item>
  // Public problems remain observable even when a successful shared Query
  // fetch applied the right rows and its returned promise fulfilled.
  health: () => {
    source: { failureReason: string | null; error: string | null }
    window: { failureReason: string | null; error: string | null }
  }
  sharedQueryFetches: Array<{
    functionKey: boolean
    metadata: `omitted` | `preserved`
  }>
  // Revalidate only the retained initial ordered Query through QueryClient.
  // The caller may release an optimistic hold before awaiting this promise.
  // Copies of its complete answers and retained tie rows establish reach;
  // they never compute the expected public window.
  refetchInitialPrefix: (
    observeOutcome?: (outcome: {
      outcome: `fulfilled` | `rejected`
      error: string | null
    }) => void,
  ) => Promise<{
    previousRows: Array<Item>
    rows: Array<Item>
    retainedTieRows: Array<Item>
    limit: number
    encoding: Scenario[`encoding`]
    functionKey: boolean
    held: boolean
  }>
  refetch: (opts?: { throwOnError?: boolean }) => Promise<unknown>
  // Passive W3 instrument; absent observation callback makes this a no-op.
  recordOrderedRoster: (boundary: string) => void
  cleanup: () => Promise<Array<unknown>>
}

let collectionSequence = 0

export async function startRun(
  testCase: Case,
  account?: CacheAccount,
  completion?: PrefixCompletion,
  observeRoster?: (checkpoint: string, value: unknown) => void,
): Promise<Run> {
  const { scenario } = testCase
  const id = `refetch-ordered-prefix-${collectionSequence++}`
  // Letters alternate case, so locale and code-unit orders differ.
  const letters = [`a`, `B`, `c`, `D`, `e`, `F`]
  const toItem = (row: { id: number; rank: number }): Item => ({
    id: row.id,
    rank: scenario.terms === 1 ? row.rank * 100 + row.id : row.rank,
    label:
      (letters[row.rank] ?? `z`) + (scenario.terms === 1 ? String(row.id) : ``),
  })
  const backend = new Map(testCase.initial.map((row) => [row.id, toItem(row)]))
  const markers = new Set(
    testCase.initial.filter((row) => row.marked).map((row) => row.id),
  )
  const requests: Array<LoadSubsetOptions> = []
  const providerAnswers: Run[`providerAnswers`] = []
  const acquisitions: Array<LoadSubsetOptions> = []
  const sharedRequests = new Map<
    string,
    { key: ReadonlyArray<unknown>; options: LoadSubsetOptions }
  >()
  const sharedQueryFetches: Run[`sharedQueryFetches`] = []
  let commandPhase: Command[`type`] | undefined
  let phaseAcquisitions = 0
  let queryKeyInvocations = 0
  const emptyContinuationRoutes: Array<{
    refresh: `refetch` | `invalidate`
    functionKey: boolean
  }> = []
  let encoding = scenario.encoding
  let servedRows = 0
  let keyMismatches = 0
  const keyFor = (options: LoadSubsetOptions) => {
    const demandKey = getLoadSubsetDemandKey(options)
    return demandKey === undefined ? [id] : [id, demandKey]
  }
  let failFrom: number | undefined
  const answers = new Map<string, Array<Item>>()
  let changedReanswers = 0
  let sameKeyEarlierEnds = 0
  let deleteHeldGaps = 0
  let heldRow: { kind: `update` | `delete`; id: number } | undefined
  let emptyContinuationReanswers = 0
  const serve = (options: LoadSubsetOptions): Array<Item> => {
    const page = answer(options)
    if (options.orderBy) {
      const request = JSON.stringify([
        getLoadSubsetDemandKey(options),
        options.offset,
      ])
      const previous = answers.get(request)
      if (
        (options.cursor !== undefined || (options.offset ?? 0) > 0) &&
        previous?.length === 0 &&
        page.length > 0 &&
        (commandPhase === `refetch` || commandPhase === `invalidate`) &&
        acquisitions.length === phaseAcquisitions
      ) {
        emptyContinuationReanswers++
        emptyContinuationRoutes.push({
          refresh: commandPhase,
          functionKey: queryKeyInvocations > 0,
        })
      }
      if (previous !== undefined) {
        const keys = (rows: Array<Item>) =>
          rows
            .map((row) => row.id)
            .sort()
            .join(`,`)
        const changedKeys = keys(previous) !== keys(page)
        const oldEnd = previous.at(-1)
        const newEnd = page.at(-1)
        const earlierEnd =
          oldEnd !== undefined &&
          (newEnd === undefined || compareRows(newEnd, oldEnd, scenario) < 0)
        // Report relevance is independent of payload equality: an order-equal
        // label edit cannot lose prefix coverage. A moved end can, even when
        // key membership is unchanged. Complete values remain in the separate
        // source-coverage comparison.
        if (changedKeys || earlierEnd) changedReanswers++
        if (!changedKeys && earlierEnd && newEnd !== undefined) {
          sameKeyEarlierEnds++
          if (
            heldRow?.kind === `delete` &&
            heldRow.id === oldEnd.id &&
            [...backend.values()].some(
              (row) =>
                compareRows(row, newEnd, scenario) > 0 &&
                compareRows(row, oldEnd, scenario) < 0 &&
                !previous.some((before) => before.id === row.id) &&
                !page.some((after) => after.id === row.id),
            )
          ) {
            deleteHeldGaps++
          }
        }
      }
      answers.set(request, page)
    }
    return page
  }
  const answer = (options: LoadSubsetOptions): Array<Item> => {
    requests.push(options)
    if (failFrom !== undefined && requests.length > failFrom) {
      throw new Error(`provider unavailable`)
    }
    account?.read(options, backend, encoding)
    const { rows, physicalPages, exhausted } = answerOrderedPrefixProvider(
      backend,
      options,
      scenario,
      encoding,
    )
    servedRows += rows.length
    providerAnswers.push({
      options,
      encoding,
      actualEncoding:
        encoding === `ignore`
          ? `ignore`
          : encoding === `cursor` && options.cursor
            ? `cursor`
            : `offset`,
      rows: rows.map((row) => ({ ...row })),
      physicalPages,
      exhausted,
      acquisitionCountAtAnswer: acquisitions.length,
    })
    return rows
  }

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
    },
  })
  const config = queryCollectionOptions<Item>({
    id,
    queryClient,
    queryKey: scenario.functionKey
      ? (options) => {
          queryKeyInvocations++
          return keyFor(options)
        }
      : [id],
    syncMode: `on-demand`,
    queryFn: (context) => {
      const options = context.meta!.loadSubsetOptions!
      sharedRequests.set(hashKey(context.queryKey), {
        key: context.queryKey,
        options,
      })
      if (
        scenario.functionKey &&
        JSON.stringify(context.queryKey) !== JSON.stringify(keyFor(options))
      ) {
        keyMismatches++
      }
      return completion
        ? completion.result(`provider`, () => Promise.resolve(serve(options)))
        : Promise.resolve(serve(options))
    },
    getKey: (row) => row.id,
    autoIndex: scenario.loadingMode === `unindexed` ? `off` : `eager`,
    defaultIndexType: BTreeIndex,
    // A held optimistic write stays persisting until released; the
    // backend does not change.
    onUpdate: async () => {
      await heldWrite
    },
    onDelete: async () => {
      await heldWrite
    },
  })
  // ## Passive receiving instrument: the actual adapter-held observer roster
  //
  // QueryCollectionUtilsImpl's own state field holds the same observers Map
  // that query.ts passes to Query Extensions. Collection materialization clones
  // utility descriptors while keeping that state reference. Read both references
  // and record the identity relation; public Query activity alone is not this Map.
  // These facts never predict a window or choose a product verdict. Query/cache
  // mutations can expose transient disagreement, which remains phase-tagged data.
  // A cell is available to callbacks during construction, before binding.
  const collectionUtilities: { value: object | undefined } = {
    value: undefined,
  }
  const jsonData = (value: unknown): string | null => {
    const encoded: unknown = JSON.stringify(value)
    return typeof encoded === `string` ? encoded : null
  }
  const scopeData = (options: unknown) => {
    if (options === null || typeof options !== `object`)
      return { present: false }
    const value = options as Partial<LoadSubsetOptions>
    // IR and Query data are recorded as literal JSON strings for this finite
    // numeric W3 fixture. Signals, prototypes and functions are not projected.
    return {
      present: true,
      whereJSON: jsonData(value.where),
      orderByJSON: jsonData(value.orderBy),
      cursorJSON: jsonData(value.cursor),
      offset: value.offset,
      limit: value.limit,
      refetch: value.refetch === true,
    }
  }
  const ownValue = (object: object, key: string): unknown =>
    Object.getOwnPropertyDescriptor(object, key)?.value
  // These run-local labels belong only to the passive instrument. They expose
  // same-hash Query replacement without naming a product query identity.
  const rosterObjectIds = new WeakMap<object, number>()
  let nextRosterObjectId = 1
  const rosterObjectId = (object: object) => {
    let value = rosterObjectIds.get(object)
    if (value === undefined) {
      value = nextRosterObjectId++
      rosterObjectIds.set(object, value)
    }
    return value
  }
  function recordOrderedRoster(
    boundary: string,
    detail?: { queryHash?: string; request?: LoadSubsetOptions },
  ): void {
    if (observeRoster === undefined) return
    let facts: unknown
    try {
      const state = ownValue(config.utils, `state`)
      if (state === null || typeof state !== `object`)
        throw new Error(`Query utility state is not an own data value`)
      const candidate = ownValue(state, `observers`)
      if (!(candidate instanceof Map))
        throw new Error(`Query utility observers is not a Map`)
      const held = candidate as ReadonlyMap<unknown, unknown>
      const installedState = collectionUtilities.value
        ? ownValue(collectionUtilities.value, `state`)
        : undefined
      const queries = queryClient.getQueryCache().findAll({ queryKey: [id] })
      const heldEntries = [...held].map(([logicalHash, observer]) => {
        if (
          typeof logicalHash !== `string` ||
          !(observer instanceof QueryObserver)
        )
          throw new Error(`Adapter roster entry is not a keyed QueryObserver`)
        const query = observer.getCurrentQuery()
        return { logicalHash, observer, query }
      })
      facts = {
        kind: `adapter roster snapshot`,
        boundary,
        detail: detail
          ? {
              queryHash: detail.queryHash,
              request:
                detail.request === undefined
                  ? undefined
                  : scopeData(detail.request),
            }
          : undefined,
        commandPhase,
        configStateObjectId: rosterObjectId(state),
        collectionStateObjectId:
          installedState !== null && typeof installedState === `object`
            ? rosterObjectId(installedState)
            : null,
        observersMapObjectId: rosterObjectId(candidate),
        collectionUtilitiesAvailable: collectionUtilities.value !== undefined,
        configAndCollectionShareState: installedState === state,
        configAndCollectionShareObservers:
          installedState !== null &&
          typeof installedState === `object` &&
          ownValue(installedState, `observers`) === candidate,
        counters: {
          acquisitions: acquisitions.length,
          answers: providerAnswers.length,
          requests: requests.length,
        },
        markers: [...markers],
        adapterHeld: heldEntries.map(({ logicalHash, observer, query }) => ({
          logicalHash,
          observerObjectId: rosterObjectId(observer),
          queryObjectId: rosterObjectId(query),
          queryHash: query.queryHash,
          currentQueryIsCacheMember: queries.includes(query),
          observerHasListeners: observer.hasListeners(),
          observerRequest: scopeData(observer.options.meta?.loadSubsetOptions),
          queryRequest: scopeData(query.meta?.loadSubsetOptions),
          queryDataPresent: query.state.data !== undefined,
          queryDataJSON: jsonData(query.state.data),
        })),
        // Cached non-held Queries and held inactive observers remain visible.
        // Do not filter either side to make the mapping appear one-to-one.
        queryCache: queries.map((query) => ({
          queryObjectId: rosterObjectId(query),
          queryHash: query.queryHash,
          queryKeyJSON: JSON.stringify(query.queryKey),
          publicActive: query.isActive(),
          publicObserverCount: query.getObserversCount(),
          adapterHeldCount: heldEntries.filter((entry) => entry.query === query)
            .length,
          adapterListeningCount: heldEntries.filter(
            (entry) => entry.query === query && entry.observer.hasListeners(),
          ).length,
          request: scopeData(query.meta?.loadSubsetOptions),
          queryDataPresent: query.state.data !== undefined,
          queryDataJSON: jsonData(query.state.data),
          fetchStatus: query.state.fetchStatus,
          status: query.state.status,
        })),
      }
    } catch (error) {
      // An unavailable private instrument is an explicit apparatus fact. It is
      // never an empty-roster fallback or a product-law rejection.
      facts = {
        kind: `adapter roster unavailable`,
        boundary,
        commandPhase,
        error: String(error),
      }
    }
    observeRoster(`diagnostic ordered roster ${boundary}`, facts)
  }
  const sync = config.sync.sync
  config.sync = {
    ...config.sync,
    sync: (operations) => {
      const handlers = sync(
        completion
          ? {
              ...operations,
              commit: (signal) =>
                completion.result(`source applied`, () => {
                  recordOrderedRoster(`source commit before`)
                  const result = operations.commit(signal)
                  recordOrderedRoster(`source commit returned`)
                  return result
                }),
              invalidateLoadedSubsets: () => {
                recordOrderedRoster(`report call before`)
                const result = completion.invalidate(
                  operations.invalidateLoadedSubsets,
                )
                recordOrderedRoster(`report call returned`)
                return result
              },
            }
          : operations,
      )
      if (
        handlers === undefined ||
        typeof handlers === `function` ||
        handlers.loadSubset === undefined
      )
        return handlers
      const load = handlers.loadSubset
      const unload = handlers.unloadSubset
      return {
        ...handlers,
        loadSubset: (options) => {
          account?.acquire(options)
          acquisitions.push(options)
          recordOrderedRoster(`acquisition before adapter`, {
            request: options,
          })
          const result = completion
            ? completion.result(`adapter`, () => load(options))
            : load(options)
          recordOrderedRoster(`acquisition returned`, {
            request: options,
          })
          return result
        },
        ...(unload === undefined || observeRoster === undefined
          ? {}
          : {
              unloadSubset(options: LoadSubsetOptions) {
                recordOrderedRoster(`unload before adapter`, {
                  request: options,
                })
                const result = unload.call(this, options)
                recordOrderedRoster(`unload returned`, {
                  request: options,
                })
                return result
              },
            }),
      }
    },
  }
  const items = createCollection(config)
  collectionUtilities.value = items.utils
  recordOrderedRoster(`collection created`)
  let heldWrite: Promise<void> = Promise.resolve()
  // The running hold's release, if any.
  let releaseHold: (() => Promise<void>) | undefined
  const heldPreloads: Array<Promise<void>> = []
  const hold = (kind: `update` | `delete`, rowId: number) => {
    let release!: () => void
    heldWrite = new Promise((resolve) => {
      release = resolve
    })
    const transaction =
      kind === `update`
        ? items.update(rowId, (draft) => {
            draft.label += `!`
          })
        : items.delete(rowId)
    return async () => {
      release()
      await transaction.when(`settled`)
      await settle()
    }
  }

  let reports = 0
  const reportRequestOffsets: Array<number> = []
  const reportChangeCounts: Array<number> = []
  items.on(`loadedSubsets:invalidated`, () => {
    recordOrderedRoster(`report event before`)
    completion?.delivered()
    reports++
    reportRequestOffsets.push(acquisitions.length)
    reportChangeCounts.push(changedReanswers)
    recordOrderedRoster(`report event returned`)
  })
  let failApplication = false
  // A change subscriber's throw reaches no caller; core reports it uncaught
  // (issue #2602). The capture records that report instead of letting it
  // crash the run, and the cleanup restores the queue.
  let applicationFailures: Array<unknown> = []
  let restoreQueueMicrotask: (() => void) | undefined
  const restoreApplicationCapture = () => {
    restoreQueueMicrotask?.()
    restoreQueueMicrotask = undefined
  }
  items.subscribeChanges(() => {
    recordOrderedRoster(`source publication`)
    if (!failApplication) return
    failApplication = false
    const queueMicrotask = globalThis.queueMicrotask.bind(globalThis)
    applicationFailures = []
    restoreQueueMicrotask = () => {
      globalThis.queueMicrotask = queueMicrotask
    }
    globalThis.queueMicrotask = (callback) =>
      queueMicrotask(() => {
        try {
          callback()
        } catch (error) {
          if (
            (error as Error | undefined)?.message === `change subscriber failed`
          )
            applicationFailures.push(error)
          else throw error
        }
      })
    throw new Error(`change subscriber failed`)
  })

  let markerSync!: Parameters<SyncConfig<Marker, number>[`sync`]>[0]
  const markerCollection = createCollection<Marker, number>({
    id: `${id}-markers`,
    getKey: (marker) => marker.id,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        markerSync = operations
        operations.begin()
        for (const itemId of markers) {
          operations.write({ type: `insert`, value: { id: itemId, itemId } })
        }
        if (completion)
          completion.result(`marker applied`, () => operations.commit())
        else operations.commit()
        operations.markReady()
      },
    },
  })

  const window = createLiveQueryCollection((q) => {
    const ordered = q
      .from({ item: items })
      .leftJoin({ marker: markerCollection }, ({ item, marker }) =>
        eq(item.id, marker.itemId),
      )
      .where(({ marker }) => not(isUndefined(marker.itemId)))
      .orderBy(
        ({ item }) => (scenario.orderKey === `rank` ? item.rank : item.label),
        `desc`,
      )
    return (
      scenario.terms === 2
        ? ordered.orderBy(({ item }) => item.id, `asc`)
        : ordered
    )
      .offset(scenario.offset)
      .limit(scenario.limit)
      .select(({ item }) => ({ id: item.id }))
  })

  const observers: Array<{ cleanup: () => Promise<void> }> = []
  const applyCommand = async (command: Command): Promise<void> => {
    switch (command.type) {
      case `upsert`:
        backend.set(command.id, toItem(command))
        return
      case `label`: {
        const row = backend.get(command.id)
        if (row !== undefined)
          backend.set(command.id, { ...row, label: command.label })
        return
      }
      case `delete`:
        backend.delete(command.id)
        return
      case `flip`: {
        const marked = markers.has(command.id)
        if (marked) markers.delete(command.id)
        else markers.add(command.id)
        markerSync.begin()
        markerSync.write({
          type: marked ? `delete` : `insert`,
          value: { id: command.id, itemId: command.id },
        })
        const receipt = completion
          ? completion.result(`marker applied`, () => markerSync.commit())
          : markerSync.commit()
        if (receipt !== true) await receipt
        await settle()
        return
      }
      case `observe`: {
        const observer = createLiveQueryCollection((q) =>
          q
            .from({ item: items })
            .where(({ item }) => eq(item.id, command.id))
            .select(({ item }) => ({ id: item.id })),
        )
        observers.push(observer)
        // A preload waits until its rows are visible, so under a hold it
        // settles only after the release.
        const preload = observer.preload()
        if (releaseHold === undefined) await preload
        else heldPreloads.push(preload)
        await settle()
        return
      }
      case `invalidate`:
        if (completion)
          await completion.result(`Query invalidation`, () =>
            queryClient.invalidateQueries({ queryKey: [id] }),
          )
        else await queryClient.invalidateQueries({ queryKey: [id] })
        await settle()
        return
      case `refetch`:
        if (completion)
          await completion.result(`utils refetch`, () => items.utils.refetch())
        else await items.utils.refetch()
        await settle()
        return
      case `shared-refetch`:
        // Query keys name shared Query documents. Another public Query
        // caller may fetch the exact same data without installing adapter
        // metadata (query-collection.md, Using Query Key Builders). Keep the
        // original immutable options to fulfill that exact demand; omission
        // of metadata changes neither its identity nor its response scope.
        for (const query of queryClient
          .getQueryCache()
          .findAll({ queryKey: [id], type: `active` })) {
          const request = sharedRequests.get(query.queryHash)
          if (request === undefined) continue
          await queryClient.fetchQuery({
            queryKey: request.key,
            staleTime: 0,
            retry: false,
            meta:
              command.metadata === `preserved`
                ? { loadSubsetOptions: request.options }
                : undefined,
            queryFn: (context) => {
              if (request.options.orderBy?.length) {
                sharedQueryFetches.push({
                  functionKey: queryKeyInvocations > 0,
                  metadata:
                    context.meta?.loadSubsetOptions === undefined
                      ? `omitted`
                      : `preserved`,
                })
              }
              return serve(request.options)
            },
          })
        }
        await settle()
        return
      // A row that is not loaded cannot take an optimistic write, so the
      // hold is a no-op then.
      case `hold`:
        if (releaseHold === undefined && items.has(command.id)) {
          heldRow = { kind: command.kind, id: command.id }
          releaseHold = hold(command.kind, command.id)
          await settle()
        }
        return
      case `release`: {
        const release = releaseHold
        releaseHold = undefined
        heldRow = undefined
        await release?.()
        await Promise.all(heldPreloads.splice(0))
        await settle()
        return
      }
    }
  }

  const perform = async (command: Command): Promise<void> => {
    const previousPhase = commandPhase
    const previousAcquisitions = phaseAcquisitions
    commandPhase = command.type
    phaseAcquisitions = acquisitions.length
    try {
      recordOrderedRoster(`command ${command.type} before`)
      await applyCommand(command)
      recordOrderedRoster(`command ${command.type} returned`)
    } finally {
      commandPhase = previousPhase
      phaseAcquisitions = previousAcquisitions
    }
  }

  const apply = (command: Command): Promise<void> =>
    completion?.controlled
      ? completion.operation(`command ${command.type}`, () => perform(command))
      : perform(command)
  let releaseCompletionSubscription: (() => void) | undefined
  let stopQueryFacts: (() => void) | undefined

  // Install teardown before crossing the public preload boundary. A rejected
  // initial load must leave the same cleanup path as a later failed history.
  const run: Omit<Run, `initialLoad`> = {
    windowIds: () => window.toArray.map((row) => row.id),
    retireOrderedConsumer: () => window.cleanup(),
    loadExactSubset: (options) => items._sync.loadSubset(options),
    unloadExactSubset: (options) => items._sync.unloadSubset(options),
    backend,
    markers,
    apply,
    requests,
    providerAnswers,
    emptyContinuationReanswers: () => emptyContinuationReanswers,
    emptyContinuationRoutes: () => emptyContinuationRoutes,
    acquisitions,
    servedRows: () => servedRows,
    keyMismatches: () => keyMismatches,
    queryKeyBuilderCalls: () => queryKeyInvocations,
    setEncoding: (next) => {
      encoding = next
    },
    failAfter: (count) => {
      failFrom = count === undefined ? undefined : requests.length + count
    },
    cachedQueries: () =>
      queryClient.getQueryCache().findAll({ queryKey: [id] }).length,
    activeQueries: () =>
      queryClient.getQueryCache().findAll({ queryKey: [id], type: `active` })
        .length,
    reports: () => reports,
    changedReanswers: () => changedReanswers,
    sameKeyEarlierEnds: () => sameKeyEarlierEnds,
    deleteHeldGaps: () => deleteHeldGaps,
    reportRequestOffsets: () => reportRequestOffsets,
    reportChangeCounts: () => reportChangeCounts,
    failNextApplication: () => {
      failApplication = true
    },
    applicationFailures: () => applicationFailures,
    restoreApplicationCapture: () => restoreApplicationCapture(),
    holdUpdate: (rowId) => hold(`update`, rowId),
    holding: () => releaseHold !== undefined,
    loadedRows: () =>
      new Map(
        items.toArray.map(({ id: rowId, rank, label }) => [
          rowId,
          { id: rowId, rank, label },
        ]),
      ),
    health: () => ({
      source: {
        failureReason: items.health.failureReason?.message ?? null,
        error: items.health.error?.message ?? null,
      },
      window: {
        failureReason: window.health.failureReason?.message ?? null,
        error: window.health.error?.message ?? null,
      },
    }),
    sharedQueryFetches,
    refetchInitialPrefix: async (observeOutcome) => {
      const retained = queryClient
        .getQueryCache()
        .findAll({ queryKey: [id], type: `active` })
      const initial = retained.find((query) => {
        const options = query.meta?.loadSubsetOptions
        return (
          options?.orderBy?.length &&
          options.cursor === undefined &&
          (options.offset ?? 0) === 0 &&
          options.limit !== undefined
        )
      })
      if (initial === undefined)
        throw new Error(`The fixture has no retained initial ordered Query`)
      const previousRows = (initial.state.data as Array<Item>).map((row) => ({
        ...row,
      }))
      const head = previousRows[0]
      // In this fixture, a retained unordered predicate that accepts the old
      // head but rejects a change of its rank is its leading equality tie.
      // Inspect real active Query documents rather than crediting a recipe.
      const retainedTieRows = retained.flatMap((query) => {
        const options = query.meta?.loadSubsetOptions
        if (
          head === undefined ||
          options?.orderBy?.length ||
          options?.where === undefined ||
          evaluateReferenceExpression(options.where, head) !== true ||
          evaluateReferenceExpression(options.where, {
            ...head,
            rank: head.rank + 1,
          }) === true
        )
          return []
        return (query.state.data as Array<Item>).map((row) => ({ ...row }))
      })
      const limit = (initial.meta!.loadSubsetOptions as LoadSubsetOptions)
        .limit!
      const wasHeld = releaseHold !== undefined
      const usedFunctionKey = queryKeyInvocations > 0
      // Only this public operation's outcome is a product observation. Missing
      // selectors or malformed fixture premises above remain setup failures.
      try {
        await queryClient.refetchQueries({
          predicate: (query) => query === initial,
        })
      } catch (error) {
        observeOutcome?.({ outcome: `rejected`, error: String(error) })
        throw error
      }
      observeOutcome?.({ outcome: `fulfilled`, error: null })
      await settle()
      return {
        previousRows,
        rows: (initial.state.data as Array<Item>).map((row) => ({ ...row })),
        retainedTieRows,
        limit,
        encoding,
        functionKey: usedFunctionKey,
        held: wasHeld,
      }
    },
    refetch: (opts) => items.utils.refetch(opts),
    recordOrderedRoster,
    cleanup: async () => {
      const failures: Array<unknown> = []
      // A failed history can leave the uncaught capture installed; the next
      // test in this worker must not run with a patched queueMicrotask.
      restoreApplicationCapture()
      // A failed history can stop inside a hold. Release it, so its
      // transaction does not outlive this run.
      try {
        await apply({ type: `release` })
      } catch (error) {
        failures.push(error)
      }
      // Restore the original host before removing the observer and explicitly
      // cleaning Collections. This avoids re-arming GC under a controlled clock.
      recordOrderedRoster(`cleanup before detach`)
      stopRosterCache?.()
      completion?.restoreClock()
      releaseCompletionSubscription?.()
      stopQueryFacts?.()
      for (const collection of [
        ...observers,
        window,
        items,
        markerCollection,
      ]) {
        try {
          await collection.cleanup()
        } catch (error) {
          failures.push(error)
        }
      }
      try {
        queryClient.clear()
      } catch (error) {
        failures.push(error)
      }
      return failures
    },
  }
  const stopRosterCache = observeRoster
    ? queryClient.getQueryCache().subscribe((event) =>
        recordOrderedRoster(`Query cache ${event.type}`, {
          queryHash: event.query.queryHash,
        }),
      )
    : undefined
  try {
    let outcome: Run[`initialLoad`][`outcome`] = `fulfilled`
    let preloadError: unknown
    // Only this public operation's outcome becomes an observation. An
    // unrelated constructor or test-runtime error remains a runtime error.
    try {
      if (completion) await completion.result(`preload`, () => window.preload())
      else await window.preload()
    } catch (error) {
      outcome = `rejected`
      preloadError = error
    }
    await settle()
    if (completion) {
      // Admission follows the original preload and native scheduling turns.
      // The extra real consumer retains that already established live query.
      const publicIdle = () => ({
        sourceLoading: items.isLoadingSubset,
        windowLoading: window.isLoadingSubset,
        sourceSubscribers: items.subscriberCount,
        windowSubscribers: window.subscriberCount,
        queries: queryClient
          .getQueryCache()
          .findAll({ queryKey: [id] })
          .map((query) => ({
            fetchStatus: query.state.fetchStatus,
            status: query.state.status,
            hasPromise: query.promise !== undefined,
          })),
      })
      const counters = () => ({
        acquisitions: acquisitions.length,
        answers: providerAnswers.length,
        requests: requests.length,
        reports,
      })
      const beforeAttachment = counters()
      const initialIdle = publicIdle()
      const initialResults = completion.snapshot()
      completion.admission(`before attachment`, {
        counters: beforeAttachment,
        publicIdle: initialIdle,
      })
      if (
        initialIdle.sourceLoading ||
        initialIdle.windowLoading ||
        initialIdle.queries.some((query) => query.fetchStatus !== `idle`) ||
        initialResults.notificationPending ||
        initialResults.results.some((fact) => fact.outcome !== `fulfilled`)
      )
        throw new Error(
          `Prefix original preload did not establish admission facts`,
        )
      const subscription = window.subscribeChanges(
        observeRoster
          ? () => {
              completion.changed()
              recordOrderedRoster(`window publication`)
            }
          : completion.changed,
      )
      releaseCompletionSubscription = () => subscription.unsubscribe()
      items.on(`loadingSubset:change`, completion.changed)
      window.on(`loadingSubset:change`, completion.changed)
      stopQueryFacts = queryClient.getQueryCache().subscribe(completion.changed)
      const currentFetches = () =>
        queryClient
          .getQueryCache()
          .findAll({
            queryKey: [id],
          })
          .flatMap((query) =>
            query.state.fetchStatus === `fetching` && query.promise
              ? [query.promise]
              : [],
          )
      completion.admission(`after attachment before clock`, {
        counters: counters(),
        publicIdle: publicIdle(),
      })
      completion.startClock(publicIdle, currentFetches)
      await completion.checkpoint(`after original preload`)
      const afterAttachment = counters()
      completion.admission(`after attachment and owned host turn`, {
        counters: afterAttachment,
        publicIdle: publicIdle(),
      })
      if (
        beforeAttachment.acquisitions !== afterAttachment.acquisitions ||
        beforeAttachment.answers !== afterAttachment.answers ||
        beforeAttachment.requests !== afterAttachment.requests ||
        beforeAttachment.reports !== afterAttachment.reports
      )
        throw new Error(
          `Prefix retaining subscription started new serving work`,
        )
    }
    const initialized: Run = {
      ...run,
      initialLoad: {
        outcome,
        error: outcome === `rejected` ? String(preloadError) : null,
        windowStatus: window.status,
        windowIds: run.windowIds(),
      },
    }
    // All initial provider requests in this grammar fulfill complete exact
    // demands. ARCHITECTURE's Initial demand and Atomic window publication
    // therefore require preload to fulfill on the model's complete window.
    // A promise rejection is a public counterexample, not a setup failure.
    const expected = expectedWindow(backend, markers, scenario)
    if (
      outcome !== `fulfilled` ||
      initialized.initialLoad.windowStatus !== `ready` ||
      !sameOrderedIds(initialized.initialLoad.windowIds, expected)
    ) {
      rejectAt(
        `initial ordered preload`,
        new Error(
          `Expected a fulfilled, ready initial window ${JSON.stringify(expected)}; observed ${JSON.stringify(initialized.initialLoad)}`,
          { cause: preloadError },
        ),
        `initial ordered preload`,
      )
    }
    return initialized
  } catch (primary) {
    const cleanupFailures = await run
      .cleanup()
      .catch((error: unknown) => [error])
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [primary, ...cleanupFailures],
        `initial ordered preload and cleanup failed`,
        { cause: primary },
      )
    }
    throw primary
  }
}

// ## Refinement check
//
// The checkpoints are preload, every invalidation, and every refetch. There the
// public window's
// ordered ids must equal the model's ids. The comparison keeps order, duplicates, and missing
// rows. A failure names its checkpoint, so a loader defect at preload is not
// mistaken for a refetch defect.
//
// The run also records the premise of the gap: a refetch or invalidation of a
// lagging provider after a continuation page was served. The campaigns must
// reach it, and must reach such a refetch while a hold is running.
export type Observation = {
  reachedSameKeyEarlierEndDuringHold: boolean
  reachedDeleteHeldGapReportAndRepair: boolean
  reachedLaggingRefetchAfterContinuation: boolean
  // A refetch of a lagging provider while an optimistic write held sync rows
  // back.
  reachedLaggingRefetchDuringHold: boolean
  // Such a refetch that also reported, so a loader may have judged the skip
  // while the refetched rows were held back.
  reachedReportDuringHold: boolean
  // A refetch that reported while the window was full: the loader then
  // judges whether its own first page still proves the window, and repairs
  // when a moved end leaves it unproven.
  reachedReportOverFullWindow: boolean
  // Reports over the whole run.
  reports: number
}

// A notification consumes all qualifying reanswers received before delivery.
// Another notification needs a later qualifying reply. This permits several
// turns in one public action while retaining the one-notification cap inside
// a pending burst (ordered-pagination-contract-2026-11-30). The controlled
// provider's synchronous complete replies supply this count; the dedicated
// report-boundaries companion observes acceptance and applied receipts too.
export function checkReports(
  command: Command,
  reportChanges: ReadonlyArray<number>,
  changesBefore: number,
  changesAfter: number,
  checkpoint: string,
): void {
  const reports = reportChanges.length
  if (reports > 0 && changesAfter === changesBefore) {
    rejectAt(
      `report relevance after ${command.type} at ${checkpoint}`,
      new Error(
        `a ${command.type} at ${checkpoint} reported, but no ordered request changed keys or moved its end earlier`,
      ),
      `report relevance`,
    )
  }
  let consumed = changesBefore
  for (const changes of reportChanges) {
    if (changes <= consumed)
      rejectAt(
        `report count after ${command.type} at ${checkpoint}`,
        new Error(
          `a ${command.type} at ${checkpoint} reported again without a qualifying reply after the preceding notification`,
        ),
        `report count`,
      )
    consumed = changes
  }
}

// Both the full prefix check and the marker-transition extension use this
// same window judgment. A source-prefix failure remains a separate law.
export function checkWindow(
  run: Run,
  scenario: Scenario,
  checkpoint: string,
): void {
  const expected = expectedWindow(run.backend, run.markers, scenario)
  const actual = run.windowIds()
  if (!sameOrderedIds(actual, expected)) {
    rejectAt(
      `window ${checkpoint}`,
      new Error(
        `window ${checkpoint} was ${JSON.stringify(actual)}; expected ${JSON.stringify(expected)}`,
      ),
      `ordered window`,
    )
  }
}

// At an unchanged-backend checkpoint, no report is owed and at most one
// first-page request belongs to this public refresh. A positive offset is a
// continuation even when core chose it without a scalar cursor.
export function checkUnchangedRefreshWork(
  run: Run,
  command: Command,
  requestsBefore: number,
  reportsBefore: number,
): void {
  const reports = run.reports() - reportsBefore
  if (reports > 0)
    rejectAt(
      `unchanged reports after ${command.type}`,
      new Error(
        `a ${command.type} of an unchanged backend reported ${reports} times`,
      ),
      `unchanged backend reports`,
    )
  const firstPages = run.requests
    .slice(requestsBefore)
    .filter(
      (options) =>
        options.orderBy !== undefined &&
        options.limit !== undefined &&
        options.cursor === undefined &&
        (options.offset ?? 0) === 0,
    ).length
  if (firstPages > 1)
    rejectAt(
      `unchanged first pages after ${command.type}`,
      new Error(
        `a ${command.type} of an unchanged backend started ${firstPages} first-page requests; expected at most 1`,
      ),
      `unchanged backend first pages`,
    )
}

export async function checkCase(
  testCase: Case,
  observeStep?: (
    run: Run,
    checkpoint: string,
    command: Command | undefined,
    reached: Observation,
  ) => void,
  providedAccount?: CacheAccount,
  completion?: PrefixCompletion,
  observeRoster?: (checkpoint: string, value: unknown) => void,
): Promise<Observation> {
  const account = providedAccount ?? new CacheAccount(testCase.scenario)
  const run = await startRun(testCase, account, completion, observeRoster)
  let reachedSameKeyEarlierEndDuringHold = false
  let reachedDeleteHeldGapReportAndRepair = false
  let reachedLaggingRefetchAfterContinuation = false
  let reachedLaggingRefetchDuringHold = false
  let reachedReportDuringHold = false
  let reachedReportOverFullWindow = false
  let primary: { error: unknown } | undefined
  const reached = (): Observation => ({
    reachedSameKeyEarlierEndDuringHold,
    reachedDeleteHeldGapReportAndRepair,
    reachedLaggingRefetchAfterContinuation,
    reachedLaggingRefetchDuringHold,
    reachedReportDuringHold,
    reachedReportOverFullWindow,
    reports: run.reports(),
  })
  const check = (checkpoint: string) => {
    account.check(run, checkpoint)
  }

  // A full-source request names no predicate, order, limit, or cursor. A
  // refetch may re-run one that already existed, but must not start the first.
  const isFullSource = (options: LoadSubsetOptions) =>
    options.where === undefined &&
    options.orderBy === undefined &&
    options.limit === undefined &&
    options.cursor === undefined
  const checkNoNewFullSource = (from: number, checkpoint: string) => {
    if (run.requests.slice(0, from).some(isFullSource)) return
    if (run.requests.slice(from).some(isFullSource)) {
      rejectAt(
        `bounded source ${checkpoint}`,
        new Error(`a ${checkpoint} started a full-source request`),
        `bounded acquisition`,
      )
    }
  }
  try {
    account.appliedSourceCheckpoint(run.holding(), `after preload`)
    observeStep?.(run, `after preload`, undefined, reached())
    check(`after preload`)
    // Model-only action clock: active refresh covered the latest backend edits;
    // it establishes no freshness for inactive Query cache entries.
    let backendChangesRefreshed = true
    const history: Array<Command> = [...testCase.history, { type: `refetch` }]
    for (const [step, command] of history.entries()) {
      if (
        (command.type === `refetch` || command.type === `invalidate`) &&
        !backendChangesRefreshed &&
        run.requests.some(
          (options) =>
            options.cursor !== undefined || (options.offset ?? 0) > 0,
        )
      ) {
        reachedLaggingRefetchAfterContinuation = true
      }
      if (
        command.type === `refetch` &&
        !backendChangesRefreshed &&
        run.holding()
      ) {
        reachedLaggingRefetchDuringHold = true
      }
      const requestsBefore = run.requests.length
      const reportsBefore = run.reports()
      const reanswersBefore = run.changedReanswers()
      const sameKeyEndsBefore = run.sameKeyEarlierEnds()
      const gapsBefore = run.deleteHeldGaps()
      account.before(command)
      await run.apply(command)
      account.appliedSourceCheckpoint(
        run.holding(),
        `after ${command.type} at step ${step}`,
      )
      if (
        run.deleteHeldGaps() > gapsBefore &&
        run.reports() > reportsBefore &&
        run
          .reportRequestOffsets()
          .slice(reportsBefore)
          .some((from) =>
            run.acquisitions
              .slice(from)
              .some((request) => request.refetch === true),
          )
      ) {
        reachedDeleteHeldGapReportAndRepair = true
      }
      if (run.holding() && run.sameKeyEarlierEnds() > sameKeyEndsBefore) {
        reachedSameKeyEarlierEndDuringHold = true
      }
      if (
        command.type === `refetch` &&
        run.holding() &&
        run.reports() > reportsBefore
      ) {
        reachedReportDuringHold = true
      }
      if (
        command.type === `refetch` &&
        run.reports() > reportsBefore &&
        run.windowIds().length === testCase.scenario.limit
      ) {
        reachedReportOverFullWindow = true
      }
      observeStep?.(
        run,
        `after ${command.type} at step ${step}`,
        command,
        reached(),
      )
      checkReports(
        command,
        run.reportChangeCounts().slice(reportsBefore),
        reanswersBefore,
        run.changedReanswers(),
        `step ${step}`,
      )
      if (
        command.type === `refetch` ||
        command.type === `invalidate` ||
        command.type === `shared-refetch`
      ) {
        checkNoNewFullSource(requestsBefore, `${command.type} at step ${step}`)
      }
      if (
        command.type === `upsert` ||
        command.type === `delete` ||
        command.type === `label`
      ) {
        backendChangesRefreshed = false
      } else if (command.type === `release`) {
        if (backendChangesRefreshed) check(`after release at step ${step}`)
      } else if (
        command.type === `flip` &&
        backendChangesRefreshed &&
        !run.holding()
      ) {
        check(`after flip at step ${step}`)
      } else if (
        command.type === `refetch` ||
        command.type === `invalidate` ||
        command.type === `shared-refetch`
      ) {
        backendChangesRefreshed = true
        if (!run.holding()) check(`after ${command.type} at step ${step}`)
      }
    }
    // Repeat the refetch twice with the backend unchanged. The second read
    // must serve no more rows than the first.
    const servedBy = async (command: Command) => {
      const before = run.servedRows()
      const requestsBefore = run.requests.length
      const reportsBefore = run.reports()
      account.before(command)
      await run.apply(command)
      account.appliedSourceCheckpoint(
        run.holding(),
        `after unchanged ${command.type}`,
      )
      checkUnchangedRefreshWork(run, command, requestsBefore, reportsBefore)
      return run.servedRows() - before
    }
    // The first repeat may still settle loader work that the history
    // started, so only later repeats check the first-page law.
    const before = run.servedRows()
    account.before({ type: `refetch` })
    await run.apply({ type: `refetch` })
    account.appliedSourceCheckpoint(
      run.holding(),
      `after first repeated refetch`,
    )
    const first = run.servedRows() - before
    const second = await servedBy({ type: `refetch` })
    if (second > first) {
      rejectAt(
        `after repeated refetch work`,
        new Error(
          `a repeated refetch served ${second} rows after ${first} with an unchanged backend`,
        ),
        `refetch work monotonicity`,
      )
    }
    check(`after repeated refetches`)
    // An invalidation refetches every page at once. It reads the same served
    // prefixes as an explicit refetch, so it serves no more rows.
    const invalidated = await servedBy({ type: `invalidate` })
    if (invalidated > second) {
      rejectAt(
        `after unchanged invalidation work`,
        new Error(
          `an invalidation served ${invalidated} rows; an explicit refetch of the same state served ${second}`,
        ),
        `invalidation work`,
      )
    }
    check(`after an invalidation of an unchanged backend`)
    if (run.keyMismatches() > 0) {
      rejectAt(
        `after query-key observations`,
        new Error(
          `${run.keyMismatches()} requests carried a Query key that did not match their request data`,
        ),
        `query-key identity`,
      )
    }
  } catch (error) {
    primary = { error }
  }
  const cleanupFailures = await run.cleanup()
  if (primary !== undefined && cleanupFailures.length > 0) {
    throw new AggregateError(
      [primary.error, ...cleanupFailures],
      `refetch prefix law and cleanup failed`,
      { cause: primary.error },
    )
  }
  if (primary !== undefined) throw primary.error
  if (cleanupFailures.length > 0) {
    throw new AggregateError(cleanupFailures, `refetch prefix cleanup failed`)
  }
  return reached()
}

// A history that never settles is a progress failure, not a slow pass. The
// deadline turns it into a counterexample that fast-check can shrink. It is
// generous because a long history runs many settle loops on a loaded machine.
export async function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`history did not settle within 30 s`)),
          30_000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
