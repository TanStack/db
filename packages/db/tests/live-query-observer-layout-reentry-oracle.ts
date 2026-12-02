import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createLiveQueryObserver } from '../src/live-query-observer.js'
import { eq, include, liveQueryCollectionOptions } from '../src/query/index.js'
import {
  describeOracleCleanupError,
  withOracleCleanup,
} from './oracle-cleanup.js'
import type { Collection } from '../src/collection/index.js'
import type { LiveQuerySnapshot } from '../src/live-query-observer.js'
import type { SyncConfig } from '../src/types.js'
import type { Observation, Verdict } from './oracle-property.js'

/**
 * A rank-only input changes the order of selected rows without changing their
 * values. Coherent publication and the observer's ordered-snapshot contract owe
 * that order at the layout announcement. The Collection's documented internal
 * layout channel must announce it too; an ordinary row subscription is a second
 * receiving path, not evidence that this channel ran.
 *
 * Cleanup in the first or second observer, or in the leading layout callback,
 * invalidates this publication's remaining work. Each observer's cleaned-up
 * snapshot stays empty and stable until another query action occurs. We do not
 * prescribe an exact callback count. The model sorts authored ranks from scratch
 * and retains both ordered rows and prior snapshots; it uses no graph operators,
 * publication frames, or Collection sorting helpers.
 *
 * Histories cross root/facade, both observer modes, ascending/descending order,
 * and three cleanup callback cuts beside a no-cleanup control. Two to four rows
 * make the rank move observable. Remote acquisition and framework mounts are
 * outside this controlled Node/Chromium boundary.
 */
type Row = { id: number; value: number }
type SourceRow = Row & {
  publicId: number
  rank: number
  group: number
  kind: 'parent' | 'child'
}
type Mode = 'granular' | 'wholesale'
type LayoutCase = {
  mode: Mode
  receiver: 'root' | 'facade'
  direction: 'asc' | 'desc'
  cleanupAt: 'none' | 'first observer' | 'second observer' | 'leading channel'
}
export type LayoutReentryHistory = {
  keyOffset: number
  value: number
  rowCount: number
  scenario: LayoutCase
}
type Rows = Array<[number, number]>
export const layoutReentryLaw =
  'Rank-only publication announces the authored order through the layout channel and both observers; cleanup invalidates its suffix without changing a settled cleaned-up snapshot.'
export const layoutReentryCases: Array<LayoutCase> = (
  ['root', 'facade'] as const
).flatMap((receiver) =>
  (['granular', 'wholesale'] as const).flatMap((mode) =>
    (['asc', 'desc'] as const).flatMap((direction) =>
      (
        [
          'none',
          'first observer',
          'second observer',
          'leading channel',
        ] as const
      ).map((cleanupAt) => ({ receiver, mode, direction, cleanupAt })),
    ),
  ),
)
export const layoutReentryName = ({
  receiver,
  mode,
  direction,
  cleanupAt,
}: LayoutCase) => `${receiver}:${mode}:${direction}:cleanup ${cleanupAt}`
export const layoutReentryArbitrary = fc.record({
  keyOffset: fc.integer({ min: 1, max: 40 }),
  value: fc.integer({ min: 1, max: 50 }),
  rowCount: fc.integer({ min: 2, max: 4 }),
  scenario: fc.constantFrom(...layoutReentryCases),
})
export function modelLayoutReentry({
  keyOffset,
  value,
  rowCount,
  scenario,
}: LayoutReentryHistory) {
  const rows = Array.from({ length: rowCount }, (_, index) => ({
    id: keyOffset + index,
    value: value + index + (scenario.receiver === 'facade' ? 10 : 0),
    rank: index,
  }))
  const order = (moved: boolean): Rows =>
    rows
      .map((row, index) => ({
        ...row,
        rank: moved && index === 0 ? rowCount + 1 : row.rank,
      }))
      .sort(
        (left, right) =>
          (left.rank - right.rank) * (scenario.direction === 'asc' ? 1 : -1),
      )
      .map(({ id, value: rowValue }) => [id, rowValue])
  return {
    before: order(false),
    after: order(true),
    cleaned: scenario.cleanupAt !== 'none',
  }
}
type View = { status: string; data: Rows; state: Rows }
type LayoutTrace = {
  channels: Array<{ status: string; rows: Rows }>
  callbacks: Array<{ observer: number; phase: string; view: View }>
  final: Array<View>
  retained: Array<Rows>
  stableCleanup: Array<boolean>
  receipt: string
  movedInSource: boolean
}
export function reachedLayoutReentry(
  history: LayoutReentryHistory,
  trace: ReadonlyArray<Observation>,
) {
  const value = trace.find(({ checkpoint }) => checkpoint === 'layout reentry')
    ?.value as LayoutTrace | undefined
  return value?.movedInSource && value.final.length === 2
    ? [layoutReentryName(history.scenario)]
    : []
}
export function checkLayoutReentry(
  history: LayoutReentryHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelLayoutReentry>,
): Verdict {
  const fail = (
    checkpoint: string,
    difference: string,
    actual?: unknown,
  ): Verdict => ({
    kind: 'violation',
    checkpoint,
    law: layoutReentryLaw,
    difference,
    values: { actual, expected },
  })
  const thrown = trace.find(
    ({ checkpoint }) => checkpoint === 'unexpected product throw',
  )
  if (thrown)
    return fail(
      'layout product action',
      'a legal rank-only publication threw',
      thrown.value,
    )
  if (!reachedLayoutReentry(history, trace).length)
    return fail(
      'layout premise',
      'the source rank move or real observers were not reached',
    )
  const actual = trace.find(
    ({ checkpoint }) => checkpoint === 'layout reentry',
  )!.value as LayoutTrace
  if (
    !actual.channels.length ||
    actual.channels.some(
      ({ status, rows }) =>
        status !== 'ready' ||
        JSON.stringify(rows) !== JSON.stringify(expected.after),
    )
  )
    return fail(
      'layout channel announcement',
      'the channel omitted the new order or announced an obsolete publication after cleanup',
      actual.channels,
    )
  const final = {
    status: expected.cleaned ? 'cleaned-up' : 'ready',
    data: expected.cleaned ? [] : expected.after,
    state: expected.cleaned ? [] : expected.after,
  }
  if (
    actual.receipt !== 'fulfilled' ||
    actual.final.some((view) => JSON.stringify(view) !== JSON.stringify(final))
  )
    return fail(
      'layout final snapshots',
      'ordered observer snapshots or the applied receipt differ',
      actual,
    )
  if (
    actual.retained.some(
      (rows) => JSON.stringify(rows) !== JSON.stringify(expected.before),
    )
  )
    return fail(
      'retained layout snapshot',
      'publication changed an earlier captured order',
      actual.retained,
    )
  if (actual.stableCleanup.some((stable) => !stable))
    return fail(
      'cleaned-up layout snapshot identity',
      'obsolete layout delivery changed a snapshot after cleanup without another query action',
      actual.callbacks,
    )
  if (
    !expected.cleaned &&
    [0, 1].some(
      (observer) =>
        !actual.callbacks.some(
          (callback) =>
            callback.observer === observer &&
            callback.phase === 'move' &&
            callback.view.status === 'ready' &&
            JSON.stringify(callback.view.data) ===
              JSON.stringify(expected.after),
        ),
    )
  )
    return fail(
      'layout observer announcement',
      'an attached observer never announced the new order',
      actual.callbacks,
    )
  return { kind: 'pass' }
}

// A real rank-only source write drives normal root and facade application. Two
// independently attached observers exercise both receiving channels and the
// callback suffix after cleanup. All records preserve order at capture time.
export async function driveLayoutReentry(
  history: LayoutReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { keyOffset, value, rowCount, scenario } = history
  const inputs: Array<SourceRow> = []
  for (
    let index = 0;
    index < (scenario.receiver === 'root' ? rowCount : 1);
    index++
  )
    inputs.push({
      id: 1000 + index,
      publicId: keyOffset + index,
      rank: index,
      group: index,
      kind: 'parent',
      value: value + index,
    })
  for (let index = 0; index < rowCount; index++)
    inputs.push({
      id: 2000 + index,
      publicId: keyOffset + index,
      rank: index,
      group: scenario.receiver === 'root' ? index : 0,
      kind: 'child',
      value: value + 10 + index,
    })
  let writer!: Parameters<SyncConfig<SourceRow, number>['sync']>[0]
  const source = createCollection<SourceRow, number>({
    getKey: ({ id }) => id,
    gcTime: Infinity,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        params.begin()
        for (const row of inputs) params.write({ type: 'insert', value: row })
        params.commit()
        params.markReady()
      },
    },
  })
  const root = createCollection(
    liveQueryCollectionOptions({
      gcTime: Infinity,
      getKey: (row: Row) => row.id,
      query: (q) =>
        q
          .from({ parent: source })
          .where(({ parent }) => eq(parent.kind, 'parent'))
          .orderBy(({ parent }) => parent.rank, scenario.direction)
          .select(({ parent }) => ({
            id: parent.publicId,
            value: parent.value,
            children: include(
              q
                .from({ child: source })
                .where(({ child }) => eq(child.kind, 'child'))
                .where(({ child }) => eq(child.group, parent.group))
                .orderBy(({ child }) => child.rank, scenario.direction)
                .select(({ child }) => ({
                  id: child.publicId,
                  value: child.value,
                })),
            ),
          })),
    }),
  )
  const releases: Array<() => void> = []
  const observers: Array<
    ReturnType<typeof createLiveQueryObserver<Row, number>>
  > = []
  let cleanup: Promise<void> | undefined
  let phase = 'initial'
  let productFailed = false
  return withOracleCleanup(async () => {
    await root.preload()
    const target = (scenario.receiver === 'root'
      ? root
      : (
          root.get(keyOffset) as unknown as {
            children: Collection<Row, number>
          }
        ).children) as unknown as Collection<Row, number>
    const rows = (values: Iterable<Row>): Rows =>
      [...values].map(({ id, value: rowValue }) => [id, rowValue])
    const view = (
      observer: ReturnType<typeof createLiveQueryObserver<Row, number>>,
    ): View => {
      const snapshot = observer.getSnapshot()
      return {
        status: snapshot.status,
        data: rows(snapshot.data as ReadonlyArray<Row>),
        state: rows(snapshot.state?.values() ?? []),
      }
    }
    const channels: LayoutTrace['channels'] = [],
      callbacks: LayoutTrace['callbacks'] = []
    const cleanedSnapshots: Array<LiveQuerySnapshot<Row, number> | undefined> =
      []
    const stableCleanup = [true, true]
    const startCleanup = () => {
      cleanup ??= root.cleanup()
    }
    const channel = (leading: boolean) => {
      if (phase !== 'move') return
      channels.push({ status: target.status, rows: rows(target.values()) })
      if (leading && scenario.cleanupAt === 'leading channel') startCleanup()
    }
    releases.push(target._subscribeLayoutChanges(() => channel(true)))
    for (const index of [0, 1]) {
      const observer = createLiveQueryObserver(target, { mode: scenario.mode })
      observers.push(observer)
      releases.push(
        observer.subscribe((changes) => {
          const snapshot = observer.getSnapshot()
          if (snapshot.status === 'cleaned-up') {
            if (cleanedSnapshots[index] && cleanedSnapshots[index] !== snapshot)
              stableCleanup[index] = false
            cleanedSnapshots[index] ??= snapshot
          }
          callbacks.push({ observer: index, phase, view: view(observer) })
          if (
            phase === 'move' &&
            changes?.length === 0 &&
            scenario.cleanupAt ===
              (index === 0 ? 'first observer' : 'second observer')
          )
            startCleanup()
        }),
      )
    }
    releases.push(target._subscribeLayoutChanges(() => channel(false)))
    const retained = observers.map((observer) => observer.getSnapshot())
    phase = 'move'
    const moving = inputs.find(
      ({ id }) => id === (scenario.receiver === 'root' ? 1000 : 2000),
    )!
    const next = { ...moving, rank: rowCount + 1 }
    let receipt = 'fulfilled'
    try {
      writer.begin()
      writer.write({ type: 'update', value: next })
      await writer.commit()
      await cleanup
    } catch (error) {
      productFailed = true
      observe('unexpected product throw', {
        action: 'rank-only source publication',
        error: describeOracleCleanupError(error),
      })
      receipt = 'rejected'
    }
    observe('layout reentry', {
      channels,
      callbacks,
      final: observers.map(view),
      retained: retained.map((snapshot) =>
        rows(snapshot.data as ReadonlyArray<Row>),
      ),
      stableCleanup,
      receipt,
      movedInSource: source.get(next.id)?.rank === next.rank,
    } satisfies LayoutTrace)
  }, [
    () => {
      for (const release of releases) release()
    },
    () => {
      for (const observer of observers) observer.dispose()
    },
    () => root.cleanup(),
    () => source.cleanup(),
  ]).catch((error: unknown) => {
    if (!productFailed) throw error
    observe('secondary cleanup failure', describeOracleCleanupError(error))
  })
}
