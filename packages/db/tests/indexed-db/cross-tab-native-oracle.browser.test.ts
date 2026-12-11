/**
 * The authored cross-tab ledger predicts public rows, raw publications, and
 * Collection status after each operation. The native receiving path opens
 * independent same-origin pages against the actual IndexedDB adapter. The
 * Playwright witness uses the same grammar and judgment.
 *
 * Every generated history reaches all three engines. The fixed and fresh
 * campaigns each retain ten histories per engine, with seed 1179 for the
 * fixed campaign. The recorder also retains the original engine, law,
 * checkpoint, and reached premises while the framework shrinks a failure.
 */
import { beforeEach } from 'vitest'
import {
  nativeHistory,
  nativeHistoryRun,
} from '../../e2e/indexed-db/cross-tab-native-history-oracle'
import {
  nativeOrderedLocalUpdate,
  nativeReceiverAbort,
  nativeReloadReadiness,
  nativeStartupPublications,
  nativeUnversionedUpdate,
  nativeWholeRowOmission,
} from '../../e2e/indexed-db/cross-tab-native-publication-oracle'
import {
  nativeAdmittedWrite,
  nativeHeldInsert,
  nativeOverlap,
  nativeRetirementKinds,
  nativeRetirementReasons,
} from '../../e2e/indexed-db/cross-tab-native-settlement-oracle'
import { nativeCampaignReceipt } from '../native-campaign-receipt'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter'
import {
  oracleProperty,
  oracleReplayRequested,
  violation,
} from '../oracle-config'
import { campaignFailure, createCampaignRecorder } from './campaign'
import { OracleMismatch } from './cross-tab-oracle'
import { nativeEngines, withNativePages } from './native-browser-receiver'
import type { NativeStep } from '../../e2e/indexed-db/cross-tab-native-history-oracle'
import type { NativeRetirementHistory } from '../../e2e/indexed-db/cross-tab-native-settlement-oracle'
import type { NativeEngine } from './native-browser-receiver'

const property = 'indexeddb.browser-native-history'
const runs = 10
const states = nativeEngines.map((engine) => `${engine} native pages`)
const law = {
  statement:
    'Each authored native cross-tab operation agrees with the durable ledger and every publication reflects whole effects at its existing event and status checkpoints.',
  authority:
    'Public IndexedDB and Collection publication contracts and the authored cross-tab model in cross-tab-oracle.ts.',
  limits:
    'Two pages and zero to eight authored writes, clears, imports, disjoint parallel writes and reloads. Each step retains the native witness checkpoints; arbitrary concurrent same-key writing is outside this grammar.',
}

function atEngine(engine: NativeEngine, error: unknown): never {
  let primary = error
  while (primary instanceof AggregateError && primary.cause !== undefined)
    primary = primary.cause
  if (!(primary instanceof OracleMismatch)) throw error
  const signature = campaignFailure(error)
  const failure = new OracleMismatch(
    signature.law,
    `${engine}: ${signature.checkpoint}`,
    signature.expected,
    signature.actual,
  )
  failure.cause = error
  throw failure
}

function rejectNative(engine: NativeEngine, error: unknown): never {
  try {
    atEngine(engine, error)
  } catch (observed) {
    if (!(observed instanceof OracleMismatch)) throw observed
    rejectAt(observed.checkpoint, observed)
  }
}

let recorder: ReturnType<typeof createCampaignRecorder<Array<NativeStep>>>
let reached: Set<string>
let replayCalls: number

beforeEach(() => {
  replayCalls = 0
  recorder = createCampaignRecorder(
    'native-cross-tab',
    nativeHistory,
    async (steps, receipt) => {
      const failures: Array<{ engine: NativeEngine; error: unknown }> = []
      for (const engine of nativeEngines) {
        const premises = new Set<string>()
        try {
          await withNativePages(engine, (context, events, database) =>
            nativeHistoryRun(context, events, database, steps, premises),
          )
        } catch (error) {
          failures.push({ engine, error })
        } finally {
          if (premises.has('native pages')) {
            const state = `${engine} native pages`
            receipt.reach.add(state)
            reached.add(state)
          }
        }
      }
      const failure = failures[0]
      if (failure) atEngine(failure.engine, failure.error)
    },
  )
})

// A finite placement history uses the same authored local/peer rows and
// independent comparison as the original PW witness. The split control runs
// the actual browser receiver and must fail the retained publication cut.
const settlementId = 'indexeddb.browser-native-settlement'
const settlementLaw = {
  statement:
    'Native incoming replacement publications preserve pending local intent, and an ordered local settlement leaves the legally surviving row in both tabs and durable restore.',
  authority:
    'The public Collection optimistic settlement and replacement contracts and the independent native CrossTab publication model.',
  limits:
    'Two same-origin pages, one held same-key intent, and ordered peer persistence followed by confirmation or rollback. The overlapping replacement fixture observes two real native reads and retains its publications across the original page close.',
}
const settlements = ['overlap', 'confirm', 'rollback'] as const
type SettlementHistory = {
  engine: NativeEngine
  settlement: (typeof settlements)[number]
}
const settlementState = ({ engine, settlement }: SettlementHistory) =>
  `${engine}: ${settlement}`
const settlementCases = nativeEngines.flatMap((engine) =>
  settlements.map((settlement) => ({ engine, settlement })),
)
const settling = (
  plan: SettlementHistory,
  observe: (checkpoint: string, value: unknown) => void,
  split = false,
) =>
  recordAssertionJudgment(settlementLaw.statement, plan, observe, async () => {
    try {
      await withNativePages(plan.engine, async (context, events, database) => {
        if (plan.settlement === 'overlap')
          await nativeOverlap(context, events, database, split, true)
        else
          await nativeHeldInsert(
            context,
            database,
            plan.settlement === 'confirm',
          )
      })
      observe('reach', settlementState(plan))
    } catch (error) {
      rejectNative(plan.engine, error)
    }
  })

oracleProperty<SettlementHistory, ReturnType<typeof recordedAssertionJudgment>>(
  {
    id: settlementId,
    timeout: 120_000,
    law: settlementLaw,
    owns: [
      'src/collection/state.ts#CollectionStateManager.commitPendingTransactions',
      'src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch',
      'src/indexed-db.ts#createIndexedDB',
      'src/indexed-db.ts#indexedDBCollectionOptions',
    ],
    histories: {
      enumerated: settlementCases,
      states: settlementCases.map(settlementState),
    },
    label: settlementState,
    resolve: (history) => ({ ...history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) => settling(plan, observe),
    check: forwardAssertionJudgment,
    calibrations: nativeEngines.map((engine) => ({
      name: `${engine} rejects the split native replacement after page close`,
      law: settlementLaw.statement,
      difference: 'native replacement publication 0',
      history: {
        enumerated: settlementState({ engine, settlement: 'overlap' }),
      },
      driver: (plan, observe) => settling(plan, observe, true),
    })),
  },
)

// The administrative actor and native transaction determine the receipt.
// Only an accepted transaction can change the retained public/durable rows.
const retirementId = 'indexeddb.browser-native-admitted-write'
const retirementLaw = {
  statement:
    'An admitted native write settles from its transaction result and retains the crashed status; its caller-time, public, and raw durable rows agree.',
  authority:
    'The accepted-sync-transaction and crash contracts, and the IndexedDB finish policy in tests/indexed-db/ORACLE.md.',
  limits:
    'The existing explicit, upgrade, and delete closure matrix crossed with five write forms and native transaction acceptance or abort, on each of the three engines.',
}
type RetirementHistory = NativeRetirementHistory & { engine: NativeEngine }
const retirementState = ({ engine, reason, kind, abort }: RetirementHistory) =>
  `${engine}: ${reason}/${kind}/${abort ? 'abort' : 'commit'}`
const retirementCases = nativeEngines.flatMap((engine) =>
  nativeRetirementReasons.flatMap((reason) =>
    nativeRetirementKinds.flatMap((kind) =>
      [false, true].map((abort) => ({ engine, reason, kind, abort })),
    ),
  ),
)
oracleProperty({
  id: retirementId,
  timeout: 120_000,
  law: retirementLaw,
  owns: [
    'src/collection/state.ts#CollectionStateManager.commitPendingTransactions',
    'src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch',
    'src/indexed-db.ts#createIndexedDB',
    'src/indexed-db.ts#indexedDBCollectionOptions',
  ],
  histories: {
    enumerated: retirementCases,
    states: retirementCases.map(retirementState),
  },
  label: retirementState,
  resolve: (history) => ({ ...history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      retirementLaw.statement,
      plan,
      observe,
      async () => {
        try {
          await withNativePages(plan.engine, (context, _events, database) =>
            nativeAdmittedWrite(context, database, plan),
          )
          observe('reach', retirementState(plan))
        } catch (error) {
          rejectNative(plan.engine, error)
        }
      },
    ),
  check: forwardAssertionJudgment,
})

// These placements reach application from native startup, status
// restoration, a peer read, and an ordered local write. Every case runs the
// original public model and checkpoints on each engine.
const publicationId = 'indexeddb.browser-native-publication'
const publicationLaw = {
  statement:
    'Native source application exposes the authored rows and frames their publication at the existing startup, peer delivery, and ordered local write cuts.',
  authority:
    'Public Collection publication, IndexedDB restore and ordered persistence contracts, and the independent CrossTab model.',
  limits:
    'The existing fixed same-origin publication histories. They cover source startup and reload, active abort and retired receiver restart, an omitted field, an unversioned update, and a later local edit behind a held insert.',
}
const placements = [
  'omission',
  'startup',
  'reload',
  'local order',
  'unversioned',
  'active abort',
  'obsolete abort',
] as const
type PublicationHistory = {
  engine: NativeEngine
  placement: (typeof placements)[number]
}
const publicationState = ({ engine, placement }: PublicationHistory) =>
  `${engine}: ${placement}`
const publicationCases = nativeEngines.flatMap((engine) =>
  placements.map((placement) => ({ engine, placement })),
)
oracleProperty<
  PublicationHistory,
  ReturnType<typeof recordedAssertionJudgment>
>({
  id: publicationId,
  timeout: 120_000,
  law: publicationLaw,
  owns: [
    'src/collection/state.ts#CollectionStateManager.commitPendingTransactions',
    'src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch',
    'src/indexed-db.ts#createIndexedDB',
    'src/indexed-db.ts#indexedDBCollectionOptions',
  ],
  histories: {
    enumerated: publicationCases,
    states: publicationCases.map(publicationState),
  },
  label: publicationState,
  resolve: (history) => ({ ...history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      publicationLaw.statement,
      plan,
      observe,
      async () => {
        try {
          await withNativePages(plan.engine, (context, events, database) => {
            switch (plan.placement) {
              case 'omission':
                return nativeWholeRowOmission(context, events, database)
              case 'startup':
                return nativeStartupPublications(context, events, database)
              case 'reload':
                return nativeReloadReadiness(context, events, database)
              case 'local order':
                return nativeOrderedLocalUpdate(context, database)
              case 'unversioned':
                return nativeUnversionedUpdate(context, database)
              case 'active abort':
              case 'obsolete abort':
                return nativeReceiverAbort(
                  context,
                  database,
                  plan.placement === 'obsolete abort',
                )
            }
          })
          observe('reach', publicationState(plan))
        } catch (error) {
          rejectNative(plan.engine, error)
        }
      },
    ),
  check: forwardAssertionJudgment,
})

nativeCampaignReceipt<Array<NativeStep>>((result) =>
  recorder.complete(result, {
    runs: result.runConfiguration.numRuns ?? runs,
    environment: 'native Chromium, Firefox and WebKit',
    ...(oracleReplayRequested()
      ? { path: result.runConfiguration.path, executedRuns: replayCalls }
      : {}),
  }),
)

oracleProperty({
  id: property,
  timeout: 120_000,
  law,
  owns: [
    'src/collection/index.ts#createCollection',
    'src/collection/state.ts#CollectionStateManager.commitPendingTransactions',
    'src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch',
    'src/indexed-db.ts#createIndexedDB',
    'src/indexed-db.ts#indexedDBCollectionOptions',
  ],
  histories: {
    arbitrary: nativeHistory,
    runs,
    fixedSeeds: [1179],
    states,
    constructed: [
      {
        name: 'admitted pages in each engine',
        enters: states,
        build: (steps) => [...steps],
      },
    ],
  },
  resolve: (steps) => ({ history: steps }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(property, plan, observe, async () => {
      if (oracleReplayRequested()) {
        if (replayCalls > 0) {
          observe('unused direct replay candidate', true)
          return
        }
        replayCalls++
      }
      reached = new Set()
      try {
        await recorder.run(plan.history)
      } catch (error) {
        if (!(error instanceof OracleMismatch)) throw error
        rejectAt(error.checkpoint, error)
      } finally {
        for (const state of reached) observe('reach', state)
      }
    }),
  check(plan, trace, expected) {
    const verdict = forwardAssertionJudgment(plan, trace, expected)
    if (verdict.kind === 'violation') return verdict
    if (
      oracleReplayRequested() &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === 'unused direct replay candidate' && value === true,
      )
    )
      return verdict
    for (const state of states)
      if (
        !trace.some(
          ({ checkpoint, value }) => checkpoint === 'reach' && value === state,
        )
      )
        return violation(
          'native pages',
          `The browser did not reach ${state}.`,
          law.statement,
        )
    return verdict
  },
  calibrations: states.map((state) => ({
    name: `rejects missing ${state} observation`,
    law: law.statement,
    history: { constructed: 'admitted pages in each engine' },
    corrupt: (trace) =>
      trace.filter(
        ({ checkpoint, value }) => checkpoint !== 'reach' || value !== state,
      ),
  })),
})
