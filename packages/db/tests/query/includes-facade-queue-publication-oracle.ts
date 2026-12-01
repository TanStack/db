import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { eq, include } from '../../src/query/index.js'
import { liveQueryCollectionOptions } from '../../src/query/live-query-collection.js'
import {
  whenSyncAccepted,
  withAcceptedReceipt,
} from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import {
  driveFacadeReload,
  facadeReloadCases,
  modelFacadeReload,
  reachedFacadeReload,
} from './includes-facade-reload-oracle.js'
import {
  driveFacadeReadiness,
  facadeReadinessPlans,
  modelFacadeReadiness,
  reachedFacadeReadiness,
} from './includes-facade-readiness-oracle.js'
import {
  driveFailedFacadeRetirement,
  failedFacadeRetirementCases,
  modelFailedFacadeRetirement,
  reachedFailedFacadeRetirement,
} from './includes-facade-retirement-after-failure-oracle.js'
import {
  driveFailedGroupedPreparation,
  failedGroupedPreparationCases,
  failedGroupedPreparationCauseKinds,
  failedGroupedPreparationCauseState,
  modelFailedGroupedPreparation,
  reachedFailedGroupedPreparation,
} from './includes-grouped-facade-preparation-failure-oracle.js'
import {
  driveReentrantRootOffer,
  modelReentrantRootOffer,
  preservesReentrantRootOfferEvents,
  reachedReentrantRootOffer,
  reentrantRootOfferCases,
} from './includes-reentrant-root-offer-oracle.js'
import type { FailedGroupedPreparationCauseKind } from './includes-grouped-facade-preparation-failure-oracle.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-property.js'

/**
 * Coherent publication covers every changed facade in one graph result. An
 * accepted root write and child-only writes obey the same rule for the
 * Collections they update, even when only one facade changes. Its exposed
 * authoritative base, visible row, and retained indexes keep the prior
 * snapshot while an index prepares the new row. On failure, crash callbacks
 * still read that snapshot. A facade whose rows this result leaves alone does
 * not hold the publication. A private insertion that retracts before
 * publication no longer affects that facade. A child-only result can precede
 * an accepted root write. If that required facade fails to apply, the accepted
 * root crashes with the same cause and publishes no result. An index can
 * forward an already offered root commit during older child-only preparation.
 * The accepted root keeps the older dependency. A facade's later local
 * mutation can crash it after its earlier write has already applied.
 * An unrelated result can still publish because the earlier write succeeded.
 * The later mutation keeps its original failure directly or, when restoring
 * its failed callback also throws, as the cause of an
 * AggregateError with separate restoration diagnostics. This follows
 * Transaction.mutate's established aggregation contract (error 174 and
 * optimistic-transaction.test.ts); it does not relax an applied receipt's
 * exact rejection cause or promise recovery of crashed custom index storage.
 * A subsequent child-only result for a different facade can apply even when
 * an earlier standalone write or child-only group failed preparation. The
 * failed facade keeps its prior rows.
 * An empty bucket can retire beside a failed nested facade. Its next route
 * gets a fresh facade once that retirement has published.
 * A mutation that starts persisting during another facade's index update can
 * hold the same publication as a mutation that starts before the source
 * writes. Its optimistic change can publish while the source writes remain
 * private. A mutation authored earlier may enter persistence from a later
 * index preparation, after the first facade's preparation completed.
 * Eligibility still covers every facade. See live/ARCHITECTURE.md, Coherent
 * publication and applied sync receipts.
 * A custom index installer must only adopt its prepared storage. If it
 * throws, stop the group with the original cause and deliver no successful
 * change callbacks. A root with accepted output crashes and its applied
 * receipts reject. A child-only group has no root receipt; its source commit
 * reports the error. The contract cannot restore arbitrary custom storage.
 * Once rows apply, every newly activated facade becomes ready. A ready
 * callback can throw while the rest of that publication still completes.
 * On grouped success every change callback reads the installed result and
 * delivers its own keyed changes before any root applied receipt fulfills.
 */
export const facadeQueuePublicationLaw =
  'Root and facade reads observe coherent graph publication, and a required facade failure stops that publication with the original cause'

const predecessorSucceeds =
  'an earlier single-facade write applies before the root'
const predecessorFails =
  'an earlier single-facade application fails with the root accepted'
const standaloneFacadeSucceeds =
  'a standalone facade index prepares before publication'
const standaloneFacadeFails =
  'a standalone facade index failure preserves the prior snapshot'
const immediateStandaloneSuffixes = [
  {
    scenario:
      'an unrelated facade publishes after immediate standalone fulfillment',
    fails: false,
    suffixes: [['second facade']],
  },
  {
    scenario:
      'an unrelated facade publishes after immediate standalone rejection',
    fails: true,
    suffixes: [['second facade']],
  },
  {
    scenario:
      'a failed facade keeps its cause and a healthy facade stays independent after immediate standalone rejection',
    fails: true,
    suffixes: [['first facade'], ['second facade']],
  },
  {
    scenario:
      'a child-only group keeps its cause after immediate standalone rejection',
    fails: true,
    suffixes: [['second facade', 'first facade']],
  },
] as const
const afterImmediateStandalone =
  'the child-only source suffix follows immediate standalone application'
const lateStandaloneFacadeSucceeds =
  'an index registered during a standalone facade hold prepares before publication'
const lateStandaloneFacadeFails =
  'an index registered during a standalone facade hold can reject application'
const unrelatedChildAfterFulfilledWrite =
  'an unrelated child-only result follows a fulfilled standalone facade write'
const unrelatedChildAfterRejectedWrite =
  'an unrelated child-only result follows a rejected standalone facade write'
const heldUnrelatedChildAfterRejectedWrite =
  'an unrelated child-only result waits for its own facade after an earlier failure'
const optimisticChildAfterFulfilledWrite =
  'an unrelated optimistic facade publishes after an earlier write fulfills'
const optimisticChildAfterRejectedWrite =
  'an unrelated optimistic facade publishes after an earlier write rejects'
const groupedChildrenAfterRejectedWrite =
  'two healthy facades publish together after an earlier standalone write rejects'
const sameChildAfterRejectedWrite =
  'a child-only result touches the facade whose standalone write failed'
const sameGroupAfterRejectedWrite =
  'a child-only group includes the facade whose standalone write failed'
const standaloneWriteHeld = 'the standalone facade write is held alone'
const standaloneWriteFinished = 'the standalone facade receipt settles alone'
const laterFacadePersists =
  'the later child-only result waits for its own facade'
const laterChildWriteFinished = 'a later child-only result settles'
const preparingSingleFacade = 'the later facade index prepares the new row'
const standaloneFacadeSettles = 'the standalone facade write finishes'
const lateStandaloneIndexRegisters =
  'an initially unindexed facade registers an index before its receipt applies'
const facadeDeltaCancels =
  'a private child insertion is retracted while its facade still persists'
const facadeDeltaReturns =
  'a retracted facade write is replaced before another facade releases'
const otherFacadeReleases = 'the other facade releases after the write returns'
const childAfterRoot = 'a later child-only write follows the applied root'
const facadeBlocksAgain =
  'a facade starts persisting again before the root resumes'
const facadeCrashesAfterSuccessfulPredecessor =
  'a facade crashes independently after its earlier write applied'
const facadeCrashesAfterInterveningRoot =
  'a facade crashes independently after an intervening root publication'
const lateFacadePreparations = [true, false].flatMap((rootOutput) =>
  [true, false].map((persists) => ({
    rootOutput,
    persists,
    scenario:
      `a prepared facade ${persists ? 'starts persisting' : 'stays pending'} during later ${rootOutput ? 'root-bearing' : 'child-only'} preparation` as const,
  })),
)
const laterIndexPrepares = 'a newly registered facade index prepares'
const afterLaterIndex = 'the graph result after later facade preparation'
const afterFacadePersistence = 'the graph result after facade persistence'
const beforeFacadeInstall = 'before grouped facade installation'
const facadeInstallOutcome = 'after grouped facade installation'
const facadeInstallAttempts = 'grouped facade installation attempts'
const healthyFacadePublishes = 'a later write publishes to the other facade'

const groupedFacadeInstalls = [
  { rootOffers: 1, output: 'one accepted root offer' },
  { rootOffers: 2, output: 'two accepted root offers' },
  { rootOffers: 0, output: 'child-only output' },
].flatMap(({ rootOffers, output }) =>
  (['first facade', 'second facade', null] as const).map((faultyFacade) => ({
    rootOffers,
    faultyFacade,
    scenario:
      `grouped facade installation with ${output} ${faultyFacade ? `fails at the ${faultyFacade}` : 'succeeds'}` as const,
  })),
)

function groupedFacadeInstall(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return groupedFacadeInstalls.find((plan) => plan.scenario === scenario)
}

function facadeReadiness(scenario: FacadeQueuePublicationHistory['scenario']) {
  return facadeReadinessPlans.find((plan) => plan.scenario === scenario)
}

function lateFacadePreparation(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return lateFacadePreparations.find((entry) => entry.scenario === scenario)
}

const preparationHolds = [
  {
    scenario: 'an independently persisting facade holds graph application',
    start: 'before source write',
    rootOutput: true,
    firstPending: false,
    optimistic: false,
  },
  {
    scenario: 'a facade starts persisting during immediate graph application',
    start: 'during facade index update',
    rootOutput: true,
    firstPending: false,
    optimistic: false,
  },
  {
    scenario: 'a facade starts persisting during resumed graph application',
    start: 'during facade index update',
    rootOutput: true,
    firstPending: true,
    optimistic: false,
  },
  {
    scenario:
      'an independent optimistic facade mutation holds graph application',
    start: 'before source write',
    rootOutput: true,
    firstPending: false,
    optimistic: true,
  },
  {
    scenario:
      'an optimistic facade mutation starts during immediate graph application',
    start: 'during facade index update',
    rootOutput: true,
    firstPending: false,
    optimistic: true,
  },
  {
    scenario:
      'an optimistic facade mutation starts during resumed graph application',
    start: 'during facade index update',
    rootOutput: true,
    firstPending: true,
    optimistic: true,
  },
  {
    scenario: 'an already persisting second facade holds child-only output',
    start: 'before source write',
    rootOutput: false,
    firstPending: false,
    optimistic: false,
  },
  {
    scenario: 'a facade starts persisting during child-only graph application',
    start: 'during facade index update',
    rootOutput: false,
    firstPending: false,
    optimistic: false,
  },
  {
    scenario:
      'an optimistic facade mutation starts during child-only graph application',
    start: 'during facade index update',
    rootOutput: false,
    firstPending: false,
    optimistic: true,
  },
] as const

export const facadeQueuePublicationCases = [
  'two changed facades with root output',
  'two changed facades with child-only output',
  'a root change follows blocked child-only output',
  'both changed facades have persisting mutations',
  'a persisting facade outside the graph update',
  'facade output resumes before a later delayed root offer is accepted',
  predecessorSucceeds,
  predecessorFails,
  facadeDeltaCancels,
  facadeDeltaReturns,
  facadeBlocksAgain,
  ...preparationHolds.map(({ scenario }) => scenario),
  facadeCrashesAfterSuccessfulPredecessor,
  facadeCrashesAfterInterveningRoot,
  standaloneFacadeSucceeds,
  standaloneFacadeFails,
  ...immediateStandaloneSuffixes.map(({ scenario }) => scenario),
  lateStandaloneFacadeSucceeds,
  lateStandaloneFacadeFails,
  unrelatedChildAfterFulfilledWrite,
  unrelatedChildAfterRejectedWrite,
  heldUnrelatedChildAfterRejectedWrite,
  optimisticChildAfterFulfilledWrite,
  optimisticChildAfterRejectedWrite,
  groupedChildrenAfterRejectedWrite,
  sameChildAfterRejectedWrite,
  sameGroupAfterRejectedWrite,
  ...lateFacadePreparations.map(({ scenario }) => scenario),
  ...groupedFacadeInstalls.map(({ scenario }) => scenario),
  ...failedGroupedPreparationCases,
  ...failedFacadeRetirementCases,
  ...facadeReadinessPlans.map(({ scenario }) => scenario),
  ...reentrantRootOfferCases,
  ...facadeReloadCases.map(({ scenario }) => scenario),
] as const

// Existing scenario constructions keep Error faults as controls. The added
// constructions cross each grouped schedule with both non-Error thrown values.
// Node campaigns and the browser receiver use these same plans.
export const facadeQueuePublicationPlans = [
  ...facadeQueuePublicationCases.map((scenario) => ({
    name: scenario,
    scenario,
    causeKind: 'error' as const,
    indexFailurePlacement: undefined,
  })),
  ...failedGroupedPreparationCases.flatMap((scenario) =>
    (['null', 'undefined'] as const).map((causeKind) => ({
      name: failedGroupedPreparationCauseState(scenario, causeKind),
      scenario,
      causeKind,
      indexFailurePlacement: undefined,
    })),
  ),
  ...(
    [
      facadeCrashesAfterSuccessfulPredecessor,
      facadeCrashesAfterInterveningRoot,
    ] as const
  ).map((scenario) => ({
    name: `${scenario} after the index wrote`,
    scenario,
    causeKind: 'error' as const,
    indexFailurePlacement: 'after index write' as const,
  })),
]

function facadeReload(scenario: FacadeQueuePublicationHistory['scenario']) {
  return facadeReloadCases.find((candidate) => candidate.scenario === scenario)
}

function reentrantRootOffer(
  scenario: (typeof facadeQueuePublicationCases)[number],
) {
  return reentrantRootOfferCases.find((candidate) => candidate === scenario)
}

function failedGroupedPreparation(
  scenario: (typeof facadeQueuePublicationCases)[number],
) {
  return failedGroupedPreparationCases.find(
    (candidate) => candidate === scenario,
  )
}

function failedFacadeRetirement(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return failedFacadeRetirementCases.find((candidate) => candidate === scenario)
}

export function facadeQueuePublicationArbitrary() {
  const input = {
    keyOffset: fc.nat({ max: 12 }),
    value: fc.integer({ min: 1, max: 40 }),
  }
  const otherScenarios = facadeQueuePublicationCases.filter(
    (scenario) =>
      !failedGroupedPreparation(scenario) && !independentFacadeCrash(scenario),
  )
  return fc.oneof(
    {
      weight: otherScenarios.length,
      arbitrary: fc.record({
        ...input,
        scenario: fc.constantFrom(...otherScenarios),
        causeKind: fc.constant('error' as const),
        indexFailurePlacement: fc.constant(undefined),
      }),
    },
    {
      weight: failedGroupedPreparationCases.length,
      arbitrary: fc.record({
        ...input,
        scenario: fc.constantFrom(...failedGroupedPreparationCases),
        causeKind: fc.constantFrom(...failedGroupedPreparationCauseKinds),
        indexFailurePlacement: fc.constant(undefined),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        ...input,
        scenario: fc.constantFrom(
          facadeCrashesAfterSuccessfulPredecessor,
          facadeCrashesAfterInterveningRoot,
        ),
        causeKind: fc.constant('error' as const),
        indexFailurePlacement: fc.constantFrom(
          undefined,
          'after index write' as const,
        ),
      }),
    },
  )
}

export type FacadeQueuePublicationHistory = {
  keyOffset: number
  value: number
  scenario: (typeof facadeQueuePublicationCases)[number]
  causeKind?: FailedGroupedPreparationCauseKind
  indexFailurePlacement?: 'after index write'
}

// Retain the two native-browser histories through the same judgment as the
// generated before/after-write family, without a separate expected answer.
export const independentMutationFailureRegressions = [
  {
    name: `${facadeCrashesAfterSuccessfulPredecessor}: reported history`,
    history: {
      keyOffset: 0,
      value: 38,
      scenario: facadeCrashesAfterSuccessfulPredecessor,
      causeKind: 'error',
      indexFailurePlacement: undefined,
    },
  },
  {
    name: `${facadeCrashesAfterInterveningRoot}: reported history`,
    history: {
      keyOffset: 10,
      value: 21,
      scenario: facadeCrashesAfterInterveningRoot,
      causeKind: 'error',
      indexFailurePlacement: undefined,
    },
  },
] satisfies Array<{ name: string; history: FacadeQueuePublicationHistory }>

type VisibleValues = readonly [number, number, number]
type Subscriber = 'root' | 'first facade' | 'second facade'
type Event = {
  subscriber: Subscriber
  values: Array<number>
  base: VisibleValues
  rows: VisibleValues
}
type FacadeChange = {
  type: string
  key: string | number
  value: Pick<SourceRow, 'id' | 'value'>
  previousValue: Pick<SourceRow, 'id' | 'value'> | undefined
}
type GroupedRows = Record<Subscriber, Array<FacadeChange['value']>>
type GroupedCallback = {
  subscriber: Subscriber
  changes: Array<FacadeChange>
  base: GroupedRows
  rows: GroupedRows
}
type Publication = {
  base: VisibleValues
  rows: VisibleValues
  events: Array<Event>
}

function publication(
  base: VisibleValues,
  subscribers: Array<Subscriber>,
): Publication {
  const [root, firstFacade, secondFacade] = base
  const valueBySubscriber = {
    root,
    'first facade': firstFacade,
    'second facade': secondFacade,
  }
  return {
    base,
    rows: base,
    events: subscribers.sort().map((subscriber) => ({
      subscriber,
      values: [valueBySubscriber[subscriber]],
      base,
      rows: base,
    })),
  }
}

type PublicationObservation = Observation & {
  alternatives?: ReadonlyArray<unknown>
}

function preparationHold(scenario: FacadeQueuePublicationHistory['scenario']) {
  return preparationHolds.find((hold) => hold.scenario === scenario)
}

function independentFacadeCrash(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === facadeCrashesAfterSuccessfulPredecessor ||
    scenario === facadeCrashesAfterInterveningRoot
  )
}

const sourceHasCompleteResult = 'source has the complete graph result'
const secondFacadePersists = 'an affected facade persists before publication'
const secondFacadeReleases = 'facade settlement releases the whole graph result'
const earlierFacadeWriteIsHeld = 'the earlier standalone facade write is held'
const earlierFacadeWriteApplies = 'the earlier standalone facade write applies'
const interveningRootApplies = 'an intervening root publication completes'
const facadeCrashesLocally =
  'a later local mutation crashes only the earlier facade'
const unrelatedResultApplies =
  'the unrelated graph result applies after the local facade crash'

function isStandaloneFacadeWrite(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === standaloneFacadeSucceeds ||
    scenario === standaloneFacadeFails ||
    immediateStandaloneSuffix(scenario) !== undefined ||
    isLateStandaloneFacadeWrite(scenario)
  )
}

function immediateStandaloneSuffix(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return immediateStandaloneSuffixes.find(
    (entry) => entry.scenario === scenario,
  )
}

function immediateStandaloneFails(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === standaloneFacadeFails ||
    immediateStandaloneSuffix(scenario)?.fails === true
  )
}

function isLateStandaloneFacadeWrite(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === lateStandaloneFacadeSucceeds ||
    scenario === lateStandaloneFacadeFails
  )
}

function isChildAfterStandaloneWrite(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === unrelatedChildAfterFulfilledWrite ||
    scenario === unrelatedChildAfterRejectedWrite ||
    scenario === heldUnrelatedChildAfterRejectedWrite ||
    scenario === groupedChildrenAfterRejectedWrite ||
    optimisticChildAfterStandaloneWrite(scenario) ||
    touchesFailedFacadeAfterStandaloneWrite(scenario)
  )
}

function touchesFailedFacadeAfterStandaloneWrite(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === sameChildAfterRejectedWrite ||
    scenario === sameGroupAfterRejectedWrite
  )
}

function optimisticChildAfterStandaloneWrite(
  scenario: FacadeQueuePublicationHistory['scenario'],
) {
  return (
    scenario === optimisticChildAfterFulfilledWrite ||
    scenario === optimisticChildAfterRejectedWrite
  )
}

// The single changed facade holds one authored child. Its exact buckets
// follow the same row as the retained base and the Collection read.
function expectedFacadeIndexReads(
  key: number,
  proposed: number,
  applied: boolean,
) {
  const visible = applied ? proposed : 0
  return {
    base: visible,
    row: visible,
    priorKeys: applied ? [] : [key],
    proposedKeys: applied ? [key] : [],
  }
}

// The applied base for a single graph result uses either all the old values
// or all the source writes. Two results can apply together, or a child-only
// result can apply before a later root result. Both facades read the same root
// at their callbacks either way. A local optimistic edit can precede the
// graph result as a separate publication over the previous authoritative base.
export function modelFacadeQueuePublication({
  keyOffset,
  value,
  scenario,
  causeKind,
}: FacadeQueuePublicationHistory): Array<PublicationObservation> {
  const reload = facadeReload(scenario)
  if (reload) return modelFacadeReload({ keyOffset, value }, reload)
  const reentrantOffer = reentrantRootOffer(scenario)
  if (reentrantOffer)
    return modelReentrantRootOffer({
      keyOffset,
      value,
      scenario: reentrantOffer,
    })
  const readiness = facadeReadiness(scenario)
  if (readiness) return modelFacadeReadiness({ keyOffset, value }, readiness)
  const retirement = failedFacadeRetirement(scenario)
  if (retirement)
    return modelFailedFacadeRetirement({
      keyOffset,
      value,
      scenario: retirement,
    })
  const failedGroup = failedGroupedPreparation(scenario)
  if (failedGroup)
    return modelFailedGroupedPreparation({
      keyOffset,
      value,
      scenario: failedGroup,
      causeKind,
    })
  const installation = groupedFacadeInstall(scenario)
  if (installation) {
    const { rootOffers, faultyFacade } = installation
    const rootCrashes = rootOffers > 0 && faultyFacade !== null
    const healthyFacade =
      faultyFacade === 'first facade' ? 'second facade' : 'first facade'
    const rootValue = rootOffers ? value + rootOffers - 1 : 0
    const subscribers: Array<Subscriber> = ['first facade', 'second facade']
    if (rootOffers) subscribers.push('root')
    subscribers.sort()
    const lastChildValue = value + Math.max(rootOffers - 1, 0)
    const rows: GroupedRows = {
      root: [
        { id: keyOffset + 1, value: 0 },
        { id: keyOffset + 2, value: rootValue },
      ],
      'first facade': [{ id: keyOffset + 3, value: lastChildValue + 1 }],
      'second facade': [{ id: keyOffset + 4, value: lastChildValue + 2 }],
    }
    const successCallbacks: Array<GroupedCallback> = faultyFacade
      ? []
      : subscribers.map((subscriber) => {
          const row = rows[subscriber].at(-1)!
          return {
            subscriber,
            changes: [
              {
                type: 'update',
                key: row.id,
                value: row,
                previousValue: { id: row.id, value: 0 },
              },
            ],
            base: rows,
            rows,
          }
        })
    const receipts = (application: string) =>
      Array.from({ length: rootOffers }, () => ({
        acceptance: 'fulfilled',
        application,
        callbacksBeforeFulfillment:
          application === 'fulfilled' ? subscribers : null,
      }))
    return [
      {
        checkpoint: beforeFacadeInstall,
        value: {
          receipts: receipts('pending'),
          successCallbacks: [],
        },
      },
      {
        checkpoint: facadeInstallOutcome,
        value: {
          receipts: receipts(faultyFacade ? 'original cause' : 'fulfilled'),
          rootStatus: rootCrashes ? 'crashed' : 'ready',
          rootHasOriginalCause: rootCrashes,
          rootBase: faultyFacade ? 0 : rootValue,
          rootBaseAtCrash: rootCrashes ? [0] : [],
          failedFacadeStatus: faultyFacade ? 'crashed' : null,
          failedFacadeHasOriginalCause: faultyFacade !== null,
          sourceFailure:
            faultyFacade && rootOffers === 0 ? 'original cause' : null,
          successCallbacks,
        },
      },
      ...(faultyFacade && !rootOffers
        ? [
            {
              checkpoint: healthyFacadePublishes,
              value: { value: value + 10, successCallbacks: [healthyFacade] },
            },
          ]
        : []),
    ]
  }
  const latePreparation = lateFacadePreparation(scenario)
  if (latePreparation) {
    const { persists, rootOutput } = latePreparation
    const prior = publication([0, 0, 0], [])
    const subscribers: Array<Subscriber> = ['first facade', 'second facade']
    if (rootOutput) subscribers.push('root')
    const applied = publication(
      [rootOutput ? value : 0, value + 1, value + 2],
      subscribers,
    )
    return [
      {
        checkpoint: laterIndexPrepares,
        value: {
          earlierIndexPrepared: true,
          mutationBefore: 'pending',
          mutationAfter: persists ? 'persisting' : 'pending',
          publication: prior,
          index: { priorKeys: [keyOffset + 4], proposedKeys: [] },
        },
      },
      {
        checkpoint: afterLaterIndex,
        value: {
          acceptance: rootOutput ? 'fulfilled' : 'missing',
          application: rootOutput
            ? persists
              ? 'pending'
              : 'fulfilled'
            : 'missing',
          publication: persists ? prior : applied,
          indexAtPublication: persists
            ? []
            : [{ priorKeys: [], proposedKeys: [keyOffset + 4] }],
        },
      },
      {
        checkpoint: afterFacadePersistence,
        value: {
          acceptance: rootOutput ? 'fulfilled' : 'missing',
          application: rootOutput ? 'fulfilled' : 'missing',
          publication: applied,
          indexAtPublication: [
            { priorKeys: [], proposedKeys: [keyOffset + 4] },
          ],
        },
      },
    ]
  }
  const priorFacade = expectedFacadeIndexReads(keyOffset + 3, value + 1, false)
  const appliedFacade = expectedFacadeIndexReads(keyOffset + 3, value + 1, true)
  if (isChildAfterStandaloneWrite(scenario)) {
    const rejected =
      scenario !== unrelatedChildAfterFulfilledWrite &&
      scenario !== optimisticChildAfterFulfilledWrite
    const touchesFailedFacade =
      touchesFailedFacadeAfterStandaloneWrite(scenario)
    const optimistic = optimisticChildAfterStandaloneWrite(scenario)
    const groupedSuffix = scenario === groupedChildrenAfterRejectedWrite
    const waitsForNextFacade =
      optimistic ||
      groupedSuffix ||
      scenario === heldUnrelatedChildAfterRejectedWrite
    const firstValue = rejected ? 0 : value + 1
    const rootReceipt = { acceptance: 'missing', application: 'missing' }
    const facadeReceipt = {
      acceptance: 'fulfilled',
      application: rejected ? 'original cause' : 'fulfilled',
    }
    const waiting = publication([0, firstValue, 0], [])
    const applied = publication([0, firstValue, value + 2], ['second facade'])
    if (optimistic) {
      waiting.rows = [0, firstValue, -2]
      waiting.events.push({
        subscriber: 'second facade',
        values: [-2],
        base: waiting.base,
        rows: waiting.rows,
      })
      applied.events.unshift(...waiting.events)
    }
    return [
      {
        checkpoint: standaloneWriteHeld,
        value: {
          localPersists: true,
          sourceValue: value + 1,
          facadeReceipt: { acceptance: 'fulfilled', application: 'pending' },
          rootReceipt,
          publication: publication([0, 0, 0], []),
        },
      },
      { checkpoint: preparingSingleFacade, value: priorFacade },
      {
        checkpoint: standaloneWriteFinished,
        value: {
          facadeReceipt,
          facadeStatus: rejected ? 'crashed' : 'ready',
          facadeHasOriginalCause: rejected,
          rootStatus: 'ready',
          rootReceipt,
          publication: publication(
            [0, firstValue, 0],
            rejected ? [] : ['first facade'],
          ),
        },
      },
      ...(waitsForNextFacade
        ? [
            {
              checkpoint: laterFacadePersists,
              value: {
                localPersists: true,
                sourceValue: value + 2,
                sourceResult: 'fulfilled',
                publication: waiting,
                group: groupedSuffix
                  ? {
                      sourceValue: value + 3,
                      distinctFacades: true,
                      rows: [0, 0],
                      callbacks: [],
                    }
                  : undefined,
              },
            },
          ]
        : []),
      {
        checkpoint: laterChildWriteFinished,
        value: {
          sourceValue: value + 2,
          peerSourceValue:
            scenario === sameGroupAfterRejectedWrite ? value + 3 : undefined,
          sourceResult: touchesFailedFacade ? 'original cause' : 'fulfilled',
          facadeReceipt,
          rootStatus: 'ready',
          rootReceipt,
          publication: touchesFailedFacade
            ? publication([0, firstValue, 0], [])
            : applied,
          group: groupedSuffix
            ? {
                sourceValue: value + 3,
                distinctFacades: true,
                rows: [value + 2, value + 3],
                callbacks: [
                  ['second', [value + 2], [value + 2, value + 3]],
                  ['third', [value + 3], [value + 2, value + 3]],
                ],
              }
            : undefined,
        },
      },
    ]
  }
  if (isStandaloneFacadeWrite(scenario)) {
    // A standalone subscriber must be able to apply this keyed change without
    // re-reading the facade. Its event identifies both the row and its values.
    const fails =
      immediateStandaloneFails(scenario) ||
      scenario === lateStandaloneFacadeFails
    const lateIndex = isLateStandaloneFacadeWrite(scenario)
    const immediateSuffix = immediateStandaloneSuffix(scenario)
    return [
      ...(lateIndex
        ? [
            {
              checkpoint: lateStandaloneIndexRegisters,
              value: {
                initiallyUnindexed: true,
                localPersists: true,
                facadeReceipt: {
                  acceptance: 'fulfilled',
                  application: 'pending',
                },
                publication: publication([0, 0, 0], []),
                retained: priorFacade,
              },
            },
          ]
        : []),
      { checkpoint: preparingSingleFacade, value: priorFacade },
      {
        checkpoint: standaloneFacadeSettles,
        value: {
          sourceValue: value + 1,
          sourceResult: immediateSuffix
            ? fails
              ? 'original cause'
              : 'fulfilled'
            : undefined,
          status: fails ? 'crashed' : 'ready',
          originalCause: fails,
          ...(lateIndex
            ? {
                facadeReceipt: {
                  acceptance: 'fulfilled',
                  application: fails ? 'original cause' : 'fulfilled',
                },
                indexAtPublication: fails ? [] : [appliedFacade],
              }
            : {}),
          retained: fails ? priorFacade : appliedFacade,
          publication: fails
            ? publication([0, 0, 0], [])
            : publication([0, value + 1, 0], ['first facade']),
          changes: fails
            ? []
            : [
                {
                  type: 'update',
                  key: keyOffset + 3,
                  value: { id: keyOffset + 3, value: value + 1 },
                  previousValue: { id: keyOffset + 3, value: 0 },
                },
              ],
          crashReads: fails ? [priorFacade] : [],
        },
      },
      ...(immediateSuffix?.suffixes.map((targets, index) => {
        // A dependent result preserves every Collection's prior public rows.
        // A later independent result can still publish its own changes.
        const dependent = targets.some((target) => target === 'first facade')
        const next = value + 2 + index
        return {
          checkpoint: afterImmediateStandalone,
          value: {
            sourceValues: targets.map(() => next),
            sourceResult: dependent ? 'original cause' : 'fulfilled',
            earlierIndexAttempts: 1,
            rootStatus: 'ready',
            facadeStatus: fails ? 'crashed' : 'ready',
            originalCause: fails,
            publication: dependent
              ? publication([0, 0, 0], [])
              : publication(
                  [0, fails ? 0 : value + 1, next],
                  ['second facade'],
                ),
          },
        }
      }) ?? []),
    ]
  }
  const preparation = preparationHold(scenario)
  if (preparation) {
    // This source transaction writes both facades and may write the root.
    // All of its changes belong to one publication. With no root output,
    // only the changed facades publish and there is no root receipt.
    const values: VisibleValues = [
      preparation.rootOutput ? value : 0,
      value + 1,
      value + 2,
    ]
    const waiting = publication([0, 0, 0], [])
    if (preparation.optimistic) {
      waiting.rows = [0, 0, -2]
      waiting.events.push({
        subscriber: 'second facade',
        values: [-2],
        base: waiting.base,
        rows: waiting.rows,
      })
    }
    const changed: Array<Subscriber> = ['first facade', 'second facade']
    if (preparation.rootOutput) changed.push('root')
    const applied = publication(values, changed)
    const droppedOptimism = publication([0, 0, 0], ['second facade'])
    const settledReceipt = preparation.rootOutput
      ? { acceptance: 'fulfilled', application: 'fulfilled' }
      : { acceptance: 'missing', application: 'missing' }
    const events = (before: Array<Event>) =>
      [...waiting.events, ...before, ...applied.events].sort((left, right) =>
        left.subscriber.localeCompare(right.subscriber),
      )
    const settled = (before: Array<Event>) => ({
      ...settledReceipt,
      publication: { ...applied, events: events(before) },
    })
    return [
      {
        checkpoint: sourceHasCompleteResult,
        value: {
          distinctFacades: true,
          firstPending: preparation.firstPending,
          values,
        },
      },
      {
        checkpoint: secondFacadePersists,
        value: {
          start: preparation.start,
          acceptance: settledReceipt.acceptance,
          application: preparation.rootOutput ? 'pending' : 'missing',
          secondPending: true,
          earlyIndexUpdate:
            preparation.start === 'before source write' ? false : undefined,
          publication: waiting,
        },
      },
      {
        checkpoint: secondFacadeReleases,
        value: settled([]),
        // If this facade still has no accepted sync transaction, dropping
        // its local optimism can first publish the previous coherent graph.
        alternatives: preparation.optimistic
          ? [settled(droppedOptimism.events)]
          : undefined,
      },
    ]
  }
  if (independentFacadeCrash(scenario)) {
    // The predecessor verdict belongs to its write. A later failure of the
    // same Collection cannot change that verdict or affect a different
    // graph result whose writes leave this facade alone.
    // `mutation` names its primary cause. The comparison permits the documented
    // restoration AggregateError only with that exact cause,
    // retaining the separate restoration diagnostics in the observation.
    const intervening = scenario === facadeCrashesAfterInterveningRoot
    const firstValue = value + 1
    const settledReceipt = { acceptance: 'fulfilled', application: 'fulfilled' }
    return [
      {
        checkpoint: earlierFacadeWriteIsHeld,
        value: {
          firstPending: true,
          facadeReceipt: { acceptance: 'fulfilled', application: 'pending' },
          publication: publication([0, 0, 0], []),
        },
      },
      {
        checkpoint: earlierFacadeWriteApplies,
        value: {
          facadeReceipt: settledReceipt,
          publication: publication([0, firstValue, 0], ['first facade']),
        },
      },
      ...(intervening
        ? [
            {
              checkpoint: interveningRootApplies,
              value: publication([value + 3, firstValue, 0], ['root']),
            },
          ]
        : []),
      {
        checkpoint: facadeCrashesLocally,
        value: {
          mutation: 'original cause',
          facadeStatus: 'crashed',
          facadeHasOriginalCause: true,
          facadeReceipt: settledReceipt,
          rootStatus: 'ready',
          base: [intervening ? value + 3 : 0, firstValue, 0],
        },
      },
      {
        checkpoint: unrelatedResultApplies,
        value: {
          source: 'fulfilled',
          rootStatus: 'ready',
          rootHasOriginalCause: false,
          receipt: settledReceipt,
          publication: publication(
            [value, firstValue, value + 2],
            ['root', 'second facade'],
          ),
        },
      },
    ]
  }
  const delayedRoot = scenario === facadeQueuePublicationCases[5]
  const singleFacadePredecessor =
    scenario === predecessorSucceeds || scenario === predecessorFails
  const fails = scenario === predecessorFails
  const returns = scenario === facadeDeltaReturns
  const cancels = scenario === facadeDeltaCancels || returns
  const reblocks = scenario === facadeBlocksAgain
  const childOnlyPredecessor = singleFacadePredecessor || reblocks
  const laterRoot =
    delayedRoot ||
    childOnlyPredecessor ||
    scenario === 'a root change follows blocked child-only output'
  const twoHolds =
    scenario === 'both changed facades have persisting mutations' || returns
  const changesRoot = scenario !== 'two changed facades with child-only output'
  const changesFirstFacade =
    scenario !== 'a persisting facade outside the graph update' &&
    scenario !== facadeDeltaCancels
  const values: VisibleValues = [
    changesRoot ? value : 0,
    changesFirstFacade ? value + (reblocks ? 2 : 1) : 0,
    childOnlyPredecessor || scenario === facadeDeltaCancels ? 0 : value + 2,
  ]
  const subscribers: Array<Subscriber> =
    childOnlyPredecessor || scenario === facadeDeltaCancels
      ? []
      : ['second facade']
  if (changesRoot) subscribers.push('root')
  if (changesFirstFacade) subscribers.push('first facade')
  const applied = publication(values, subscribers)
  const prior = publication([0, 0, 0], [])
  const predecessor = publication([0, value + 1, 0], ['first facade'])
  const childOnly: VisibleValues = [0, values[1], values[2]]
  const ordered = {
    ...applied,
    events: applied.events.map((event) =>
      event.subscriber === 'root'
        ? event
        : { ...event, base: childOnly, rows: childOnly },
    ),
  }
  return [
    ...(laterRoot
      ? [{ checkpoint: 'before later root source write', value: prior }]
      : []),
    {
      checkpoint: 'source applies while first facade persists',
      value: {
        distinctFacades: true,
        pending: true,
        secondPending: twoHolds,
        values: returns ? [value, 0, value + 2] : values,
      },
    },
    {
      checkpoint: 'first facade still persists',
      value: changesFirstFacade || cancels ? prior : applied,
    },
    ...(cancels
      ? [
          {
            checkpoint: 'private child insertion holds the accepted root',
            value: {
              acceptance: 'fulfilled',
              application: 'pending',
              sourceHasChild: true,
              facadeHasChild: false,
            },
          },
          {
            checkpoint: 'private child retraction removes the root blocker',
            value: {
              acceptance: 'fulfilled',
              application: returns ? 'pending' : 'fulfilled',
              sourceHasChild: false,
              facadeHasChild: false,
              facadeStillPersists: true,
              publication: returns ? prior : applied,
            },
          },
        ]
      : []),
    ...(returns
      ? [
          {
            checkpoint: otherFacadeReleases,
            value: {
              acceptance: 'fulfilled',
              application: 'pending',
              firstPending: true,
              secondSettled: true,
              sourceFirstValue: value + 1,
              publication: prior,
            },
          },
          {
            checkpoint: 'the returned facade write releases the same receipt',
            value: { acceptance: 'fulfilled', application: 'fulfilled' },
          },
        ]
      : []),
    ...(reblocks
      ? [
          {
            checkpoint: 'earlier write settles and a new facade hold starts',
            value: {
              acceptance: 'fulfilled',
              application: 'pending',
              firstSettled: true,
              facadeStillPersists: true,
              publication: predecessor,
            },
          },
          {
            checkpoint: 'new facade hold releases the same root receipt',
            value: { acceptance: 'fulfilled', application: 'fulfilled' },
          },
        ]
      : []),
    ...(singleFacadePredecessor
      ? [
          {
            checkpoint: 'root accepted while its earlier facade write is held',
            value: {
              acceptance: 'fulfilled',
              application: 'pending',
              facadeReceipt: {
                acceptance: 'fulfilled',
                application: 'pending',
              },
              indexUpdateEntered: false,
            },
          },
          { checkpoint: preparingSingleFacade, value: priorFacade },
          {
            checkpoint: 'earlier facade application settles',
            value: {
              indexUpdateEntered: true,
              rootStatus: fails ? 'crashed' : 'ready',
              rootHasOriginalCause: fails,
              rootBase: fails ? 0 : value,
              rootBaseAtCrash: fails ? [0] : undefined,
              facadeStatus: fails ? 'crashed' : 'ready',
              facadeHasOriginalCause: fails,
              facadeBase: fails ? 0 : value + 1,
              facadeAtFailure: fails
                ? [
                    ['facade health', priorFacade],
                    ['facade status', priorFacade],
                    ['root health', priorFacade],
                    ['root status', priorFacade],
                  ]
                : undefined,
              retainedFacade: fails ? priorFacade : appliedFacade,
              facadeReceipt: {
                acceptance: 'fulfilled',
                application: fails ? 'original cause' : 'fulfilled',
              },
              receipt: {
                acceptance: 'fulfilled',
                application: fails ? 'original cause' : 'fulfilled',
              },
              failedGroupEvents: fails ? [] : undefined,
            },
          },
        ]
      : []),
    ...(twoHolds && !returns
      ? [{ checkpoint: 'second facade still persists', value: prior }]
      : []),
    ...(delayedRoot
      ? [
          {
            checkpoint:
              'eligible child-only result before later root acceptance',
            value: {
              accepted: false,
              publication: publication(childOnly, [
                'first facade',
                'second facade',
              ]),
            },
          },
        ]
      : []),
    ...(!fails
      ? [
          {
            checkpoint: 'facade mutations settled',
            value: reblocks
              ? {
                  ...applied,
                  events: [...predecessor.events, ...applied.events],
                }
              : delayedRoot
                ? ordered
                : applied,
            alternatives:
              laterRoot && !delayedRoot && !reblocks ? [ordered] : undefined,
          },
        ]
      : []),
    ...(scenario === predecessorSucceeds
      ? [
          {
            checkpoint: childAfterRoot,
            value: publication([value, value + 3, 0], ['first facade']),
          },
        ]
      : []),
  ]
}

/**
 * Only the independent optimistic mutation admits Transaction.mutate's error
 * wrapper. Its primary failure stays exact, and an aggregate must retain both
 * its cause plus a separately recorded restoration diagnostic. The error
 * array's order and inclusion of the primary error are not public promises.
 * Every receipt, crash cause and remaining public snapshot stays exact.
 */
export const independentMutationFailureFaults = [
  {
    name: 'independent mutation aggregate replaces its cause',
    mutation: {
      kind: 'aggregate',
      causeOriginal: false,
      errors: [
        { original: false, name: 'Error', message: 'wrong primary' },
        { original: false, name: 'Error', message: 'restoration failed' },
      ],
    },
  },
  {
    name: 'independent mutation aggregate loses its cause',
    mutation: {
      kind: 'aggregate',
      errors: [
        { original: true, name: 'Error', message: 'original mutation failed' },
        { original: false, name: 'Error', message: 'restoration failed' },
      ],
    },
  },
  {
    name: 'independent mutation aggregate erases restoration diagnostics',
    mutation: {
      kind: 'aggregate',
      causeOriginal: true,
      errors: [
        { original: true, name: 'Error', message: 'original mutation failed' },
      ],
    },
  },
  {
    name: 'independent mutation returns an unrelated aggregate',
    mutation: {
      kind: 'aggregate',
      causeOriginal: false,
      errors: [
        { original: false, name: 'Error', message: 'unrelated primary' },
        { original: false, name: 'Error', message: 'unrelated secondary' },
      ],
    },
  },
] as const

// Aggregation promises the primary cause and secondary diagnostics, not the
// diagnostic array's order or a duplicate of the primary inside that array.
export const independentMutationFailureAllowedForms = [
  {
    name: 'restoration diagnostics precede the primary error',
    mutation: {
      kind: 'aggregate',
      causeOriginal: true,
      errors: [
        { original: false, name: 'Error', message: 'restoration failed' },
        { original: true, name: 'Error', message: 'original mutation failed' },
      ],
    },
  },
  {
    name: 'restoration diagnostics omit a duplicate primary entry',
    mutation: {
      kind: 'aggregate',
      causeOriginal: true,
      errors: [
        { original: false, name: 'Error', message: 'restoration failed' },
      ],
    },
  },
] as const

export function corruptIndependentMutationFailure(
  trace: ReadonlyArray<Observation>,
  fault: (typeof independentMutationFailureFaults)[number],
): ReadonlyArray<Observation> {
  return trace.map((entry) =>
    entry.checkpoint === facadeCrashesLocally
      ? {
          ...entry,
          value: { ...(entry.value as object), mutation: fault.mutation },
        }
      : entry,
  )
}

function keepsMutationPrimary(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const outcome = value as {
    kind?: string
    original?: boolean
    causeOriginal?: boolean
    errors?: Array<{ original?: boolean; name?: string; message?: string }>
  }
  if (outcome.kind === 'direct') return outcome.original === true
  return (
    outcome.kind === 'aggregate' &&
    outcome.causeOriginal === true &&
    Array.isArray(outcome.errors) &&
    outcome.errors.some(
      (error) =>
        error.original === false &&
        typeof error.name === 'string' &&
        typeof error.message === 'string',
    )
  )
}

export function checkFacadeQueuePublication(
  history: FacadeQueuePublicationHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof modelFacadeQueuePublication>,
): Verdict {
  for (const [index, expected] of model.entries()) {
    const actual = trace[index]
    const observed = actual?.value as { mutation?: unknown } | undefined
    const value =
      expected.checkpoint === facadeCrashesLocally &&
      keepsMutationPrimary(observed?.mutation)
        ? { ...observed, mutation: 'original cause' }
        : actual?.value
    if (
      actual?.checkpoint !== expected.checkpoint ||
      ![expected.value, ...(expected.alternatives ?? [])].some(
        (expectedValue) =>
          JSON.stringify(value) === JSON.stringify(expectedValue),
      )
    ) {
      return {
        kind: 'violation',
        checkpoint: expected.checkpoint,
        law: facadeQueuePublicationLaw,
        difference: 'public reads or subscriber observations differ',
        values: { expected: expected.value, actual },
      }
    }
  }
  if (
    reentrantRootOffer(history.scenario) &&
    !preservesReentrantRootOfferEvents(trace)
  )
    return {
      kind: 'violation',
      checkpoint: 'the accepted root offer settles',
      law: facadeQueuePublicationLaw,
      difference: 'a previously delivered callback changed across checkpoints',
    }
  return { kind: 'pass' }
}

export function reachedFacadeQueuePublication(
  history: FacadeQueuePublicationHistory,
  trace: ReadonlyArray<Observation>,
) {
  const reload = facadeReload(history.scenario)
  if (reload)
    return reachedFacadeReload(reload, trace) ? [history.scenario] : []
  const reentrantOffer = reentrantRootOffer(history.scenario)
  if (reentrantOffer)
    return reachedReentrantRootOffer(
      { ...history, scenario: reentrantOffer },
      trace,
    )
      ? [history.scenario]
      : []
  const readiness = facadeReadiness(history.scenario)
  if (readiness)
    return reachedFacadeReadiness(history, readiness, trace)
      ? [history.scenario]
      : []
  const retirement = failedFacadeRetirement(history.scenario)
  if (retirement)
    return reachedFailedFacadeRetirement(
      { ...history, scenario: retirement },
      trace,
    )
      ? [history.scenario]
      : []
  const failedGroup = failedGroupedPreparation(history.scenario)
  if (failedGroup)
    return reachedFailedGroupedPreparation(
      { ...history, scenario: failedGroup },
      trace,
    )
  const installation = groupedFacadeInstall(history.scenario)
  if (installation) {
    const held = trace.find(
      ({ checkpoint }) => checkpoint === beforeFacadeInstall,
    )?.value as
      | { receipts: ReadonlyArray<{ acceptance: string; application: string }> }
      | undefined
    const attempts = trace.find(
      ({ checkpoint }) => checkpoint === facadeInstallAttempts,
    )?.value as ReadonlyArray<string> | undefined
    const reachedInstall = installation.faultyFacade
      ? attempts?.includes(installation.faultyFacade)
      : attempts?.length === 2
    return reachedInstall &&
      held?.receipts.length === installation.rootOffers &&
      held.receipts.every(
        ({ acceptance, application }) =>
          acceptance === 'fulfilled' && application === 'pending',
      )
      ? [history.scenario]
      : []
  }
  const latePreparation = lateFacadePreparation(history.scenario)
  if (latePreparation) {
    const preparation = trace.find(
      ({ checkpoint }) => checkpoint === laterIndexPrepares,
    )?.value as
      | {
          earlierIndexPrepared: boolean
          mutationBefore: string
          mutationAfter: string
        }
      | undefined
    return preparation?.earlierIndexPrepared &&
      preparation.mutationBefore === 'pending' &&
      preparation.mutationAfter ===
        (latePreparation.persists ? 'persisting' : 'pending')
      ? [history.scenario]
      : []
  }
  const singleFacadeIndexRan = trace.some(
    ({ checkpoint }) => checkpoint === preparingSingleFacade,
  )
  if (isChildAfterStandaloneWrite(history.scenario)) {
    const held = trace.find(
      ({ checkpoint }) => checkpoint === standaloneWriteHeld,
    )?.value as { localPersists?: boolean; sourceValue?: number } | undefined
    const later = trace.find(
      ({ checkpoint }) => checkpoint === laterChildWriteFinished,
    )?.value as { sourceValue?: number; peerSourceValue?: number } | undefined
    const waits = trace.find(
      ({ checkpoint }) => checkpoint === laterFacadePersists,
    )?.value as
      | {
          localPersists?: boolean
          group?: { sourceValue?: number; distinctFacades?: boolean }
        }
      | undefined
    return singleFacadeIndexRan &&
      held?.localPersists &&
      held.sourceValue === history.value + 1 &&
      later?.sourceValue === history.value + 2 &&
      (history.scenario !== sameGroupAfterRejectedWrite ||
        later.peerSourceValue === history.value + 3) &&
      ((history.scenario !== heldUnrelatedChildAfterRejectedWrite &&
        !optimisticChildAfterStandaloneWrite(history.scenario)) ||
        waits?.localPersists) &&
      (history.scenario !== groupedChildrenAfterRejectedWrite ||
        (waits?.localPersists === true &&
          waits.group?.sourceValue === history.value + 3 &&
          waits.group.distinctFacades === true))
      ? [history.scenario]
      : []
  }
  if (isStandaloneFacadeWrite(history.scenario)) {
    const outcome = trace.find(
      ({ checkpoint }) => checkpoint === standaloneFacadeSettles,
    )?.value as { sourceValue?: number } | undefined
    const registered = trace.find(
      ({ checkpoint }) => checkpoint === lateStandaloneIndexRegisters,
    )?.value as
      | {
          initiallyUnindexed?: boolean
          localPersists?: boolean
          facadeReceipt?: { application?: string; acceptance?: string }
        }
      | undefined
    const enteredHold =
      registered?.initiallyUnindexed &&
      registered.localPersists &&
      registered.facadeReceipt?.acceptance === 'fulfilled' &&
      registered.facadeReceipt.application === 'pending'
    const suffixes = trace.filter(
      ({ checkpoint }) => checkpoint === afterImmediateStandalone,
    )
    const expectedSuffixes = immediateStandaloneSuffix(
      history.scenario,
    )?.suffixes
    const reachedSuffixes = expectedSuffixes?.every((targets, index) => {
      const observation = suffixes[index]?.value as
        { sourceValues?: Array<number> } | undefined
      return (
        observation?.sourceValues?.length === targets.length &&
        observation.sourceValues.every(
          (value) => value === history.value + 2 + index,
        )
      )
    })
    return singleFacadeIndexRan &&
      outcome?.sourceValue === history.value + 1 &&
      (!isLateStandaloneFacadeWrite(history.scenario) || enteredHold) &&
      (!expectedSuffixes || reachedSuffixes)
      ? [history.scenario]
      : []
  }
  const preparation = preparationHold(history.scenario)
  if (preparation) {
    const source = trace.find(
      ({ checkpoint }) => checkpoint === sourceHasCompleteResult,
    )?.value
    const expected = modelFacadeQueuePublication(history)[0]?.value
    const hold = trace.find(
      ({ checkpoint }) => checkpoint === secondFacadePersists,
    )?.value as { start?: string; secondPending?: boolean } | undefined
    return JSON.stringify(source) === JSON.stringify(expected) &&
      hold?.start === preparation.start &&
      hold.secondPending
      ? [history.scenario]
      : []
  }
  if (independentFacadeCrash(history.scenario)) {
    const held = trace.find(
      ({ checkpoint }) => checkpoint === earlierFacadeWriteIsHeld,
    )?.value as
      | { firstPending?: boolean; facadeReceipt?: { acceptance?: string } }
      | undefined
    const localCrash = trace.find(
      ({ checkpoint }) => checkpoint === facadeCrashesLocally,
    )?.value as { facadeHasOriginalCause?: boolean } | undefined
    const placement = trace.find(
      ({ checkpoint }) =>
        checkpoint === 'the ordinary index fails after its write',
    )?.value
    return held?.firstPending &&
      held.facadeReceipt?.acceptance === 'fulfilled' &&
      localCrash?.facadeHasOriginalCause &&
      placement === Boolean(history.indexFailurePlacement)
      ? [
          history.indexFailurePlacement
            ? `${history.scenario} after the index wrote`
            : history.scenario,
        ]
      : []
  }
  const witness = trace.find(
    (entry) =>
      entry.checkpoint === 'source applies while first facade persists',
  )?.value
  const expected = modelFacadeQueuePublication(history).find(
    (entry) =>
      entry.checkpoint === 'source applies while first facade persists',
  )?.value
  const predecessor = trace.find(
    (entry) => entry.checkpoint === 'earlier facade application settles',
  )?.value as { indexUpdateEntered?: boolean } | undefined
  const beforeRelease = trace.find(
    (entry) =>
      entry.checkpoint ===
      'root accepted while its earlier facade write is held',
  )?.value as { indexUpdateEntered?: boolean } | undefined
  const inserted = trace.find(
    (entry) =>
      entry.checkpoint === 'private child insertion holds the accepted root',
  )?.value as { sourceHasChild?: boolean } | undefined
  const retracted = trace.find(
    (entry) =>
      entry.checkpoint === 'private child retraction removes the root blocker',
  )?.value as
    { sourceHasChild?: boolean; facadeStillPersists?: boolean } | undefined
  const renewedHold = trace.find(
    (entry) =>
      entry.checkpoint === 'earlier write settles and a new facade hold starts',
  )?.value as
    { firstSettled?: boolean; facadeStillPersists?: boolean } | undefined
  const otherReleased = trace.find(
    ({ checkpoint }) => checkpoint === otherFacadeReleases,
  )?.value as { firstPending?: boolean; secondSettled?: boolean } | undefined
  return JSON.stringify(witness) === JSON.stringify(expected) &&
    ((history.scenario !== facadeDeltaCancels &&
      history.scenario !== facadeDeltaReturns) ||
      (inserted?.sourceHasChild === true &&
        retracted?.sourceHasChild === false &&
        retracted.facadeStillPersists === true)) &&
    (history.scenario !== facadeDeltaReturns ||
      (otherReleased?.firstPending === true &&
        otherReleased.secondSettled === true)) &&
    (history.scenario !== facadeBlocksAgain ||
      (renewedHold?.firstSettled === true &&
        renewedHold.facadeStillPersists === true)) &&
    ((history.scenario !== predecessorSucceeds &&
      history.scenario !== predecessorFails) ||
      (beforeRelease?.indexUpdateEntered === false &&
        predecessor?.indexUpdateEntered === true &&
        singleFacadeIndexRan))
    ? [history.scenario]
    : []
}

type SourceRow = {
  id: number
  group: number
  kind: 'parent' | 'child'
  value: number
}

// Use one or two source sync transactions and two different parent buckets. Subscribe
// directly to each facade as well as the root so a child-only split is public
// even when the root holds no row changes to announce.
export async function driveFacadeQueuePublication(
  {
    keyOffset,
    value,
    scenario,
    causeKind,
    indexFailurePlacement,
  }: FacadeQueuePublicationHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const reload = facadeReload(scenario)
  if (reload) return driveFacadeReload({ keyOffset, value }, reload, observe)
  const reentrantOffer = reentrantRootOffer(scenario)
  if (reentrantOffer)
    return driveReentrantRootOffer(
      { keyOffset, value, scenario: reentrantOffer },
      observe,
    )
  const readiness = facadeReadiness(scenario)
  if (readiness)
    return driveFacadeReadiness({ keyOffset, value }, readiness, observe)
  const retirement = failedFacadeRetirement(scenario)
  if (retirement)
    return driveFailedFacadeRetirement(
      { keyOffset, value, scenario: retirement },
      observe,
    )
  const failedGroup = failedGroupedPreparation(scenario)
  if (failedGroup)
    return driveFailedGroupedPreparation(
      { keyOffset, value, scenario: failedGroup, causeKind },
      observe,
    )
  const firstParent: SourceRow = {
    id: keyOffset + 1,
    group: 1,
    kind: 'parent',
    value: 0,
  }
  const secondParent: SourceRow = {
    id: keyOffset + 2,
    group: 2,
    kind: 'parent',
    value: 0,
  }
  const firstChild: SourceRow = {
    id: keyOffset + 3,
    group: 1,
    kind: 'child',
    value: 0,
  }
  const secondChild: SourceRow = {
    id: keyOffset + 4,
    group: 2,
    kind: 'child',
    value: 0,
  }
  const transientChild = { ...firstChild, id: keyOffset + 5, value: value + 3 }
  const groupedSuffix = scenario === groupedChildrenAfterRejectedWrite
  const thirdParent = { ...secondParent, id: keyOffset + 6, group: 3 }
  const thirdChild = { ...secondChild, id: keyOffset + 7, group: 3 }
  let sourceSync!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        sourceSync = params
        params.begin()
        for (const row of [
          firstParent,
          secondParent,
          firstChild,
          secondChild,
          ...(groupedSuffix ? [thirdParent, thirdChild] : []),
        ])
          params.write({ type: 'insert', value: row })
        params.commit()
        params.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: (row) => row.id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  const delayedRoot = scenario === facadeQueuePublicationCases[5]
  const singleFacadePredecessor =
    scenario === predecessorSucceeds || scenario === predecessorFails
  const standaloneFacade = isStandaloneFacadeWrite(scenario)
  const lateStandaloneIndex = isLateStandaloneFacadeWrite(scenario)
  const childAfterStandalone = isChildAfterStandaloneWrite(scenario)
  const immediateSuffix = immediateStandaloneSuffix(scenario)
  const fails =
    scenario === predecessorFails ||
    immediateStandaloneFails(scenario) ||
    scenario === lateStandaloneFacadeFails ||
    scenario === unrelatedChildAfterRejectedWrite ||
    scenario === heldUnrelatedChildAfterRejectedWrite ||
    scenario === optimisticChildAfterRejectedWrite ||
    groupedSuffix ||
    touchesFailedFacadeAfterStandaloneWrite(scenario)
  const returns = scenario === facadeDeltaReturns
  const cancels = scenario === facadeDeltaCancels || returns
  const reblocks = scenario === facadeBlocksAgain
  const crashesIndependently = independentFacadeCrash(scenario)
  const childOnlyPredecessor =
    singleFacadePredecessor || reblocks || crashesIndependently
  const preparation = preparationHold(scenario)
  const latePreparation = lateFacadePreparation(scenario)
  const installation = groupedFacadeInstall(scenario)
  const fault = new Error(
    crashesIndependently
      ? 'A later local facade mutation failed'
      : 'Earlier facade index application failed',
  )
  const classifyRejection = (error: unknown) =>
    error === fault ? 'original cause' : 'other rejection'
  const receipt = { acceptance: 'missing', application: 'missing' }
  const facadeReceipt = { acceptance: 'missing', application: 'missing' }
  const installerReceipts: Array<
    typeof receipt & { callbacksBeforeFulfillment: Array<Subscriber> | null }
  > = []
  const installerCallbackMarkers: Array<Subscriber> = []
  const trackReceipt = (
    verdict: typeof receipt,
    application: SyncAppliedReceipt,
    onFulfillment?: () => void,
  ) => {
    verdict.acceptance = 'pending'
    verdict.application = 'pending'
    void Promise.resolve(whenSyncAccepted(application)).then(
      () => {
        verdict.acceptance = 'fulfilled'
      },
      (error: unknown) => {
        verdict.acceptance = classifyRejection(error)
      },
    )
    void Promise.resolve(application).then(
      () => {
        verdict.application = 'fulfilled'
        onFulfillment?.()
      },
      (error: unknown) => {
        verdict.application = classifyRejection(error)
      },
    )
  }
  let trackInstallerReceipts = false
  let trackNextRoot = false
  let indexUpdateEntered = false
  let earlierIndexAttempts = 0
  let localIndexWrote = false
  let delayNext = false
  let forwardRoot: (() => void) | undefined
  let offeredAccepted = false
  const root = createCollection(
    delayedRoot ||
      childOnlyPredecessor ||
      childAfterStandalone ||
      cancels ||
      preparation ||
      latePreparation ||
      installation
      ? {
          ...options,
          utils: options.utils,
          sync: {
            ...options.sync,
            sync: (params) => {
              let writes: Array<() => void> = []
              return options.sync.sync({
                ...params,
                begin: (beginOptions) => {
                  if (delayedRoot) writes.push(() => params.begin(beginOptions))
                  else params.begin(beginOptions)
                },
                write: (message) => {
                  if (delayedRoot) writes.push(() => params.write(message))
                  else params.write(message)
                },
                commit: (signal) => {
                  const batch = writes
                  writes = []
                  const commit = () => {
                    for (const write of batch) write()
                    return params.commit(signal)
                  }
                  if (!delayNext) {
                    const application = commit()
                    if (trackInstallerReceipts) {
                      const verdict: (typeof installerReceipts)[number] = {
                        ...receipt,
                        callbacksBeforeFulfillment: null,
                      }
                      installerReceipts.push(verdict)
                      trackReceipt(verdict, application, () => {
                        verdict.callbacksBeforeFulfillment = [
                          ...installerCallbackMarkers,
                        ].sort()
                      })
                    }
                    if (trackNextRoot) {
                      trackNextRoot = false
                      trackReceipt(receipt, application)
                    }
                    return application
                  }
                  delayNext = false
                  const accepted = createDeferred<void>()
                  const applied = createDeferred<void>()
                  forwardRoot = () => {
                    forwardRoot = undefined
                    const receipt = commit()
                    void Promise.resolve(whenSyncAccepted(receipt)).then(() => {
                      offeredAccepted = true
                      accepted.resolve()
                    }, accepted.reject)
                    void Promise.resolve(receipt).then(
                      () => applied.resolve(),
                      applied.reject,
                    )
                  }
                  return withAcceptedReceipt(applied.promise, accepted.promise)
                },
              })
            },
          },
        }
      : options,
  )
  let settleMutation!: () => void
  const mutation = new Promise<void>((resolve) => {
    settleMutation = resolve
  })
  const local = createTransaction({
    autoCommit: false,
    mutationFn: () => mutation,
  })
  let settleSecond!: () => void
  const secondMutation = new Promise<void>((resolve) => {
    settleSecond = resolve
  })
  const secondLocal = createTransaction({
    autoCommit: false,
    mutationFn: () => secondMutation,
  })
  const twoHolds =
    scenario === 'both changed facades have persisting mutations' || returns
  const laterRoot =
    delayedRoot ||
    childOnlyPredecessor ||
    scenario === 'a root change follows blocked child-only output'
  let secondCommit: ReturnType<typeof secondLocal.commit> | undefined
  let committed: ReturnType<typeof local.commit> | undefined
  let stopRootCrash: (() => void) | undefined
  const subscriptions: Array<{ unsubscribe: () => void }> = []
  try {
    await root.preload()
    const first = root.get(firstParent.id)!.children
    const second = root.get(secondParent.id)!.children
    let observedStart: (typeof preparationHolds)[number]['start'] | undefined
    const startSecondHold = (
      collection: typeof second,
      key: number,
      optimistic = false,
    ) => {
      secondLocal.mutate(() =>
        collection.update(key, { optimistic }, (row: { value: number }) => {
          row.value = -2
        }),
      )
      secondCommit = secondLocal.commit()
    }
    const rootBase = () => root.base.get(secondParent.id)?.value
    const facadeBase = () =>
      first.base.get(firstChild.id)?.value as number | undefined
    const retainedBase = first.base
    let retainedIndex =
      singleFacadePredecessor ||
      (standaloneFacade && !lateStandaloneIndex) ||
      childAfterStandalone
        ? first.createIndex((row: { value: number }) => row.value, {
            indexType: BTreeIndex,
          })
        : undefined
    const readRetainedFacade = () => ({
      base: retainedBase.get(firstChild.id)?.value,
      row: first.get(firstChild.id)?.value,
      priorKeys: [...retainedIndex!.equalityLookup(0)],
      proposedKeys: [...retainedIndex!.equalityLookup(value + 1)],
    })
    const rootBaseAtCrash: Array<number | undefined> = []
    const facadeAtFailure: Array<
      [string, ReturnType<typeof readRetainedFacade>]
    > = []
    if (scenario === predecessorFails)
      stopRootCrash = root.on('status:crashed', () => {
        rootBaseAtCrash.push(rootBase())
      })
    if (scenario === predecessorFails) {
      for (const [name, collection] of [
        ['facade', first],
        ['root', root],
      ] as const) {
        const status = collection.on('status:crashed', () => {
          facadeAtFailure.push([`${name} status`, readRetainedFacade()])
        })
        const health = collection.on('health:change', () => {
          if (collection.health.error?.cause === fault)
            facadeAtFailure.push([`${name} health`, readRetainedFacade()])
        })
        subscriptions.push({ unsubscribe: status }, { unsubscribe: health })
      }
    }
    const registerApplicationIndex = () => {
      type FacadeRow = Pick<SourceRow, 'id' | 'value'>
      class ApplicationIndex extends BTreeIndex {
        override update(
          key: string | number,
          previous: FacadeRow,
          next: FacadeRow,
        ) {
          if (crashesIndependently && next.value === -3) {
            if (indexFailurePlacement) {
              super.update(key, previous, next)
              localIndexWrote = true
            }
            throw fault
          }
          if (next.value === value + 1) {
            indexUpdateEntered = true
            earlierIndexAttempts++
            if (
              retainedIndex &&
              (earlierIndexAttempts === 1 || !immediateSuffix)
            )
              observe(preparingSingleFacade, readRetainedFacade())
            if (fails) throw fault
          }
          super.update(key, previous, next)
          if (
            next.value === value + 1 &&
            preparation?.start === 'during facade index update' &&
            !secondCommit
          ) {
            // The ordinary index update runs while the first facade installs
            // its source write. Start a public mutation on the second facade
            // before the adapter reaches its sync transaction.
            startSecondHold(second, secondChild.id, preparation.optimistic)
            observedStart = 'during facade index update'
          }
        }
      }
      return first.createIndex((row: FacadeRow) => row.value, {
        indexType: ApplicationIndex,
      })
    }
    if (retainedIndex || crashesIndependently || preparation)
      registerApplicationIndex()
    const getBase = () =>
      [
        root.base.get(secondParent.id)!.value,
        first.base.get(firstChild.id)!.value,
        second.base.get(secondChild.id)!.value,
      ] as const
    const getRows = () =>
      [
        root.get(secondParent.id)!.value,
        first.get(firstChild.id)!.value,
        second.get(secondChild.id)!.value,
      ] as const
    const events: Array<Event> = []
    const standaloneChanges: Array<FacadeChange> = []
    const standaloneIndexAtPublication: Array<ReturnType<
      typeof readRetainedFacade
    > | null> = []
    const installerSuccessCallbacks: Array<GroupedCallback> = []
    const copyRows = (rows: Iterable<FacadeChange['value']>) =>
      [...rows].map(({ id, value: rowValue }) => ({ id, value: rowValue }))
    const record =
      (subscriber: Subscriber) =>
      (
        changes: ReadonlyArray<{
          type: string
          key: string | number
          value: Pick<SourceRow, 'id' | 'value'>
          previousValue?: Pick<SourceRow, 'id' | 'value'>
        }>,
      ) => {
        if (installation) {
          installerSuccessCallbacks.push({
            subscriber,
            changes: changes.map(
              ({ type, key, value: row, previousValue }) => ({
                type,
                key,
                value: { id: row.id, value: row.value },
                previousValue: previousValue && {
                  id: previousValue.id,
                  value: previousValue.value,
                },
              }),
            ),
            base: {
              root: copyRows(root.base.values()),
              'first facade': copyRows(first.base.values()),
              'second facade': copyRows(second.base.values()),
            },
            rows: {
              root: copyRows(root.values()),
              'first facade': copyRows(first.values()),
              'second facade': copyRows(second.values()),
            },
          })
          // A receipt resolved before this callback queues its already-attached
          // reaction before this marker, even on the same synchronous stack.
          queueMicrotask(() => installerCallbackMarkers.push(subscriber))
          return
        }
        if (standaloneFacade && subscriber === 'first facade') {
          if (lateStandaloneIndex)
            standaloneIndexAtPublication.push(
              retainedIndex ? readRetainedFacade() : null,
            )
          for (const { type, key, value: row, previousValue } of changes)
            standaloneChanges.push({
              type,
              key,
              value: { id: row.id, value: row.value },
              previousValue: previousValue && {
                id: previousValue.id,
                value: previousValue.value,
              },
            })
        }
        events.push({
          subscriber,
          values: changes.map(({ value: row }) => row.value),
          base: getBase(),
          rows: getRows(),
        })
      }
    subscriptions.push(
      root.subscribeChanges(record('root'), { includeInitialState: false }),
    )
    const recordFirst = record('first facade')
    subscriptions.push(
      first.subscribeChanges(
        (changes: Parameters<typeof recordFirst>[0]) => {
          recordFirst(changes)
          if (
            reblocks &&
            changes.some(({ value: row }) => row.value === value + 1)
          ) {
            // Start the new hold synchronously in the predecessor's callback,
            // before any queued root resume can apply the later graph result.
            startSecondHold(first, firstChild.id)
          }
        },
        { includeInitialState: false },
      ),
    )
    subscriptions.push(
      second.subscribeChanges(record('second facade'), {
        includeInitialState: false,
      }),
    )
    const snapshot = () => ({
      base: getBase(),
      rows: getRows(),
      events: events
        .slice()
        .sort((left, right) => left.subscriber.localeCompare(right.subscriber)),
    })

    if (childAfterStandalone) {
      local.mutate(() =>
        first.update(firstChild.id, { optimistic: false }, (row: SourceRow) => {
          row.value = -1
        }),
      )
      committed = local.commit()
      trackNextRoot = true
      const writeChild = async (
        row: SourceRow,
        next: number,
        peer?: SourceRow,
      ) => {
        sourceSync.begin()
        sourceSync.write({ type: 'update', value: { ...row, value: next } })
        if (peer)
          sourceSync.write({
            type: 'update',
            value: { ...peer, value: next + 1 },
          })
        await sourceSync.commit()
      }
      await writeChild(firstChild, value + 1)
      // The facade's own adapter is internal. Observe the exact applied
      // Promise for this single queued write without changing its schedule.
      const held: Promise<void> | undefined =
        first._state.pendingSyncedTransactions[0]?.applied.promise
      if (held) trackReceipt(facadeReceipt, held)
      await Promise.resolve()
      observe(standaloneWriteHeld, {
        localPersists: local.state === 'persisting',
        sourceValue: source.base.get(firstChild.id)?.value,
        facadeReceipt: { ...facadeReceipt },
        rootReceipt: { ...receipt },
        publication: snapshot(),
      })
      settleMutation()
      await committed.catch((error: unknown) => {
        if (!fails || error !== fault) throw error
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(standaloneWriteFinished, {
        facadeReceipt: { ...facadeReceipt },
        facadeStatus: first.status,
        facadeHasOriginalCause: first.health.error?.cause === fault,
        rootStatus: root.status,
        rootReceipt: { ...receipt },
        publication: snapshot(),
      })
      events.length = 0
      const third = groupedSuffix
        ? root.get(thirdParent.id)!.children
        : undefined
      const pairRows = () => [
        second.base.get(secondChild.id)?.value as number | undefined,
        third?.base.get(thirdChild.id)?.value as number | undefined,
      ]
      const pairCallbacks: Array<
        [string, Array<number>, ReturnType<typeof pairRows>]
      > = []
      if (third) {
        for (const [name, facade] of [
          ['second', second],
          ['third', third],
        ] as const)
          subscriptions.push(
            facade.subscribeChanges(
              (changes: ReadonlyArray<{ value: { value: number } }>) => {
                pairCallbacks.push([
                  name,
                  changes.map(({ value: row }) => row.value),
                  pairRows(),
                ])
              },
              { includeInitialState: false },
            ),
          )
      }
      const suffixGroup = () =>
        third
          ? {
              sourceValue: source.base.get(thirdChild.id)?.value,
              distinctFacades: second !== third && first !== third,
              rows: pairRows(),
              callbacks: [...pairCallbacks].sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            }
          : undefined
      const nextChild = touchesFailedFacadeAfterStandaloneWrite(scenario)
        ? firstChild
        : secondChild
      const optimistic = optimisticChildAfterStandaloneWrite(scenario)
      const waitsForNextFacade =
        optimistic ||
        groupedSuffix ||
        scenario === heldUnrelatedChildAfterRejectedWrite
      if (waitsForNextFacade) startSecondHold(second, nextChild.id, optimistic)
      let sourceResult = 'fulfilled'
      const affectedPeer =
        scenario === sameGroupAfterRejectedWrite
          ? secondChild
          : groupedSuffix
            ? thirdChild
            : undefined
      try {
        await writeChild(nextChild, value + 2, affectedPeer)
      } catch (error) {
        sourceResult = classifyRejection(error)
      }
      if (waitsForNextFacade) {
        observe(laterFacadePersists, {
          localPersists: secondLocal.state === 'persisting',
          sourceValue: source.base.get(nextChild.id)?.value,
          sourceResult,
          publication: snapshot(),
          group: suffixGroup(),
        })
        settleSecond()
        await secondCommit
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(laterChildWriteFinished, {
        sourceValue: source.base.get(nextChild.id)?.value,
        peerSourceValue:
          scenario === sameGroupAfterRejectedWrite
            ? source.base.get(secondChild.id)?.value
            : undefined,
        sourceResult,
        facadeReceipt: { ...facadeReceipt },
        rootStatus: root.status,
        rootReceipt: { ...receipt },
        publication: snapshot(),
        group: suffixGroup(),
      })
      return
    }

    if (installation) {
      const { rootOffers, faultyFacade } = installation
      const attempts: Array<string> = []
      type FacadeRow = Pick<SourceRow, 'id' | 'value'>
      const installIndex = (
        facade: typeof first,
        subscriber: 'first facade' | 'second facade',
      ) => {
        class PublicationIndex extends BTreeIndex {
          protected override installPublicationDraft(draft: this): void {
            attempts.push(subscriber)
            const throws = subscriber === faultyFacade
            // This deliberately violates the installation contract, both
            // before and after adopting the prepared index storage.
            if (!throws || keyOffset % 2 === 0)
              super.installPublicationDraft(draft)
            if (throws) throw fault
          }
        }
        facade.createIndex((row: FacadeRow) => row.value, {
          indexType: PublicationIndex,
        })
      }
      installIndex(first, 'first facade')
      installIndex(second, 'second facade')
      const failedFacade =
        faultyFacade === 'first facade' ? first : faultyFacade ? second : null
      stopRootCrash = root.on('status:crashed', () => {
        rootBaseAtCrash.push(rootBase())
      })
      const reportBeforeInstall = () =>
        observe(beforeFacadeInstall, {
          receipts: installerReceipts.map((verdict) => ({ ...verdict })),
          successCallbacks: [...installerSuccessCallbacks],
        })
      if (rootOffers) {
        local.mutate(() =>
          root.update(secondParent.id, { optimistic: false }, (row) => {
            row.value = -1
          }),
        )
        committed = local.commit()
        void committed.catch(() => {})
        trackInstallerReceipts = true
      } else reportBeforeInstall()

      let sourceFailure: string | null = null
      for (let offer = 0; offer < Math.max(rootOffers, 1); offer++) {
        sourceSync.begin()
        if (rootOffers)
          sourceSync.write({
            type: 'update',
            value: { ...secondParent, value: value + offer },
          })
        for (const [index, child] of [firstChild, secondChild].entries()) {
          sourceSync.write({
            type: 'update',
            value: { ...child, value: value + offer + index + 1 },
          })
        }
        try {
          await sourceSync.commit()
        } catch (error) {
          sourceFailure = classifyRejection(error)
        }
      }
      if (rootOffers) {
        reportBeforeInstall()
        settleMutation()
        await committed?.catch(() => {})
      }
      await Promise.resolve()
      observe(facadeInstallOutcome, {
        receipts: installerReceipts.map((verdict) => ({ ...verdict })),
        rootStatus: root.status,
        rootHasOriginalCause: root.health.error?.cause === fault,
        rootBase: rootBase(),
        rootBaseAtCrash: [...rootBaseAtCrash],
        failedFacadeStatus: failedFacade?.status ?? null,
        failedFacadeHasOriginalCause:
          failedFacade?.health.error?.cause === fault,
        sourceFailure,
        successCallbacks: installerSuccessCallbacks
          .slice()
          .sort((left, right) =>
            left.subscriber.localeCompare(right.subscriber),
          ),
      })
      const groupAttempts = [...attempts]
      if (faultyFacade && !rootOffers) {
        // The failed child-only group cannot leave the healthy facade's
        // delivery deferred. This new write only affects that facade.
        const [facade, child] =
          faultyFacade === 'first facade'
            ? [second, secondChild]
            : [first, firstChild]
        installerSuccessCallbacks.length = 0
        sourceSync.begin()
        sourceSync.write({
          type: 'update',
          value: { ...child, value: value + 10 },
        })
        await sourceSync.commit()
        observe(healthyFacadePublishes, {
          value: facade.base.get(child.id)?.value,
          successCallbacks: installerSuccessCallbacks.map(
            ({ subscriber }) => subscriber,
          ),
        })
      }
      observe(facadeInstallAttempts, groupAttempts)
      return
    }

    if (latePreparation) {
      const { rootOutput, persists } = latePreparation
      type FacadeRow = Pick<SourceRow, 'id' | 'value'>
      // Author the mutation before preparation. Starting persistence later
      // changes eligibility without changing the earlier facade's row plan.
      local.mutate(() =>
        first.update(firstChild.id, { optimistic: false }, (row: FacadeRow) => {
          row.value = -1
        }),
      )
      let earlierIndexPrepared = false
      let laterIndex: ReturnType<typeof second.createIndex> | undefined
      let laterIndexPrepared = false
      const readLaterIndex = () =>
        laterIndex
          ? {
              priorKeys: [...laterIndex.equalityLookup(0)],
              proposedKeys: [...laterIndex.equalityLookup(value + 2)],
            }
          : null
      const indexAtPublication: Array<ReturnType<typeof readLaterIndex>> = []
      subscriptions.push(
        second.subscribeChanges(
          () => indexAtPublication.push(readLaterIndex()),
          { includeInitialState: false },
        ),
      )
      class FirstIndex extends BTreeIndex {
        override update(
          key: string | number,
          previous: FacadeRow,
          next: FacadeRow,
        ) {
          if (next.value === value + 1) earlierIndexPrepared = true
          super.update(key, previous, next)
        }
      }
      class LaterIndex extends BTreeIndex {
        override update(
          key: string | number,
          previous: FacadeRow,
          next: FacadeRow,
        ) {
          if (!laterIndexPrepared && next.value === value + 2) {
            laterIndexPrepared = true
            const mutationBefore = local.state
            if (persists) committed = local.commit()
            observe(laterIndexPrepares, {
              earlierIndexPrepared,
              mutationBefore,
              mutationAfter: local.state,
              publication: snapshot(),
              index: readLaterIndex(),
            })
          }
          super.update(key, previous, next)
        }
      }
      const registrationValue = rootOutput ? value : value + 2
      class IndexThatRegistersLater extends BTreeIndex {
        override update(
          key: string | number,
          previous: FacadeRow,
          next: FacadeRow,
        ) {
          if (!laterIndex && next.value === registrationValue) {
            laterIndex = second.createIndex((row: FacadeRow) => row.value, {
              indexType: LaterIndex,
            })
          }
          super.update(key, previous, next)
        }
      }
      first.createIndex((row: FacadeRow) => row.value, {
        indexType: FirstIndex,
      })
      // A new index can first enter preparation after the first facade
      // refreshed. Register it from the root's index for root-bearing output,
      // or from the later facade's own initial preparation for child-only output.
      const registersLater = rootOutput ? root : second
      registersLater.createIndex((row: FacadeRow) => row.value, {
        indexType: IndexThatRegistersLater,
      })
      trackNextRoot = rootOutput
      sourceSync.begin()
      if (rootOutput)
        sourceSync.write({ type: 'update', value: { ...secondParent, value } })
      for (const row of [
        { ...firstChild, value: value + 1 },
        { ...secondChild, value: value + 2 },
      ]) {
        sourceSync.write({ type: 'update', value: row })
      }
      await sourceSync.commit()
      observe(afterLaterIndex, {
        ...receipt,
        publication: snapshot(),
        indexAtPublication: [...indexAtPublication],
      })
      settleMutation()
      await committed
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(afterFacadePersistence, {
        ...receipt,
        publication: snapshot(),
        indexAtPublication: [...indexAtPublication],
      })
      return
    }

    if (standaloneFacade) {
      const crashReads: Array<ReturnType<typeof readRetainedFacade>> = []
      subscriptions.push({
        unsubscribe: first.on('status:crashed', () => {
          crashReads.push(readRetainedFacade())
        }),
      })
      if (lateStandaloneIndex) {
        local.mutate(() =>
          first.update(
            firstChild.id,
            { optimistic: false },
            (row: SourceRow) => {
              row.value = -1
            },
          ),
        )
        committed = local.commit()
      }
      sourceSync.begin()
      sourceSync.write({
        type: 'update',
        value: { ...firstChild, value: value + 1 },
      })
      let sourceResult = 'fulfilled'
      try {
        await sourceSync.commit()
      } catch (error) {
        if (error !== fault) throw error
        sourceResult = classifyRejection(error)
      }
      if (lateStandaloneIndex) {
        const held = first._state.pendingSyncedTransactions[0]?.applied.promise
        if (held) trackReceipt(facadeReceipt, held)
        await Promise.resolve()
        const initiallyUnindexed = first.indexes.size === 0
        retainedIndex = registerApplicationIndex()
        observe(lateStandaloneIndexRegisters, {
          initiallyUnindexed,
          localPersists: local.state === 'persisting',
          facadeReceipt: { ...facadeReceipt },
          publication: snapshot(),
          retained: readRetainedFacade(),
        })
        settleMutation()
        await committed?.catch((error: unknown) => {
          if (!fails || error !== fault) throw error
        })
        await Promise.resolve()
      }
      observe(standaloneFacadeSettles, {
        sourceValue: source.base.get(firstChild.id)?.value,
        sourceResult: immediateSuffix ? sourceResult : undefined,
        status: first.status,
        originalCause: first.health.error?.cause === fault,
        ...(lateStandaloneIndex
          ? {
              facadeReceipt: { ...facadeReceipt },
              indexAtPublication: [...standaloneIndexAtPublication],
            }
          : {}),
        retained: readRetainedFacade(),
        publication: snapshot(),
        changes: [...standaloneChanges],
        crashReads,
      })
      for (const [index, targets] of (
        immediateSuffix?.suffixes ?? []
      ).entries()) {
        events.length = 0
        const rows = targets.map((target) =>
          target === 'first facade' ? firstChild : secondChild,
        )
        sourceSync.begin()
        for (const row of rows)
          sourceSync.write({
            type: 'update',
            value: { ...row, value: value + 2 + index },
          })
        sourceResult = 'fulfilled'
        try {
          await sourceSync.commit()
        } catch (error) {
          sourceResult = classifyRejection(error)
        }
        await Promise.resolve()
        observe(afterImmediateStandalone, {
          sourceValues: rows.map(({ id }) => source.base.get(id)?.value),
          sourceResult,
          earlierIndexAttempts,
          rootStatus: root.status,
          facadeStatus: first.status,
          originalCause: first.health.error?.cause === fault,
          publication: snapshot(),
        })
      }
      return
    }

    if (!preparation || preparation.firstPending) {
      local.mutate(() =>
        first.update(
          firstChild.id,
          { optimistic: false },
          (row: { value: number }) => {
            row.value = -1
          },
        ),
      )
      committed = local.commit()
    }
    if (twoHolds || preparation?.start === 'before source write') {
      startSecondHold(second, secondChild.id, preparation?.optimistic)
      observedStart = 'before source write'
    }
    trackNextRoot = cancels || preparation !== undefined
    sourceSync.begin()
    if (
      !laterRoot &&
      scenario !== 'two changed facades with child-only output' &&
      preparation?.rootOutput !== false
    )
      sourceSync.write({ type: 'update', value: { ...secondParent, value } })
    if (cancels) sourceSync.write({ type: 'insert', value: transientChild })
    else if (scenario !== 'a persisting facade outside the graph update')
      sourceSync.write({
        type: 'update',
        value: { ...firstChild, value: value + 1 },
      })
    if (!childOnlyPredecessor && scenario !== facadeDeltaCancels)
      sourceSync.write({
        type: 'update',
        value: { ...secondChild, value: value + 2 },
      })
    await sourceSync.commit()
    if (preparation) {
      observe(sourceHasCompleteResult, {
        distinctFacades: first !== second,
        firstPending: local.state === 'persisting',
        values: [
          source.base.get(secondParent.id)!.value,
          source.base.get(firstChild.id)!.value,
          source.base.get(secondChild.id)!.value,
        ],
      })
      settleMutation()
      await committed
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(secondFacadePersists, {
        start: observedStart,
        ...receipt,
        secondPending: secondLocal.state === 'persisting',
        earlyIndexUpdate:
          preparation.start === 'before source write'
            ? indexUpdateEntered
            : undefined,
        publication: snapshot(),
      })
      settleSecond()
      await secondCommit
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(secondFacadeReleases, { ...receipt, publication: snapshot() })
      return
    }
    if (singleFacadePredecessor || crashesIndependently) {
      // Facades install their own sync adapter. Retain the exact Promise core
      // returned for the one earlier write while its application is held.
      const heldReceipt: Promise<void> | undefined =
        first._state.pendingSyncedTransactions[0]?.applied.promise
      if (heldReceipt) {
        facadeReceipt.acceptance = 'pending'
        facadeReceipt.application = 'pending'
        void Promise.resolve(whenSyncAccepted(heldReceipt)).then(
          () => {
            facadeReceipt.acceptance = 'fulfilled'
          },
          (error: unknown) => {
            facadeReceipt.acceptance = classifyRejection(error)
          },
        )
        void heldReceipt.then(
          () => {
            facadeReceipt.application = 'fulfilled'
          },
          (error: unknown) => {
            facadeReceipt.application = classifyRejection(error)
          },
        )
      }
    }
    if (crashesIndependently) {
      await Promise.resolve()
      observe(earlierFacadeWriteIsHeld, {
        firstPending: local.state === 'persisting',
        facadeReceipt: { ...facadeReceipt },
        publication: snapshot(),
      })
      settleMutation()
      await committed
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(earlierFacadeWriteApplies, {
        facadeReceipt: { ...facadeReceipt },
        publication: snapshot(),
      })
      events.length = 0
      if (scenario === facadeCrashesAfterInterveningRoot) {
        sourceSync.begin()
        sourceSync.write({
          type: 'update',
          value: { ...secondParent, value: value + 3 },
        })
        await sourceSync.commit()
        observe(interveningRootApplies, snapshot())
      }
      const localFailure = createTransaction({
        autoCommit: false,
        mutationFn: async () => {},
      })
      let mutation:
        | { kind: 'fulfilled' }
        | { kind: 'direct'; original: boolean }
        | {
            kind: 'aggregate'
            causeOriginal: boolean
            errors: Array<{ original: boolean; name: string; message: string }>
          }
        | { kind: 'other rejection'; name: string; message: string } = {
        kind: 'fulfilled',
      }
      try {
        localFailure.mutate(() =>
          first.update(
            firstChild.id,
            { optimistic: true },
            (row: { value: number }) => {
              row.value = -3
            },
          ),
        )
      } catch (error) {
        const describe = (part: unknown) => ({
          original: Object.is(part, fault),
          name: part instanceof Error ? part.name : typeof part,
          message: part instanceof Error ? part.message : String(part),
        })
        mutation =
          error === fault
            ? { kind: 'direct', original: true }
            : error instanceof AggregateError
              ? {
                  kind: 'aggregate',
                  causeOriginal: Object.is(error.cause, fault),
                  errors: error.errors.map(describe),
                }
              : { kind: 'other rejection', ...describe(error) }
      }
      observe(facadeCrashesLocally, {
        mutation,
        facadeStatus: first.status,
        facadeHasOriginalCause: first.health.error?.cause === fault,
        facadeReceipt: { ...facadeReceipt },
        rootStatus: root.status,
        base: getBase(),
      })
      events.length = 0
      trackNextRoot = true
      sourceSync.begin()
      sourceSync.write({ type: 'update', value: { ...secondParent, value } })
      sourceSync.write({
        type: 'update',
        value: { ...secondChild, value: value + 2 },
      })
      let sourceResult = 'fulfilled'
      try {
        await sourceSync.commit()
      } catch (error) {
        sourceResult = classifyRejection(error)
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(unrelatedResultApplies, {
        source: sourceResult,
        rootStatus: root.status,
        rootHasOriginalCause: root.health.error?.cause === fault,
        receipt: { ...receipt },
        publication: snapshot(),
      })
      observe('the ordinary index fails after its write', localIndexWrote)
      return
    }
    if (laterRoot) {
      observe('before later root source write', snapshot())
      delayNext = delayedRoot
      trackNextRoot = childOnlyPredecessor
      sourceSync.begin()
      sourceSync.write({ type: 'update', value: { ...secondParent, value } })
      if (reblocks)
        sourceSync.write({
          type: 'update',
          value: { ...firstChild, value: value + 2 },
        })
      await sourceSync.commit()
    }
    observe('source applies while first facade persists', {
      distinctFacades: first !== second,
      pending: local.state === 'persisting',
      secondPending: secondLocal.state === 'persisting',
      values: [
        source.base.get(secondParent.id)!.value,
        source.base.get(firstChild.id)!.value,
        source.base.get(secondChild.id)!.value,
      ],
    })
    observe('first facade still persists', snapshot())
    if (cancels) {
      const childMembership = () => ({
        sourceHasChild: source.base.has(transientChild.id),
        facadeHasChild:
          first.base.has(transientChild.id) || first.has(transientChild.id),
      })
      observe('private child insertion holds the accepted root', {
        ...receipt,
        ...childMembership(),
      })
      sourceSync.begin()
      sourceSync.write({ type: 'delete', key: transientChild.id })
      await sourceSync.commit()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe('private child retraction removes the root blocker', {
        ...receipt,
        ...childMembership(),
        facadeStillPersists: local.state === 'persisting',
        publication: snapshot(),
      })
      if (returns) {
        sourceSync.begin()
        sourceSync.write({
          type: 'update',
          value: { ...firstChild, value: value + 1 },
        })
        await sourceSync.commit()
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        settleSecond()
        await secondCommit
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        observe(otherFacadeReleases, {
          ...receipt,
          firstPending: local.state === 'persisting',
          secondSettled: secondLocal.state === 'completed',
          sourceFirstValue: source.base.get(firstChild.id)?.value,
          publication: snapshot(),
        })
      }
    }
    if (singleFacadePredecessor)
      observe('root accepted while its earlier facade write is held', {
        ...receipt,
        facadeReceipt: { ...facadeReceipt },
        indexUpdateEntered,
      })

    settleMutation()
    if (fails) {
      await committed?.catch((error: unknown) => {
        if (error !== fault) throw error
      })
    } else await committed
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    if (returns)
      observe('the returned facade write releases the same receipt', {
        ...receipt,
      })
    if (reblocks) {
      observe('earlier write settles and a new facade hold starts', {
        ...receipt,
        firstSettled: local.state === 'completed',
        facadeStillPersists: secondLocal.state === 'persisting',
        publication: snapshot(),
      })
      settleSecond()
      await secondCommit
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe('new facade hold releases the same root receipt', { ...receipt })
    }
    if (singleFacadePredecessor) {
      observe('earlier facade application settles', {
        indexUpdateEntered,
        rootStatus: root.status,
        rootHasOriginalCause: root.health.error?.cause === fault,
        rootBase: rootBase(),
        rootBaseAtCrash: fails ? [...rootBaseAtCrash] : undefined,
        facadeStatus: first.status,
        facadeHasOriginalCause: first.health.error?.cause === fault,
        facadeBase: facadeBase(),
        facadeAtFailure: fails
          ? [...facadeAtFailure].sort(([left], [right]) =>
              left.localeCompare(right),
            )
          : undefined,
        retainedFacade: readRetainedFacade(),
        facadeReceipt: { ...facadeReceipt },
        receipt: { ...receipt },
        failedGroupEvents: fails ? [...events] : undefined,
      })
      if (fails) return
    }
    if (twoHolds && !returns) {
      observe('second facade still persists', snapshot())
      settleSecond()
      await secondCommit
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    if (delayedRoot) {
      observe('eligible child-only result before later root acceptance', {
        accepted: offeredAccepted,
        publication: snapshot(),
      })
      forwardRoot?.()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    observe('facade mutations settled', snapshot())
    if (scenario === predecessorSucceeds) {
      events.length = 0
      sourceSync.begin()
      sourceSync.write({
        type: 'update',
        value: { ...firstChild, value: value + 3 },
      })
      await sourceSync.commit()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe(childAfterRoot, snapshot())
    }
  } finally {
    settleMutation()
    settleSecond()
    await committed?.catch(() => {})
    await secondCommit?.catch(() => {})
    if (latePreparation && local.state === 'pending') local.rollback()
    stopRootCrash?.()
    for (const subscription of subscriptions) subscription.unsubscribe()
    await root.cleanup()
    await source.cleanup()
  }
}
