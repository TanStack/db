/**
 * # What survives a refused Electric source transaction?
 *
 * This oracle owns what survives a refused Electric source transaction, checked
 * on the Browser coordinator's actual writer outcome, the rows, health and the
 * first load. Each host that registers it names the production code it owns in
 * its own `owns` list.
 *
 * ```ts
 * complete replica-full rows for a key the Collection lacks          // → establish the key
 * an unknown partial update at the established position              // → fails its whole callback
 * a reported outage                                                  // → stays until an up-to-date applies
 * an external abort after the first transaction's acceptance rejects // → leaves no first load waiting
 * ```
 *
 * Complete replica-full rows can establish an absent key. An unknown partial
 * update at the established position instead fails its whole callback. A
 * reported outage stays until an up-to-date applies, including when an earlier
 * up-to-date lost the durable predecessor guard. An external abort cannot leave
 * a first load waiting after its first transaction's acceptance rejects.
 *
 * Authority: Electric's cleanup and resume safety contract, HEALTH-2/RETRY-1,
 * and READY-9's first-acceptance rule in electric-retry-decision-model.ts.
 *
 * This independent judgment receives the Browser coordinator's actual writer
 * outcome. It never classifies Electric's admission branches. Authored rows
 * define the provider order: initial, peer, candidate. A refused transaction
 * has not accepted its candidate row. An active provider can deliver that row
 * later; an aborted first provider instead owes a final loading failure.
 *
 * Limits: eager HTTP-only untagged streams, two provider positions after the
 * baseline, one refused/accepted transaction and one recovery. Message content
 * and writer timing are controlled premises. A receiver names its real SDK and
 * host. Utility settlements are recorded as an authority probe only: #2265
 * permits stream evidence before persistence accepts, and this oracle does not
 * silently replace that allowance with an acceptance or visibility promise.
 *
 * Receiving teardown is judged after the product cut. A receiver must release
 * its SDK, coordinators, databases and directory, or report the failure. A
 * clean cut with a failed teardown fails as `receiving cleanup`, so a broken
 * fixture never reads as a product pass. Beside a product violation, the
 * teardown failure stays secondary: the violation keeps its law, checkpoint and
 * difference, and the teardown failure joins its cause.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { withReceivingDiagnostics } from '../../db/tests/receiving-diagnostics'
import { withRealHost } from '../../db/tests/real-host-budget'
import {
  applyRetryModel,
  createRetryModel,
  expectedRetryObservation,
} from './electric-retry-decision-model'
import type { Observation } from '../../db/tests/oracle-property'
import type { RealHostBudget } from '../../db/tests/real-host-budget'

export const electricAdmissionScenarios = [
  `complete unseen update after ready`,
  `partial unseen update after ready`,
  `reported outage then refused guard`,
  `reported outage then accepted guard`,
  `four failed attempts then refused guard`,
  `accepted empty response then refused guard`,
  `aborted first load then refused guard`,
  `aborted first load then accepted guard`,
  `active first load then refused guard`,
] as const

export type ElectricAdmissionScenario =
  (typeof electricAdmissionScenarios)[number]
export type ElectricGuardedAdmissionHistory = {
  scenario: ElectricAdmissionScenario
  key: number
  label: string
  // A callback partition is provider framing, independent of row completeness.
  paged: boolean
}
export type ElectricAdmissionRow = {
  id: number
  label: string
  extra?: string
}
export type ElectricAdmissionSettlement = `pending` | `fulfilled` | `rejected`
export type ElectricAdmissionCompletionEvent =
  | { event: `applied` | `rejected`; writes: number }
  | { event: `mark ready` | `source failed` }
export type ElectricAdmissionErrorFrame = {
  present: boolean
  causeMatchesSource: boolean
  marker?: string
  at?: number
  entries: Array<{ causeMatchesSource: boolean; marker?: string; at: number }>
}
export type ElectricGuardedAdmissionCut = {
  checkpoint: `initial` | `outage` | `held` | `admission` | `settled`
  rows: Array<ElectricAdmissionRow>
  durableRows: Array<ElectricAdmissionRow>
  status: string
  preload: ElectricAdmissionSettlement
  preloadCode?: string
  errorName?: string
  errorMessage?: string
  errorFrame: ElectricAdmissionErrorFrame
  outageFrame: ElectricAdmissionErrorFrame
  preloadMatchesAcceptance: boolean
  healthErrorMatchesPreload: boolean
  failureStatus?: number
  replica: `full` | `default`
  sourceAborted: boolean
  guardResult?: string
  pages: number
  attempts: Array<number>
  txid: ElectricAdmissionSettlement
  match: ElectricAdmissionSettlement
  // Raw subscriber results retain intermediate publications and omissions.
  publications: Array<Array<ElectricAdmissionRow>>
  // Raw events after the last authored completing response, copied before the
  // durable read. An empty reservation receipt is not response completion.
  sourceCompletion: Array<ElectricAdmissionCompletionEvent>
}
export type ElectricGuardedAdmissionTrace = Array<ElectricGuardedAdmissionCut>
export type ElectricGuardedAdmissionRecording = {
  trace: ElectricGuardedAdmissionTrace
  cleanupErrors: ReadonlyArray<string>
}

export function electricAdmissionPlan(
  history: ElectricGuardedAdmissionHistory,
) {
  const { scenario, key, label } = history
  const unseen =
    scenario === electricAdmissionScenarios[0] ||
    scenario === electricAdmissionScenarios[1]
  const first = scenario.includes(`first load`)
  const aborted = scenario.startsWith(`aborted`)
  const conflict = scenario.includes(`refused guard`)
  const failures = scenario.startsWith(`reported outage`)
    ? 5
    : scenario.startsWith(`four failed`)
      ? 4
      : scenario.startsWith(`accepted empty`)
        ? 8
        : 0
  const attemptStatuses = scenario.startsWith(`accepted empty`)
    ? [503, 503, 503, 503, 204, 503, 503, 503, 503]
    : Array.from({ length: failures }, (_, attempt) =>
        attempt === 4 ? 507 : 503,
      )
  const initial = { id: key, label: `initial:${label}` }
  const peer = { id: key, label: `peer:${label}` }
  const candidate: ElectricAdmissionRow = unseen
    ? { id: key + 100, label: `candidate:${label}`, extra: `extra:${label}` }
    : { id: key, label: `candidate:${label}` }
  return {
    history,
    unseen,
    first,
    aborted,
    conflict,
    failures,
    attemptStatuses,
    full: scenario === electricAdmissionScenarios[0],
    initial,
    peer,
    candidate,
    txid: 740000 + key,
  }
}
export type ElectricAdmissionPlan = ReturnType<typeof electricAdmissionPlan>

const framedState = (scenario: ElectricAdmissionScenario, paged: boolean) =>
  `${scenario} (${paged ? `paged completion` : `one callback`})`

// The three independent public projections are rows, initial gate, and health.
// No production queue or provider replacement strategy enters this model.
export function electricAdmissionModel(plan: ElectricAdmissionPlan) {
  const invalidPartial = plan.unseen && !plan.full
  // Reuse the existing first-acceptance judgment. Row visibility is a separate
  // projection here. An active replacement supplies the eventual accepted
  // snapshot; an aborted provider cannot replace the refused first snapshot.
  const gate = createRetryModel(`eager`)
  applyRetryModel(gate, { kind: `hold-acceptance` }, false, `held`)
  applyRetryModel(gate, { kind: `up-to-date` }, false, `delivered`)
  if (plan.first && plan.aborted)
    applyRetryModel(gate, { kind: `abort` }, false, `external`)
  applyRetryModel(
    gate,
    {
      kind:
        plan.first && plan.aborted && plan.conflict ? `accept-fails` : `accept`,
    },
    false,
    `source-position`,
  )
  const initialGate = expectedRetryObservation(gate, false)
  return {
    rows: invalidPartial
      ? [plan.initial]
      : plan.unseen
        ? [plan.peer, plan.candidate]
        : plan.aborted && plan.conflict
          ? [plan.peer]
          : [plan.candidate],
    status: initialGate.status,
    preload: initialGate.preload?.startsWith(`rejected:`)
      ? `rejected`
      : initialGate.preload,
    invalidPartial,
    abortedAfterAcceptance: plan.aborted && !plan.conflict,
    reported: plan.failures === 5 ? 507 : undefined,
  }
}
type ElectricAdmissionModel = ReturnType<typeof electricAdmissionModel>

const sameRows = (
  a: Array<ElectricAdmissionRow>,
  b: Array<ElectricAdmissionRow>,
) => JSON.stringify(a) === JSON.stringify(b)

const completedSourceDelivery = (cut: ElectricGuardedAdmissionCut) =>
  cut.sourceCompletion.some((event) =>
    `writes` in event ? event.writes > 0 : true,
  )

const singleSourceFailure = (frame: ElectricAdmissionErrorFrame) =>
  frame.present &&
  frame.causeMatchesSource &&
  frame.at !== undefined &&
  frame.entries.length === 1 &&
  frame.entries[0]?.causeMatchesSource === true &&
  frame.entries[0].at === frame.at

const reportedAttempt = (frame: ElectricAdmissionErrorFrame, marker: string) =>
  singleSourceFailure(frame) &&
  frame.marker === marker &&
  frame.entries[0]?.marker === marker

function corruptAdmissionTrace(
  observations: ReadonlyArray<Observation>,
  corrupt: (cut: ElectricGuardedAdmissionCut) => ElectricGuardedAdmissionCut,
) {
  return observations.map((entry) =>
    entry.checkpoint === `admission trace`
      ? {
          ...entry,
          value: (entry.value as ElectricGuardedAdmissionTrace).map(corrupt),
        }
      : entry,
  )
}

// Repeat executions have different clock origins, so the failure frames'
// timestamps are renamed by rank. The renaming is injective and order
// preserving, so equality, order and ties survive, as in the causal outage
// projection.
export function projectAdmissionTimestamps(
  trace: ElectricGuardedAdmissionTrace,
): ElectricGuardedAdmissionTrace {
  const frames = trace.flatMap((cut) => [cut.errorFrame, cut.outageFrame])
  const stamps = new Set<number>()
  for (const frame of frames)
    for (const at of [frame.at, ...frame.entries.map((entry) => entry.at)])
      if (at !== undefined) stamps.add(at)
  const ranks = new Map(
    [...stamps]
      .sort((left, right) => left - right)
      .map((at, rank) => [at, rank]),
  )
  const projectFrame = <Frame extends ElectricAdmissionErrorFrame>(
    frame: Frame,
  ): Frame => ({
    ...frame,
    ...(frame.at === undefined ? {} : { at: ranks.get(frame.at) }),
    entries: frame.entries.map((entry) => ({
      ...entry,
      at: ranks.get(entry.at)!,
    })),
  })
  return trace.map((cut) => ({
    ...cut,
    errorFrame: projectFrame(cut.errorFrame),
    outageFrame: projectFrame(cut.outageFrame),
  }))
}

export function electricAdmissionReached(
  plan: ElectricAdmissionPlan,
  trace: ElectricGuardedAdmissionTrace,
): Array<string> {
  const initial = trace.find(({ checkpoint }) => checkpoint === `initial`)
  const held = trace.find(({ checkpoint }) => checkpoint === `held`)
  const admission = trace.find(({ checkpoint }) => checkpoint === `admission`)
  const final = trace.find(({ checkpoint }) => checkpoint === `settled`)
  const outage = trace.find(({ checkpoint }) => checkpoint === `outage`)
  const premiseReached =
    final?.pages === (plan.history.paged ? 2 : 1) &&
    completedSourceDelivery(final) &&
    (!plan.failures ||
      (JSON.stringify(outage?.attempts) ===
        JSON.stringify(plan.attemptStatuses) &&
        outage?.failureStatus === (plan.failures === 5 ? 507 : undefined)))
  const outcomeReached = plan.unseen
    ? initial?.status === `ready` &&
      initial.replica === (plan.full ? `full` : `default`)
    : held?.guardResult === `pending` &&
      held.sourceAborted === plan.aborted &&
      (plan.first ? held.status === `loading` : held.status === `ready`) &&
      admission?.guardResult ===
        (plan.conflict ? `SYNC_SOURCE_POSITION_CHANGED` : `accepted`)
  return outcomeReached && premiseReached
    ? [
        plan.history.scenario,
        framedState(plan.history.scenario, plan.history.paged),
      ]
    : []
}

/**
 * Comparison cuts are callback admission, application, and initial failure.
 * Final row equality alone cannot reveal a lost outage clear or a hung preload.
 * The driver must preserve every cut; missing cuts are themselves violations.
 */
export function checkElectricGuardedAdmission(
  plan: ElectricAdmissionPlan,
  trace: ElectricGuardedAdmissionTrace,
  model: ElectricAdmissionModel = electricAdmissionModel(plan),
) {
  const at = (checkpoint: ElectricGuardedAdmissionCut[`checkpoint`]) =>
    trace.find((cut) => cut.checkpoint === checkpoint)
  const initial = at(`initial`)
  const final = at(`settled`)
  if (final && !completedSourceDelivery(final))
    return violation(
      `receiving premise`,
      `the completed source response has no source-write receipt, markReady, or failure before the durable read`,
      `source delivery completion`,
    )
  if (!initial || !final || !electricAdmissionReached(plan, trace).length)
    return violation(
      `receiving premise`,
      `required admission cut missing`,
      `guarded admission reach`,
    )
  if (
    !sameRows(initial.rows, [plan.initial]) ||
    !sameRows(initial.durableRows, [plan.initial])
  )
    return violation(
      `initial`,
      `the provider baseline was not established`,
      `guarded admission reach`,
    )
  // The authored provider order is independent of the implementation's queues.
  // Repeating a snapshot or not observing an intermediate one is legal.
  // A candidate cannot be public while its guard is held or refused, and an
  // observed later source result cannot move back to an earlier result.
  const ordered = plan.unseen
    ? [[plan.initial], model.rows]
    : [[plan.initial], ...(plan.conflict ? [[plan.peer]] : []), model.rows]
  let reached = 0
  for (const cut of trace) {
    const lastAllowed =
      cut.checkpoint === `initial` ||
      cut.checkpoint === `outage` ||
      cut.checkpoint === `held`
        ? 0
        : cut.checkpoint === `admission` && plan.conflict
          ? 1
          : ordered.length - 1
    for (const rows of [...cut.publications, cut.rows]) {
      const next = ordered.findIndex(
        (expected, index) =>
          index >= reached && index <= lastAllowed && sameRows(rows, expected),
      )
      if (next < 0)
        return violation(
          cut.checkpoint,
          `a source result published before acceptance or moved backward`,
          `guarded publication order`,
        )
      reached = next
    }
  }
  if (!plan.unseen) {
    const held = at(`held`)!
    const admission = at(`admission`)!
    if (
      plan.first &&
      (held.preload !== `pending` ||
        held.status !== `loading` ||
        held.errorFrame.present)
    )
      return violation(
        `held`,
        `first readiness must await acceptance`,
        `first guarded acceptance`,
      )
    if (!sameRows(held.durableRows, [plan.initial]))
      return violation(
        `held`,
        `the held source transaction changed durable rows before acceptance`,
        `guarded source refusal`,
      )
    if (plan.failures > 0) {
      const outage = at(`outage`)
      if (
        !outage ||
        outage.failureStatus !== model.reported ||
        outage.outageFrame.present !== (model.reported !== undefined)
      )
        return violation(
          `outage`,
          `the fifth failed attempt alone reports the outage`,
          `guarded outage recovery`,
        )
      if (plan.conflict && admission.failureStatus !== model.reported)
        return violation(
          `admission`,
          `a refused up-to-date cannot clear the reported outage`,
          `guarded outage recovery`,
        )
      if (model.reported !== undefined) {
        const first = outage.outageFrame
        const expectedMarker = `attempt:${plan.history.key}:${plan.attemptStatuses.length}`
        const retained = [
          held.outageFrame,
          ...(plan.conflict ? [admission.outageFrame] : []),
        ]
        if (
          !reportedAttempt(first, expectedMarker) ||
          retained.some(
            (frame) =>
              !reportedAttempt(frame, expectedMarker) || frame.at !== first.at,
          )
        )
          return violation(
            `outage`,
            `the fifth attempt's exact cause and failure frame did not survive admission`,
            `guarded outage cause fidelity`,
            {
              expected: {
                marker: expectedMarker,
                causeMatchesSource: true,
                singleRetainedFrame: true,
              },
              actual: { first, retained },
            },
          )
      }
    }
    if (plan.conflict && !sameRows(admission.durableRows, [plan.peer]))
      return violation(
        `admission`,
        `a refused callback changed durable rows`,
        `guarded source refusal`,
      )
  }
  if (final.status !== model.status || final.preload !== model.preload)
    return violation(
      `settled`,
      `expected ${model.status}/${model.preload}, received ${final.status}/${final.preload}`,
      `first guarded acceptance`,
    )
  if (
    plan.aborted &&
    plan.conflict &&
    final.preloadCode !== `SYNC_SOURCE_POSITION_CHANGED`
  )
    return violation(
      `settled`,
      `a refused first snapshot must reject preload with its acceptance failure`,
      `first guarded acceptance`,
    )
  if (
    plan.aborted &&
    plan.conflict &&
    (!singleSourceFailure(final.errorFrame) ||
      !final.preloadMatchesAcceptance ||
      !final.healthErrorMatchesPreload)
  )
    return violation(
      `settled`,
      `the loading error and preload lost the deciding acceptance cause or its frame`,
      `first guarded acceptance cause fidelity`,
      {
        expected: {
          singleSourceFailure: true,
          preloadMatchesAcceptance: true,
          healthErrorMatchesPreload: true,
        },
        actual: {
          errorFrame: final.errorFrame,
          preloadMatchesAcceptance: final.preloadMatchesAcceptance,
          healthErrorMatchesPreload: final.healthErrorMatchesPreload,
        },
      },
    )
  if (
    model.invalidPartial
      ? !final.errorFrame.present
      : model.abortedAfterAcceptance
        ? !final.errorFrame.present || final.errorName !== `StreamAbortedError`
        : !plan.aborted && final.errorFrame.present
  )
    return violation(
      `settled`,
      `the source error disagrees with the accepted delivery`,
      `complete versus partial rows`,
    )
  if (
    (model.invalidPartial || plan.aborted) &&
    !singleSourceFailure(final.errorFrame)
  )
    return violation(
      `settled`,
      `the stopped source error lost its original cause or one-entry failure frame`,
      `terminal source cause fidelity`,
      { expected: { singleSourceFailure: true }, actual: final.errorFrame },
    )
  if (final.failureStatus !== undefined || final.outageFrame.present)
    return violation(
      `settled`,
      `an applied up-to-date left the reported outage`,
      `guarded outage recovery`,
    )
  if (
    !sameRows(final.rows, model.rows) ||
    !sameRows(final.durableRows, model.rows)
  )
    return violation(
      `settled`,
      `expected ${JSON.stringify(model.rows)}, received public ${JSON.stringify(final.rows)} durable ${JSON.stringify(final.durableRows)}`,
      `complete versus partial rows`,
    )
  return pass
}

/** The same completed-recording judgment is used by registration and host fault controls. */
export function checkElectricGuardedAdmissionRecording(
  plan: ElectricAdmissionPlan,
  recording: ElectricGuardedAdmissionRecording,
  model: ElectricAdmissionModel = electricAdmissionModel(plan),
) {
  const verdict = checkElectricGuardedAdmission(plan, recording.trace, model)
  // A clean product cut cannot hide a failed teardown. The receiver's failure
  // has its own law, so a calibration can tell it from a product violation.
  if (verdict.kind === `pass` && recording.cleanupErrors.length)
    return violation(
      `receiving diagnostics`,
      recording.cleanupErrors.join(`; `),
      `receiving cleanup`,
    )
  return withReceivingDiagnostics(verdict, recording.cleanupErrors)
}

const receivingDiagnostics = `receiving diagnostics`

// The registered driver and the teardown-fault calibrations record the same
// public projection of one completed receiving run.
function observeAdmissionRecording(
  recording: ElectricGuardedAdmissionRecording,
  observe: (checkpoint: string, value: unknown) => void,
) {
  observe(`admission trace`, projectAdmissionTimestamps(recording.trace))
  if (recording.cleanupErrors.length)
    observe(receivingDiagnostics, recording.cleanupErrors)
}

// A teardown failure added after the product cut. The precedence calibration
// pairs it with a product fault; alone it is the receiving cleanup fault.
const withSecondaryDiagnostic = (
  observations: ReadonlyArray<Observation>,
): Array<Observation> => [
  ...observations,
  {
    checkpoint: receivingDiagnostics,
    value: [`secondary receiving teardown failure`],
  },
]

// Each construction changes only a scenario, retaining randomized row values
// and framing. Fresh identities preserve every builder's reach obligation.
export function registerElectricGuardedAdmission(
  receive: (
    plan: ElectricAdmissionPlan,
  ) => Promise<ElectricGuardedAdmissionRecording>,
  options: {
    id: string
    host: string
    owns: Array<string>
    /** Bases per constructed history (`realHostBases` for a real-host receiver). */
    realHost?: RealHostBudget
    // The same receiver, except that each real teardown step fails after it
    // runs. A host that can inject those failures supplies this receiver and
    // the reports it owes, one per failed step.
    cleanupFault?: {
      receive: (
        plan: ElectricAdmissionPlan,
      ) => Promise<ElectricGuardedAdmissionRecording>
      reports: RegExp
    }
  },
) {
  const { cleanupFault } = options
  withRealHost(
    options.realHost,
    oracleProperty,
  )({
    id: options.id,
    law: {
      statement: `Complete rows remain valid; refused source admission cannot lose outage recovery or leave an aborted first load pending.`,
      authority: `Electric cleanup and resume safety; HEALTH-2, RETRY-1 and READY-9's accepted/rejected first snapshot rule.`,
      limits: `Eager HTTP-only untagged source and controlled writer timing on ${options.host}. Utility settlement timing is an observational probe under the existing #2265 allowance. Receiving teardown failures are judged after the product cut: alone they fail receiving cleanup, and beside a product violation they join its cause. The calibrations check the reported law and difference, not the cause's structure.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        // These dimensions name the constructed receiving premise. Shrinking
        // may simplify row data, but must not relabel a paged failure as one
        // callback or replace the law whose history the unit constructed.
        scenario: fc.noShrink(fc.constantFrom(...electricAdmissionScenarios)),
        key: fc.integer({ min: 1, max: 20 }),
        label: fc.string({ maxLength: 8 }),
        paged: fc.noShrink(fc.boolean()),
      }),
      runs: 8,
      fixedSeeds: [2611],
      states: electricAdmissionScenarios.flatMap((scenario) => [
        scenario,
        framedState(scenario, false),
        framedState(scenario, true),
      ]),
      constructed: electricAdmissionScenarios.flatMap((scenario) =>
        [false, true].map((paged) => ({
          name: framedState(scenario, paged),
          enters: [scenario, framedState(scenario, paged)],
          build: (history: ElectricGuardedAdmissionHistory) => ({
            ...history,
            scenario,
            paged,
          }),
        })),
      ),
    },
    resolve: electricAdmissionPlan,
    model: electricAdmissionModel,
    // Check generated constructions with their actual observations too;
    // framework builder bookkeeping alone does not enforce this reach.
    driver: async (plan, observe) =>
      observeAdmissionRecording(await receive(plan), observe),
    reached: (plan, trace) =>
      electricAdmissionReached(
        plan,
        (trace[0]?.value ?? []) as ElectricGuardedAdmissionTrace,
      ),
    check: (plan, trace, model) =>
      checkElectricGuardedAdmissionRecording(
        plan,
        {
          trace: (trace[0]?.value ?? []) as ElectricGuardedAdmissionTrace,
          cleanupErrors: (trace.find(
            (entry) => entry.checkpoint === receivingDiagnostics,
          )?.value ?? []) as ReadonlyArray<string>,
        },
        model,
      ),
    calibrations: [
      // A refused first acceptance after a deferred give-up settles the first
      // load. The real receiver must reject each detached cause: the loading
      // error, its frame, the preload rejection and the health error all carry
      // the one refused acceptance value.
      ...(
        [
          `missing health error`,
          `preload clone`,
          `health clone`,
          `missing frame`,
          `cause clone`,
        ] as const
      ).map((fault) => ({
        name: `refused first acceptance has ${fault}`,
        law: `first guarded acceptance cause fidelity`,
        history: {
          constructed: framedState(
            `aborted first load then refused guard`,
            false,
          ),
        },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          corruptAdmissionTrace(observations, (cut) =>
            cut.checkpoint !== `settled`
              ? cut
              : {
                  ...cut,
                  ...(fault === `preload clone`
                    ? { preloadMatchesAcceptance: false }
                    : {}),
                  ...(fault === `health clone`
                    ? { healthErrorMatchesPreload: false }
                    : {}),
                  errorFrame: {
                    ...cut.errorFrame,
                    ...(fault === `missing health error`
                      ? { present: false }
                      : {}),
                    ...(fault === `missing frame` ? { entries: [] } : {}),
                    ...(fault === `cause clone`
                      ? { causeMatchesSource: false }
                      : {}),
                  },
                },
          ),
      })),
      ...([false, true] as const).flatMap((paged) =>
        (
          [`held candidate`, `refused candidate`, `backward recovery`] as const
        ).map((fault) => ({
          name: `${fault} publication (${paged ? `paged completion` : `one callback`})`,
          law: `guarded publication order`,
          history: {
            constructed: framedState(
              `four failed attempts then refused guard`,
              paged,
            ),
          },
          corrupt: (
            observations: ReadonlyArray<Observation>,
            plan: ElectricAdmissionPlan,
          ) =>
            corruptAdmissionTrace(observations, (cut) => {
              const checkpoint =
                fault === `held candidate`
                  ? `held`
                  : fault === `refused candidate`
                    ? `admission`
                    : `settled`
              if (cut.checkpoint !== checkpoint) return cut
              return {
                ...cut,
                ...(fault === `backward recovery`
                  ? {}
                  : { rows: [plan.candidate] }),
                publications:
                  fault === `backward recovery`
                    ? [[plan.candidate], [plan.initial], [plan.candidate]]
                    : [[plan.candidate]],
              }
            }),
        })),
      ),
      ...(
        [
          `cause clone`,
          `wrong attempt`,
          `missing frame`,
          `different timestamp`,
        ] as const
      ).map((fault) => ({
        name: `reported fifth failure has ${fault}`,
        law: `guarded outage cause fidelity`,
        history: {
          constructed: framedState(
            `reported outage then accepted guard`,
            false,
          ),
        },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          corruptAdmissionTrace(observations, (cut) =>
            cut.checkpoint !== `outage`
              ? cut
              : {
                  ...cut,
                  outageFrame: {
                    ...cut.outageFrame,
                    ...(fault === `cause clone`
                      ? { causeMatchesSource: false }
                      : {}),
                    ...(fault === `wrong attempt`
                      ? { marker: `same status, another attempt` }
                      : {}),
                    ...(fault === `different timestamp`
                      ? { at: (cut.outageFrame.at ?? 0) + 1 }
                      : {}),
                    ...(fault === `missing frame` ? { entries: [] } : {}),
                  },
                },
          ),
      })),
      ...([`cause clone`, `missing frame`] as const).map((fault) => ({
        name: `terminal partial refusal has ${fault}`,
        law: `terminal source cause fidelity`,
        history: {
          constructed: framedState(`partial unseen update after ready`, false),
        },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          corruptAdmissionTrace(observations, (cut) =>
            cut.checkpoint !== `settled`
              ? cut
              : {
                  ...cut,
                  errorFrame: {
                    ...cut.errorFrame,
                    ...(fault === `cause clone`
                      ? { causeMatchesSource: false }
                      : { entries: [] }),
                  },
                },
          ),
      })),
      ...([`missing`, `empty receipt only`] as const).map((evidence) => ({
        name: `completed response evidence is ${evidence}`,
        law: `source delivery completion`,
        history: {
          constructed: framedState(`partial unseen update after ready`, true),
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: (entry.value as ElectricGuardedAdmissionTrace).map((cut) =>
              cut.checkpoint === `settled`
                ? {
                    ...cut,
                    sourceCompletion:
                      evidence === `missing`
                        ? []
                        : [{ event: `applied` as const, writes: 0 }],
                  }
                : cut,
            ),
          })),
      })),
      {
        name: `a constructed paged history executes only one callback`,
        law: `guarded admission reach`,
        history: {
          constructed: framedState(`partial unseen update after ready`, true),
        },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: (entry.value as ElectricGuardedAdmissionTrace).map((cut) =>
              cut.checkpoint === `settled` ? { ...cut, pages: 1 } : cut,
            ),
          })),
      },
      ...electricAdmissionScenarios.flatMap((scenario) =>
        [false, true].map((paged) => ({
          name: `missing actual admission premise: ${scenario}${paged ? ` (paged completion)` : ``}`,
          law: `guarded admission reach`,
          history: { constructed: framedState(scenario, paged) },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => ({
              ...entry,
              value: (entry.value as ElectricGuardedAdmissionTrace).filter(
                ({ checkpoint }) =>
                  checkpoint !==
                  (scenario.includes(`unseen`) ? `initial` : `held`),
              ),
            })),
        })),
      ),
      {
        name: `an applied recovery keeps its former outage`,
        law: `guarded outage recovery`,
        history: {
          constructed: framedState(
            `reported outage then accepted guard`,
            false,
          ),
        },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: (entry.value as ElectricGuardedAdmissionTrace).map((cut) =>
              cut.checkpoint === `settled`
                ? { ...cut, failureStatus: 507 }
                : cut,
            ),
          })),
      },
      {
        name: `the first-load gate remains pending after its deciding acceptance`,
        law: `first guarded acceptance`,
        history: {
          constructed: framedState(
            `aborted first load then accepted guard`,
            false,
          ),
        },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: (entry.value as ElectricGuardedAdmissionTrace).map((cut) =>
              cut.checkpoint === `settled`
                ? { ...cut, preload: `pending` as const }
                : cut,
            ),
          })),
      },
      {
        name: `an invalid partial callback loses its required source error`,
        law: `complete versus partial rows`,
        history: {
          constructed: framedState(`partial unseen update after ready`, false),
        },
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: (entry.value as ElectricGuardedAdmissionTrace).map((cut) =>
              cut.checkpoint === `settled`
                ? {
                    ...cut,
                    errorFrame: { ...cut.errorFrame, present: false },
                  }
                : cut,
            ),
          })),
      },
      // The same lost source error beside a failed teardown. The product
      // violation must keep its law and difference; a receiving failure that
      // replaced it would hide which promise production broke.
      {
        name: `a secondary teardown failure keeps the lost source error primary`,
        law: `complete versus partial rows`,
        difference: `the source error disagrees with the accepted delivery`,
        history: {
          constructed: framedState(`partial unseen update after ready`, false),
        },
        corrupt: (trace) =>
          withSecondaryDiagnostic(
            corruptAdmissionTrace(trace, (cut) =>
              cut.checkpoint === `settled`
                ? {
                    ...cut,
                    errorFrame: { ...cut.errorFrame, present: false },
                  }
                : cut,
            ),
          ),
      },
      // A clean cut whose receiving teardown failed is not a product pass.
      ...([false, true] as const).map((full) => ({
        name: `a clean ${full ? `complete` : `partial`} cut keeps a failed teardown`,
        law: `receiving cleanup`,
        difference: `secondary receiving teardown failure`,
        history: {
          constructed: framedState(
            full
              ? `complete unseen update after ready`
              : `partial unseen update after ready`,
            true,
          ),
        },
        corrupt: withSecondaryDiagnostic,
      })),
      // The host's real teardown fails after every step. The receiver must
      // report each failure; one that swallowed a failure would pass here.
      ...(cleanupFault
        ? ([false, true] as const).map((full) => ({
            name: `the real ${full ? `complete` : `partial`} receiver reports its failed teardown`,
            law: `receiving cleanup`,
            difference: cleanupFault.reports,
            history: {
              constructed: framedState(
                full
                  ? `complete unseen update after ready`
                  : `partial unseen update after ready`,
                true,
              ),
            },
            driver: async (
              plan: ElectricAdmissionPlan,
              observe: (checkpoint: string, value: unknown) => void,
            ) =>
              observeAdmissionRecording(
                await cleanupFault.receive(plan),
                observe,
              ),
          }))
        : []),
    ],
    // Eight authored runs include fresh worker/schema setup. Five-history OPFS
    // constructions took 28.4s before the setup watchdog was separated. Keep
    // the framework's 120s campaign allowance; other checkpoints keep 2s watchdogs.
    timeout: 120_000,
  })
}
