// @vitest-environment node
/**
 * # Reannouncing one pending completion does not create a new purpose
 *
 * ARCHITECTURE law 13 and maintainer decision
 * `replay-completion-observation-idempotence-2026-12-01` require observation
 * idempotence for unchanged consumer purposes. A distinct purpose may observe
 * the same completion, and a distinct completion establishes its own follows.
 *
 * The independent judgment anchors capacity C at the first quiet observation
 * of each native pending completion. Later duplicate announcements cannot grow
 * it. C is observed, not prescribed. A genuine extra native observer installed
 * before that anchor is a normal positive control. Repeated extra observers
 * after it are a mutant driver judged by this same relation.
 *
 * The receiving instrument uses native Promises and async_hooks without
 * replacing Promise or its methods. The production path is a real ordered
 * Effect over a controlled on-demand Collection. Every duplicate truncates the
 * source, aborts and settles the superseded acquisitions, and holds identical
 * immutable demand. Initial readiness, current acquisitions, exact request
 * multiset, unchanged rows/events, quiet Effect inputs and one sync run are
 * checked before the resource relation. Raw lineage ids remain instrument
 * diagnostics; this trace retains stable identities and cardinalities only.
 *
 * The grammar varies rows, width, duplicate count, an established extra
 * purpose, one or two sequential completion identities, and final settlement
 * or disposal. It promises neither a universal reaction count nor heap bytes,
 * latency, browser resources, framework scheduling or network-provider work.
 */
import { fc } from '@fast-check/vitest'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { receiveEffectReplayResources } from './effect-replay-resource-receiver.js'
import type { Observation } from '../oracle-property.js'
import type { EffectReplayResourceSample } from './effect-replay-resource-receiver.js'

type History = {
  width: 1 | 2 | 3
  repetitions: number
  first: number
  tag: string
  additionalPurpose: boolean
  rounds: 1 | 2
  finalization: `settle` | `dispose`
  requiredState?: string
}
type Sample = Omit<
  EffectReplayResourceSample,
  `nativeCompletionId` | `nodes` | `lineage` | `unresolvedChildren`
> & { nativeCompletionObserved: boolean; persistent: number }
type End = {
  round: number
  finalization: History[`finalization`]
  nativeCompletionObserved: boolean
  completionSettled: boolean
  completionStillCurrent: boolean
  persistent: number
  currentAcquisitions: number
  disposed: boolean
  callbackRows: Array<{ id: number; tag: string }>
  sourceErrors: Array<string>
  additionalPurposeOutcome: Sample[`additionalPurposeOutcome`]
  additionalPurposeDeliveries: number
}
const law = `Reannouncing the same pending replay completion for unchanged consumer purposes cannot add a lasting completion observer. Distinct purposes and distinct completions may establish their own observers.`
const receivingLaw = `The native completion, fixed purposes, exact immutable request multiset and quiet publication premises must hold at each resource observation.`
const state = ({ additionalPurpose, rounds, finalization }: History) =>
  `${additionalPurpose ? `additional` : `standard`} established purposes, ${rounds} completion identities, ${finalization}`
const cells = [false, true].flatMap((additionalPurpose) =>
  ([1, 2] as const).flatMap((rounds) =>
    ([`settle`, `dispose`] as const).map((finalization) => ({
      additionalPurpose,
      rounds,
      finalization,
    })),
  ),
)
const stateForCell = (cell: (typeof cells)[number]) =>
  state({ ...cell, width: 1, repetitions: 2, first: 1, tag: `` })
const required = new WeakMap<History, string>()
const constructions = cells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${stateForCell(cell)}/${index}`,
    enters: [stateForCell(cell)],
    build(sample: History): History {
      const history = { ...sample, ...cell }
      required.set(history, stateForCell(cell))
      return history
    },
  })),
)
const sorted = (values: ReadonlyArray<string>) => [...values].sort()
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right)

async function driver(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  repeatedExtraObserver = false,
) {
  const samples: Array<Sample> = []
  const ends: Array<End> = []
  await receiveEffectReplayResources(
    history,
    (checkpoint, value) => {
      if (
        checkpoint === `replay resources` ||
        checkpoint === `replay resources ended`
      ) {
        const {
          nativeCompletionId,
          nodes: _nodes,
          lineage: _lineage,
          unresolvedChildren,
          ...facts
        } = value as EffectReplayResourceSample
        const normalized = {
          ...facts,
          nativeCompletionObserved: nativeCompletionId !== null,
          persistent: unresolvedChildren.length,
        }
        if (checkpoint === `replay resources`) samples.push(normalized)
        else ends.push(normalized as unknown as End)
        observe(checkpoint, normalized)
      } else observe(checkpoint, value)
    },
    repeatedExtraObserver,
    {
      additionalPurposeBeforeAnchor: history.additionalPurpose,
      rounds: history.rounds,
      finalization: history.finalization,
    },
  )
  // This is actual receiving reach: each pending native identity was observed,
  // its real acquisitions stayed live, and every phase reached its end cut.
  if (
    samples.length === history.rounds * history.repetitions &&
    samples.every(
      (sample) =>
        sample.nativeCompletionObserved &&
        sample.completionPending &&
        !sample.completionSettled &&
        sample.sameCompletion &&
        sample.distinctFromPriorCompletion &&
        sample.currentAcquisitions > 0 &&
        sample.additionalPurposeTracked === history.additionalPurpose,
    ) &&
    ends.length === history.rounds &&
    ends.every((end, index) => {
      const disposed =
        index + 1 === history.rounds && history.finalization === `dispose`
      return (
        end.completionSettled &&
        !end.completionStillCurrent &&
        end.currentAcquisitions === 0 &&
        end.disposed === disposed &&
        end.finalization === (disposed ? `dispose` : `settle`)
      )
    })
  )
    observe(
      `reach`,
      state({
        ...history,
        additionalPurpose: samples[0]!.additionalPurposeTracked,
        rounds: ends.length === 1 ? 1 : 2,
        finalization: ends.at(-1)!.finalization,
      }),
    )
}

oracleProperty({
  id: `effect.replay-observation-idempotence`,
  law: {
    statement: law,
    authority: `Live-query ARCHITECTURE.md normative laws 9, 13 and 14; maintainer decision replay-completion-observation-idempotence-2026-12-01.`,
    limits: `Native Node Promise continuation resources of one ordered Effect and one controlled on-demand source. Established fixed purposes are past initial readiness; the only additional purpose is an independently installed observer before the anchor. One or two sequential completions, two through eight announcements each, numeric indexed widths one through three, successful applied settlement or disposal. No heap-byte, elapsed-time, browser, framework or network-provider claim.`,
  },
  owns: [`src/query/effect.ts#EffectPipelineRunner.start`],
  histories: {
    arbitrary: fc.record({
      width: fc.constantFrom(1 as const, 2 as const, 3 as const),
      repetitions: fc.integer({ min: 2, max: 8 }),
      first: fc.integer({ min: 1, max: 50 }),
      tag: fc.string({ maxLength: 6 }),
      additionalPurpose: fc.boolean(),
      rounds: fc.constantFrom(1 as const, 2 as const),
      finalization: fc.constantFrom(`settle` as const, `dispose` as const),
    }),
    runs: 20,
    fixedSeeds: [2326],
    fixed: [
      {
        name: `same pending replay keeps its established observers`,
        history: {
          width: 1,
          repetitions: 7,
          first: 10,
          tag: `probe`,
          additionalPurpose: false,
          rounds: 1,
          finalization: `dispose`,
        } satisfies History,
      },
    ],
    states: cells.map(stateForCell),
    constructed: constructions,
  },
  resolve: (history) => ({ ...history, requiredState: required.get(history) }),
  // The model predicts public values and phase boundaries. Capacity remains
  // existential: each phase's first quiet measurement anchors its own C.
  model: (history) => ({
    rows: Array.from({ length: history.width }, (_, rank) => ({
      id: history.first + rank,
      tag: `${history.tag}:${rank}`,
    })),
    rounds: history.rounds,
    finalization: history.finalization,
    additionalPurpose: history.additionalPurpose,
  }),
  driver,
  check(history, trace, expected) {
    const initial = trace.find(({ checkpoint }) => checkpoint === `initial`)
      ?.value as
      | {
          rows: unknown
          events: unknown
          sourceErrors: unknown
          disposed: boolean
          gateReached: boolean
        }
      | undefined
    const samples = trace
      .filter(({ checkpoint }) => checkpoint === `replay resources`)
      .map(({ value }) => value as Sample)
    const ends = trace
      .filter(({ checkpoint }) => checkpoint === `replay resources ended`)
      .map(({ value }) => value as End)
    const premises: Array<[string, unknown, unknown]> = [
      [`initial rows`, initial?.rows, expected.rows],
      [`initial source errors`, initial?.sourceErrors, []],
      [`initial live Effect`, initial?.disposed, false],
      [`initial gate`, initial?.gateReached, true],
      [
        `pending observations`,
        samples.length,
        history.rounds * history.repetitions,
      ],
      [`completion end cuts`, ends.length, expected.rounds],
    ]
    for (let round = 0; round < expected.rounds; round++) {
      const phase = samples.filter((sample) => sample.round === round)
      const anchor = phase[0]
      if (!anchor)
        return violation(
          `resource receiving`,
          `A completion has no quiet anchor.`,
          receivingLaw,
        )
      premises.push([`phase observations`, phase.length, history.repetitions])
      for (const sample of phase) {
        premises.push(
          [
            `native pending identity`,
            [
              sample.nativeCompletionObserved,
              sample.sameCompletion,
              sample.completionPending,
              sample.completionSettled,
              sample.distinctFromPriorCompletion,
            ],
            [true, true, true, false, true],
          ],
          [
            `established purpose`,
            sample.additionalPurposeTracked,
            expected.additionalPurpose,
          ],
          [
            `pending independent purpose`,
            [
              sample.additionalPurposeOutcome,
              sample.additionalPurposeDeliveries,
            ],
            [expected.additionalPurpose ? `pending` : `absent`, 0],
          ],
          [
            `live acquisition count`,
            sample.currentAcquisitions > 0 &&
              sample.currentAcquisitions === anchor.currentAcquisitions,
            true,
          ],
          [
            `exact immutable request data`,
            [sample.sameRequestData, sample.requestDataImmutable],
            [true, true],
          ],
          [
            `request multiset`,
            sorted(sample.submittedRequestData),
            sorted(anchor.submittedRequestData),
          ],
          [
            `retired acquisition count`,
            sample.retiredAcquisitions,
            sample.step === 0 ? 0 : anchor.currentAcquisitions,
          ],
          [`retired signals`, sample.retiredSignalsAborted, true],
          [
            `retired outcomes`,
            sample.retiredOutcomes.length === sample.retiredAcquisitions &&
              sample.retiredOutcomes.every(
                (outcome) => outcome === `aborted` || outcome === `rejected`,
              ),
            true,
          ],
          [
            `retired cancellation reason`,
            sample.retiredErrorNames.length === sample.retiredAcquisitions &&
              sample.retiredErrorNames.every((name) => name === `AbortError`),
            true,
          ],
          [`subscription loading`, sample.subscriptionLoading, true],
          [`private source replacement`, sample.sourceRows, []],
          [`public rows held`, sample.callbackRows, expected.rows],
          [`public callbacks held`, sample.callbackEvents, initial?.events],
          [`quiet Effect inputs`, sample.sourceInputBatches, []],
          [
            `unchanged fixed purposes`,
            [
              sample.sourceErrors,
              sample.disposed,
              sample.syncRuns,
              sample.gateReached,
            ],
            [[], false, 1, true],
          ],
        )
      }
      const end = ends.find((sample) => sample.round === round)
      const finalization =
        round + 1 === expected.rounds ? expected.finalization : `settle`
      premises.push(
        [`completion end`, end?.finalization, finalization],
        [
          `native completion ended`,
          [
            end?.nativeCompletionObserved,
            end?.completionSettled,
            end?.completionStillCurrent,
            end?.currentAcquisitions,
          ],
          [true, true, false, 0],
        ],
        [`Effect end`, end?.disposed, finalization === `dispose`],
        [`end rows`, end?.callbackRows, expected.rows],
        [`end source errors`, end?.sourceErrors, []],
        [
          `independent purpose received its verdict`,
          [end?.additionalPurposeOutcome, end?.additionalPurposeDeliveries],
          [
            expected.additionalPurpose
              ? finalization === `dispose`
                ? `rejected`
                : `fulfilled`
              : `absent`,
            expected.additionalPurpose ? 1 : 0,
          ],
        ],
      )
    }
    for (const [checkpoint, actual, prediction] of premises)
      if (!same(actual, prediction))
        return violation(
          checkpoint,
          `The native fixed-purpose receiving premise differs.`,
          receivingLaw,
          { actual, expected: prediction },
        )
    for (let round = 0; round < expected.rounds; round++) {
      const phase = samples.filter((sample) => sample.round === round)
      const capacity = phase[0]!.persistent
      for (const sample of phase.slice(1))
        if (sample.persistent > capacity)
          return violation(
            `same completion observer retention`,
            `Persistent native observations grew beyond the anchored fixed purposes.`,
            law,
            { actual: sample.persistent, expected: { atMost: capacity } },
          )
      const end = ends.find((sample) => sample.round === round)!
      if (end.persistent !== 0)
        return violation(
          `ended completion observers`,
          `A settled completion retains a pending continuation after its controlled work drained.`,
          law,
          { actual: end.persistent, expected: 0 },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (history.requiredState ?? state(history)),
    )
      ? pass
      : violation(
          `native resource reach`,
          `The required native completion and purpose history did not run.`,
          receivingLaw,
        )
  },
  calibrations: constructions.flatMap(({ name }) => [
    {
      name: `${name}: missing actual native reach`,
      law: receivingLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      name: `${name}: repeated extra native observer`,
      law,
      difference: `grew`,
      history: { constructed: name },
      driver: (
        history: History,
        observe: (checkpoint: string, value: unknown) => void,
      ) => driver(history, observe, true),
    },
    {
      name: `${name}: duplicate request data is not multiset equality`,
      law: receivingLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `replay resources`) return entry
          const sample = entry.value as Sample
          return sample.step === 0
            ? entry
            : {
                ...entry,
                value: {
                  ...sample,
                  submittedRequestData: [
                    ...sample.submittedRequestData,
                    sample.submittedRequestData[0]!,
                  ],
                },
              }
        }),
    },
    {
      name: `${name}: another completion is not a duplicate`,
      law: receivingLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `replay resources`
            ? {
                ...entry,
                value: { ...(entry.value as Sample), sameCompletion: false },
              }
            : entry,
        ),
    },
  ]),
})
