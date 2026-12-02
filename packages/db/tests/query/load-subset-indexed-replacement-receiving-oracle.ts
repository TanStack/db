import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  createLiveQueryCollection,
  eq,
  include,
} from '../../src/query/index.js'
import {
  DuplicateKeySyncError,
  SyncTransactionAbortedError,
} from '../../src/errors.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * A truncate replay follows an applied source replacement. A failed index
 * installation leaves the previous authoritative rows and cannot replace the
 * Include's acquisition. A successful replacement exposes complete source
 * rows while its dependent facade still waits behind the replay barrier.
 * The public truncate callback can run while clearing the source, so a
 * collaborator can change local optimistic work before the new rows apply.
 * No new acquisition starts until the replacement survives index installation.
 * An old acquisition stays active at the raw truncate callback. Its answer
 * submitted there waits for the index verdict before acceptance and
 * application. Success rejects it as obsolete. Failure rejects it with the
 * index error and starts no replay. The listener order does not change
 * either receipt stage.
 * Authority: live/ARCHITECTURE.md, Replay participants and failure, and
 * Coherent publication. The glossary defines truncate replay as authoritative
 * source replacement in the current sync run.
 */
export const indexedReplacementLaw = `Only an applied source replacement starts a truncate replay for its Include. An old acquisition's answer submitted during the raw truncate stays unaccepted and rejects at the replacement verdict. Independent writes see the queued replacement and follow their own admission.`

export const indexedReplacementCases = [
  `indexed snapshot succeeds`,
  `indexed snapshot fails`,
  `indexed ordinary truncate succeeds`,
  `indexed ordinary truncate fails`,
  `indexed snapshot with held old acquisition fails`,
  `indexed ordinary truncate with held old acquisition fails`,
  `indexed snapshot with early old answer succeeds`,
  `indexed snapshot with early old answer fails`,
  `indexed snapshot with late old answer succeeds`,
  `indexed snapshot with late old answer fails`,
  `indexed ordinary truncate with early old answer succeeds`,
  `indexed ordinary truncate with early old answer fails`,
  `indexed ordinary truncate with late old answer succeeds`,
  `indexed ordinary truncate with late old answer fails`,
  `indexed ordinary truncate with late old answer and independent write succeeds`,
  `indexed ordinary truncate with late old answer and independent write fails`,
] as const

export type IndexedReplacementHistory = {
  scenario: (typeof indexedReplacementCases)[number]
  key: number
  prior: number
}

export const indexedReplacementArbitrary = fc.record({
  scenario: fc.constantFrom(...indexedReplacementCases),
  key: fc.integer({ min: 1, max: 20 }),
  prior: fc.integer({ min: 1, max: 50 }),
})

const hasHeldOldAcquisition = (
  scenario: IndexedReplacementHistory['scenario'],
) => scenario.includes(`old acquisition`) || offersOldAnswer(scenario)

const offersOldAnswer = (scenario: IndexedReplacementHistory['scenario']) =>
  scenario.includes(`old answer`)

const offersIndependentWrite = (
  scenario: IndexedReplacementHistory['scenario'],
) => scenario.includes(`independent write`)

type AnswerStages = { accepted: string; applied: string }
type OldAcquisitionCut = {
  held: boolean
  signalAborted: boolean
  receipt?: AnswerStages
  replacementKeyInsert?: string
  independentReceipt?: AnswerStages
}

const answerStages = (stage: string): AnswerStages => ({
  accepted: stage,
  applied: stage,
})

export function modelIndexedReplacement({
  scenario,
  prior,
}: IndexedReplacementHistory): ReadonlyArray<Observation> {
  const failed = scenario.endsWith(`fails`)
  const held = hasHeldOldAcquisition(scenario)
  const offered = offersOldAnswer(scenario)
  const independent = offersIndependentWrite(scenario)
  const value = prior + 1
  const beforeRelease = {
    source: failed ? prior : value,
    facade: prior,
    status: failed ? `crashed` : `ready`,
    rootStatus: failed ? `crashed` : `ready`,
    exactSourceCause: failed,
    exactRootCause: failed,
    indexUpdateEntered: true,
    receipt: failed ? `original cause` : `fulfilled`,
    abortedWhileReady: failed ? 0 : 1,
    sequence: failed
      ? [`truncate`]
      : [`truncate`, `source rows`, `replay acquisition`],
    truncateReads: [[null, prior]],
    sourceChangesSawRetirement: failed ? [] : [true],
    sourceChanges: failed
      ? []
      : [
          [`delete`, prior],
          [`insert`, value],
        ],
    replayReads: failed ? [] : [[`ready`, value, prior]],
    facadeChanges: [],
    ...(held && {
      oldAnswer: answerStages(
        offered ? (failed ? `original cause` : `AbortError`) : `not offered`,
      ),
      obsoleteSourceRow: false,
      obsoleteFacadeRow: false,
    }),
    ...(independent && {
      independentAnswer: answerStages(`fulfilled`),
      independentSource: prior + 3,
      independentPublication: [[`insert`, prior + 3]],
    }),
  }
  return [
    {
      checkpoint: `the Include acquired its prior rows`,
      value: { source: prior, facade: prior, acquired: true },
    },
    ...(held
      ? [
          {
            checkpoint: `old acquisition at raw truncate`,
            value: {
              held: true,
              signalAborted: false,
              ...(offered && { receipt: answerStages(`pending`) }),
              ...(independent && {
                replacementKeyInsert: `duplicate`,
                independentReceipt: {
                  accepted: `fulfilled`,
                  applied: `pending`,
                },
              }),
            },
          },
        ]
      : []),
    { checkpoint: `indexed replacement returned`, value: beforeRelease },
    {
      checkpoint: `replacement replay could settle`,
      value: failed
        ? beforeRelease
        : {
            ...beforeRelease,
            facade: value,
            facadeChanges: [[`update`, prior, value, value]],
          },
    },
  ]
}

export function reachedIndexedReplacement(
  { scenario }: IndexedReplacementHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const initial = trace[0]?.value as { acquired?: boolean } | undefined
  const result = trace.find(
    ({ checkpoint }) => checkpoint === `indexed replacement returned`,
  )?.value as { indexUpdateEntered?: boolean } | undefined
  const cut = trace.find(
    ({ checkpoint }) => checkpoint === `old acquisition at raw truncate`,
  )?.value as OldAcquisitionCut | undefined
  const held = hasHeldOldAcquisition(scenario)
  return initial?.acquired &&
    result?.indexUpdateEntered &&
    (!held ||
      (cut?.held === true &&
        (cut.receipt !== undefined) === offersOldAnswer(scenario) &&
        (cut.independentReceipt !== undefined) ===
          offersIndependentWrite(scenario)))
    ? [scenario]
    : []
}

export function checkIndexedReplacement(
  _history: IndexedReplacementHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelIndexedReplacement>,
): Verdict {
  if (trace.length !== expected.length)
    return {
      kind: `violation`,
      checkpoint: `indexed replacement history`,
      law: indexedReplacementLaw,
      difference: `source replacement checkpoints differ`,
      values: { actual: trace.length, expected: expected.length },
    }
  for (const [index, observation] of expected.entries()) {
    const actual = trace[index]
    if (JSON.stringify(actual) === JSON.stringify(observation)) continue
    return {
      kind: `violation`,
      checkpoint: observation.checkpoint,
      law: indexedReplacementLaw,
      difference: `source, replay and facade publications differ`,
      values: { actual: actual?.value, expected: observation.value },
    }
  }
  return { kind: `pass` }
}

type Row = { id: number; group: number; value: number }

// The Include starts a real on-demand acquisition over an installed row.
// Both sync replacement APIs supply one complete row in the same sync run.
// The provider holds every replay attempt and records when it was requested.
export async function driveIndexedReplacement(
  { scenario, key, prior }: IndexedReplacementHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const failed = scenario.endsWith(`fails`)
  const snapshot = scenario.startsWith(`indexed snapshot`)
  const held = hasHeldOldAcquisition(scenario)
  const offered = offersOldAnswer(scenario)
  const early = scenario.includes(`early old answer`)
  const independent = offersIndependentWrite(scenario)
  const value = prior + 1
  const childRow = { id: key + 1, group: key, value: prior }
  const obsolete = { id: key + 2, group: key, value: prior + 2 }
  const ordinaryRow = { id: obsolete.id, group: key + 1, value: prior + 3 }
  const gate = createDeferred<void>()
  const oldProvider = createDeferred<void>()
  const old: {
    subscription?: CollectionSubscription
    signal?: AbortSignal
    cut?: OldAcquisitionCut
  } = {}
  const fault = new Error(
    `The source index could not install the replacement row`,
  )
  const oldAnswer = answerStages(`not offered`)
  const independentAnswer = answerStages(`not offered`)
  const classify = (error: unknown) => {
    if (error === fault) return `original cause`
    return error instanceof SyncTransactionAbortedError
      ? `AbortError`
      : `other error`
  }
  const watchAnswer = (answer: AnswerStages, receipt: SyncAppliedReceipt) => {
    const accepted = whenSyncAccepted(receipt)
    answer.accepted = accepted === true ? `fulfilled` : `pending`
    answer.applied = receipt === true ? `fulfilled` : `pending`
    void Promise.resolve(accepted).then(
      () => (answer.accepted = `fulfilled`),
      (error: unknown) => (answer.accepted = classify(error)),
    )
    void Promise.resolve(receipt).then(
      () => (answer.applied = `fulfilled`),
      (error: unknown) => (answer.applied = classify(error)),
    )
  }
  let syncChild!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  let firstSignal: AbortSignal | undefined
  let abortedWhileReady = 0
  let indexUpdateEntered = false
  const sequence: Array<string> = []
  const sourceChanges: Array<[string, number]> = []
  const independentPublication: Array<[string, number]> = []
  const truncateReads: Array<[number | null, number | null]> = []
  const sourceChangesSawRetirement: Array<boolean> = []
  const replayReads: Array<[string, number | null, number | null]> = []
  const facadeChanges: Array<[string, number | null, number, number | null]> =
    []
  const child = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      rowUpdateMode: `full`,
      sync(params) {
        syncChild = params
        params.begin()
        params.write({ type: `insert`, value: childRow })
        params.commit()
        params.markReady()
        return {
          loadSubset({ signal, subscription }) {
            if (old.subscription && subscription === old.subscription) {
              if (old.signal) return gate.promise
              old.signal = signal
              return oldProvider.promise
            }
            if (!firstSignal && signal) {
              firstSignal = signal
              signal.addEventListener(
                `abort`,
                () => {
                  if (child.status === `ready`) abortedWhileReady++
                },
                { once: true },
              )
              return true
            }
            sequence.push(`replay acquisition`)
            replayReads.push([child.status, childBase(), facadeBase()])
            return gate.promise
          },
        }
      },
    },
  })
  const parent = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync(params) {
        params.begin()
        params.write({
          type: `insert`,
          value: { id: key, group: key, value: 0 },
        })
        params.commit()
        params.markReady()
      },
    },
  })
  const root = createLiveQueryCollection((q) =>
    q.from({ parent }).select(({ parent }) => ({
      id: parent.id,
      children: include(
        q
          .from({ child })
          .where(({ child }) => eq(child.group, parent.group))
          .select(({ child }) => ({ id: child.id, value: child.value })),
      ),
    })),
  )
  const childBase = () => child.base.get(childRow.id)?.value ?? null
  const facadeBase = () =>
    root.base.get(key)?.children.base.get(childRow.id)?.value ?? null
  const stop: Array<() => void> = []
  const offerIndependentWrite = (cut: OldAcquisitionCut) => {
    // While the public clear is visible, admission still sees the pending
    // replacement. The old answer's key, in contrast, is free for a new row.
    const conflict = new AbortController()
    syncChild.begin()
    try {
      syncChild.write({ type: `insert`, value: { ...childRow, value: prior } })
      cut.replacementKeyInsert = `admitted`
    } catch (error) {
      if (!(error instanceof DuplicateKeySyncError)) throw error
      cut.replacementKeyInsert = `duplicate`
    } finally {
      conflict.abort()
      void Promise.resolve(syncChild.commit(conflict.signal)).catch(() => {})
    }

    const write = new AbortController()
    syncChild.begin()
    try {
      syncChild.write({ type: `insert`, value: ordinaryRow })
    } catch (error) {
      if (!(error instanceof DuplicateKeySyncError)) throw error
      write.abort()
    }
    watchAnswer(independentAnswer, syncChild.commit(write.signal))
    cut.independentReceipt = { ...independentAnswer }
  }
  const listenToTruncate = () =>
    stop.push(
      child.on(`truncate`, () => {
        sequence.push(`truncate`)
        truncateReads.push([childBase(), facadeBase()])
        const signal = old.signal
        if (!signal) return
        old.cut = {
          held: oldProvider.isPending(),
          signalAborted: signal.aborted,
        }
        if (offered) {
          syncChild.begin()
          syncChild.write({ type: `insert`, value: obsolete })
          watchAnswer(oldAnswer, syncChild.commit(signal))
          old.cut.receipt = { ...oldAnswer }
        }
        if (independent) offerIndependentWrite(old.cut)
      }),
    )
  await withOracleCleanup(async () => {
    if (early) listenToTruncate()
    await root.preload()
    const facade = root.get(key)!.children
    if (held) {
      old.subscription = child.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      stop.push(() => old.subscription!.unsubscribe())
      old.subscription.requestSnapshot({})
    }
    if (!early) listenToTruncate()
    const sourceSub = child.subscribeChanges(
      (changes) => {
        if (
          independent &&
          changes.length === 1 &&
          changes[0]!.value.id === ordinaryRow.id &&
          changes[0]!.value.value === ordinaryRow.value
        ) {
          independentPublication.push([changes[0]!.type, ordinaryRow.value])
          return
        }
        sequence.push(`source rows`)
        sourceChangesSawRetirement.push(firstSignal?.aborted === true)
        for (const { type, value: row } of changes)
          sourceChanges.push([type, row.value])
      },
      { includeInitialState: false },
    )
    stop.push(() => sourceSub.unsubscribe())
    type FacadeChange = {
      type: string
      value: Pick<Row, `value`>
      previousValue?: Pick<Row, `value`>
    }
    const facadeSub = facade.subscribeChanges(
      (changes: Array<FacadeChange>) => {
        for (const { type, value: row, previousValue } of changes)
          facadeChanges.push([
            type,
            previousValue?.value ?? null,
            row.value,
            facadeBase(),
          ])
      },
      { includeInitialState: false },
    )
    stop.push(() => facadeSub.unsubscribe())

    class ReplacementIndex extends BTreeIndex<number> {
      override add(rowKey: number, row: Row) {
        if (row.value === value) {
          indexUpdateEntered = true
          if (failed) throw fault
        }
        super.add(rowKey, row)
      }
    }
    child.createIndex((row) => row.value, { indexType: ReplacementIndex })
    observe(`the Include acquired its prior rows`, {
      source: childBase(),
      facade: facadeBase(),
      acquired: firstSignal !== undefined,
    })
    syncChild.begin(snapshot ? { snapshot: true } : undefined)
    if (!snapshot) syncChild.truncate({ markReady: false })
    syncChild.write({ type: `insert`, value: { ...childRow, value } })
    const receipt = await Promise.resolve()
      .then(async () => {
        await syncChild.commit()
      })
      .then(
        () => `fulfilled`,
        (error: unknown) =>
          error === fault ? `original cause` : `other error`,
      )
    const nextTurn = () =>
      new Promise<void>((resolve) => setTimeout(resolve, 0))
    const state = () => ({
      source: childBase(),
      facade: facadeBase(),
      status: child.status,
      rootStatus: root.status,
      exactSourceCause: child.health.error?.cause === fault,
      exactRootCause: root.health.error?.cause === fault,
      indexUpdateEntered,
      receipt,
      abortedWhileReady,
      sequence: [...sequence],
      truncateReads: [...truncateReads],
      sourceChangesSawRetirement: [...sourceChangesSawRetirement],
      sourceChanges: [...sourceChanges],
      replayReads: [...replayReads],
      facadeChanges: [...facadeChanges],
      ...(held && {
        oldAnswer: { ...oldAnswer },
        obsoleteSourceRow: independent
          ? child.base.get(obsolete.id)?.value === obsolete.value
          : child.base.has(obsolete.id),
        obsoleteFacadeRow: facade.base.has(obsolete.id),
      }),
      ...(independent && {
        independentAnswer: { ...independentAnswer },
        independentSource: child.base.get(ordinaryRow.id)?.value ?? null,
        independentPublication: [...independentPublication],
      }),
    })
    await nextTurn()
    if (held) observe(`old acquisition at raw truncate`, old.cut)
    observe(`indexed replacement returned`, state())
    gate.resolve()
    oldProvider.resolve()
    await nextTurn()
    observe(`replacement replay could settle`, state())
  }, [
    () => gate.resolve(),
    () => oldProvider.resolve(),
    () => {
      for (const dispose of stop) dispose()
    },
    () => root.cleanup(),
    () => child.cleanup(),
    () => parent.cleanup(),
  ])
}
