import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * A window that needs accepted root output waits for visible application.
 * A required facade's preparation failure crashes the root with the original
 * cause. That cause also decides its unfinished and newly requested windows.
 * A failed application does not advance the settled window. The neighboring
 * successful application advances it normally. A widening move also waits
 * for older child-only output that changes a facade already in its window.
 * The failed window's reaction reads the last publication, including an
 * optimistic root edit whose accepted replacement never became visible.
 * A forwarded signal that aborts after acceptance leaves application owed.
 * See ARCHITECTURE.md, Atomic window publication and Coherent publication.
 */
export const acceptedApplicationWindowLaw = `Windows settle only after coherent root and facade application, and a required facade failure terminates the pending and next window with its original cause.`

export const acceptedApplicationWindowCases = [
  `accepted application fails while an ordered window is waiting`,
  `accepted application succeeds while an ordered window is waiting`,
  `a widened window waits for a facade update`,
  `a widened window proceeds while an unaffected facade persists`,
  `an accepted graph write applies after its forwarded signal aborts`,
] as const

type WindowCase = (typeof acceptedApplicationWindowCases)[number]

export const acceptedApplicationWindowArbitrary = () =>
  fc.record({
    key: fc.integer({ min: 1, max: 30 }),
    replacement: fc.integer({ min: 1, max: 50 }),
    scenario: fc.constantFrom(...acceptedApplicationWindowCases),
  })

export type AcceptedApplicationWindowHistory = {
  key: number
  replacement: number
  scenario: WindowCase
}

const initialWindow = { offset: 0, limit: 1 }
const expandedWindow = { offset: 0, limit: 2 }
export const failedWindowPublication = `publication when the waiting window rejects`
const acceptedSignalAborts = `the forwarded signal aborts after acceptance`

type ExpectedObservation = Observation & {
  alternatives?: ReadonlyArray<unknown>
}

function usesFacadePersistence(scenario: WindowCase): boolean {
  return (
    scenario === acceptedApplicationWindowCases[2] ||
    scenario === acceptedApplicationWindowCases[3]
  )
}

function earlierDeclaredFacadeChanges(scenario: WindowCase): boolean {
  return scenario === acceptedApplicationWindowCases[2]
}

// Independently derive both windows from the authored rows and source update.
// Before the edited facade can apply, the first window is the complete visible
// result. On release the facade-only result may precede the wider result or
// share its publication. Acceptance can precede visible application.
function modelWindowDuringFacadePersistence({
  key,
  replacement,
  scenario,
}: AcceptedApplicationWindowHistory): Array<ExpectedObservation> {
  const changesFirst = earlierDeclaredFacadeChanges(scenario)
  const initialRows = [[key, 0]]
  const updatedFirst = [key, changesFirst ? replacement : 0]
  const finalRows = [updatedFirst, [key + 2, replacement + 1]]
  const rootEvent = {
    collection: `root`,
    changes: [[`insert`, key + 2, 0]],
    rows: finalRows,
  }
  const facadeEvent = {
    collection: `facade`,
    changes: [[`update`, key + 1, replacement]],
    rows: finalRows,
  }
  const final = {
    verdict: `fulfilled`,
    receipt: `fulfilled`,
    window: expandedWindow,
    rows: finalRows,
    rowsAtFulfillment: finalRows,
    events: changesFirst ? [facadeEvent, rootEvent] : [rootEvent],
  }
  const firstCut = {
    verdict: `pending`,
    receipt: `pending`,
    window: initialWindow,
    rows: initialRows,
    rowsAtFulfillment: null,
    events: [],
  }
  return [
    {
      checkpoint: `asked for a wider window during facade persistence`,
      value: {
        requested: 2,
        state: `persisting`,
        sourceRows: [updatedFirst[1], replacement + 1],
      },
    },
    changesFirst
      ? {
          checkpoint: `widened window while facade persists`,
          value: firstCut,
          alternatives: [{ ...firstCut, receipt: `missing` }],
        }
      : { checkpoint: `widened window while facade persists`, value: final },
    {
      checkpoint: `widened window after facade settlement`,
      value: final,
      alternatives: changesFirst
        ? [
            {
              ...final,
              events: [{ ...facadeEvent, rows: [updatedFirst] }, rootEvent],
            },
          ]
        : undefined,
    },
  ]
}

// From the authored two-root source, widening adds the second root only if
// the accepted application and its required facade together become visible.
export function modelAcceptedApplicationWindow({
  key,
  replacement,
  scenario,
}: AcceptedApplicationWindowHistory): Array<ExpectedObservation> {
  if (usesFacadePersistence(scenario))
    return modelWindowDuringFacadePersistence({ key, replacement, scenario })
  const failed = scenario === acceptedApplicationWindowCases[0]
  const aborts = scenario === acceptedApplicationWindowCases[4]
  const heldRows = [[key, -replacement, 0]]
  const appliedRow = [key, replacement, replacement]
  const widenedRows = [appliedRow, [key + 2, 0, 0]]
  return [
    { checkpoint: `held applied receipt`, value: true },
    {
      checkpoint: `window held by accepted application`,
      value: {
        verdict: `pending`,
        window: initialWindow,
        eventCount: 0,
        rows: heldRows,
      },
    },
    ...(aborts
      ? [
          {
            checkpoint: acceptedSignalAborts,
            value: {
              forwarded: true,
              wasLive: true,
              aborted: true,
              acceptance: `fulfilled`,
              application: `pending`,
              rows: heldRows,
            },
          },
        ]
      : []),
    {
      checkpoint: `application outcome`,
      value: failed
        ? {
            acceptance: `fulfilled`,
            application: `original failure`,
            mutation: `original failure`,
            status: `crashed`,
            exactRootCause: true,
            sawIndexUpdate: true,
          }
        : {
            acceptance: `fulfilled`,
            application: `fulfilled`,
            mutation: `fulfilled`,
            status: `ready`,
            exactRootCause: false,
            sawIndexUpdate: true,
          },
    },
    {
      checkpoint: `held window verdict`,
      value: failed
        ? {
            verdict: `original failure`,
            window: initialWindow,
            published: false,
          }
        : { verdict: `fulfilled`, window: expandedWindow, published: true },
    },
    {
      checkpoint: `root callbacks during accepted application`,
      value: failed ? [] : [[appliedRow], widenedRows],
      alternatives: failed ? undefined : [[widenedRows]],
    },
    ...(failed
      ? [
          {
            checkpoint: failedWindowPublication,
            value: {
              base: [[key, 0]],
              rows: heldRows,
              facadeBase: [[key + 1, 0]],
              facadeRows: [[key + 1, 0]],
              rootCallbacks: [],
              facadeCallbacks: 0,
            },
          },
          {
            checkpoint: `unchanged window verdict`,
            value: {
              verdict: `original failure`,
              window: initialWindow,
              published: false,
              rootOffers: 0,
            },
          },
        ]
      : []),
    {
      checkpoint: `next window verdict`,
      value: failed
        ? {
            verdict: `original failure`,
            window: initialWindow,
            published: false,
            rootOffers: 0,
          }
        : {
            verdict: `fulfilled`,
            window: { offset: 1, limit: 1 },
            published: true,
            rootOffers: 1,
          },
    },
    ...(failed
      ? []
      : [
          {
            checkpoint: `coherent widened graph result`,
            value: widenedRows,
          },
          { checkpoint: `next window rows`, value: [[key + 2, 0, 0]] },
        ]),
  ]
}

type SourceRow = {
  id: number
  group: number
  kind: `parent` | `child`
  value: number
}
type FacadeRow = { id: number; value: number }

// Bind the real root receipt by wrapping its public sync adapter. Index
// instrumentation lives on the already visible facade and throws during the
// root's accepted application, after the ordered window has begun waiting.
export async function driveAcceptedApplicationWindow(
  { key, replacement, scenario }: AcceptedApplicationWindowHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let writer!: Parameters<SyncConfig<SourceRow>[`sync`]>[0]
  const parent: SourceRow = { id: key, group: key, kind: `parent`, value: 0 }
  const child: SourceRow = { id: key + 1, group: key, kind: `child`, value: 0 }
  const source = createCollection<SourceRow>({
    getKey: ({ id }) => id,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      rowUpdateMode: `full`,
      sync(params) {
        writer = params
        writer.begin()
        for (const row of [parent, child]) {
          writer.write({ type: `insert`, value: row })
          writer.write({
            type: `insert`,
            value: { ...row, id: row.id + 2, group: key + 2 },
          })
        }
        writer.commit()
        writer.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, `parent`))
        .orderBy(({ parent }) => parent.id)
        .limit(1)
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, `child`))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  let receipt: SyncAppliedReceipt = true
  let rootOffers = 0
  const cancellation =
    scenario === acceptedApplicationWindowCases[4]
      ? new AbortController()
      : undefined
  let nextSignal: AbortSignal | undefined
  let offeredSignal: AbortSignal | undefined
  const live = createCollection<
    Parameters<typeof options.getKey>[0],
    string | number,
    typeof options.utils
  >({
    ...options,
    utils: options.utils,
    sync: {
      ...options.sync,
      sync: (params) =>
        options.sync.sync({
          ...params,
          commit: (signal) => {
            rootOffers++
            const forwarded = nextSignal ?? signal
            if (nextSignal) offeredSignal = forwarded
            nextSignal = undefined
            return (receipt = params.commit(forwarded))
          },
        }),
    },
  })
  const fault = new Error(`required facade index failed during application`)
  const gate = createDeferred<void>()
  let stopRoot: (() => void) | undefined
  let stopFacade: (() => void) | undefined
  let mutation: Promise<unknown> | undefined
  let activeWindow: Promise<unknown> | undefined
  const track = (
    start: () => SyncAppliedReceipt | Promise<unknown>,
    onFulfilled?: () => void,
    onRejected?: () => void,
  ) => {
    let verdict = `pending`
    const record = (error: unknown) => {
      verdict = error === fault ? `original failure` : `unexpected failure`
      onRejected?.()
    }
    let done: Promise<void>
    try {
      const result = start()
      const fulfill = () => {
        verdict = `fulfilled`
        onFulfilled?.()
      }
      if (result === true) {
        fulfill()
        done = Promise.resolve()
      } else done = result.then(fulfill, record)
    } catch (error) {
      record(error)
      done = Promise.resolve()
    }
    return { verdict: () => verdict, done }
  }
  const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return withOracleCleanup(async () => {
    await live.preload()
    const facade: Collection<FacadeRow> = live.get(key)!.children
    if (usesFacadePersistence(scenario)) {
      const persist = createTransaction({
        autoCommit: false,
        mutationFn: () => gate.promise,
      })
      persist.mutate(() =>
        facade.update(key + 1, { optimistic: false }, (row) => {
          row.value = -replacement
        }),
      )
      mutation = persist.commit()
      const rows = () =>
        live.toArray.map(({ id, children }) => [
          id,
          children.get(id + 1)?.value,
        ])
      type Event = {
        collection: `root` | `facade`
        changes: Array<[string, string | number, number | undefined]>
        rows: ReturnType<typeof rows>
      }
      const events: Array<Event> = []
      const rootSubscription = live.subscribeChanges(
        (changes) => {
          events.push({
            collection: `root`,
            changes: changes.map(({ type, key: changed, value }) => [
              type,
              changed,
              value.value,
            ]),
            rows: rows(),
          })
        },
        { includeInitialState: false },
      )
      const facadeSubscription = facade.subscribeChanges(
        (changes) => {
          events.push({
            collection: `facade`,
            changes: changes.map(({ type, key: changed, value }) => [
              type,
              changed,
              value.value,
            ]),
            rows: rows(),
          })
        },
        { includeInitialState: false },
      )
      stopRoot = () => rootSubscription.unsubscribe()
      stopFacade = () => facadeSubscription.unsubscribe()
      writer.begin()
      if (earlierDeclaredFacadeChanges(scenario))
        writer.write({
          type: `update`,
          value: { ...child, value: replacement },
        })
      writer.write({
        type: `update`,
        value: {
          ...child,
          id: key + 3,
          group: key + 2,
          value: replacement + 1,
        },
      })
      await writer.commit()
      const beforeOffers = rootOffers
      let rowsAtFulfillment: ReturnType<typeof rows> | null = null
      const widening = track(
        () => live.utils.setWindow({ limit: 2 }),
        () => {
          rowsAtFulfillment = rows()
        },
      )
      activeWindow = widening.done
      observe(`asked for a wider window during facade persistence`, {
        requested: 2,
        state: persist.state,
        sourceRows: [
          source.base.get(key + 1)?.value,
          source.base.get(key + 3)?.value,
        ],
      })
      const checkpoint = async () => {
        await turn()
        const offered =
          rootOffers === beforeOffers ? undefined : track(() => receipt)
        await turn()
        return {
          verdict: widening.verdict(),
          receipt: offered?.verdict() ?? `missing`,
          window: live.utils.getWindow(),
          rows: rows(),
          rowsAtFulfillment,
          events: [...events].sort((left, right) =>
            left.collection.localeCompare(right.collection),
          ),
        }
      }
      observe(`widened window while facade persists`, await checkpoint())
      gate.resolve()
      await mutation
      observe(`widened window after facade settlement`, await checkpoint())
      return
    }
    let sawIndexUpdate = false
    class ApplicationIndex extends BTreeIndex {
      override update(
        id: string | number,
        previous: FacadeRow,
        next: FacadeRow,
      ) {
        if (next.value === replacement) {
          sawIndexUpdate = true
          if (scenario === acceptedApplicationWindowCases[0]) throw fault
        }
        super.update(id, previous, next)
      }
    }
    facade.createIndex((row) => row.value, { indexType: ApplicationIndex })
    const persistence = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    persistence.mutate(() =>
      live.update(key, (draft) => {
        draft.value = -replacement
      }),
    )
    const persisted = track(() => persistence.commit())
    mutation = persisted.done
    const rows = () =>
      live.toArray.map(({ id, value, children }) => [
        id,
        value,
        children.get(id + 1)?.value,
      ])
    const callbackRows: Array<ReturnType<typeof rows>> = []
    const subscription = live.subscribeChanges(
      () => callbackRows.push(rows()),
      {
        includeInitialState: false,
      },
    )
    stopRoot = () => subscription.unsubscribe()
    let facadeCallbacks = 0
    if (scenario === acceptedApplicationWindowCases[0]) {
      const facadeSubscription = facade.subscribeChanges(
        () => {
          facadeCallbacks++
        },
        { includeInitialState: false },
      )
      stopFacade = () => facadeSubscription.unsubscribe()
    }
    nextSignal = cancellation?.signal
    writer.begin()
    writer.write({ type: `update`, value: { ...parent, value: replacement } })
    writer.write({ type: `update`, value: { ...child, value: replacement } })
    writer.commit()
    const offered = receipt
    const accepted = track(() => whenSyncAccepted(offered))
    const applied = track(() => offered)
    await turn()
    observe(
      `held applied receipt`,
      persistence.state === `persisting` &&
        accepted.verdict() === `fulfilled` &&
        applied.verdict() === `pending` &&
        facade.get(key + 1)?.value === 0,
    )
    const waiting = track(
      () => live.utils.setWindow({ limit: 2 }),
      undefined,
      () =>
        observe(failedWindowPublication, {
          base: [...live.base.values()].map(({ id, value }) => [id, value]),
          rows: rows(),
          facadeBase: [...facade.base.values()].map(({ id, value }) => [
            id,
            value,
          ]),
          facadeRows: facade.toArray.map(({ id, value }) => [id, value]),
          rootCallbacks: [...callbackRows],
          facadeCallbacks,
        }),
    )
    activeWindow = waiting.done
    await turn()
    observe(`window held by accepted application`, {
      verdict: waiting.verdict(),
      window: live.utils.getWindow(),
      eventCount: callbackRows.length,
      rows: rows(),
    })
    if (cancellation) {
      const wasLive = offeredSignal?.aborted === false
      cancellation.abort()
      await Promise.resolve()
      observe(acceptedSignalAborts, {
        forwarded: offeredSignal === cancellation.signal,
        wasLive,
        aborted: offeredSignal?.aborted,
        acceptance: accepted.verdict(),
        application: applied.verdict(),
        rows: rows(),
      })
    }
    gate.resolve()
    await persisted.done
    await turn()
    observe(`application outcome`, {
      acceptance: accepted.verdict(),
      application: applied.verdict(),
      mutation: persisted.verdict(),
      status: live.status,
      exactRootCause: live.health.error?.cause === fault,
      sawIndexUpdate,
    })
    observe(`held window verdict`, {
      verdict: waiting.verdict(),
      window: live.utils.getWindow(),
      published: callbackRows.length > 0,
    })
    observe(`root callbacks during accepted application`, [...callbackRows])
    if (live.status === `ready`)
      observe(`coherent widened graph result`, rows())
    if (scenario === acceptedApplicationWindowCases[0]) {
      const beforeUnchanged = callbackRows.length
      const previousOffers = rootOffers
      const unchanged = track(() => live.utils.setWindow(initialWindow))
      await turn()
      observe(`unchanged window verdict`, {
        verdict: unchanged.verdict(),
        window: live.utils.getWindow(),
        published: callbackRows.length > beforeUnchanged,
        rootOffers: rootOffers - previousOffers,
      })
    }
    const beforeNext = callbackRows.length
    const previousOffers = rootOffers
    const next = track(() => live.utils.setWindow({ offset: 1, limit: 1 }))
    await turn()
    observe(`next window verdict`, {
      verdict: next.verdict(),
      window: live.utils.getWindow(),
      published: callbackRows.length > beforeNext,
      rootOffers: rootOffers - previousOffers,
    })
    if (live.status === `ready`) observe(`next window rows`, rows())
  }, [
    () => stopRoot?.(),
    () => stopFacade?.(),
    () => gate.resolve(),
    () => mutation,
    () => live.cleanup(),
    () => activeWindow,
    () => source.cleanup(),
  ])
}

const at = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value

export function reachedAcceptedApplicationWindow(
  history: AcceptedApplicationWindowHistory,
  trace: ReadonlyArray<Observation>,
) {
  if (usesFacadePersistence(history.scenario)) {
    const expected = modelWindowDuringFacadePersistence(history)[0]
    return JSON.stringify(at(trace, expected!.checkpoint)) ===
      JSON.stringify(expected!.value)
      ? [history.scenario]
      : []
  }
  const waiting = at(trace, `window held by accepted application`) as
    { verdict: string } | undefined
  if (
    at(trace, `held applied receipt`) !== true ||
    waiting?.verdict !== `pending`
  )
    return []
  const applied = at(trace, `application outcome`) as
    { sawIndexUpdate: boolean } | undefined
  if (history.scenario === acceptedApplicationWindowCases[4]) {
    const aborted = at(trace, acceptedSignalAborts) as
      { forwarded: boolean; wasLive: boolean; aborted: boolean } | undefined
    return aborted?.forwarded && aborted.wasLive && aborted.aborted
      ? [history.scenario]
      : []
  }
  return applied?.sawIndexUpdate ? [history.scenario] : []
}

export function checkAcceptedApplicationWindow(
  history: AcceptedApplicationWindowHistory,
  trace: ReadonlyArray<Observation>,
  expected: Array<ExpectedObservation>,
): Verdict {
  if (
    !reachedAcceptedApplicationWindow(history, trace).includes(history.scenario)
  )
    return {
      kind: `violation`,
      checkpoint: `accepted application window premise`,
      law: acceptedApplicationWindowLaw,
      difference: `the visible facade did not apply an accepted write while the window waited`,
    }
  for (const { checkpoint, value, alternatives } of expected) {
    const actual = at(trace, checkpoint)
    const serialized = JSON.stringify(actual)
    if (
      serialized !== JSON.stringify(value) &&
      !alternatives?.some(
        (alternative) => serialized === JSON.stringify(alternative),
      )
    )
      return {
        kind: `violation`,
        checkpoint,
        law: acceptedApplicationWindowLaw,
        difference: `window or application observation differed`,
        values: { actual, expected: value },
      }
  }
  return { kind: `pass` }
}
