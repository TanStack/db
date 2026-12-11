import { fc } from '@fast-check/vitest'
import { oracleProperty } from '../oracle-config.js'
import {
  checkEffectGrouped,
  checkEffectPredicate,
  checkEffectWeighted,
} from './includes-effect-conservation-check-oracle.js'
import {
  conservationFreedomStates,
  conservationReach,
  distinctAllocationSeveral,
  groupedProjectionLaw,
  groupedProjectionModel,
  predicateIntervalLaw,
  predicateIntervalModel,
  survivorPreservation,
  survivorRefresh,
  weightedFacadeCuts,
  weightedFacadeLaw,
  weightedFacadeModel,
} from './includes-projection-conservation-check-oracle.js'
import {
  runEffectGroupedHistory,
  runEffectPredicateHistory,
  runEffectWeightedHistory,
} from './projection-effect-conservation-driver.js'
import type { NativeKeyFault } from './projection-effect-conservation-driver.js'
import type { EffectWeightedHistory } from './includes-effect-conservation-check-oracle.js'
import type {
  GroupedProjectionHistory,
  PredicateIntervalHistory,
} from './includes-projection-conservation-check-oracle.js'
import type { Observation } from '../oracle-config.js'

/**
 * Actual Effects receive the same conservation judgment as the raw compiler.
 * Several source parents share a published child facade; their independent
 * source keys supply ordinary multiplicity. Full exit/reentry and replacement
 * exercise current and previous selected values through both callback channels.
 * Child-only writes preserve prior scalar/function output. This adds no global
 * lifetime or function-allocation policy and makes no provider/framework claim.
 * Records and constant-result functions are supported Effect row objects;
 * scalar/null outputs remain with the existing exported-compiler receiver.
 *
 * Separate source keys let the Effect preserve survivors and allocate one
 * DISTINCT function per key, the choices the raw compiler does not make; both
 * are required reach states here. The opaque key observation is judged by the
 * same histories: a collapsed or unmemoized name fails clean DISTINCT runs, and
 * a native spelling fails the determinism units. Key-fault calibrations run
 * production with one wrong native key before that observation sees it.
 */
/**
 * Calibration edits for the Effect receiving judgment. Event edits rewrite the
 * recorded callback observation of one channel. A native key fault instead
 * runs production with one wrong native key, so the shared opaque key
 * observation sees it exactly as it would see a production key: a collision
 * stays a collision, an unseen key stays absent and a malformed key stays
 * malformed. A truncated channel ends after its edited cut; it isolates the
 * semantic signed judgment from later callback continuity.
 */
type EffectCut = {
  events: Array<unknown>
  deltas: Array<unknown>
  [field: string]: unknown
}
function editEffectCut(
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  edit: (cut: EffectCut) => unknown,
): ReadonlyArray<Observation> {
  return trace.map((entry) =>
    entry.checkpoint === checkpoint
      ? { ...entry, value: edit(entry.value as EffectCut) }
      : entry,
  )
}
function missedChannelCut(
  trace: ReadonlyArray<Observation>,
  cut: (typeof weightedFacadeCuts)[number],
): ReadonlyArray<Observation> {
  const later = new Set(
    weightedFacadeCuts
      .slice(weightedFacadeCuts.indexOf(cut) + 1)
      .map((name) => `batch/${name}`),
  )
  return editEffectCut(
    trace.filter(({ checkpoint }) => !later.has(checkpoint)),
    `batch/${cut}`,
    (value) => ({ ...value, events: [], deltas: [] }),
  )
}
function faultedEffect(fault: () => NativeKeyFault) {
  return (
    history: EffectWeightedHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ) => runEffectWeightedHistory(history, observe, fault())
}

export function registerEffectConservationOracles() {
  const weightedStates = (
    [`plain`, `distinct`, `selected-order`] as const
  ).flatMap((operator) =>
    ([`record`, `reference`] as const).flatMap((kind) =>
      [false, true].flatMap((readsFacade) =>
        [false, true].map((having) => ({
          operator,
          kind,
          readsFacade,
          having,
          name: `effect/${operator}/${kind}/reads=${readsFacade}/having=${having}`,
        })),
      ),
    ),
  )
  oracleProperty({
    id: `includes-functional-projection.effect-facade-weighted`,
    law: {
      statement: weightedFacadeLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, exact weighted retirement, no hidden child dependency, immutable prior values and normative laws 2/9; packages/db/src/query/effect.ts DeltaEvent documents update.previousValue and enter/exit membership.`,
      limits: `Actual createEffect over controlled eager source Collections and one shared published facade. Record/function SELECT; plain/DISTINCT/limit1; HAVING and read/control cases; support two through four. Both callback channels share the existing weighted model and comparison. Exact function allocation count within source support is unresolved. No provider/framework/async-demand claim.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: {
      arbitrary: fc.record({
        operator: fc.constantFrom(
          `plain` as const,
          `distinct` as const,
          `selected-order` as const,
        ),
        kind: fc.constantFrom(`record` as const, `reference` as const),
        readsFacade: fc.boolean(),
        having: fc.boolean(),
        initial: fc.integer({ min: 1, max: 3 }),
        added: fc.integer({ min: 1, max: 3 }),
        removed: fc.integer({ min: 0, max: 3 }),
        support: fc.integer({ min: 2, max: 4 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      // Separate source keys let the Effect preserve survivors and allocate
      // one DISTINCT function per key. The raw compiler owner reaches the other
      // choice of each pair with the same model and comparison.
      states: [
        ...weightedStates.map(({ name }) => name),
        survivorPreservation,
        distinctAllocationSeveral,
      ],
      measured: conservationFreedomStates.filter(
        (state) =>
          state !== survivorPreservation && state !== distinctAllocationSeveral,
      ),
      constructed: [
        ...weightedStates.flatMap((state) =>
          Array.from({ length: 5 }, (_, index) => ({
            name: `${state.name}/${index}`,
            enters: [state.name],
            build: (sample: EffectWeightedHistory): EffectWeightedHistory => ({
              ...sample,
              operator: state.operator,
              kind: state.kind,
              readsFacade: state.readsFacade,
              having: state.having,
            }),
          })),
        ),
        {
          name: `survivor preservation/plain/record`,
          enters: [
            `effect/plain/record/reads=true/having=false`,
            survivorPreservation,
          ],
          build: (sample: EffectWeightedHistory): EffectWeightedHistory => ({
            ...sample,
            operator: `plain`,
            kind: `record`,
            readsFacade: true,
            having: false,
          }),
        },
        {
          name: `DISTINCT function allocation several`,
          enters: [
            `effect/distinct/reference/reads=true/having=false`,
            distinctAllocationSeveral,
          ],
          build: (sample: EffectWeightedHistory): EffectWeightedHistory => ({
            ...sample,
            operator: `distinct`,
            kind: `reference`,
            readsFacade: true,
            having: false,
          }),
        },
      ],
      fixed: [
        {
          name: `actual Effect retires a captured facade count`,
          history: {
            operator: `plain`,
            kind: `record`,
            readsFacade: true,
            having: false,
            initial: 1,
            added: 1,
            removed: 1,
            support: 2,
          },
        },
      ],
    },
    resolve: (history) => ({
      ...history,
      removed: Math.min(history.removed, history.added),
    }),
    reached: (history, trace) =>
      conservationReach(
        trace,
        `batch/partial support retirement`,
        history.operator === `distinct` && history.kind === `reference`
          ? `batch/initial`
          : undefined,
      ),
    model: weightedFacadeModel,
    driver: runEffectWeightedHistory,
    check: checkEffectWeighted,
    calibrations: [
      {
        name: `rejects changed actual retained function output`,
        law: weightedFacadeLaw,
        difference: `prior function snapshot changed or was not observed`,
        history: {
          constructed: `effect/plain/reference/reads=true/having=false/0`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `batch/child growth`) return entry
            const value = entry.value as {
              functions: Array<{ reference: number; value: number }>
            }
            return {
              ...entry,
              value: {
                ...value,
                functions: value.functions.map((probe, index) =>
                  index === 0 ? { ...probe, value: probe.value + 1 } : probe,
                ),
              },
            }
          }),
      },
      {
        name: `rejects changed actual retained record output`,
        law: weightedFacadeLaw,
        difference: `A previously delivered fixture record changed.`,
        history: {
          constructed: `effect/plain/record/reads=true/having=false/0`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `named/child growth`) return entry
            const value = entry.value as {
              retained: Array<{
                reference: number
                initial: unknown
                current: { count: number }
              }>
            }
            return {
              ...entry,
              value: {
                ...value,
                retained: value.retained.map((probe, index) =>
                  index === 0
                    ? { ...probe, current: { count: probe.current.count + 1 } }
                    : probe,
                ),
              },
            }
          }),
      },
      {
        name: `rejects an incorrect actual previousValue`,
        law: weightedFacadeLaw,
        difference: `Effect did not retire the prior delivered value.`,
        history: {
          constructed: `effect/plain/record/reads=true/having=false/0`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `batch/same-key replacement`) return entry
            const value = entry.value as {
              events: Array<{ type: string; previousValue?: { count: number } }>
            }
            return {
              ...entry,
              value: {
                ...value,
                events: value.events.map((event) =>
                  event.type === `update`
                    ? {
                        ...event,
                        previousValue: {
                          count: event.previousValue!.count + 1,
                        },
                      }
                    : event,
                ),
              },
            }
          }),
      },
      // Each public channel is judged on its own: a wrong named channel fails
      // even though the batch channel is clean.
      {
        name: `rejects changed named-channel retained function output`,
        law: weightedFacadeLaw,
        difference: `prior function snapshot changed or was not observed`,
        history: {
          constructed: `effect/plain/reference/reads=true/having=false/1`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editEffectCut(trace, `named/child growth`, (value) => ({
            ...value,
            functions: (
              value.functions as Array<{ reference: number; value: number }>
            ).map((probe, index) =>
              index === 0 ? { ...probe, value: probe.value + 1 } : probe,
            ),
          })),
      },
      {
        name: `rejects a disposed Effect retaining its old output`,
        law: weightedFacadeLaw,
        difference: `The Effect receiving cut failed before semantic comparison.`,
        history: {
          constructed: `effect/plain/record/reads=true/having=false/1`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          editEffectCut(trace, `batch/child growth`, (value) => ({
            ...value,
            disposed: true,
            error: `Effect source: graph failed`,
          })),
      },
      {
        name: `requires both actual callback channels`,
        law: weightedFacadeLaw,
        difference: `missing or failed cut`,
        history: {
          constructed: `effect/plain/record/reads=true/having=false/2`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => !checkpoint.startsWith(`named/`)),
      },
      ...([null, undefined] as const).flatMap((absent) => [
        {
          name: `rejects a missing Effect cut ${String(absent)} at the boundary`,
          law: weightedFacadeLaw,
          difference: `The actual Effect channel did not supply its callback observations.`,
          history: {
            constructed: `effect/plain/record/reads=true/having=false/3`,
          },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            editEffectCut(trace, `batch/child growth`, () => absent),
        },
        {
          name: `rejects an empty Effect event ${String(absent)} at the boundary`,
          law: weightedFacadeLaw,
          difference: `Effect delivered a malformed public event.`,
          history: {
            constructed: `effect/plain/record/reads=true/having=false/4`,
          },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            editEffectCut(trace, `batch/child growth`, (value) => ({
              ...value,
              events: [absent],
            })),
        },
      ]),
      // DISTINCT keys are opaque, so the shared key observation renames them.
      // The renaming must not hide a missed change from the signed judgment.
      {
        name: `rejects a missed replacement after opaque key observation`,
        law: weightedFacadeLaw,
        difference: `wrong current selected meaning`,
        history: {
          constructed: `effect/distinct/record/reads=true/having=false/0`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          missedChannelCut(trace, `same-key replacement`),
      },
      {
        name: `rejects a missed exit after opaque key observation`,
        law: weightedFacadeLaw,
        difference: `wrong known result multiplicity`,
        history: {
          constructed: `effect/distinct/record/reads=true/having=false/1`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          missedChannelCut(trace, `full support retirement`),
      },
      {
        name: `rejects a retirement for the wrong opaque key`,
        law: weightedFacadeLaw,
        difference: `Effect changed an absent key.`,
        history: {
          constructed: `effect/distinct/record/reads=true/having=false/2`,
        },
        driver: faultedEffect(
          () => (cut, key) => (cut === `same-key replacement` ? 97 : key),
        ),
      },
      {
        name: `rejects an exit attributed to another active opaque key`,
        law: weightedFacadeLaw,
        difference: `Effect did not retire the prior delivered value.`,
        history: { constructed: `DISTINCT function allocation several` },
        driver: faultedEffect(() => {
          let firstKey: unknown
          return (cut, key) => {
            if (cut === `initial`) firstKey ??= key
            return cut === `partial support retirement` ? firstKey : key
          }
        }),
      },
      {
        name: `preserves a native collision for the shared key check to reject`,
        law: weightedFacadeLaw,
        difference: `Effect entered an already active key.`,
        history: {
          constructed: `effect/distinct/reference/reads=true/having=false/0`,
        },
        driver: faultedEffect(() => {
          let firstKey: unknown
          return (cut, key) => {
            if (cut !== `initial`) return key
            firstKey ??= key
            return firstKey
          }
        }),
      },
      {
        name: `does not turn a malformed opaque key into a valid key`,
        law: weightedFacadeLaw,
        difference: `Effect delivered a malformed public event.`,
        history: {
          constructed: `effect/distinct/record/reads=true/having=false/3`,
        },
        driver: faultedEffect(
          () => (cut, key) => (cut === `initial` ? null : key),
        ),
      },
    ],
  })

  const predicateStates = (
    [`where`, `having`, `grouped having`] as const
  ).flatMap((mode) =>
    ([`plain`, `distinct`, `ordered`] as const).flatMap((operator) =>
      [false, true].map((initialVisible) => ({
        mode,
        operator,
        initialVisible,
        name: `effect/${mode}/${operator}/initial-visible=${initialVisible}`,
      })),
    ),
  )
  oracleProperty({
    id: `includes-functional-projection.effect-predicate-interval`,
    law: {
      statement: predicateIntervalLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, exact weighted retirement, no hidden child dependency and normative laws 2/9; packages/db/src/query/effect.ts DeltaEvent documents update.previousValue and enter/exit membership.`,
      limits: `Actual createEffect over controlled eager source parents sharing one published facade. WHERE/non-grouped/grouped HAVING, plain/DISTINCT/limit1, initially accepted/rejected, support two through four. Both callback channels share the existing predicate model and comparison. Only selected-id output is judged; the grouped row's Collection field remains a live handle. No provider/framework/async-demand claim.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/group-by.ts#processGroupBy`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: {
      arbitrary: fc.record({
        mode: fc.constantFrom(
          `where` as const,
          `having` as const,
          `grouped having` as const,
        ),
        operator: fc.constantFrom(
          `plain` as const,
          `distinct` as const,
          `ordered` as const,
        ),
        initialVisible: fc.boolean(),
        support: fc.integer({ min: 2, max: 4 }),
        initial: fc.integer({ min: 1, max: 3 }),
        added: fc.integer({ min: 1, max: 3 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      // Separate source keys let the Effect keep surviving decisions; the raw
      // compiler owner reaches survivor refresh with the same comparison.
      states: [
        ...predicateStates.map(({ name }) => name),
        survivorPreservation,
      ],
      measured: conservationFreedomStates.filter(
        (state) => state !== survivorPreservation,
      ),
      constructed: [
        ...predicateStates.flatMap((state) =>
          Array.from({ length: 5 }, (_, index) => ({
            name: `${state.name}/${index}`,
            enters: [state.name],
            build: (
              sample: PredicateIntervalHistory,
            ): PredicateIntervalHistory => ({
              ...sample,
              mode: state.mode,
              operator: state.operator,
              initialVisible: state.initialVisible,
            }),
          })),
        ),
        {
          name: `survivor preservation/where/plain`,
          enters: [
            `effect/where/plain/initial-visible=false`,
            survivorPreservation,
          ],
          build: (
            sample: PredicateIntervalHistory,
          ): PredicateIntervalHistory => ({
            ...sample,
            mode: `where`,
            operator: `plain`,
            initialVisible: false,
          }),
        },
      ],
      fixed: [
        {
          name: `actual Effect rejects an uninserted predicate exit`,
          history: {
            mode: `where`,
            operator: `plain`,
            initialVisible: false,
            support: 2,
            initial: 1,
            added: 1,
          },
        },
        {
          name: `actual Effect retires non-grouped HAVING output`,
          history: {
            mode: `having`,
            operator: `plain`,
            initialVisible: false,
            support: 2,
            initial: 1,
            added: 1,
          },
        },
        {
          name: `actual Effect retires grouped HAVING output`,
          history: {
            mode: `grouped having`,
            operator: `plain`,
            initialVisible: false,
            support: 2,
            initial: 1,
            added: 1,
          },
        },
      ],
    },
    resolve: (history) => history,
    reached: (_history, trace) =>
      conservationReach(trace, `batch/predicate partial retirement`),
    model: predicateIntervalModel,
    driver: runEffectPredicateHistory,
    check: checkEffectPredicate,
    calibrations: [
      {
        name: `rejects an actual absent predicate exit`,
        law: predicateIntervalLaw,
        difference: `Effect changed an absent key.`,
        history: { constructed: `effect/where/plain/initial-visible=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `batch/predicate partial retirement`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as object),
                    deltas: [{ value: 1, weight: -1 }],
                    events: [{ type: `exit`, key: `absent`, value: 1 }],
                  },
                }
              : entry,
          ),
      },
      {
        name: `requires the actual functional callback path`,
        law: predicateIntervalLaw,
        history: { constructed: `effect/where/plain/initial-visible=false/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            ({ checkpoint }) => checkpoint !== `effect callback path`,
          ),
      },
    ],
  })
  const groupedStates = ([`nested`, `conditional`, `array`] as const).flatMap(
    (shape) =>
      ([1, 2] as const).map((depth) => ({
        shape,
        depth,
        name: `effect/${shape}/QueryRef depth=${depth}`,
      })),
  )
  oracleProperty({
    id: `includes-functional-projection.effect-grouped-interval`,
    law: {
      statement: groupedProjectionLaw,
      authority: `packages/db/src/query/live/ARCHITECTURE.md, weighted relations, grouped result semantics and normative laws 2/9; packages/db/src/query/effect.ts DeltaEvent documents previousValue and enter/exit membership.`,
      limits: `Actual Effect over controlled eager source occurrences, one numeric group, nested/conditional/array projections and QueryRef depth one/two before a function-valued SELECT. Both callback channels share groupedProjectionModel/checkGroupedProjection, allowing preservation or balanced refresh. No provider/framework/async-demand or callback-allocation policy.`,
    },
    owns: [
      `src/query/compiler/index.ts#compileQueryInternal`,
      `src/query/compiler/group-by.ts#processGroupBy`,
      `src/query/effect.ts#createEffect`,
    ],
    histories: {
      arbitrary: fc.record({
        shape: fc.constantFrom(
          `nested` as const,
          `conditional` as const,
          `array` as const,
        ),
        depth: fc.constantFrom(1 as const, 2 as const),
        support: fc.integer({ min: 2, max: 4 }),
        first: fc.integer({ min: -100, max: 100 }),
        step: fc.integer({ min: 1, max: 5 }),
      }),
      runs: 16,
      fixedSeeds: [131],
      // The Effect updates the surviving group with a refreshed function. No
      // production path preserves it: see the coverage map's limits.
      states: [...groupedStates.map(({ name }) => name), survivorRefresh],
      measured: conservationFreedomStates.filter(
        (state) => state !== survivorRefresh,
      ),
      constructed: [
        ...groupedStates.flatMap((state) =>
          Array.from({ length: 5 }, (_, index) => ({
            name: `${state.name}/${index}`,
            enters: [state.name],
            build: (
              sample: GroupedProjectionHistory,
            ): GroupedProjectionHistory => ({
              ...sample,
              shape: state.shape,
              depth: state.depth,
            }),
          })),
        ),
        {
          name: `survivor refresh/nested/QueryRef depth=1`,
          enters: [`effect/nested/QueryRef depth=1`, survivorRefresh],
          build: (
            sample: GroupedProjectionHistory,
          ): GroupedProjectionHistory => ({
            ...sample,
            shape: `nested`,
            depth: 1,
          }),
        },
      ],
      fixed: [
        {
          name: `actual grouped Effect conserves a selected function through partial retirement`,
          history: { shape: `nested`, depth: 1, support: 2, first: 0, step: 1 },
        },
      ],
    },
    resolve: (history) => history,
    reached: (_history, trace) =>
      conservationReach(trace, `batch/partial group support retirement`),
    model: groupedProjectionModel,
    driver: runEffectGroupedHistory,
    check: checkEffectGrouped,
    calibrations: [
      {
        name: `rejects changed grouped Effect function output`,
        law: groupedProjectionLaw,
        history: { constructed: `effect/nested/QueryRef depth=1/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `named/partial group support retirement`)
              return entry
            const value = entry.value as {
              functions: Array<{ reference: number; value: number }>
            }
            return {
              ...entry,
              value: {
                ...value,
                functions: value.functions.map((probe, index) =>
                  index === 0 ? { ...probe, value: probe.value + 1 } : probe,
                ),
              },
            }
          }),
      },
    ],
  })
}
