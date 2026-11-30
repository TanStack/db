import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  createLiveQueryCollection,
  liveQueryCollectionOptions,
} from '../../src/query/live-query-collection.js'
import { eq, isUndefined } from '../../src/query/index.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { createDeferred } from './ordered-source-loader-support.js'
import type { SyncAppliedReceipt } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * An imperative window includes public application of accepted root work that
 * still holds its publication. The graph can already know its final row, so
 * widening the window may cause no additional root write. A live Collection
 * mutation can hold one or more prior writes or the move's own new write.
 * A completed move and its settled window describe the applied rows.
 * See ARCHITECTURE.md, "Atomic window publication" and applied sync receipts.
 */
export const windowApplicationLaw =
  'An ordered window waits for its accepted root publication'
const projectionFailureLaw =
  'A failing projection retains its prior rows and surfaces the original failure'

export const windowApplicationCases = [
  {
    hold: false,
    updates: 1,
    open: false,
    addsRow: false,
    projectionCrash: false,
  },
  {
    hold: false,
    updates: 2,
    open: false,
    addsRow: false,
    projectionCrash: false,
  },
  {
    hold: true,
    updates: 1,
    open: false,
    addsRow: false,
    projectionCrash: false,
  },
  {
    hold: true,
    updates: 2,
    open: false,
    addsRow: false,
    projectionCrash: false,
  },
  {
    hold: false,
    updates: 1,
    open: true,
    addsRow: false,
    projectionCrash: false,
  },
  {
    hold: true,
    updates: 0,
    open: false,
    addsRow: true,
    projectionCrash: false,
  },
  {
    hold: false,
    updates: 1,
    open: false,
    addsRow: false,
    projectionCrash: true,
  },
] as const

type WindowApplicationCase = (typeof windowApplicationCases)[number]
export type WindowApplicationHistory = {
  id: number
  limit: number
  scenario: WindowApplicationCase
}

export function windowApplicationState({
  hold,
  updates,
  open,
  addsRow,
  projectionCrash,
}: WindowApplicationCase): string {
  if (projectionCrash) return 'failure of an unpaused projection'
  if (open) return 'applied root row beside one open transaction'
  if (addsRow) return 'held root write caused by the move'
  return `${hold ? 'held' : 'immediate'} root application of ${updates} ${updates === 1 ? 'update' : 'updates'}`
}

export function windowApplicationArbitrary() {
  return fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    limit: fc.integer({ min: 2, max: 4 }),
    scenario: fc.constantFrom(...windowApplicationCases),
  })
}

export function modelWindowApplication({
  id,
  limit,
  scenario: { hold, updates, open, addsRow, projectionCrash },
}: WindowApplicationHistory) {
  if (projectionCrash)
    return [
      {
        checkpoint: 'projection failure with no pause',
        value: {
          projectionEntered: true,
          exactError: true,
          rows: [{ id, rank: id }],
          limit: 1,
          status: 'crashed',
        },
      },
    ]
  const rows = [{ id, rank: id + updates }]
  if (addsRow) rows.push({ id: id + 1, rank: id + 1 })
  const applied = { rows, limit }
  return [
    {
      checkpoint: 'before move',
      value: {
        pending: hold ? updates : 0,
        persisting: hold,
        sourceApplied: true,
        open: open ? 1 : 0,
      },
    },
    {
      checkpoint: 'before release',
      value: hold
        ? {
            verdict: 'pending',
            rows: [{ id, rank: id }],
            limit: 1,
            pending: addsRow ? 1 : updates,
          }
        : { verdict: 'fulfilled', ...applied, pending: 0 },
    },
    {
      checkpoint: 'move verdict',
      value: { verdict: 'fulfilled', ...applied },
    },
    {
      checkpoint: 'after application',
      value: { rows: applied.rows, limit, pending: 0 },
    },
  ]
}

export function checkWindowApplication(
  _history: WindowApplicationHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof modelWindowApplication>,
): Verdict {
  for (const expected of model) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === expected.checkpoint,
    )
    if (JSON.stringify(actual?.value) !== JSON.stringify(expected.value)) {
      return {
        kind: 'violation',
        law:
          expected.checkpoint === 'projection failure with no pause'
            ? projectionFailureLaw
            : windowApplicationLaw,
        checkpoint: expected.checkpoint,
        difference: `observed ${JSON.stringify(actual?.value)}, expected ${JSON.stringify(expected.value)}`,
      }
    }
  }
  return { kind: 'pass' }
}

export function reachedWindowApplication(
  { scenario }: WindowApplicationHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  if (scenario.projectionCrash) {
    const failure = trace.find(
      ({ checkpoint }) => checkpoint === 'projection failure with no pause',
    )?.value as { projectionEntered: boolean } | undefined
    return failure?.projectionEntered ? [windowApplicationState(scenario)] : []
  }
  const cut = trace.find(({ checkpoint }) => checkpoint === 'before move')
    ?.value as
    | {
        pending: number
        persisting: boolean
        open: number
        sourceApplied: boolean
      }
    | undefined
  const reach = scenario.hold ? scenario.updates : 0
  const heldMove = trace.find(
    ({ checkpoint }) => checkpoint === 'before release',
  )?.value as { pending: number } | undefined
  return cut?.pending === reach &&
    cut.persisting === scenario.hold &&
    cut.open === (scenario.open ? 1 : 0) &&
    cut.sourceApplied &&
    (!scenario.addsRow || heldMove?.pending === 1)
    ? [windowApplicationState(scenario)]
    : []
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// The source commits each update through the real live graph. The consumer's
// non-optimistic mutation holds public application of its root transactions.
// The driver reads accepted queue depth only to establish reach. The law
// compares the public rows, settled window and the move's actual verdict.
export async function driveWindowApplication(
  {
    id,
    limit,
    scenario: { hold, updates, open, addsRow, projectionCrash },
  }: WindowApplicationHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const persistence = createDeferred()
  let updateSource!: (rank: number) => SyncAppliedReceipt
  const source = createCollection<{ id: number; rank: number }>({
    getKey: (row) => row.id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        updateSource = (rank) => {
          begin()
          write({ type: 'update', value: { id, rank } })
          return commit()
        }
        begin()
        write({ type: 'insert', value: { id, rank: id } })
        if (addsRow)
          write({ type: 'insert', value: { id: id + 1, rank: id + 1 } })
        commit()
        markReady()
      },
    },
  })
  const projectionError = new Error('Application projection failed')
  let projectionEntered = false
  const liveOptions = liveQueryCollectionOptions({
    getKey: (row) => row.id,
    onUpdate: () => persistence.promise,
    query: (query) => {
      const ordered = query
        .from({ row: source })
        .orderBy(({ row }) => row.id)
        .limit(1)
      return projectionCrash
        ? ordered.fn.select(({ row }) => {
            if (row.rank === id + 1) {
              projectionEntered = true
              throw projectionError
            }
            return { id: row.id, rank: row.rank }
          })
        : ordered.select(({ row }) => ({ id: row.id, rank: row.rank }))
    },
  })
  let openRoot!: () => void
  let closeRoot!: () => SyncAppliedReceipt
  // Compose the public live-query options with a sync adapter that can leave
  // an empty transaction open after the actual graph has published its row.
  // The widening adds no root write, so the empty transaction stays open
  // until the adapter commits it after the move's first observation.
  const live = createCollection<
    { id: number; rank: number },
    string | number,
    typeof liveOptions.utils
  >(
    open
      ? {
          ...liveOptions,
          sync: {
            ...liveOptions.sync,
            sync(operations) {
              openRoot = operations.begin
              closeRoot = operations.commit
              return liveOptions.sync.sync(operations)
            },
          },
        }
      : liveOptions,
  )
  const publicWindow = () => ({
    rows: live.toArray.map(({ id, rank }) => ({ id, rank })),
    limit: live.utils.getWindow()?.limit,
  })
  const pending = () =>
    live._state.pendingSyncedTransactions.filter(({ committed }) => committed)
      .length
  try {
    await live.preload()
    if (projectionCrash) {
      // The real functional projection throws during the next unpaused graph
      // turn. The last result and the original diagnostic remain observable.
      let error: unknown
      try {
        await updateSource(id + 1)
      } catch (cause) {
        error = cause
      }
      observe('projection failure with no pause', {
        projectionEntered,
        exactError: error === projectionError,
        ...publicWindow(),
        status: live.status,
      })
      return
    }
    const mutation = hold
      ? live.update(id, { optimistic: false }, (draft) => {
          draft.rank = id + 30
        })
      : undefined
    const settledMutation = mutation?.when('settled')
    const receipts: Array<SyncAppliedReceipt> = []
    let sourceThrew = false
    for (let index = 1; index <= updates; index++) {
      try {
        receipts.push(updateSource(id + index))
      } catch {
        sourceThrew = true
      }
      await nextTask()
    }
    if (open) openRoot()
    observe('before move', {
      pending: pending(),
      persisting: mutation?.state === 'persisting',
      sourceApplied:
        !sourceThrew && receipts.every((receipt) => receipt === true),
      open: live._state.pendingSyncedTransactions.length - pending(),
    })
    let move: SyncAppliedReceipt
    try {
      move = live.utils.setWindow({ limit })
    } catch (error) {
      move = Promise.reject(error)
    }
    let verdict = move === true ? 'fulfilled' : 'pending'
    let result = move === true ? { verdict, ...publicWindow() } : undefined
    const moveObserved =
      move === true
        ? undefined
        : move.then(
            () => {
              verdict = 'fulfilled'
              result = { verdict, ...publicWindow() }
            },
            () => {
              verdict = 'rejected'
              result = { verdict, ...publicWindow() }
            },
          )
    await nextTask()
    observe('before release', {
      verdict,
      ...publicWindow(),
      pending: pending(),
    })
    if (open) closeRoot()
    persistence.resolve()
    await settledMutation
    await nextTask()
    // A pending result stays observable rather than blocking failure reporting.
    if (result) await moveObserved
    observe('move verdict', result ?? { verdict })
    observe('after application', { ...publicWindow(), pending: pending() })
  } finally {
    persistence.resolve()
    await live.cleanup()
    await source.cleanup()
  }
}

/**
 * An ordered move that joined a live acquisition still owes its answer after
 * a root payload change with the same ordered rank and correlation key. Once
 * that answer applies, the anti-join includes the current root value exactly
 * when the answer has no corresponding marker. Removing the last root that
 * needs the acquisition retires its participation in the move.
 * See ARCHITECTURE.md, "Atomic window publication".
 */
export const joinedDemandLaw =
  'Pending joined demand belongs to an ordered window only while its keys remain required'

type JoinedDemandCase = {
  held: boolean
  marker: boolean
  ending?: 'retire' | 'replace'
  obsoleteFailure?: 'error' | 'abort-error'
}

export const joinedDemandCases: ReadonlyArray<JoinedDemandCase> = [
  { held: true, marker: true },
  { held: true, marker: false },
  { held: false, marker: true },
  { held: false, marker: false },
  { held: true, marker: true, ending: 'retire' },
  { held: true, marker: false, ending: 'retire' },
  { held: true, marker: true, ending: 'replace' },
  { held: true, marker: false, ending: 'replace' },
  { held: true, marker: true, ending: 'replace', obsoleteFailure: 'error' },
  { held: true, marker: false, ending: 'replace', obsoleteFailure: 'error' },
  {
    held: true,
    marker: true,
    ending: 'replace',
    obsoleteFailure: 'abort-error',
  },
  {
    held: true,
    marker: false,
    ending: 'replace',
    obsoleteFailure: 'abort-error',
  },
]

export type JoinedDemandHistory = {
  id: number
  limit: number
  payload: number
  scenario: JoinedDemandCase
}

export function joinedDemandState({
  held,
  marker,
  ending,
  obsoleteFailure,
}: JoinedDemandCase) {
  if (ending === 'replace')
    return `replaced joined demand with ${marker ? 'a marker' : 'an empty answer'}${obsoleteFailure ? ` and obsolete ${obsoleteFailure}` : ''}`
  if (ending === 'retire')
    return `retired joined demand with ${marker ? 'a marker' : 'an empty answer'}`
  return `${held ? 'held' : 'settled'} joined demand with ${marker ? 'a marker' : 'an empty answer'}`
}

export function joinedDemandArbitrary() {
  return fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    limit: fc.integer({ min: 2, max: 4 }),
    payload: fc.integer({ min: 1, max: 20 }),
    scenario: fc.constantFrom(...joinedDemandCases),
  })
}

// Recompute the anti-join from the two authored root rows and the provider
// answer. Until the required answer applies the previously settled window
// remains visible, regardless of whether the root payload changes.
export function modelJoinedDemand({
  id,
  limit,
  payload,
  scenario: { held, marker, ending, obsoleteFailure },
}: JoinedDemandHistory) {
  const prior = [{ id, label: 0 }]
  const final =
    ending === 'retire'
      ? []
      : ending === 'replace'
        ? [...prior, { id: id + 2, label: payload }]
        : marker
          ? prior
          : [...prior, { id: id + 1, label: payload }]
  const applied = { verdict: 'fulfilled', limit, rows: final }
  return [
    {
      checkpoint: 'joined demand',
      value: {
        sameLease: true,
        answerApplied: !held,
        payloadApplied: true,
      } satisfies JoinedDemandReach,
    },
    {
      checkpoint: 'unchanged keys',
      value: held
        ? { verdict: 'pending', limit: 1, rows: prior }
        : { verdict: 'fulfilled', limit, rows: final },
    },
    ...(ending === 'retire'
      ? [
          {
            checkpoint: 'joined demand retired',
            value: {
              signalAborted: true,
              answerApplied: false,
              window: applied,
            },
          },
        ]
      : []),
    ...(ending === 'replace'
      ? [
          {
            checkpoint: 'replacement demand waits',
            value: { verdict: 'pending', limit: 1, rows: prior },
          },
          ...(obsoleteFailure
            ? [
                {
                  checkpoint: 'obsolete demand rejects while replacement waits',
                  value: {
                    obsoleteAborted: true,
                    rejectionDelivered: true,
                    replacementLive: true,
                    window: { verdict: 'pending', limit: 1, rows: prior },
                  },
                },
              ]
            : []),
          {
            checkpoint: 'joined demand replaced',
            value: {
              replacementRequested: true,
              signalAborted: true,
              answerApplied: false,
              window: applied,
            },
          },
        ]
      : []),
    { checkpoint: 'joined answer applied', value: applied },
  ]
}

export function checkJoinedDemand(
  _history: JoinedDemandHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof modelJoinedDemand>,
): Verdict {
  for (const expected of model) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === expected.checkpoint,
    )
    if (JSON.stringify(actual?.value) !== JSON.stringify(expected.value))
      return {
        kind: 'violation',
        law: joinedDemandLaw,
        checkpoint: expected.checkpoint,
        difference: `observed ${JSON.stringify(actual?.value)}, expected ${JSON.stringify(expected.value)}`,
      }
  }
  return { kind: 'pass' }
}

type JoinedDemandReach = {
  sameLease: boolean
  answerApplied: boolean
  payloadApplied: boolean
}

export function reachedJoinedDemand(
  { scenario }: JoinedDemandHistory,
  trace: ReadonlyArray<Observation>,
) {
  const reach = trace.find(({ checkpoint }) => checkpoint === 'joined demand')
    ?.value as JoinedDemandReach | undefined
  const retired = trace.find(
    ({ checkpoint }) =>
      checkpoint ===
      (scenario.ending === 'replace'
        ? 'joined demand replaced'
        : 'joined demand retired'),
  )?.value as
    | {
        signalAborted: boolean
        answerApplied: boolean
        replacementRequested?: boolean
      }
    | undefined
  const failed = trace.find(
    ({ checkpoint }) =>
      checkpoint === 'obsolete demand rejects while replacement waits',
  )?.value as
    | {
        obsoleteAborted?: boolean
        rejectionDelivered?: boolean
        replacementLive?: boolean
      }
    | undefined
  return (!scenario.ending ||
    (retired?.signalAborted &&
      !retired.answerApplied &&
      (scenario.ending === 'retire' || retired.replacementRequested))) &&
    (!scenario.obsoleteFailure ||
      (failed?.obsoleteAborted &&
        failed.rejectionDelivered &&
        failed.replacementLive)) &&
    reach?.sameLease &&
    reach.payloadApplied &&
    reach.answerApplied === !scenario.held
    ? [joinedDemandState(scenario)]
    : []
}

// Only the new marker acquisition is held. Committing a payload-only source
// update feeds the join tap while leaving its rank, key and lease live. The
// neighboring histories apply that same answer before admitting the move
// or remove every root that requires it while the answer remains held. A new
// key may start a separate acquisition before the retired answer is released.
export async function driveJoinedDemand(
  {
    id,
    limit,
    payload,
    scenario: { held, marker, ending, obsoleteFailure },
  }: JoinedDemandHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  type Root = { id: number; rank: number; label: number }
  const candidate = { id: id + 1, rank: 2, label: 0 }
  const replacement = { id: id + 2, rank: 2, label: payload }
  let writeRoot!: (
    ...changes: Array<{ type: 'insert' | 'update' | 'delete'; value: Root }>
  ) => SyncAppliedReceipt
  const root = createCollection<Root>({
    getKey: (row) => row.id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        writeRoot = (...changes) => {
          begin()
          for (const change of changes) write(change)
          return commit()
        }
        writeRoot({ type: 'insert', value: { id, rank: 1, label: 0 } })
        markReady()
      },
    },
  })
  const gate = createDeferred()
  const replacementGate = createDeferred()
  const obsoleteError =
    obsoleteFailure === 'abort-error'
      ? new LoadSubsetOperationAbortedError()
      : new Error('The obsolete joined acquisition rejected')
  let replacementRequested = false
  let stageAnswer = false
  let acquisitions = 0
  let signal: AbortSignal | undefined
  const replacementIsLive = (original: AbortSignal | undefined) =>
    replacementRequested && signal !== original && signal?.aborted === false
  const demand = {
    candidateRequested: false,
    obsoleteRejectionDelivered: false,
  }
  let answerApplied = false
  const right = createCollection<{ id: number }>({
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        markReady()
        return {
          loadSubset(options) {
            if (!stageAnswer) return true
            acquisitions++
            signal = options.signal
            const where = options.where
            if (
              ending === 'replace' &&
              where !== undefined &&
              evaluateReferenceExpression(where, replacement) === true
            ) {
              replacementRequested = true
              return replacementGate.promise
            }
            const matchesCandidate =
              where !== undefined &&
              evaluateReferenceExpression(where, { id: candidate.id }) === true
            demand.candidateRequested =
              matchesCandidate &&
              evaluateReferenceExpression(where, { id }) === false
            return gate.promise.then(
              async () => {
                if (options.signal?.aborted) return
                if (marker && matchesCandidate) {
                  begin()
                  write({ type: 'insert', value: { id: candidate.id } })
                  await commit()
                }
                answerApplied = true
              },
              (error: unknown) => {
                demand.obsoleteRejectionDelivered = error === obsoleteError
                throw error
              },
            )
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: root })
      .leftJoin({ marker: right }, ({ row, marker: child }) =>
        eq(row.id, child.id),
      )
      .where(({ marker: child }) => isUndefined(child.id))
      .orderBy(({ row }) => row.rank)
      .limit(1)
      .select(({ row }) => ({ id: row.id, label: row.label })),
  )
  try {
    await live.preload()
    stageAnswer = true
    await writeRoot({ type: 'insert', value: candidate })
    await nextTask()
    const originalSignal = signal
    if (!held) {
      gate.resolve()
      await nextTask()
    }
    const move = live.utils.setWindow({ limit })
    let verdict = move === true ? 'fulfilled' : 'pending'
    if (move !== true)
      void move.then(
        () => {
          verdict = 'fulfilled'
        },
        () => {
          verdict = 'rejected'
        },
      )
    await writeRoot({ type: 'update', value: { ...candidate, label: payload } })
    await nextTask()
    const current = root.get(candidate.id)
    observe('joined demand', {
      sameLease:
        demand.candidateRequested &&
        acquisitions === 1 &&
        originalSignal === signal &&
        signal?.aborted === false,
      answerApplied,
      payloadApplied:
        current?.label === payload && current.rank === candidate.rank,
    } satisfies JoinedDemandReach)
    const read = () => ({
      verdict,
      limit: live.utils.getWindow()?.limit,
      rows: live.toArray.map(({ id: rowId, label }) => ({ id: rowId, label })),
    })
    observe('unchanged keys', read())
    if (ending === 'retire') {
      await writeRoot(
        { type: 'delete', value: { id, rank: 1, label: 0 } },
        { type: 'delete', value: candidate },
      )
      await nextTask()
      observe('joined demand retired', {
        signalAborted: originalSignal?.aborted,
        answerApplied,
        window: read(),
      })
    }
    if (ending === 'replace') {
      await writeRoot(
        { type: 'delete', value: candidate },
        { type: 'insert', value: replacement },
      )
      await nextTask()
      observe('replacement demand waits', read())
      if (obsoleteFailure) {
        gate.reject(obsoleteError)
        await nextTask()
        observe('obsolete demand rejects while replacement waits', {
          obsoleteAborted: originalSignal?.aborted === true,
          rejectionDelivered: demand.obsoleteRejectionDelivered,
          replacementLive: replacementIsLive(originalSignal),
          window: read(),
        })
      }
      replacementGate.resolve()
      await nextTask()
      observe('joined demand replaced', {
        replacementRequested,
        signalAborted: originalSignal?.aborted,
        answerApplied,
        window: read(),
      })
    }
    gate.resolve()
    await nextTask()
    observe('joined answer applied', read())
  } finally {
    replacementGate.resolve()
    gate.resolve()
    await live.cleanup()
    await root.cleanup()
    await right.cleanup()
  }
}
