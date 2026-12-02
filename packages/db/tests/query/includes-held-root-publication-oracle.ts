import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { BucketFacadeAdapter } from '../../src/query/live/bucket-facade-adapter.js'
import { getBuilderFromConfig } from '../../src/query/live/collection-registry.js'
import {
  whenSyncAccepted,
  withAcceptedReceipt,
} from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import {
  driveFacadePersistence,
  facadePersistenceEventFailure,
  modelFacadePersistence,
  reachedFacadePersistence,
} from './includes-facade-persistence-oracle.js'
import {
  driveQueuedRootMembership,
  modelQueuedRootMembership,
  reachedQueuedRootMembership,
} from './includes-queued-root-membership-oracle.js'
import {
  driveRootLayoutPublication,
  modelRootLayoutPublication,
  reachedRootLayoutPublication,
} from './includes-root-layout-publication-oracle.js'
import {
  driveFacadeWrapperCopy,
  modelFacadeWrapperCopy,
  reachedFacadeWrapperCopy,
  wrapperAbortedPublicationCase,
  wrapperFacadeIndexForwardCases,
  wrapperPreparationAbortCases,
  wrapperPublicationCases,
  wrapperSharedSignalCases,
} from './includes-wrapper-copy-oracle.js'
import {
  driveGraphPreparation,
  graphIndexConfigurationCases,
  graphPreparationCases,
  modelGraphPreparation,
} from './includes-graph-preparation-oracle.js'
import type { FacadePersistencePlan } from './includes-facade-persistence-oracle.js'
import type { QueuedRootMembership } from './includes-queued-root-membership-oracle.js'
import type { RootLayoutPlan } from './includes-root-layout-publication-oracle.js'
import type { FacadeWrapperCopyPlan } from './includes-wrapper-copy-oracle.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'
import type { GraphPreparationCase } from './includes-graph-preparation-oracle.js'

/**
 * Coherent publication (live-query ARCHITECTURE.md) keeps a facade at its
 * last published state while accepted root application waits. A buffered
 * wrapper owns the same obligation at the actual core acceptance boundary.
 * A wrapping sync forwards publication identity even when it copies begin
 * options and forwards only the commit signal's abort decision. An equal
 * independent root write may apply before that graph transaction.
 * An aborted transaction has no accepted root work. The next successful
 * graph flush publishes the complete result, including pending root deltas.
 * If a required facade crashes before publication, the accepted root stays
 * accepted, crashes with the same cause, and rejects its application receipt.
 * A root index failure also leaves the prior facade rows available to all
 * failure callbacks. An index that rejects an inverse write stays ready
 * because the graph never installs the failed application.
 * A mutation started by a later facade's index can hold an earlier facade.
 * It starts from the prior public snapshot and holds application until it
 * settles if preparation succeeds. A preparation failure crashes the graph
 * while the independent mutation continues to persist on the prior base.
 * A pending optimistic transaction preserves its whole row snapshot while the
 * graph applies. An index registered during preparation builds from public rows
 * and sees the newly applied rows by the root subscriber callback.
 * Previously retained index and base handles follow those same public cuts.
 * Persistence can defer a prepared write. When its index inputs stay the
 * same, the index callback is not invoked again on resumption.
 * An independent root write accepted during facade preparation applies in
 * acceptance order and survives the graph batch's drain.
 * A new optimistic transaction on the root can begin persisting in a
 * root or facade index callback and hold the older accepted graph's application.
 * A subscriber exception follows publication and leaves application fulfilled.
 * An order-only root move preserves its facade identities and publishes the
 * updated order to attached observers in the same application.
 * Root cleanup ends owned facade sync runs, including a retired facade
 * awaiting event delivery. A receipt already visible in the root callback
 * remains fulfilled. Cleanup abandons a held receipt before it can apply.
 * Cleanup started by a required facade's index also invalidates the
 * root application before it can publish.
 * A balanced root delta uses accepted membership even while an optimistic
 * delete hides a key or an independent snapshot remains open.
 * Space (law 13) bounds held output by the current relation and publication.
 * A legal insert/delete pair for a previously absent key adds no such output.
 */
export const heldRootFacadeLaw = `A held root publication applies complete root and facade state together, in space bounded by current output.`
export const heldFacadeIndexFailureCase: FacadeCase = {
  name: `accepted root crashes when its facade index fails`,
  hold: true,
  fault: `index`,
}
export const preparedFacadeMutationCrashCut = `earlier facade at the first failure callback`
const facadePreparationFailure: FacadeCase = {
  name: `later facade index failure preserves the earlier facade and its optimistic mutation`,
  hold: true,
  sibling: `normal`,
  preparedFacadeMutation: `index throws`,
}
export const preparedFacadeMutationHoldCut = `prepared facade application settles`
const facadePreparationHold: FacadeCase = {
  name: `a mutation admitted by a later index holds successful facade application`,
  hold: true,
  sibling: `normal`,
  preparedFacadeMutation: `succeeds`,
}
export const preparedFacadeMutationPendingCut = `pending mutation captures the earlier facade`
export const preparedFacadeIndexRegistrationCut = `new index lookup before publication`
export const reentrantRootWriteCut = `independent root write publishes after the accepted graph`
const reentrantRootPersistenceCut = `new root persistence holds the accepted graph`
const reentrantRootPersistenceCases: ReadonlyArray<FacadeCase> = [
  false,
  true,
].map((hold) => ({
  name: `a root transaction starts persisting during ${hold ? `held` : `immediate`} facade preparation`,
  hold,
  sibling: `normal`,
  preparedFacadeMutation: `persists on root`,
}))
export const privatePreparationCases: ReadonlyArray<FacadeCase> = [
  facadePreparationFailure,
  facadePreparationHold,
  {
    ...facadePreparationHold,
    name: `an indexed optimistic edit survives facade preparation`,
    indexedPreparedEdit: true,
  },
  {
    ...facadePreparationHold,
    name: `an optimistic edit stays in a BasicIndex while facade preparation waits`,
    indexedPreparedEdit: true,
    earlierIndexType: `basic`,
  },
  {
    name: `a pending mutation keeps the earlier facade snapshot through publication`,
    hold: true,
    sibling: `normal`,
    preparedFacadeMutation: `pending`,
  },
  {
    name: `an index registered during preparation follows the earlier facade publication`,
    hold: true,
    sibling: `normal`,
    preparedFacadeMutation: `registers index`,
  },
  ...reentrantRootPersistenceCases.map((scenario): FacadeCase => ({
    ...scenario,
    name: `a root transaction starts persisting during ${scenario.hold ? `held` : `immediate`} root index preparation`,
    rootPersistenceIndex: `root`,
  })),
]

type FacadeCase = {
  name: string
  hold: boolean
  suffix?: `child` | `root-and-child` | `route-round-trip` | `route-move`
  rejectPersistence?: boolean
  wrapper?: `buffered` | `abort`
  delayAcceptance?: boolean
  abortRoute?: boolean
  acceptedPeer?: boolean
  churn?: `child-only` | `root offers`
  routeChurn?: boolean
  fault?: `index` | `subscriber`
  sibling?: `normal` | `rejects inverse write`
  rootIndexedPublication?: `succeeds` | `index throws` | `subscriber throws`
  rootIndexInserts?: true
  rootPersistenceIndex?: `root`
  indexedPreparedEdit?: true
  earlierIndexType?: `basic`
  preparedFacadeMutation?:
    | `succeeds`
    | `index throws`
    | `pending`
    | `registers index`
    | `accepts root write`
    | `persists on root`
  independentRootWrite?: `same key` | `snapshot`
  cleanup?:
    | `held application`
    | `root callback`
    | { index: `facade` | `root`; throws: boolean }
  persistence?: FacadePersistencePlan
  wrapperCopy?: FacadeWrapperCopyPlan
  rootLayout?: RootLayoutPlan
  queuedMembership?: QueuedRootMembership
  graphPreparation?: GraphPreparationCase
}

const wrapperCopyCases = [false, true].flatMap((delayed) =>
  [
    { copyOptions: false, copyRows: true, normalizeSignal: false },
    { copyOptions: false, copyRows: true, normalizeSignal: true },
    { copyOptions: true, copyRows: false, normalizeSignal: false },
    { copyOptions: true, copyRows: true, normalizeSignal: false },
    {
      copyOptions: true,
      copyRows: true,
      normalizeSignal: false,
      reuseSignal: true,
    },
    { copyOptions: true, copyRows: true, normalizeSignal: true },
  ].map((copy) => ({
    name: `${delayed ? 'delayed' : 'immediate'} wrapper forwarding ${copy.copyOptions ? 'copied options' : 'intact options'} and ${copy.copyRows ? 'copied rows' : 'intact rows'}${copy.normalizeSignal ? ' with equivalent abort behavior' : ''}${copy.reuseSignal ? ' followed by independent signal reuse' : ''}`,
    hold: false,
    wrapperCopy: {
      ...copy,
      delayed,
      preservePublication: copy.copyOptions && !copy.normalizeSignal,
    },
  })),
)

// A snapshot-only wrapper omits the required sync publication identity.
// Keep these examples separate from histories of conforming wrappers.
export const wrapperCopyMigrationCases = wrapperCopyCases.filter(
  ({ wrapperCopy }) => wrapperCopy.copyOptions && wrapperCopy.normalizeSignal,
)

export const heldRootFacadeCases: ReadonlyArray<FacadeCase> = [
  { name: `standalone child-only publication`, hold: false },
  { name: `held root without a suffix`, hold: true },
  { name: `held root with a child-only suffix`, hold: true, suffix: `child` },
  { name: `held root with two writes`, hold: true, suffix: `root-and-child` },
  {
    name: `held root with a private route round trip`,
    hold: true,
    suffix: `route-round-trip`,
  },
  { name: `held root with a route move`, hold: true, suffix: `route-move` },
  {
    name: `held root across rejected persistence`,
    hold: true,
    suffix: `root-and-child`,
    rejectPersistence: true,
  },
  {
    name: `a root write accepted from a facade index keeps its application and event`,
    hold: true,
    sibling: `normal`,
    preparedFacadeMutation: `accepts root write`,
  },
  ...([`same key`, `snapshot`] as const).map(
    (independentRootWrite): FacadeCase => ({
      name: `an independent ${independentRootWrite} accepted from a facade index applies after the graph`,
      hold: true,
      sibling: `normal`,
      preparedFacadeMutation: `accepts root write`,
      independentRootWrite,
    }),
  ),
  ...privatePreparationCases,
  ...graphPreparationCases.map((graphPreparation) => ({
    name: graphPreparation,
    hold: false,
    graphPreparation,
  })),
  ...reentrantRootPersistenceCases,
  {
    name: `root cleanup abandons held application and disposes its facade`,
    hold: true,
    suffix: `child`,
    cleanup: `held application`,
  },
  {
    name: `root callback cleanup disposes the moved and retired facades`,
    hold: false,
    cleanup: `root callback`,
  },
  ...[false, true].flatMap((hold) =>
    ([`facade`, `root`] as const).flatMap((index) =>
      [false, true].map((throws) => ({
        name: `root cleanup from a ${throws ? 'throwing ' : ''}${index} index during ${hold ? 'held' : 'immediate'} preparation`,
        hold,
        cleanup: { index, throws },
      })),
    ),
  ),
  {
    name: `balanced root deltas update an earlier queued insert`,
    hold: true,
    queuedMembership: `queued insert`,
  },
  {
    name: `balanced root deltas ignore an independent open snapshot`,
    hold: true,
    queuedMembership: `open snapshot`,
  },
  {
    name: `balanced root deltas use an accepted snapshot held behind its facade`,
    hold: true,
    queuedMembership: `accepted snapshot`,
  },
  {
    name: `a conflicting independent snapshot invalidates the open graph insert`,
    hold: false,
    queuedMembership: `conflicting snapshot during preparation`,
  },
  {
    name: `buffered root with a child-only suffix`,
    hold: true,
    wrapper: `buffered`,
    suffix: `child`,
  },
  {
    name: `buffered root with two writes`,
    hold: true,
    wrapper: `buffered`,
    suffix: `root-and-child`,
  },
  {
    name: `delayed root acceptance with a child-only suffix`,
    hold: true,
    wrapper: `buffered`,
    delayAcceptance: true,
    suffix: `child`,
  },
  {
    name: `delayed root acceptance with newer root and child output`,
    hold: true,
    wrapper: `buffered`,
    delayAcceptance: true,
    suffix: `root-and-child`,
  },
  {
    name: `pre-acceptance abort followed by child-only work`,
    hold: true,
    wrapper: `abort`,
  },
  {
    name: `pre-acceptance route abort followed by child-only work`,
    hold: true,
    wrapper: `abort`,
    abortRoute: true,
  },
  {
    name: `immediate pre-acceptance abort followed by child-only work`,
    hold: false,
    wrapper: `abort`,
  },
  {
    name: `immediate pre-acceptance route abort followed by child-only work`,
    hold: false,
    wrapper: `abort`,
    abortRoute: true,
  },
  {
    name: `pre-acceptance abort beside an accepted root write`,
    hold: true,
    wrapper: `abort`,
    acceptedPeer: true,
  },
  {
    name: `pre-acceptance route abort beside an accepted root write`,
    hold: true,
    wrapper: `abort`,
    abortRoute: true,
    acceptedPeer: true,
  },
  {
    name: `delayed pre-acceptance abort preserves a child-only suffix`,
    hold: true,
    wrapper: `abort`,
    delayAcceptance: true,
    suffix: `child`,
  },
  {
    name: `delayed pre-acceptance abort preserves newer root and child output`,
    hold: true,
    wrapper: `abort`,
    delayAcceptance: true,
    suffix: `root-and-child`,
  },
  {
    name: `transient absent children behind a held root`,
    hold: true,
    churn: `child-only`,
  },
  {
    name: `transient absent children accompanying accepted root writes`,
    hold: true,
    churn: `root offers`,
  },
  {
    name: `transient private routes reopen behind a held root`,
    hold: true,
    routeChurn: true,
    suffix: `route-move`,
  },
  heldFacadeIndexFailureCase,
  {
    name: `every accepted root receipt rejects when facade application crashes`,
    hold: true,
    fault: `index`,
    acceptedPeer: true,
  },
  {
    name: `facade application crashes during optimistic rollback`,
    hold: true,
    fault: `index`,
    acceptedPeer: true,
    rejectPersistence: true,
  },
  {
    name: `facade retirement crashes after root route acceptance`,
    hold: true,
    fault: `index`,
    abortRoute: true,
  },
  {
    name: `a delayed root offer cannot enter after facade application crashes`,
    hold: true,
    fault: `index`,
    acceptedPeer: true,
    delayAcceptance: true,
  },
  {
    name: `prepared sibling facades restore before the primary crash callback`,
    hold: true,
    fault: `index`,
    sibling: `normal`,
  },
  {
    name: `failed preparation never writes the inverse change to a sibling index`,
    hold: true,
    fault: `index`,
    sibling: `rejects inverse write`,
  },
  {
    name: `a throwing facade subscriber leaves sibling publication fulfilled`,
    hold: true,
    fault: `subscriber`,
    sibling: `normal`,
  },
  {
    name: `a held indexed root publishes all its prepared facades`,
    hold: true,
    sibling: `normal`,
    rootIndexedPublication: `succeeds`,
  },
  {
    name: `a root index failure restores all prepared facade rows`,
    hold: true,
    sibling: `normal`,
    rootIndexedPublication: `index throws`,
  },
  {
    name: `an indexed root insert applies with its prepared facade rows`,
    hold: true,
    sibling: `normal`,
    rootIndexedPublication: `succeeds`,
    rootIndexInserts: true,
  },
  {
    name: `a failed root index insert leaves its new key absent`,
    hold: true,
    sibling: `normal`,
    rootIndexedPublication: `index throws`,
    rootIndexInserts: true,
  },
  {
    name: `a throwing root subscriber leaves indexed application fulfilled`,
    hold: true,
    sibling: `normal`,
    rootIndexedPublication: `subscriber throws`,
  },
  {
    name: `facade subscriber error after application`,
    hold: true,
    fault: `subscriber`,
  },
  ...(
    [
      {
        name: 'root persistence settles before its optimistic facade',
        childHold: 'optimistic',
        first: 'root',
        rootHold: true,
      },
      {
        name: 'optimistic facade persistence settles before its root',
        childHold: 'optimistic',
        first: 'child',
        rootHold: true,
      },
      {
        name: 'root persistence settles before its nonoptimistic facade',
        childHold: 'nonoptimistic',
        first: 'root',
        rootHold: true,
      },
      {
        name: 'nonoptimistic facade persistence settles before its root',
        childHold: 'nonoptimistic',
        first: 'child',
        rootHold: true,
      },
      {
        name: 'root rollback leaves a separately persisting facade held',
        childHold: 'optimistic',
        first: 'root',
        rootHold: true,
        rootRejects: true,
      },
      {
        name: 'root persistence releases output when its facade can apply',
        childHold: 'none',
        first: 'root',
        rootHold: true,
      },
      {
        name: 'facade persistence alone holds related root application',
        childHold: 'nonoptimistic',
        first: 'child',
        rootHold: false,
      },
      {
        name: 'unrelated facade persistence leaves root application eligible',
        childHold: 'unrelated',
        first: 'root',
        rootHold: true,
      },
      {
        name: 'root waits beyond an earlier accepted child-only write',
        childHold: 'nonoptimistic',
        first: 'root',
        rootHold: true,
        earlierChildWrite: true,
      },
    ] satisfies Array<FacadePersistencePlan & { name: string }>
  ).map(({ name, ...persistence }) => ({
    name,
    hold: persistence.rootHold,
    persistence,
  })),
  ...wrapperCopyCases.filter(
    ({ wrapperCopy }) =>
      !wrapperCopy.copyOptions || !wrapperCopy.normalizeSignal,
  ),
  ...wrapperPublicationCases,
  ...wrapperSharedSignalCases,
  wrapperAbortedPublicationCase,
  ...wrapperPreparationAbortCases,
  ...wrapperFacadeIndexForwardCases,
  ...(['direct', 'immediate wrapper', 'delayed wrapper'] as const).map(
    (delivery) => ({
      name: `root layout notification through ${delivery} delivery`,
      hold: false,
      rootLayout: { delivery },
    }),
  ),
  ...(['moved', 'restored'] as const).map((held) => ({
    name:
      held === 'moved'
        ? 'two held root offers restore values at a new position'
        : 'two held root offers restore values and positions',
    hold: true,
    rootLayout: { delivery: 'immediate wrapper' as const, held },
  })),
  ...(['direct', 'immediate wrapper'] as const).flatMap((delivery) =>
    (['rows only', 'facades'] as const).flatMap((projection) =>
      (['moved', 'restored'] as const).map((held) => ({
        name: `held root deletion and reinsertion ${held === 'moved' ? 'moves' : 'restores'} the row through ${delivery} with ${projection}`,
        hold: true,
        rootLayout: {
          delivery,
          held,
          offers: 'membership' as const,
          projection: projection === 'rows only' ? projection : undefined,
        },
      })),
    ),
  ),
  {
    name: 'two held root offers restore the layout beside a NaN key',
    hold: true,
    rootLayout: {
      delivery: 'immediate wrapper',
      held: 'restored',
      peerKey: 'NaN',
    },
  },
  {
    name: 'held root deletion and reinsertion restore the layout beside a NaN key',
    hold: true,
    rootLayout: {
      delivery: 'direct',
      held: 'restored',
      offers: 'membership',
      peerKey: 'NaN',
    },
  },
  ...graphIndexConfigurationCases.map((graphPreparation) => ({
    name: graphPreparation,
    hold: false,
    graphPreparation,
  })),
]

export const heldRootFacadeArbitrary = () =>
  fc.record({
    value: fc.integer({ min: 1, max: 12 }),
    pairs: fc.integer({ min: 1, max: 15 }),
    scenario: fc.constantFrom(...heldRootFacadeCases),
  })

export type HeldRootHistory = {
  value: number
  pairs: number
  scenario: FacadeCase
}

// Recompute the current root and its two possible facade snapshots from the
// authored source rows, without the graph's delta or acceptance machinery.
export function expectedHeldRootFacade({
  value,
  pairs,
  scenario,
}: HeldRootHistory) {
  const {
    hold,
    suffix,
    rejectPersistence,
    wrapper,
    churn,
    routeChurn,
    fault,
    abortRoute,
    acceptedPeer,
    delayAcceptance,
    sibling,
    rootIndexedPublication,
    rootIndexInserts,
    preparedFacadeMutation,
    cleanup,
  } = scenario
  const secondRootWrite = suffix !== undefined && suffix !== `child`
  const moved = suffix === `route-move` || abortRoute
  const retry = wrapper === `abort`
  const prior = [0, 0, true, null, null]
  const optimistic = [-value, 0, true, null, null]
  const childValue =
    secondRootWrite || retry ? value + 1 + Number(acceptedPeer === true) : value
  const addedValue = suffix === `child` ? value + 1 : null
  const rootValue = secondRootWrite || acceptedPeer ? value + 1 : value
  const final =
    hold || wrapper === `abort`
      ? [
          rootValue,
          moved ? null : childValue,
          !moved,
          addedValue,
          moved ? (abortRoute ? childValue : 0) : null,
        ]
      : [0, value, true, null, null]
  const update = (rows: Array<number | boolean | null>) => ({
    type: `update`,
    key: 2,
    change: [0, childValue],
    rows,
  })
  const receiptCount = acceptedPeer ? 2 : 1
  const forwardAfterFault = delayAcceptance === true && fault === `index`
  const heldCount = receiptCount - Number(forwardAfterFault)
  const applications = (application: ReceiptVerdict) =>
    Array.from({ length: heldCount }, () => ({
      acceptance: `fulfilled`,
      application,
    }))
  const waitingOffer = forwardAfterFault
    ? [{ acceptance: `pending`, application: `pending` }]
    : []
  const rejectedOffer = forwardAfterFault
    ? [{ acceptance: `facade fault`, application: `facade fault` }]
    : []
  const restartedValue = value + receiptCount
  const siblingRows = [0, 0]
  const allApplied = Array.from(
    { length: rootIndexInserts ? 7 : 6 },
    () => value,
  )
  const beforeApply = [
    ...Array.from({ length: 6 }, () => 0),
    ...(rootIndexInserts ? [null] : []),
  ]
  const rootIndexFails = rootIndexedPublication === `index throws`
  const rootSubscriberFails = rootIndexedPublication === `subscriber throws`
  const preparedIndexFails = preparedFacadeMutation === `index throws`
  const preparedReceipt = (application: ReceiptVerdict) => ({
    acceptance: `fulfilled`,
    application,
  })
  const optimisticIndexValue = scenario.indexedPreparedEdit ? -value : 0
  const keysAt = (key: number, currentValue: number) =>
    [0, value, -value].map((candidate) =>
      currentValue === candidate ? [key] : [],
    )
  // The two retained indexes describe the visible rows of keys 2 and 4.
  // A persisting or pending optimistic edit owns its whole visible row.
  const retainedView = (
    base: Array<number | null>,
    earlierValue: number,
    laterValue: number,
  ) => ({
    base,
    indexKeys: {
      earlier: keysAt(2, earlierValue),
      later: keysAt(4, laterValue),
    },
  })
  const priorRetainedView = retainedView(beforeApply, 0, 0)
  const appliedRetainedView = retainedView(allApplied, value, value)
  const beforePreparedIndex = {
    base: beforeApply,
    rows: beforeApply,
    retained: priorRetainedView,
  }
  const localEdit = { previous: [0, 0], next: [optimisticIndexValue, -value] }
  const pendingPublicRows = [...allApplied.slice(0, 3), 0, value, value]
  // A pending transaction owns its original row snapshot without holding the
  // graph. A newly registered index owns the public view at each callback.
  // An independent root write can share the older graph's publication or
  // follow it. Its event and receipt must see its new row and the complete
  // graph either way. The graph receipt sees the facade callbacks as well.
  const reentrantFacadeEvents = [2, 4, 6].map((key) => ({
    key,
    type: `update`,
    previous: 0,
    value,
    rows: allApplied,
  }))
  const laterWrite = scenario.independentRootWrite
  const laterValue = value + 1
  const laterRows =
    laterWrite === `same key`
      ? [laterValue, ...allApplied.slice(1)]
      : laterWrite === `snapshot`
        ? [null, null, null, value, value, value]
        : allApplied
  const laterEvents =
    laterWrite === `same key`
      ? [
          {
            type: `update`,
            key: 1,
            previous: value,
            value: laterValue,
            rows: laterRows,
          },
        ]
      : [
          ...(laterWrite === `snapshot`
            ? [1, 3, 5].map((key) => ({
                type: `delete`,
                key,
                previous: null,
                value,
                rows: laterRows,
              }))
            : []),
          {
            type: `insert`,
            key: 7,
            previous: null,
            value: laterValue,
            rows: laterRows,
            newRoot: laterValue,
          },
        ]
  const reentrantRootWrite =
    preparedFacadeMutation === `accepts root write`
      ? {
          [`independent root write accepted by core`]: {
            prior: [preparedReceipt(`pending`)],
            accepted: true,
            immediateApplication: false,
            root: [0, 0, 0],
            newRoot: null,
          },
          [reentrantRootWriteCut]: {
            base: laterRows,
            newRoot: laterWrite === `same key` ? null : laterValue,
            receipts: [
              preparedReceipt(`fulfilled`),
              preparedReceipt(`fulfilled`),
            ],
            events: [
              { type: `update`, key: 1, previous: 0, value, rows: allApplied },
              ...laterEvents,
            ],
            facadeEvents: reentrantFacadeEvents,
            // A later independent publication may already be visible when
            // the older receipt's Promise reaction runs. Its own event is
            // the evidence that the earlier graph actually published.
            applicationReads: laterWrite
              ? [
                  { rootEventSeen: true, facadeEvents: reentrantFacadeEvents },
                  { rootEventSeen: true, facadeEvents: reentrantFacadeEvents },
                ]
              : [
                  {
                    rows: allApplied,
                    rootEventSeen: true,
                    facadeEvents: reentrantFacadeEvents,
                  },
                  {
                    rows: allApplied,
                    rootEventSeen: true,
                    facadeEvents: reentrantFacadeEvents,
                    newRoot: value + 1,
                  },
                ],
          },
        }
      : undefined
  // The nonoptimistic root mutation leaves public rows intact while its
  // persistence owns the queue. It starts after the preceding root hold ends.
  const rootPersistenceCuts =
    preparedFacadeMutation === `persists on root`
      ? {
          [reentrantRootPersistenceCut]: {
            state: `persisting`,
            base: beforeApply,
            rows: beforeApply,
            receipt: preparedReceipt(`pending`),
            callbacks: [],
            ...(scenario.rootPersistenceIndex && { originalRootValue: 0 }),
          },
          [`facade preparation resumes after new root persistence`]: {
            state: `completed`,
            base: allApplied,
            rows: allApplied,
            receipt: preparedReceipt(`fulfilled`),
            callbacks: [`facade 1`, `facade 2`, `facade 3`, `root`],
            ...(scenario.rootPersistenceIndex && { originalRootValue: 0 }),
          },
          [`index preparations for the proposed row`]: 1,
        }
      : undefined
  const reentrantCuts =
    reentrantRootWrite ??
    rootPersistenceCuts ??
    (preparedFacadeMutation === `pending`
      ? {
          [preparedFacadeMutationPendingCut]: {
            state: `pending`,
            original: [0, 0],
            modified: localEdit.next,
          },
          [`index reads the earlier facade before publication`]:
            beforePreparedIndex,
          [`pending mutation in the root subscriber`]: {
            rows: pendingPublicRows,
            earlierRow: localEdit.next,
            state: `pending`,
          },
          [`retained views in the root subscriber`]: retainedView(
            allApplied,
            0,
            value,
          ),
          [`graph applies over a pending mutation`]: {
            base: allApplied,
            rows: pendingPublicRows,
            earlierRow: localEdit.next,
            earlierRowMatchesSubscription: true,
            localEvents: [localEdit],
            retained: retainedView(allApplied, 0, value),
            state: `pending`,
            receipt: preparedReceipt(`fulfilled`),
          },
          [`pending mutation rolls back over the applied graph`]: {
            base: allApplied,
            earlierRow: [value, 0],
            earlierRowMatchesSubscription: true,
            retained: appliedRetainedView,
            localEvents: [
              localEdit,
              { previous: localEdit.next, next: [value, 0] },
            ],
          },
        }
      : preparedFacadeMutation === `registers index`
        ? {
            [preparedFacadeIndexRegistrationCut]: {
              prior: [2],
              proposed: [],
            },
            [`index reads the earlier facade before publication`]:
              beforePreparedIndex,
            [`new index lookup in the root subscriber`]: {
              keys: { prior: [], proposed: [2] },
              rows: allApplied,
            },
            [`retained views in the root subscriber`]: appliedRetainedView,
            [`new index lookup after application`]: {
              keys: { prior: [], proposed: [2] },
              retained: appliedRetainedView,
              receipt: preparedReceipt(`fulfilled`),
            },
          }
        : undefined)
  // A held application has no graph publication to finish. A route move
  // has already published at its root callback; cleanup ends both facades
  // before either can deliver later events from that application.
  const cleanupFromRoot = cleanup === `root callback`
  const cleanupFromIndex = typeof cleanup === `object`
  const cleaned = { status: `cleaned-up`, rows: [] }
  const afterCleanup = {
    cleanupError: null,
    root: cleaned,
    original: cleaned,
    destination: cleanupFromRoot ? cleaned : null,
    events: cleanupFromRoot ? [1, 0] : [0, 0],
    receipt: {
      acceptance:
        cleanupFromIndex && cleanup.index === `facade` && !hold
          ? `abort`
          : `fulfilled`,
      application: cleanupFromRoot ? `fulfilled` : `abort`,
    },
  }
  return {
    graphPreparation: scenario.graphPreparation
      ? modelGraphPreparation(scenario.graphPreparation, value)
      : undefined,
    queuedMembershipCuts: scenario.queuedMembership
      ? modelQueuedRootMembership(value, scenario.queuedMembership)
      : undefined,
    cleanupCuts: cleanup
      ? {
          ...(!cleanupFromIndex && {
            [`before owned facade cleanup`]: {
              root: cleanupFromRoot ? value : -value,
              original: {
                status: `ready`,
                rows: cleanupFromRoot ? [] : [[2, 0]],
              },
              destination: cleanupFromRoot
                ? { status: `ready`, rows: [[3, 0]] }
                : null,
              events: cleanupFromRoot ? [1, 0] : [0, 0],
            },
          }),
          ...(cleanupFromIndex && {
            [`index requests root cleanup`]: {
              owner: cleanup.index,
              ...(cleanup.index === `facade` && { rootBase: 0 }),
              value,
            },
          }),
          ...(hold && {
            'root receipt before release': {
              acceptance: `fulfilled`,
              application: `pending`,
            },
          }),
          [`owner cleanup settles`]: afterCleanup,
          [`after subsequent source work`]: afterCleanup,
          [`publication after owner restarts`]: {
            restartError: null,
            root: value + 1,
            facade: {
              status: `ready`,
              rows:
                cleanupFromRoot || cleanupFromIndex
                  ? [[2, value + 1]]
                  : [
                      [2, value + 1],
                      [4, value + 1],
                    ],
            },
            fresh: true,
            original: cleaned,
            destination: cleanupFromRoot ? cleaned : null,
            originalEvents: 0,
          },
        }
      : undefined,
    rootLayout: scenario.rootLayout
      ? modelRootLayoutPublication(value, pairs, scenario.rootLayout)
      : undefined,
    wrapperCopy: scenario.wrapperCopy
      ? modelFacadeWrapperCopy(value, scenario.wrapperCopy)
      : undefined,
    independentPersistence: scenario.persistence
      ? modelFacadePersistence(value, scenario.persistence)
      : undefined,
    preparedFacadeCuts: reentrantCuts
      ? {
          ...(hold && {
            [`root receipt before release`]: preparedReceipt(`pending`),
          }),
          ...reentrantCuts,
        }
      : preparedFacadeMutation
        ? {
            [`root receipt before release`]: {
              acceptance: `fulfilled`,
              application: `pending`,
            },
            ...(preparedIndexFails
              ? {
                  [preparedFacadeMutationCrashCut]: {
                    base: beforeApply,
                    earlierRowMatchesSubscription: true,
                    retained: priorRetainedView,
                  },
                  [preparedFacadeMutationHoldCut]: {
                    base: beforeApply,
                    retained: priorRetainedView,
                    localStillPersists: true,
                    rootStatus: `crashed`,
                    rootHasOriginalCause: true,
                    receipt: {
                      acceptance: `fulfilled`,
                      application: `facade fault`,
                    },
                  },
                }
              : {
                  [preparedFacadeMutationHoldCut]: {
                    base: beforeApply,
                    retained: retainedView(
                      beforeApply,
                      optimisticIndexValue,
                      0,
                    ),
                    localStillPersists: true,
                    rootStatus: `ready`,
                    rootHasOriginalCause: false,
                    receipt: {
                      acceptance: `fulfilled`,
                      application: `pending`,
                    },
                  },
                }),
            // The index callback runs before the graph has published. Direct
            // reads, a retained index, and the mutation payload all start from
            // the same prior snapshot, independently of preparation's outcome.
            [`index reads the earlier facade before publication`]:
              beforePreparedIndex,
            [`index admits an optimistic facade mutation`]: {
              persisting: true,
              original: [0, 0],
              modified: localEdit.next,
            },
            [`optimistic facade change delivered`]: true,
            [`prepared facade callbacks while local persistence is held`]: {
              localEvents: [localEdit],
              graphCallbacks: [],
            },
            ...(!preparedIndexFails && {
              [`retained views in the root subscriber`]: appliedRetainedView,
            }),
            [`prepared facade mutation settles`]: {
              base: preparedIndexFails ? beforeApply : allApplied,
              earlierRow: [preparedIndexFails ? 0 : value, 0],
              earlierRowMatchesSubscription: true,
              retained: preparedIndexFails
                ? priorRetainedView
                : appliedRetainedView,
              outcome: null,
              receipt: {
                acceptance: `fulfilled`,
                application: preparedIndexFails ? `facade fault` : `fulfilled`,
              },
            },
            [`index preparations for the proposed row`]: 1,
          }
        : undefined,
    rootIndexCuts: rootIndexedPublication
      ? {
          [`indexed root application waits`]: {
            base: beforeApply,
            newKeyInBase: false,
            indexUpdateEntered: false,
            receipt: { acceptance: `fulfilled`, application: `pending` },
          },
          [`indexed root application settles`]: {
            base: rootIndexFails ? beforeApply : allApplied,
            newKeyInBase: rootIndexInserts === true && !rootIndexFails,
            indexUpdateEntered: true,
            rootStatus: rootIndexFails ? `crashed` : `ready`,
            facadeStatuses: [`ready`, `ready`, `ready`],
            rootHasOriginalCause: rootIndexFails,
            failureReads: rootIndexFails
              ? [
                  [`health`, beforeApply, false],
                  [`status`, beforeApply, false],
                ]
              : [],
            receipt: {
              acceptance: `fulfilled`,
              application: rootIndexFails
                ? `root publication fault`
                : `fulfilled`,
            },
            rowEvents: rootIndexFails
              ? []
              : [
                  [`facade 1`, allApplied],
                  [`facade 2`, allApplied],
                  [`facade 3`, allApplied],
                  [`root`, allApplied],
                ],
            settlementError:
              rootIndexFails || rootSubscriberFails
                ? `root publication fault`
                : null,
          },
        }
      : undefined,
    final,
    retry,
    abortSettled: delayAcceptance
      ? [rootValue, secondRootWrite ? value + 1 : value, true, addedValue, null]
      : acceptedPeer
        ? [value, value, true, null, null]
        : prior,
    crashCuts:
      fault === `index`
        ? {
            first: optimistic,
            heldBatches: heldCount,
            [`receipts before fault`]: [
              ...applications(`pending`),
              ...waitingOffer,
            ],
            [`exact facade fault`]: true,
            [`receipts after fault`]: [
              ...applications(`facade fault`),
              ...waitingOffer,
            ],
            [`root crashed with cause`]: true,
            [`failed group events`]: [[], []],
            ...(sibling
              ? {
                  [`failure notifications`]: [
                    [`facade health`, siblingRows],
                    [`facade status`, siblingRows],
                    [`root health`, siblingRows],
                    [`root status`, siblingRows],
                  ],
                  [`paired facade states`]: [
                    [0, `ready`, false],
                    [0, `ready`, false],
                    [null, `crashed`, false],
                  ],
                  [`paired row events`]: [],
                }
              : {}),
            ...(forwardAfterFault
              ? {
                  [`receipts after delayed handoff`]: [
                    ...applications(`facade fault`),
                    ...rejectedOffer,
                  ],
                }
              : {}),
            settlementError: rejectPersistence
              ? `Error: root persistence rejected`
              : `facade fault`,
            [`crashed root reload rejected`]: true,
            [`independent source work error`]: null,
            [`after independent source work`]: {
              status: `crashed`,
              heldBatches: 0,
            },
            [`source work entered crashed graph`]: false,
            rootEvents: [],
            facadeEvents: [],
            [`after cleanup`]: `cleaned-up`,
            [`receipts after restart`]: [
              ...applications(`facade fault`),
              ...rejectedOffer,
            ],
            [`new run`]: [`ready`, restartedValue, restartedValue, true],
          }
        : undefined,
    siblingPublicationCuts:
      sibling && fault === `subscriber`
        ? {
            [`paired row events`]: [
              [`facade 1`, allApplied],
              [`facade 2`, allApplied],
              [`facade 3`, allApplied],
              [`root`, allApplied],
            ],
            [`paired status after publication`]: [
              `ready`,
              `ready`,
              `ready`,
              `ready`,
            ],
            settlementError: `facade fault`,
            [`root receipt after release`]: {
              acceptance: `fulfilled`,
              application: `fulfilled`,
            },
          }
        : undefined,
    standardCuts: {
      started: hold ? optimistic : prior,
      firstError: null,
      first: hold ? optimistic : final,
      ...(routeChurn ? { [`private route writes`]: pairs * 2 } : {}),
      suffixError: null,
      ...(delayAcceptance ? { [`before forwarding`]: [optimistic, 0] } : {}),
      ...(churn ? { [`held facade output`]: { keys: [2], facades: 1 } } : {}),
      last: hold ? optimistic : final,
      accepted: final[0],
      heldBatches: hold
        ? 1 +
          Number(secondRootWrite) +
          (routeChurn || churn === `root offers` ? pairs * 2 : 0)
        : 0,
      settled: final,
      settlementError: rejectPersistence
        ? `Error: root persistence rejected`
        : fault === `subscriber`
          ? `facade fault`
          : null,
      rootEvents: hold
        ? [{ type: `update`, key: 1, change: [-value, final[0]], rows: final }]
        : [],
      facadeEvents: moved
        ? [{ type: `delete`, key: 2, change: [null, 0], rows: final }]
        : [
            update(final),
            ...(addedValue === null
              ? []
              : [
                  {
                    type: `insert`,
                    key: 4,
                    change: [null, addedValue],
                    rows: final,
                  },
                ]),
          ],
    },
    ...(churn ? { transientWrites: pairs * 2, releaseTransientKeys: [] } : {}),
  }
}

type ReceiptVerdict =
  | `missing`
  | `pending`
  | `fulfilled`
  | `abort`
  | `facade fault`
  | `root publication fault`
  | `unexpected`
type Row = {
  id: number
  kind: `parent` | `child`
  group: number
  value: number
}
type Output = { id: number; value: number; local?: number }

// Inspect retained facade rows and entries before application. The adapter
// could otherwise keep canceled deltas throughout the hold and drop them at
// release without reading their keys.
function readHeldFacadeOutput(adapter: BucketFacadeAdapter) {
  type FacadeRows = ReadonlyMap<
    string,
    ReadonlyMap<
      string,
      ReadonlyMap<
        string,
        { value: readonly [string | number, ...Array<unknown>] }
      >
    >
  >
  type FacadeEntries = ReadonlyMap<string, ReadonlyMap<string, unknown>>
  const { held, pending, entries, retiredEntries } = adapter as unknown as {
    held?: { changes: { rows: FacadeRows } }
    pending: { rows: FacadeRows }
    entries: FacadeEntries
    retiredEntries: FacadeEntries
  }
  if (!held) return null
  const keys = [
    ...held.changes.rows.values(),
    ...pending.rows.values(),
  ].flatMap((edge) =>
    [...edge.values()].flatMap((bucket) =>
      [...bucket.values()].map(({ value }) => value[0]),
    ),
  )
  const facades = [...entries.values(), ...retiredEntries.values()].reduce(
    (count, edge) => count + edge.size,
    0,
  )
  return { keys, facades }
}

// The browser and Node receivers drive the same public configured Collection.
// The buffering wrapper stages begin/write just as a durable wrapper can do.
// The cancellation wrapper forwards a real already-aborted core signal.
export async function driveHeldRootFacade(
  { value, pairs, scenario }: HeldRootHistory,
  observe: (cut: string, observation: unknown) => void,
) {
  if (scenario.graphPreparation)
    return driveGraphPreparation(scenario.graphPreparation, value, observe)
  if (scenario.queuedMembership)
    return driveQueuedRootMembership(value, scenario.queuedMembership, observe)
  if (scenario.rootLayout)
    return driveRootLayoutPublication(
      value,
      pairs,
      scenario.rootLayout,
      observe,
    )
  if (scenario.wrapperCopy)
    return driveFacadeWrapperCopy(value, scenario.wrapperCopy, observe)
  if (scenario.persistence)
    return driveFacadePersistence(value, scenario.persistence, observe)
  const {
    hold,
    suffix,
    rejectPersistence,
    wrapper,
    churn,
    routeChurn,
    fault,
    abortRoute,
    acceptedPeer,
    delayAcceptance,
    sibling,
    rootIndexedPublication,
    rootIndexInserts,
    preparedFacadeMutation,
    cleanup,
  } = scenario
  const parent: Row = { id: 1, kind: `parent`, group: 1, value: 0 }
  const child: Row = { id: 2, kind: `child`, group: 1, value: 0 }
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const write = (
    changes: Array<{ type: `insert` | `update` | `delete`; value: Row }>,
  ) => {
    sync.begin()
    for (const change of changes) sync.write(change)
    sync.commit()
  }
  const source = createCollection<Row>({
    getKey: ({ id }) => id,
    sync: {
      rowUpdateMode: `full`,
      sync(params) {
        sync = params
        write(
          [
            parent,
            child,
            ...(sibling
              ? [
                  { ...parent, id: 3, group: 2 },
                  { ...child, id: 4, group: 2 },
                  { ...parent, id: 5, group: 3 },
                  { ...child, id: 6, group: 3 },
                ]
              : [{ ...child, id: 3, group: 2 }]),
          ].map((initial) => ({
            type: `insert`,
            value: initial,
          })),
        )
        sync.markReady()
      },
    },
  })
  const gate = createDeferred<void>()
  const preparedMutationGate = createDeferred<void>()
  const faultLabel = rootIndexedPublication
    ? `root publication fault`
    : `facade fault`
  const faultError = new Error(faultLabel)
  const rollbackError = new Error(`rollback fault`)
  const errorOf = (error: unknown) =>
    error === faultError ? faultLabel : String(error)
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, `parent`))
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
  let receivedBufferedBegin = false
  let forwardRoot: (() => void) | undefined
  let forwardedAcceptance: Promise<void> | undefined
  let delayNextOffer = false
  let captureRootReceipt = false
  let cancelNext = false
  let rootSync: Parameters<typeof options.sync.sync>[0] | undefined
  const receipts: Array<{
    acceptance: ReceiptVerdict
    application: ReceiptVerdict
  }> = []
  let observeRootApplication: ((index: number) => void) | undefined
  const lastRootReceipt = () => ({
    ...(receipts.at(-1) ?? { acceptance: `missing`, application: `missing` }),
  })
  const snapshotReceipts = () => receipts.map((receipt) => ({ ...receipt }))
  const rejection = (error: unknown): ReceiptVerdict =>
    error === faultError
      ? faultLabel
      : error instanceof Error && error.name === `AbortError`
        ? `abort`
        : `unexpected`
  const recordRootReceipt = (receipt: SyncAppliedReceipt) => {
    const outcome = {
      acceptance: `pending` as ReceiptVerdict,
      application: `pending` as ReceiptVerdict,
    }
    const index = receipts.push(outcome) - 1
    void Promise.resolve(whenSyncAccepted(receipt)).then(
      () => {
        outcome.acceptance = `fulfilled`
      },
      (error: unknown) => {
        outcome.acceptance = rejection(error)
      },
    )
    void Promise.resolve(receipt).then(
      () => {
        outcome.application = `fulfilled`
        observeRootApplication?.(index)
      },
      (error: unknown) => {
        outcome.application = rejection(error)
      },
    )
  }
  const live = createCollection(
    wrapper ||
      fault ||
      rootIndexedPublication ||
      preparedFacadeMutation ||
      cleanup
      ? {
          ...options,
          sync: {
            ...options.sync,
            sync(params) {
              rootSync = params
              let buffered: Array<() => void> = []
              return options.sync.sync({
                ...params,
                ...(wrapper === `buffered` || delayAcceptance
                  ? {
                      begin: (beginOptions) => {
                        if (captureRootReceipt) receivedBufferedBegin = true
                        buffered.push(() => params.begin(beginOptions))
                      },
                      write: (change) => {
                        buffered.push(() => params.write(change))
                      },
                    }
                  : {}),
                commit: (signal) => {
                  const staged = buffered
                  buffered = []
                  const shouldCancel = cancelNext
                  cancelNext = false
                  if (delayNextOffer && captureRootReceipt) {
                    captureRootReceipt = false
                    delayNextOffer = false
                    const accepted = createDeferred<void>()
                    const applied = createDeferred<void>()
                    forwardedAcceptance = accepted.promise
                    forwardRoot = () => {
                      try {
                        for (const action of staged) action()
                        const receipt = params.commit(
                          shouldCancel ? AbortSignal.abort() : signal,
                        )
                        void Promise.resolve(whenSyncAccepted(receipt)).then(
                          () => accepted.resolve(),
                          accepted.reject,
                        )
                        void Promise.resolve(receipt).then(
                          () => applied.resolve(),
                          applied.reject,
                        )
                      } catch (error) {
                        accepted.reject(error)
                        applied.reject(error)
                      }
                    }
                    const receipt = withAcceptedReceipt(
                      applied.promise,
                      accepted.promise,
                    )
                    recordRootReceipt(receipt)
                    return receipt
                  }
                  for (const action of staged) action()
                  const receipt = params.commit(
                    shouldCancel ? AbortSignal.abort() : signal,
                  )
                  if (captureRootReceipt) {
                    captureRootReceipt = false
                    recordRootReceipt(receipt)
                  }
                  return receipt
                },
              })
            },
          },
        }
      : options,
  )
  let settlement: Promise<string | null> | undefined
  let preparedMutationSettlement: Promise<string | null> | undefined
  let preparedMutation: ReturnType<typeof createTransaction<Output>> | undefined
  let stopRoot: (() => void) | undefined
  let stopChild: (() => void) | undefined
  const stopSiblings: Array<() => void> = []
  return withOracleCleanup(async () => {
    await live.preload()
    const facade: Collection<Output> = live.get(1)!.children
    const siblings: Array<Collection<Output>> = sibling
      ? [facade, live.get(3)!.children, live.get(5)!.children]
      : []
    const failingFacade = siblings.at(-1) ?? facade
    const siblingValues = () =>
      siblings.map((collection, index) =>
        collection.status === `crashed`
          ? null
          : (collection.get((index + 1) * 2)?.value ?? null),
      )
    const pairedSnapshot = () => [
      ...[1, 3, 5].map((id) => live.get(id)?.value ?? null),
      ...siblingValues(),
      ...(rootIndexInserts ? [live.get(7)?.value ?? null] : []),
    ]
    const pairedBase = (
      rootBase = live.base,
      siblingBases = siblings.map((collection) => collection.base),
    ) => [
      ...[1, 3, 5].map((id) => rootBase.get(id)?.value ?? null),
      ...siblingBases.map(
        (base, index) => base.get((index + 1) * 2)?.value ?? null,
      ),
      ...(rootIndexInserts ? [rootBase.get(7)?.value ?? null] : []),
    ]
    const earlierRow = (row: Partial<Output> | undefined) =>
      [row?.value ?? null, row?.local ?? 0] as const
    const readEarlierRow = () => earlierRow(facade.get(2))
    let earlierSubscriberRow = readEarlierRow()
    const earlierRowMatchesSubscription = () =>
      JSON.stringify(readEarlierRow()) === JSON.stringify(earlierSubscriberRow)
    const preparedLocalEvents: Array<{
      previous: ReturnType<typeof earlierRow>
      next: ReturnType<typeof earlierRow>
    }> = []
    let readRegisteredEarlierIndex:
      | (() => {
          prior: Array<string | number>
          proposed: Array<string | number>
        })
      | undefined
    let reentrantRootWriteStarted = false
    let preparedRootMutationOriginal: number | null = null
    let preparations = 0
    let optimisticChangeDelivered = false
    let preparedMutationPersists: (() => boolean) | undefined
    let readRetainedPreparedView:
      | (() => {
          base: ReturnType<typeof pairedBase>
          indexKeys: {
            earlier: Array<Array<string | number>>
            later: Array<Array<string | number>>
          }
        })
      | undefined
    if (preparedFacadeMutation) {
      const laterFacade = siblings[1]!
      const indexOwner: Collection<Output> =
        scenario.rootPersistenceIndex === `root` ? live : laterFacade
      const rootBase = live.base
      const siblingBases = siblings.map((collection) => collection.base)
      const earlierIndex = facade.createIndex((row) => row.value, {
        indexType:
          scenario.earlierIndexType === `basic` ? BasicIndex : BTreeIndex,
      })
      class PreparedMutationIndex extends BTreeIndex {
        override update(key: string | number, previous: Output, next: Output) {
          super.update(key, previous, next)
          if (next.value === value && key === (indexOwner === live ? 1 : 4))
            preparations++
          if (
            next.value !== value ||
            preparedMutation ||
            readRegisteredEarlierIndex ||
            reentrantRootWriteStarted
          )
            return
          observe(`index reads the earlier facade before publication`, {
            base: pairedBase(),
            rows: pairedSnapshot(),
            retained: readRetainedPreparedView?.(),
          })
          if (preparedFacadeMutation === `accepts root write`) {
            reentrantRootWriteStarted = true
            if (!rootSync) throw new Error(`root sync was not started`)
            const prior = snapshotReceipts()
            const root = [1, 3, 5].map((id) => live.base.get(id)?.value ?? null)
            const laterWrite = scenario.independentRootWrite
            rootSync.begin(
              laterWrite === `snapshot` ? { snapshot: true } : undefined,
            )
            rootSync.write({
              type: laterWrite === `same key` ? `update` : `insert`,
              value: {
                id: laterWrite === `same key` ? 1 : 7,
                value: value + 1,
                children: facade,
              },
            })
            const receipt = rootSync.commit()
            recordRootReceipt(receipt)
            observe(`independent root write accepted by core`, {
              prior,
              accepted: whenSyncAccepted(receipt) === true,
              immediateApplication: receipt === true,
              root,
              newRoot: live.base.get(7)?.value ?? null,
            })
            return
          }
          if (preparedFacadeMutation === `persists on root`) {
            const transaction = createTransaction<Output>({
              autoCommit: false,
              mutationFn: () => preparedMutationGate.promise,
            })
            preparedMutation = transaction
            void transaction.when(`settled`).catch(() => {})
            transaction.mutate(() =>
              live.update(1, { optimistic: false }, (draft) => {
                draft.value = -2 * value
              }),
            )
            preparedMutationSettlement = transaction
              .commit()
              .then(() => null, errorOf)
            const original: Partial<Output> | undefined =
              transaction.mutations[0]?.original
            preparedRootMutationOriginal = original?.value ?? null
            observe(`index starts persisting on the root`, {
              owner: indexOwner === live ? `root` : `facade`,
              state: transaction.state,
            })
            return
          }
          if (preparedFacadeMutation === `registers index`) {
            const newIndex = facade.createIndex((row) => row.value, {
              indexType: BTreeIndex,
            })
            readRegisteredEarlierIndex = () => ({
              prior: [...newIndex.equalityLookup(0)],
              proposed: [...newIndex.equalityLookup(value)],
            })
            observe(
              preparedFacadeIndexRegistrationCut,
              readRegisteredEarlierIndex(),
            )
            return
          }
          const transaction = createTransaction<Output>({
            autoCommit: false,
            mutationFn: () => preparedMutationGate.promise,
          })
          preparedMutation = transaction
          void transaction.when(`settled`).catch(() => {})
          transaction.mutate(() =>
            facade.update(2, { optimistic: true }, (draft) => {
              draft.local = -value
              if (scenario.indexedPreparedEdit) draft.value = -value
            }),
          )
          const [mutation] = transaction.mutations
          if (preparedFacadeMutation === `pending`) {
            observe(preparedFacadeMutationPendingCut, {
              state: transaction.state,
              original: earlierRow(mutation?.original),
              modified: earlierRow(mutation?.modified),
            })
            return
          }
          preparedMutationSettlement = transaction
            .commit()
            .then(() => null, errorOf)
          preparedMutationPersists = () => transaction.state === `persisting`
          observe(`index admits an optimistic facade mutation`, {
            persisting: preparedMutationPersists(),
            original: earlierRow(mutation?.original),
            modified: earlierRow(mutation?.modified),
          })
          if (preparedFacadeMutation === `index throws`) throw faultError
        }
      }
      const laterIndex = indexOwner.createIndex((row) => row.value, {
        indexType: PreparedMutationIndex,
      })
      const lookupKeys = (index: typeof earlierIndex) =>
        [0, value, -value].map((candidate) => [
          ...index.equalityLookup(candidate),
        ])
      readRetainedPreparedView = () => ({
        base: pairedBase(rootBase, siblingBases),
        indexKeys: {
          earlier: lookupKeys(earlierIndex),
          later: lookupKeys(laterIndex),
        },
      })
      let firstCrashObserved = false
      const captureCrash = () => {
        if (firstCrashObserved) return
        firstCrashObserved = true
        observe(preparedFacadeMutationCrashCut, {
          base: pairedBase(),
          earlierRowMatchesSubscription: earlierRowMatchesSubscription(),
          retained: readRetainedPreparedView?.(),
        })
        observe(`earlier facade rows at failure`, {
          visible: readEarlierRow(),
          delivered: earlierSubscriberRow,
        })
      }
      for (const collection of [laterFacade, live]) {
        stopSiblings.push(
          collection.on(`status:crashed`, captureCrash),
          collection.on(`health:change`, () => {
            if (collection.health.error?.cause === faultError) captureCrash()
          }),
        )
      }
      const subscription = facade.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (change.key !== 2) continue
            earlierSubscriberRow = earlierRow(change.value)
            preparedLocalEvents.push({
              previous: earlierRow(change.previousValue),
              next: earlierSubscriberRow,
            })
            optimisticChangeDelivered ||= change.value.local === -value
          }
        },
        { includeInitialState: false },
      )
      stopSiblings.push(() => subscription.unsubscribe())
    }
    const pairedEvents: Array<[string, Array<number | null>]> = []
    const rootIndexFailureReads: Array<
      [string, Array<number | null>, boolean]
    > = []
    let rootIndexUpdateEntered = false
    if (rootIndexedPublication) {
      class RootIndex extends BTreeIndex {
        override add(key: string | number, item: Output) {
          if (rootIndexInserts && key === 7) {
            rootIndexUpdateEntered = true
            if (rootIndexedPublication === `index throws`) throw faultError
          }
          super.add(key, item)
        }

        override update(
          key: string | number,
          oldItem: Output,
          newItem: Output,
        ) {
          if (!rootIndexInserts && newItem.value === value) {
            rootIndexUpdateEntered = true
            if (rootIndexedPublication === `index throws`) throw faultError
          }
          super.update(key, oldItem, newItem)
        }
      }
      const indexedRoot: Collection<Output> = live
      indexedRoot.createIndex((row) => row.value, { indexType: RootIndex })
      stopSiblings.push(
        live.on(`status:crashed`, () =>
          rootIndexFailureReads.push([
            `status`,
            pairedBase(),
            live.base.has(7),
          ]),
        ),
        live.on(`health:change`, () => {
          if (live.health.error?.cause === faultError)
            rootIndexFailureReads.push([
              `health`,
              pairedBase(),
              live.base.has(7),
            ])
        }),
      )
    }
    const failureNotifications: Array<[string, Array<number | null>]> = []
    if (sibling) {
      for (const [name, collection] of [
        [`facade`, failingFacade],
        [`root`, live],
      ] as const) {
        stopSiblings.push(
          collection.on(`status:crashed`, () =>
            failureNotifications.push([
              `${name} status`,
              siblingValues().slice(0, -1),
            ]),
          ),
        )
        stopSiblings.push(
          collection.on(`health:change`, () => {
            if (collection.health.error?.cause === faultError)
              failureNotifications.push([
                `${name} health`,
                siblingValues().slice(0, -1),
              ])
          }),
        )
      }
    }
    const offered = value + Number(acceptedPeer === true)
    const forwardAfterFault = delayAcceptance && fault === `index`
    let indexFault = false
    if (fault === `index`) {
      const preparedSiblings = new Set<string | number>()
      const faultsOn = forwardAfterFault ? value : offered
      class ObservedIndex extends BTreeIndex {
        override update(
          key: string | number,
          oldItem: Output,
          newItem: Output,
        ) {
          if (newItem.value === faultsOn) preparedSiblings.add(key)
          super.update(key, oldItem, newItem)
        }
      }
      for (const collection of siblings.slice(0, -1))
        collection.createIndex((row) => row.value, { indexType: ObservedIndex })
      class FailingIndex extends BTreeIndex {
        override update(
          key: string | number,
          oldItem: Output,
          newItem: Output,
        ) {
          if (!abortRoute && newItem.value === faultsOn) {
            indexFault = true
            if (sibling)
              observe(
                `sibling index preparation reached`,
                siblings
                  .slice(0, -1)
                  .every((_, index) => preparedSiblings.has((index + 1) * 2)),
              )
            throw faultError
          }
          super.update(key, oldItem, newItem)
        }

        override remove(key: string | number, item: Output) {
          if (abortRoute && !indexFault) {
            indexFault = true
            throw faultError
          }
          super.remove(key, item)
        }
      }
      failingFacade.createIndex((row) => row.value, { indexType: FailingIndex })
      if (sibling === `rejects inverse write`) {
        class RollbackIndex extends BTreeIndex {
          override update(
            key: string | number,
            oldItem: Output,
            newItem: Output,
          ) {
            if (oldItem.value === offered && newItem.value === 0)
              throw rollbackError
            super.update(key, oldItem, newItem)
          }
        }
        facade.createIndex((row) => row.value, { indexType: RollbackIndex })
      }
    }
    const rows = () => [
      live.get(1)?.value ?? null,
      facade.get(2)?.value ?? null,
      live.get(1)?.children === facade,
      facade.get(4)?.value ?? null,
      live.get(1)?.children.get(3)?.value ?? null,
    ]
    if (hold) {
      const transaction = createTransaction({
        autoCommit: false,
        mutationFn: () => gate.promise,
      })
      const edit = (draft: Output) => {
        draft.value = -value
      }
      transaction.mutate(() =>
        preparedFacadeMutation
          ? live.update(1, { optimistic: false }, edit)
          : live.update(1, edit),
      )
      settlement = transaction.commit().then(() => null, errorOf)
      observe(`persistence started`, transaction.state === `persisting`)
    }
    const rootEvents: Array<unknown> = []
    const facadeEvents: Array<unknown> = []
    let ownerCleanup: Promise<void> | undefined
    let destination: Collection<Output> | undefined
    const snapshot = (collection: Collection<Output> | undefined) =>
      collection
        ? {
            status: collection.status,
            rows: [...collection.base.values()]
              .sort((left, right) => left.id - right.id)
              .map(({ id, value }) => [id, value]),
          }
        : null
    const eventCounts = () => [rootEvents.length, facadeEvents.length]
    const cleanupFromIndex = typeof cleanup === `object`
    if (cleanupFromIndex) {
      const { index, throws } = cleanup
      class CleanupIndex extends BTreeIndex {
        override update(key: string | number, previous: Output, next: Output) {
          super.update(key, previous, next)
          if (ownerCleanup || next.value !== value) return
          observe(`index requests root cleanup`, {
            owner: index,
            ...(index === `facade` && { rootBase: live.base.get(1)?.value }),
            value: next.value,
          })
          ownerCleanup = live.cleanup()
          if (throws) throw faultError
        }
      }
      const indexed: Collection<Output> = index === `facade` ? facade : live
      indexed.createIndex((row) => row.value, { indexType: CleanupIndex })
    }
    const cleanupOwner = () => {
      observe(`before owned facade cleanup`, {
        root: live.get(1)?.value,
        original: snapshot(facade),
        destination: snapshot(destination),
        events: eventCounts(),
      })
      ownerCleanup = live.cleanup()
    }
    const subscribe = <
      T extends { value: number },
      TKey extends string | number,
    >(
      collection: Collection<T, TKey>,
      events: Array<unknown>,
      fail = false,
      afterChanges?: () => void,
    ) => {
      const subscription = collection.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            events.push({
              type: change.type,
              key: change.key,
              change: [change.previousValue?.value ?? null, change.value.value],
              rows: rows(),
            })
          }
          if (fail && changes.some((change) => change.value.value === value))
            throw faultError
          afterChanges?.()
        },
        { includeInitialState: false },
      )
      return () => subscription.unsubscribe()
    }
    stopRoot = subscribe(
      live,
      rootEvents,
      rootIndexedPublication === `subscriber throws`,
      cleanup === `root callback`
        ? () => {
            if (ownerCleanup) return
            destination = live.get(1)?.children
            cleanupOwner()
          }
        : () => {
            if (preparedFacadeMutation === `registers index`)
              observe(`new index lookup in the root subscriber`, {
                keys: readRegisteredEarlierIndex?.(),
                rows: pairedSnapshot(),
              })
            if (preparedFacadeMutation === `pending`)
              observe(`pending mutation in the root subscriber`, {
                rows: pairedSnapshot(),
                earlierRow: readEarlierRow(),
                state: preparedMutation?.state,
              })
            if (
              preparedFacadeMutation === `pending` ||
              preparedFacadeMutation === `registers index` ||
              preparedFacadeMutation === `succeeds`
            )
              observe(
                `retained views in the root subscriber`,
                readRetainedPreparedView?.(),
              )
          },
    )
    stopChild = subscribe(facade, facadeEvents, fault === `subscriber`)
    type ReentrantEvent = {
      key: string | number
      type: string
      previous: number | null
      value: number
      rows: Array<number | null>
      newRoot?: number | null
    }
    const reentrantRootEvents: Array<ReentrantEvent> = []
    const reentrantFacadeEvents: Array<ReentrantEvent> = []
    const facadeEventsByKey = () =>
      [...reentrantFacadeEvents].sort(
        (left, right) => Number(left.key) - Number(right.key),
      )
    const reentrantApplicationReads: Array<unknown> = []
    if (preparedFacadeMutation === `accepts root write`) {
      const laterWrite = scenario.independentRootWrite
      const subscription = live.subscribeChanges(
        (changes) => {
          const observedChanges =
            laterWrite === `snapshot`
              ? [...changes].sort(
                  (left, right) => Number(left.key) - Number(right.key),
                )
              : changes
          for (const change of observedChanges) {
            if (
              change.key !== 1 &&
              change.key !== 7 &&
              !(laterWrite === `snapshot` && change.type === `delete`)
            )
              continue
            reentrantRootEvents.push({
              type: change.type,
              key: change.key,
              previous: change.previousValue?.value ?? null,
              value: change.value.value,
              rows: pairedSnapshot(),
              ...(change.key === 7 && { newRoot: live.get(7)?.value ?? null }),
            })
          }
        },
        { includeInitialState: false },
      )
      stopSiblings.push(() => subscription.unsubscribe())
      for (const collection of siblings) {
        const subscription = collection.subscribeChanges(
          (changes) => {
            for (const change of changes) {
              reentrantFacadeEvents.push({
                key: change.key,
                type: change.type,
                previous: change.previousValue?.value ?? null,
                value: change.value.value,
                rows: pairedSnapshot(),
              })
            }
          },
          { includeInitialState: false },
        )
        stopSiblings.push(() => subscription.unsubscribe())
      }
      observeRootApplication = (index) => {
        const eventKey = index === 0 || laterWrite === `same key` ? 1 : 7
        reentrantApplicationReads[index] = {
          ...(!laterWrite && { rows: pairedSnapshot() }),
          rootEventSeen: reentrantRootEvents.some(
            (event) =>
              event.key === eventKey &&
              event.type !== `delete` &&
              event.value === value + index,
          ),
          facadeEvents: facadeEventsByKey(),
          ...(!laterWrite &&
            index === 1 && { newRoot: live.get(7)?.value ?? null }),
        }
      }
    }
    if (sibling) {
      const observeRows = (name: string, collection: Collection<Output>) => {
        const subscription = collection.subscribeChanges(
          () => pairedEvents.push([name, pairedSnapshot()]),
          { includeInitialState: false },
        )
        stopSiblings.push(() => subscription.unsubscribe())
      }
      observeRows(`root`, live)
      siblings.forEach((collection, index) =>
        observeRows(`facade ${index + 1}`, collection),
      )
    }

    const attempt = (act: () => void) => {
      try {
        act()
        return null
      } catch (error) {
        return errorOf(error)
      }
    }
    const writeOutput = (next: number, rootGroup?: number) => {
      if (sibling) {
        write([
          ...[1, 2, 3].flatMap((group) => {
            const id = group * 2 - 1
            return [
              ...(rootGroup === undefined
                ? []
                : [
                    {
                      type: `update` as const,
                      value: { ...parent, id, group, value: next },
                    },
                  ]),
              {
                type: `update` as const,
                value: { ...child, id: id + 1, group, value: next },
              },
            ]
          }),
          ...(rootIndexInserts
            ? [
                {
                  type: `insert` as const,
                  value: { ...parent, id: 7, group: 4, value: next },
                },
              ]
            : []),
        ])
        return
      }
      const changes: Array<{ type: `update`; value: Row }> = [
        { type: `update`, value: { ...child, value: next } },
      ]
      if (rootGroup !== undefined)
        changes.push({
          type: `update`,
          value: { ...parent, value: next, group: rootGroup },
        })
      write(changes)
    }
    observe(`started`, rows())
    if (acceptedPeer) {
      captureRootReceipt = fault === `index`
      writeOutput(value, 1)
    }
    captureRootReceipt = Boolean(
      wrapper ||
      fault ||
      rootIndexedPublication ||
      preparedFacadeMutation ||
      cleanup,
    )
    delayNextOffer = Boolean(delayAcceptance)
    cancelNext = wrapper === `abort`
    observe(
      `firstError`,
      attempt(() =>
        writeOutput(
          offered,
          cleanup === `root callback`
            ? 2
            : hold ||
                cleanupFromIndex ||
                wrapper === `abort` ||
                preparedFacadeMutation === `persists on root`
              ? suffix === `route-round-trip` || abortRoute
                ? 2
                : 1
              : undefined,
        ),
      ),
    )
    captureRootReceipt = false
    observe(`first`, rows())
    observe(`buffered begin`, receivedBufferedBegin)
    observe(`source ran`, source.get(2)?.value === offered)
    if (routeChurn) {
      let privateRouteWrites = 0
      for (let i = 0; i < pairs; i++) {
        for (const group of [2 + i, 1]) {
          write([{ type: `update`, value: { ...parent, value, group } }])
          if (
            source.get(1)?.group === group &&
            live.get(1)?.children === facade
          )
            privateRouteWrites++
        }
      }
      observe(`private route writes`, privateRouteWrites)
    }
    observe(
      `suffixError`,
      attempt(() => {
        if (suffix === `child`)
          write([
            { type: `insert`, value: { ...child, id: 4, value: value + 1 } },
          ])
        else if (suffix !== undefined)
          writeOutput(value + 1, suffix === `route-move` ? 2 : 1)
      }),
    )
    const heldBatches = () =>
      live._state.pendingSyncedTransactions.filter(({ committed }) => committed)
        .length
    if (delayAcceptance && !forwardAfterFault) {
      observe(`before forwarding`, [rows(), heldBatches()])
      forwardRoot?.()
      await forwardedAcceptance?.catch(() => {})
      await new Promise<void>((ready) => queueMicrotask(ready))
    }
    const transientKeys: Array<string | number> = []
    let transientWrites = 0
    let stopMeasuring = () => {}
    if (churn) {
      let heldAdapter: BucketFacadeAdapter | undefined
      const originalHasPendingChanges =
        BucketFacadeAdapter.prototype.hasPendingChanges
      BucketFacadeAdapter.prototype.hasPendingChanges = function () {
        if ((this as unknown as { parentId: string }).parentId === live.id)
          heldAdapter = this
        return originalHasPendingChanges.call(this)
      }
      const originalGetKey = facade.getKeyFromItem
      facade.getKeyFromItem = function (item) {
        const key = originalGetKey.call(this, item)
        if (typeof key === `number` && key >= 1000) transientKeys.push(key)
        return key
      }
      stopMeasuring = () => {
        facade.getKeyFromItem = originalGetKey
      }
      try {
        for (let i = 0; i < pairs; i++) {
          const transient = { ...child, id: 1000 + i }
          for (const type of [`insert`, `delete`] as const) {
            const rootValue = value + Number(type === `insert`)
            write([
              { type, value: transient },
              ...(churn === `root offers`
                ? [
                    {
                      type: `update` as const,
                      value: { ...parent, value: rootValue },
                    },
                  ]
                : []),
            ])
            if (
              source.has(transient.id) === (type === `insert`) &&
              (churn !== `root offers` ||
                live._state.getAcceptedSyncedRow(1)?.value === rootValue)
            )
              transientWrites++
          }
        }
      } finally {
        BucketFacadeAdapter.prototype.hasPendingChanges =
          originalHasPendingChanges
      }
      observe(
        `held facade output`,
        heldAdapter ? readHeldFacadeOutput(heldAdapter) : null,
      )
    }
    const releaseStart = transientKeys.length
    observe(`transient writes`, transientWrites)
    observe(`last`, rows())
    observe(`accepted`, live._state.getAcceptedSyncedRow(1)?.value)
    observe(`heldBatches`, heldBatches())
    await Promise.resolve()
    observe(`root receipt before release`, lastRootReceipt())
    if (cleanup) {
      if (cleanup === `held application`) cleanupOwner()
      if (cleanupFromIndex && hold) {
        gate.resolve()
        await settlement
      }
      if (!ownerCleanup) return
      const cleanupError = await ownerCleanup.then(() => null, errorOf)
      const readAfterCleanup = () => ({
        cleanupError,
        root: snapshot(live),
        original: snapshot(facade),
        destination: snapshot(destination),
        events: eventCounts(),
        receipt: lastRootReceipt(),
      })
      observe(`owner cleanup settles`, readAfterCleanup())
      gate.resolve()
      await settlement
      observe(
        `source ran after cleanup`,
        attempt(() => writeOutput(value + 1, 1)),
      )
      observe(`after subsequent source work`, readAfterCleanup())
      const restartError = await live.preload().then(
        () => null,
        (error: unknown) =>
          error instanceof Error ? error.name : String(error),
      )
      const next = live.get(1)
      observe(`publication after owner restarts`, {
        restartError,
        root: next?.value,
        facade: snapshot(next?.children),
        fresh: next?.children !== facade && next?.children !== destination,
        original: snapshot(facade),
        destination: snapshot(destination),
        originalEvents: facadeEvents.length,
      })
      return
    }
    if (rootIndexedPublication)
      observe(`indexed root application waits`, {
        base: pairedBase(),
        newKeyInBase: live.base.has(7),
        indexUpdateEntered: rootIndexUpdateEntered,
        receipt: lastRootReceipt(),
      })
    if (fault === `index`) observe(`receipts before fault`, snapshotReceipts())
    if (rejectPersistence) gate.reject(new Error(`root persistence rejected`))
    else gate.resolve()
    const settlementError = (await settlement) ?? null
    stopMeasuring()
    observe(`release transient keys`, transientKeys.slice(releaseStart))
    if (fault !== `index`) observe(`settled`, rows())
    observe(`settlementError`, settlementError)
    observe(`index fault`, indexFault)
    observe(
      `exact facade fault`,
      failingFacade.health.error?.cause === faultError,
    )
    observe(`facade events at settlement`, [...facadeEvents])
    observe(`root receipt after release`, lastRootReceipt())
    if (preparedFacadeMutation === `accepts root write`) {
      await Promise.resolve()
      observe(reentrantRootWriteCut, {
        base: pairedBase(),
        newRoot: live.base.get(7)?.value ?? null,
        receipts: snapshotReceipts(),
        events: [...reentrantRootEvents],
        facadeEvents: facadeEventsByKey(),
        applicationReads: [...reentrantApplicationReads],
      })
      return
    }
    if (preparedFacadeMutation === `persists on root`) {
      const readRootPersistence = () => ({
        state: preparedMutation?.state,
        base: pairedBase(),
        rows: pairedSnapshot(),
        receipt: lastRootReceipt(),
        callbacks: pairedEvents.map(([name]) => name).sort(),
        ...(scenario.rootPersistenceIndex && {
          originalRootValue: preparedRootMutationOriginal,
        }),
      })
      observe(reentrantRootPersistenceCut, readRootPersistence())
      preparedMutationGate.resolve()
      await preparedMutationSettlement
      observe(
        `facade preparation resumes after new root persistence`,
        readRootPersistence(),
      )
      observe(`index preparations for the proposed row`, preparations)
      return
    }
    if (preparedFacadeMutation === `registers index`) {
      observe(`new index lookup after application`, {
        keys: readRegisteredEarlierIndex?.(),
        retained: readRetainedPreparedView?.(),
        receipt: lastRootReceipt(),
      })
      return
    }
    if (preparedFacadeMutation === `pending`) {
      observe(`graph applies over a pending mutation`, {
        base: pairedBase(),
        rows: pairedSnapshot(),
        earlierRow: readEarlierRow(),
        earlierRowMatchesSubscription: earlierRowMatchesSubscription(),
        localEvents: [...preparedLocalEvents],
        retained: readRetainedPreparedView?.(),
        state: preparedMutation?.state,
        receipt: lastRootReceipt(),
      })
      preparedMutation?.rollback()
      observe(`pending mutation rolls back over the applied graph`, {
        base: pairedBase(),
        earlierRow: readEarlierRow(),
        earlierRowMatchesSubscription: earlierRowMatchesSubscription(),
        retained: readRetainedPreparedView?.(),
        localEvents: [...preparedLocalEvents],
      })
      return
    }
    if (preparedFacadeMutation) {
      observe(preparedFacadeMutationHoldCut, {
        base: pairedBase(),
        retained: readRetainedPreparedView?.(),
        localStillPersists: preparedMutationPersists?.() ?? false,
        rootStatus: live.status,
        rootHasOriginalCause: live.health.error?.cause === faultError,
        receipt: lastRootReceipt(),
      })
      observe(`optimistic facade change delivered`, optimisticChangeDelivered)
      observe(`prepared facade callbacks while local persistence is held`, {
        localEvents: [...preparedLocalEvents],
        graphCallbacks: pairedEvents
          .map(([collection]) => collection)
          .filter((collection) => collection !== `facade 1`),
      })
      preparedMutationGate.resolve()
      const outcome = await preparedMutationSettlement
      observe(`prepared facade mutation settles`, {
        base: pairedBase(),
        earlierRow: readEarlierRow(),
        earlierRowMatchesSubscription: earlierRowMatchesSubscription(),
        retained: readRetainedPreparedView?.(),
        outcome,
        receipt: lastRootReceipt(),
      })
      observe(`index preparations for the proposed row`, preparations)
      return
    }
    if (rootIndexedPublication)
      observe(`indexed root application settles`, {
        base: pairedBase(),
        newKeyInBase: live.base.has(7),
        indexUpdateEntered: rootIndexUpdateEntered,
        rootStatus: live.status,
        facadeStatuses: siblings.map((collection) => collection.status),
        rootHasOriginalCause: live.health.error?.cause === faultError,
        failureReads: rootIndexFailureReads.sort(([left], [right]) =>
          left.localeCompare(right),
        ),
        receipt: lastRootReceipt(),
        rowEvents: pairedEvents.sort(([left], [right]) =>
          left.localeCompare(right),
        ),
        settlementError,
      })
    if (wrapper === `abort`) {
      observe(
        `child-only next-use error`,
        attempt(() => {
          if (abortRoute)
            write([
              {
                type: `update`,
                value: { ...child, id: 3, group: 2, value: offered + 1 },
              },
            ])
          else writeOutput(offered + 1)
        }),
      )
      observe(`child-only next use`, {
        rows: rows(),
        heldBatches: heldBatches(),
      })
      await Promise.resolve()
      observe(`root receipt after next use`, lastRootReceipt())
    }
    if (fault === `index`) {
      observe(`receipts after fault`, snapshotReceipts())
      observe(
        `root crashed with cause`,
        live.status === `crashed` && live.health.error?.cause === faultError,
      )
      observe(`failed group events`, [[...rootEvents], [...facadeEvents]])
      if (sibling) {
        observe(
          `failure notifications`,
          failureNotifications.sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
        observe(
          `paired facade states`,
          siblings.map((collection, index) => [
            siblingValues()[index],
            collection.status,
            collection.health.error?.cause === rollbackError,
          ]),
        )
      }
      if (forwardAfterFault) {
        forwardRoot?.()
        await forwardedAcceptance?.catch(() => {})
        await new Promise<void>((ready) => queueMicrotask(ready))
        observe(`receipts after delayed handoff`, snapshotReceipts())
      }
      const reloadRejected =
        live.status === `crashed` &&
        (await live.reload().then(
          () => false,
          () => true,
        ))
      observe(`crashed root reload rejected`, reloadRejected)
      observe(
        `independent source work error`,
        attempt(() => {
          writeOutput(offered + 1)
          writeOutput(offered + 1, 1)
        }),
      )
      observe(`after independent source work`, {
        status: live.status,
        heldBatches: heldBatches(),
      })
      observe(
        `source work entered crashed graph`,
        getBuilderFromConfig(options)?.currentSyncState?.graph.pendingWork(),
      )
    }
    observe(`rootEvents`, [...rootEvents])
    observe(`facadeEvents`, [...facadeEvents])
    if (sibling) {
      observe(
        `paired row events`,
        pairedEvents.sort(([left], [right]) => left.localeCompare(right)),
      )
      observe(`paired status after publication`, [
        live.status,
        ...siblings.map((collection) => collection.status),
      ])
    }
    if (fault === `index`) {
      stopRoot()
      stopChild()
      for (const stop of stopSiblings.splice(0)) stop()
      await live.cleanup()
      observe(`after cleanup`, live.status)
      await live.preload()
      const next = live.get(1)
      observe(`receipts after restart`, snapshotReceipts())
      observe(`new run`, [
        live.status,
        next?.value ?? null,
        next?.children.get(2)?.value ?? null,
        next?.children !== facade,
      ])
    }
  }, [
    () => stopRoot?.(),
    () => stopChild?.(),
    () => {
      for (const stop of stopSiblings.splice(0)) stop()
    },
    async () => {
      gate.resolve()
      preparedMutationGate.resolve()
      await settlement
      if (preparedMutation?.state === `pending`) preparedMutation.rollback()
      await preparedMutationSettlement
    },
    () => live.cleanup(),
    () => source.cleanup(),
  ])
}

const at = (trace: ReadonlyArray<Observation>, cut: string) =>
  trace.find(({ checkpoint }) => checkpoint === cut)?.value

export function reachedHeldRootFacade(
  { scenario, pairs, value }: HeldRootHistory,
  trace: ReadonlyArray<Observation>,
) {
  if (scenario.graphPreparation) {
    if (
      scenario.graphPreparation ===
        `complete graph snapshot waits for root persistence` ||
      scenario.graphPreparation ===
        `complete graph snapshot waits while a peer optimistic edit rolls back`
    ) {
      const held = at(trace, `graph snapshot waits`) as
        { receipt?: ReadonlyArray<string> } | undefined
      return held?.receipt?.[0] === `fulfilled` && held.receipt[1] === `pending`
        ? [scenario.name]
        : []
    }
    const reads = at(trace, `comparison-time graph reads`)
    if (scenario.graphPreparation === `Collection comparison returns`) {
      const firstProposal = at(
        trace,
        `the first proposed root value is compared separately`,
      )
      return Array.isArray(reads) && reads.length > 0 && firstProposal === true
        ? [scenario.name]
        : []
    }
    return (Array.isArray(reads) && reads.length > 0) ||
      at(trace, `first graph preparation read`) ||
      at(trace, `custom index registration`)
      ? [scenario.name]
      : []
  }
  if (scenario.queuedMembership)
    return reachedQueuedRootMembership(value, scenario.queuedMembership, trace)
      ? [scenario.name]
      : []
  if (scenario.rootLayout)
    return reachedRootLayoutPublication(scenario.rootLayout, trace)
      ? [scenario.name]
      : []
  if (scenario.wrapperCopy)
    return reachedFacadeWrapperCopy(scenario.wrapperCopy, trace)
      ? [scenario.name]
      : []
  if (scenario.persistence)
    return reachedFacadePersistence(scenario.persistence, trace)
      ? [scenario.name]
      : []
  if (!at(trace, `source ran`)) return []
  if (scenario.hold && !at(trace, `persistence started`)) return []
  if (scenario.cleanup) {
    const beforeCleanup = at(trace, `before owned facade cleanup`) as
      { destination: object | null } | undefined
    const receipt = at(trace, `root receipt before release`) as
      { acceptance: ReceiptVerdict; application: ReceiptVerdict } | undefined
    const indexEntered = at(trace, `index requests root cleanup`)
    if (
      (beforeCleanup === undefined && indexEntered === undefined) ||
      at(trace, `source ran after cleanup`) !== null ||
      at(trace, `publication after owner restarts`) === undefined
    )
      return []
    if (scenario.cleanup === `root callback`) {
      if (!beforeCleanup?.destination) return []
    } else if (
      scenario.hold &&
      (receipt?.acceptance !== `fulfilled` || receipt.application !== `pending`)
    )
      return []
  }
  if (scenario.wrapper === `buffered` && !at(trace, `buffered begin`)) return []
  if (
    scenario.churn &&
    (at(trace, `transient writes`) !== pairs * 2 ||
      !at(trace, `held facade output`))
  )
    return []
  if (scenario.routeChurn && at(trace, `private route writes`) !== pairs * 2)
    return []
  if (
    scenario.wrapper === `abort` &&
    (
      at(trace, `root receipt before release`) as
        { acceptance?: string } | undefined
    )?.acceptance !== `abort`
  )
    return []
  if (scenario.fault === `index` && !at(trace, `index fault`)) return []
  if (scenario.preparedFacadeMutation === `pending`) {
    const mutation = at(trace, preparedFacadeMutationPendingCut) as
      { state?: string } | undefined
    if (mutation?.state !== `pending`) return []
  } else if (scenario.preparedFacadeMutation === `registers index`) {
    if (!at(trace, preparedFacadeIndexRegistrationCut)) return []
  } else if (scenario.preparedFacadeMutation === `accepts root write`) {
    if (!at(trace, `independent root write accepted by core`)) return []
  } else if (scenario.preparedFacadeMutation === `persists on root`) {
    const mutation = at(trace, `index starts persisting on the root`) as
      { owner?: string; state?: string } | undefined
    if (
      mutation?.state !== `persisting` ||
      mutation.owner !== (scenario.rootPersistenceIndex ?? `facade`)
    )
      return []
  } else if (
    scenario.preparedFacadeMutation &&
    !(
      at(trace, `index admits an optimistic facade mutation`) as
        { persisting?: boolean } | undefined
    )?.persisting
  )
    return []
  if (
    scenario.rootIndexedPublication &&
    !(
      at(trace, `indexed root application settles`) as
        { indexUpdateEntered?: boolean } | undefined
    )?.indexUpdateEntered
  )
    return []
  if (
    scenario.fault === `index` &&
    scenario.sibling &&
    !at(trace, `sibling index preparation reached`)
  )
    return []
  return [scenario.name]
}

export function checkHeldRootFacade(
  history: HeldRootHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof expectedHeldRootFacade>,
): Verdict {
  const differs = (cut: string, expectedValue: unknown) => {
    const actual = at(trace, cut)
    // Observations use numbers, strings, booleans and explicit nulls for
    // absent rows. These records have the same shape in Node and Chromium.
    if (JSON.stringify(actual) === JSON.stringify(expectedValue))
      return undefined
    return {
      kind: `violation` as const,
      checkpoint: cut,
      law: heldRootFacadeLaw,
      difference: `held root or facade observations differ`,
      values: { actual, expected: expectedValue },
    }
  }
  if (!reachedHeldRootFacade(history, trace).includes(history.scenario.name)) {
    return {
      kind: `violation`,
      checkpoint: `history premise`,
      law: heldRootFacadeLaw,
      difference: `history did not reach ${history.scenario.name}`,
    }
  }
  if (expected.independentPersistence) {
    for (const [cut, value] of Object.entries(
      expected.independentPersistence.cuts,
    )) {
      const wrong = differs(cut, value)
      if (wrong) return wrong
    }
    const mixed = facadePersistenceEventFailure(
      trace,
      expected.independentPersistence.events,
    )
    return mixed
      ? {
          kind: 'violation',
          checkpoint: 'callback events',
          law: heldRootFacadeLaw,
          difference:
            'the event payload or synchronous read did not match a legal publication',
          values: {
            actual: mixed,
            expected: expected.independentPersistence.events,
          },
        }
      : { kind: 'pass' }
  }
  const specialCuts =
    expected.graphPreparation ??
    expected.queuedMembershipCuts ??
    expected.cleanupCuts ??
    expected.rootLayout ??
    expected.wrapperCopy ??
    expected.preparedFacadeCuts ??
    expected.rootIndexCuts ??
    expected.crashCuts ??
    expected.siblingPublicationCuts
  if (specialCuts) {
    for (const [cut, value] of Object.entries(specialCuts)) {
      const wrong = differs(cut, value)
      if (wrong) return wrong
    }
    return { kind: `pass` }
  }
  if (expected.retry) {
    return (
      differs(`first`, expected.standardCuts.started) ??
      (history.scenario.delayAcceptance
        ? (differs(`before forwarding`, [expected.standardCuts.started, 0]) ??
          differs(`settled`, expected.abortSettled))
        : history.scenario.acceptedPeer
          ? differs(`settled`, expected.abortSettled)
          : differs(`facade events at settlement`, [])) ??
      differs(`firstError`, null) ??
      differs(
        `heldBatches`,
        Number(
          Boolean(
            history.scenario.acceptedPeer || history.scenario.delayAcceptance,
          ),
        ),
      ) ??
      differs(`child-only next-use error`, null) ??
      differs(`child-only next use`, {
        rows: expected.final,
        heldBatches: 0,
      }) ??
      differs(`root receipt after next use`, {
        acceptance: `abort`,
        application: `abort`,
      }) ?? { kind: `pass` }
    )
  }
  for (const [cut, value] of Object.entries(expected.standardCuts)) {
    const wrong = differs(cut, value)
    if (wrong) return wrong
  }
  return (
    (history.scenario.churn
      ? differs(`release transient keys`, expected.releaseTransientKeys)
      : undefined) ??
    (history.scenario.fault === `subscriber`
      ? differs(`root receipt after release`, {
          acceptance: `fulfilled`,
          application: `fulfilled`,
        })
      : undefined) ?? { kind: `pass` }
  )
}
