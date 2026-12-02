import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

/**
 * One facade serves each published active interval of a bucket. Retiring the
 * last route to an empty bucket ends that interval even when it emits no row
 * changes. If the route returns before retirement publishes, the interval
 * continues. See ARCHITECTURE.md, Collection-valued includes.
 *
 * When a standalone child-only result needs a terminally failed facade, it
 * reports the original cause and publishes nothing. It leaves independent
 * facade deltas pending for later publication. See Coherent publication.
 * Once an independent result publishes that failed bucket's last route
 * departure, its next active interval also receives a fresh facade. The old
 * crashed Collection keeps its own lifetime; its stale rows cannot return
 * through a new route.
 */
export const failedFacadeRetirementCases = [
  'an empty facade gets a fresh identity after retirement beside a failure',
  'an empty facade keeps its identity when its route returns before retirement',
  'a failed facade gets a fresh active interval after separate retirement',
  'a failed facade gets a fresh active interval after a healthy route returns privately',
  'a failed facade keeps its active interval when its route returns privately',
  'a grouped failure gives its failed facade a fresh active interval after separate retirement',
  'a grouped failure keeps its failed facade active when its route returns privately',
] as const

type History = {
  keyOffset: number
  value: number
  scenario: (typeof failedFacadeRetirementCases)[number]
}

type SourceRow = {
  id: number
  parent: number
  kind: 'root' | 'middle' | 'leaf'
  value: number
}

type LeafRow = Pick<SourceRow, 'id' | 'value'>
type MiddleRow = { id: number; nested: Collection<LeafRow, number> }
type Change = [type: string, key: number]

const failedLeaf = 'the failed facade loses its last source row'
const rejectedRetirement =
  'retiring both nested routes reports the facade failure'
const publishedRetirement = 'the healthy empty facade has no published route'
const reactivatedRoute = 'the healthy empty route returns'
const reactivatedFailedRoute =
  'the failed route returns after its retirement published'
const privatelyReactivatedFailedRoute =
  'the failed route returns before its retirement publishes'
const groupedPeerRetires = 'the grouped failure peer retracts its private row'

function groupedFailure({ scenario }: History) {
  return (
    scenario === failedFacadeRetirementCases[5] ||
    scenario === failedFacadeRetirementCases[6]
  )
}

function failedRouteReturnsPrivately({ scenario }: History) {
  return (
    scenario === failedFacadeRetirementCases[4] ||
    scenario === failedFacadeRetirementCases[6]
  )
}

function publishesRetirementBeforeHealthyReturn({ scenario }: History) {
  return (
    scenario === failedFacadeRetirementCases[0] ||
    scenario === failedFacadeRetirementCases[2] ||
    scenario === failedFacadeRetirementCases[5]
  )
}

function reactivatesFailedFacade({ scenario }: History) {
  return (
    scenario === failedFacadeRetirementCases[2] ||
    scenario === failedFacadeRetirementCases[3] ||
    scenario === failedFacadeRetirementCases[5]
  )
}

function input({ keyOffset, value }: History) {
  const root: SourceRow = { id: keyOffset + 1, parent: 0, kind: 'root', value }
  const middle = (offset: number): SourceRow => ({
    id: keyOffset + offset,
    parent: root.id,
    kind: 'middle',
    value,
  })
  const first = middle(2)
  const healthy = middle(3)
  const later = middle(4)
  const leaf: SourceRow = {
    id: keyOffset + 5,
    parent: first.id,
    kind: 'leaf',
    value,
  }
  const peerLeaf: SourceRow = { ...leaf, id: keyOffset + 6, parent: healthy.id }
  return { root, first, healthy, later, leaf, peerLeaf }
}

// The first transaction removes the sole leaf of the failed facade. The
// next transaction removes both routes. Both buckets are now empty in the
// source, so retirement itself needs no nested row change. The history
// chooses whether independent output publishes the empty healthy bucket's
// retirement before that route returns.
export function modelFailedFacadeRetirement(
  history: History,
): Array<Observation> {
  const { root, first, healthy, later, leaf, peerLeaf } = input(history)
  const publishesRetirement = publishesRetirementBeforeHealthyReturn(history)
  const priorOuter = [first.id, healthy.id]
  const unchanged = {
    rootStatus: 'ready',
    failedStatus: 'crashed',
    originalCause: true,
    failedRemovalAttempts: 1,
    failedBase: [leaf.value],
    healthyBase: [],
    otherEvents: 0,
  }
  const failure = (
    sourceIds: Array<number>,
    sourceCommit = 'original cause',
  ) => ({
    ...unchanged,
    sourceCommit,
    sourceIds,
    outerIds: priorOuter,
    healthyFacade: 'retained',
    failedRouteFacade: {
      identity: 'retained',
      status: 'crashed',
      rows: [{ id: leaf.id, value: leaf.value }],
    },
    outerEvents: [],
  })
  const published = (
    checkpoint: string,
    outerIds: Array<number>,
    healthyFacade: 'absent' | 'fresh' | 'retained',
    changes: Array<Change>,
    failedIdentity: 'fresh' | 'retained' = 'fresh',
  ) => {
    // A newly active bucket has the source's current empty relation, not the
    // rejected leaf that only an external holder's old crashed facade retains.
    const failedRouteFacade = outerIds.includes(first.id)
      ? {
          identity: failedIdentity,
          status: failedIdentity === 'fresh' ? 'ready' : 'crashed',
          rows:
            failedIdentity === 'fresh'
              ? []
              : [{ id: leaf.id, value: leaf.value }],
        }
      : null
    return {
      checkpoint,
      value: {
        ...unchanged,
        sourceCommit: 'fulfilled',
        sourceIds: [root.id, ...outerIds],
        outerIds,
        healthyFacade,
        failedRouteFacade,
        outerEvents: [{ changes, outerIds, healthyFacade, failedRouteFacade }],
      },
    }
  }
  const nextOuter = publishesRetirement ? [healthy.id, later.id] : [healthy.id]
  const prefix = [
    {
      checkpoint: failedLeaf,
      value: failure([
        root.id,
        ...priorOuter,
        ...(groupedFailure(history) ? [peerLeaf.id] : []),
      ]),
    },
    ...(groupedFailure(history)
      ? [
          {
            checkpoint: groupedPeerRetires,
            value: failure([root.id, ...priorOuter], 'fulfilled'),
          },
        ]
      : []),
    { checkpoint: rejectedRetirement, value: failure([root.id]) },
  ]
  if (failedRouteReturnsPrivately(history))
    return [
      ...prefix,
      published(
        privatelyReactivatedFailedRoute,
        [first.id],
        'absent',
        [['delete', healthy.id]],
        'retained',
      ),
    ]
  return [
    ...prefix,
    ...(publishesRetirement
      ? [
          published(publishedRetirement, [later.id], 'absent', [
            ['delete', first.id],
            ['delete', healthy.id],
            ['insert', later.id],
          ]),
        ]
      : []),
    published(
      reactivatedRoute,
      nextOuter,
      publishesRetirement ? 'fresh' : 'retained',
      [publishesRetirement ? ['insert', healthy.id] : ['delete', first.id]],
    ),
    ...(reactivatesFailedFacade(history)
      ? [
          published(
            reactivatedFailedRoute,
            [first.id, ...nextOuter],
            publishesRetirement ? 'fresh' : 'retained',
            [['insert', first.id]],
          ),
        ]
      : []),
  ]
}

// Confirm the source reached both empty buckets and the requested publication
// cut. Leave actual facade identity to the shared refinement check.
export function reachedFailedFacadeRetirement(
  history: History,
  trace: ReadonlyArray<Observation>,
) {
  const { root, first, healthy, later, peerLeaf } = input(history)
  const read = (checkpoint: string) =>
    trace.find((entry) => entry.checkpoint === checkpoint)?.value as
      | {
          sourceIds: Array<number>
          outerIds: Array<number>
          failedRemovalAttempts: number
        }
      | undefined
  const failure = read(failedLeaf)
  const retire = read(rejectedRetirement)
  const published = read(publishedRetirement)
  const reactivated = read(reactivatedRoute)
  const failedReturns = read(reactivatedFailedRoute)
  const publishesRetirement = publishesRetirementBeforeHealthyReturn(history)
  const reachedGroup =
    !groupedFailure(history) ||
    (failure?.sourceIds.includes(peerLeaf.id) &&
      read(groupedPeerRetires)?.sourceIds.length === 3)
  if (failedRouteReturnsPrivately(history)) {
    const returned = read(privatelyReactivatedFailedRoute)
    return (
      reachedGroup &&
      failure?.failedRemovalAttempts === 1 &&
      retire?.sourceIds.length === 1 &&
      returned?.sourceIds.includes(first.id) &&
      !returned.sourceIds.includes(healthy.id) &&
      returned.outerIds.includes(first.id) &&
      !returned.outerIds.includes(healthy.id)
    )
  }
  return (
    reachedGroup &&
    failure?.failedRemovalAttempts === 1 &&
    failure.sourceIds.length === (groupedFailure(history) ? 4 : 3) &&
    failure.sourceIds.includes(first.id) &&
    failure.sourceIds.includes(healthy.id) &&
    retire?.sourceIds.length === 1 &&
    retire.sourceIds[0] === root.id &&
    (publishesRetirement
      ? published?.sourceIds.includes(later.id) &&
        !published.outerIds.includes(healthy.id)
      : published === undefined) &&
    reactivated?.sourceIds.includes(healthy.id) &&
    reactivated.outerIds.includes(healthy.id) &&
    (!reactivatesFailedFacade(history) ||
      (!reactivated.outerIds.includes(first.id) &&
        failedReturns?.sourceIds.includes(first.id) &&
        failedReturns.outerIds.includes(first.id)))
  )
}

// Receive real source sync transactions through nested Collection-valued
// includes. Keep a reference to the empty facade so the receiver can tell
// whether its next active interval gets a distinct public Collection.
export async function driveFailedFacadeRetirement(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const {
    root: rootRow,
    first,
    healthy,
    later,
    leaf,
    peerLeaf,
  } = input(history)
  let writer!: Parameters<SyncConfig<SourceRow, number>['sync']>[0]
  const source = createCollection<SourceRow, number>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        for (const row of [rootRow, first, healthy, leaf])
          writer.write({ type: 'insert', value: row })
        writer.commit()
        writer.markReady()
      },
    },
  })
  const root = createCollection(
    liveQueryCollectionOptions({
      getKey: ({ id }) => id,
      query: (q) =>
        q
          .from({ root: source })
          .where(({ root }) => eq(root.kind, 'root'))
          .select(({ root }) => ({
            id: root.id,
            nested: include(
              q
                .from({ middle: source })
                .where(({ middle }) => eq(middle.kind, 'middle'))
                .where(({ middle }) => eq(middle.parent, root.id))
                .select(({ middle }) => ({
                  id: middle.id,
                  nested: include(
                    q
                      .from({ leaf: source })
                      .where(({ leaf }) => eq(leaf.kind, 'leaf'))
                      .where(({ leaf }) => eq(leaf.parent, middle.id))
                      .select(({ leaf }) => ({
                        id: leaf.id,
                        value: leaf.value,
                      })),
                  ),
                })),
            ),
          })),
    }),
  )
  const fault = new Error('failed to prepare the removal of a nested row')
  let failedRemovalAttempts = 0
  class RejectingIndex extends BTreeIndex<number> {
    override remove(key: number, row: LeafRow) {
      if (key === leaf.id) {
        failedRemovalAttempts++
        throw fault
      }
      super.remove(key, row)
    }
  }
  const subscriptions: Array<{ unsubscribe: () => void }> = []
  const currentOuter = () =>
    root.get(rootRow.id)?.nested as Collection<MiddleRow, number> | undefined

  await withOracleCleanup(async () => {
    await root.preload()
    const outer = currentOuter()!
    const failed = outer.get(first.id)!.nested
    const retained = outer.get(healthy.id)!.nested
    failed.createIndex((row) => row.value, { indexType: RejectingIndex })

    const readOuter = () => {
      const current = currentOuter()
      const facade = current?.get(healthy.id)?.nested
      const failedRoute = current?.get(first.id)?.nested
      return {
        outerIds: current?.toArray.map(({ id }) => id).sort((a, b) => a - b),
        healthyFacade:
          facade === undefined
            ? 'absent'
            : facade === retained
              ? 'retained'
              : 'fresh',
        failedRouteFacade: failedRoute
          ? {
              identity: failedRoute === failed ? 'retained' : 'fresh',
              status: failedRoute.status,
              rows: [...failedRoute.base.values()].map(({ id, value }) => ({
                id,
                value,
              })),
            }
          : null,
      }
    }
    const outerEvents: Array<
      ReturnType<typeof readOuter> & {
        changes: Array<Change>
      }
    > = []
    let otherEvents = 0
    subscriptions.push(
      outer.subscribeChanges(
        (changes) => {
          outerEvents.push({
            changes: changes
              .map(({ type, key }): Change => [type, key])
              .sort(([, a], [, b]) => a - b),
            ...readOuter(),
          })
        },
        { includeInitialState: false },
      ),
    )
    for (const collection of [root, failed, retained]) {
      subscriptions.push(
        collection.subscribeChanges(
          (changes: ReadonlyArray<unknown>) => {
            otherEvents += changes.length
          },
          { includeInitialState: false },
        ),
      )
    }

    const record = async (
      checkpoint: string,
      ...messages: Array<Parameters<typeof writer.write>[0]>
    ) => {
      writer.begin()
      for (const message of messages) writer.write(message)
      let sourceCommit = 'fulfilled'
      try {
        await writer.commit()
      } catch (error) {
        sourceCommit = error === fault ? 'original cause' : String(error)
      }
      observe(checkpoint, {
        rootStatus: root.status,
        failedStatus: failed.status,
        originalCause: failed.health.error?.cause === fault,
        failedRemovalAttempts,
        failedBase: [...failed.base.values()].map(({ value }) => value),
        healthyBase: [...retained.base.values()].map(({ value }) => value),
        otherEvents,
        sourceCommit,
        sourceIds: [...source.base.keys()].sort((a, b) => a - b),
        ...readOuter(),
        outerEvents: outerEvents.splice(0),
      })
      otherEvents = 0
    }

    await record(
      failedLeaf,
      ...(groupedFailure(history)
        ? [{ type: 'insert' as const, value: peerLeaf }]
        : []),
      { type: 'delete', key: leaf.id },
    )
    if (groupedFailure(history))
      await record(groupedPeerRetires, { type: 'delete', key: peerLeaf.id })
    await record(
      rejectedRetirement,
      { type: 'delete', key: first.id },
      { type: 'delete', key: healthy.id },
    )
    if (failedRouteReturnsPrivately(history)) {
      await record(privatelyReactivatedFailedRoute, {
        type: 'insert',
        value: first,
      })
      return
    }
    if (publishesRetirementBeforeHealthyReturn(history))
      await record(publishedRetirement, { type: 'insert', value: later })
    await record(reactivatedRoute, { type: 'insert', value: healthy })
    if (reactivatesFailedFacade(history))
      await record(reactivatedFailedRoute, { type: 'insert', value: first })
  }, [
    () => {
      for (const subscription of subscriptions) subscription.unsubscribe()
    },
    () => root.cleanup(),
    () => source.cleanup(),
  ])
}
