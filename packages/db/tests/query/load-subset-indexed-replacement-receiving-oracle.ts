import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  createLiveQueryCollection,
  eq,
  include,
} from '../../src/query/index.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * A truncate replay follows an applied source replacement. A failed index
 * installation leaves the previous authoritative rows and cannot replace the
 * Include's acquisition. A successful replacement exposes complete source
 * rows while its dependent facade still waits behind the replay barrier.
 * The public truncate callback can run while clearing the source, so a
 * collaborator can change local optimistic work before the new rows apply.
 * No new acquisition starts until the replacement survives index installation.
 * Authority: live/ARCHITECTURE.md, Replay participants and failure, and
 * Coherent publication. The glossary defines truncate replay as authoritative
 * source replacement in the current sync run.
 */
export const indexedReplacementLaw = `Only an applied source replacement starts a truncate replay for its Include.`

export const indexedReplacementCases = [
  `indexed snapshot succeeds`,
  `indexed snapshot fails`,
  `indexed ordinary truncate succeeds`,
  `indexed ordinary truncate fails`,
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

export function modelIndexedReplacement({
  scenario,
  prior,
}: IndexedReplacementHistory): ReadonlyArray<Observation> {
  const failed = scenario.endsWith(`fails`)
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
  }
  return [
    {
      checkpoint: `the Include acquired its prior rows`,
      value: { source: prior, facade: prior, acquired: true },
    },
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
  const result = trace[1]?.value as { indexUpdateEntered?: boolean } | undefined
  return initial?.acquired && result?.indexUpdateEntered ? [scenario] : []
}

export function checkIndexedReplacement(
  _history: IndexedReplacementHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelIndexedReplacement>,
): Verdict {
  for (const [index, observation] of expected.entries()) {
    if (JSON.stringify(trace[index]) === JSON.stringify(observation)) continue
    return {
      kind: `violation`,
      checkpoint: observation.checkpoint,
      law: indexedReplacementLaw,
      difference: `source, replay and facade publications differ`,
      values: { actual: trace[index]?.value, expected: observation.value },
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
  const value = prior + 1
  const childRow = { id: key + 1, group: key, value: prior }
  const gate = createDeferred<void>()
  const fault = new Error(
    `The source index could not install the replacement row`,
  )
  let syncChild!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  let firstSignal: AbortSignal | undefined
  let abortedWhileReady = 0
  let indexUpdateEntered = false
  const sequence: Array<string> = []
  const sourceChanges: Array<[string, number]> = []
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
          loadSubset({ signal }) {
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
  await withOracleCleanup(async () => {
    await root.preload()
    const facade = root.get(key)!.children
    stop.push(
      child.on(`truncate`, () => {
        sequence.push(`truncate`)
        truncateReads.push([childBase(), facadeBase()])
      }),
    )
    const sourceSub = child.subscribeChanges(
      (changes) => {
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
    })
    await nextTurn()
    observe(`indexed replacement returned`, state())
    gate.resolve()
    await nextTurn()
    observe(`replacement replay could settle`, state())
  }, [
    () => gate.resolve(),
    () => {
      for (const dispose of stop) dispose()
    },
    () => root.cleanup(),
    () => child.cleanup(),
    () => parent.cleanup(),
  ])
}
