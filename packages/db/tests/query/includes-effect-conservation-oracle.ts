import { fc } from '@fast-check/vitest'
import { oracleProperty } from '../oracle-config.js'
import {
  checkEffectGrouped,
  checkEffectPredicate,
  checkEffectWeighted,
} from './includes-effect-conservation-check-oracle.js'
import {
  groupedProjectionLaw,
  groupedProjectionModel,
  predicateIntervalLaw,
  predicateIntervalModel,
  weightedFacadeLaw,
  weightedFacadeModel,
} from './includes-projection-conservation-check-oracle.js'
import {
  runEffectGroupedHistory,
  runEffectPredicateHistory,
  runEffectWeightedHistory,
} from './projection-effect-conservation-driver.js'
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
 */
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
      states: weightedStates.map(({ name }) => name),
      constructed: weightedStates.flatMap((state) =>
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
    model: weightedFacadeModel,
    driver: runEffectWeightedHistory,
    check: checkEffectWeighted,
    calibrations: [
      {
        name: `rejects changed actual retained function output`,
        law: weightedFacadeLaw,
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
      states: predicateStates.map(({ name }) => name),
      constructed: predicateStates.flatMap((state) =>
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
    model: predicateIntervalModel,
    driver: runEffectPredicateHistory,
    check: checkEffectPredicate,
    calibrations: [
      {
        name: `rejects an actual absent predicate exit`,
        law: predicateIntervalLaw,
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
      states: groupedStates.map(({ name }) => name),
      constructed: groupedStates.flatMap((state) =>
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
      fixed: [
        {
          name: `actual grouped Effect conserves a selected function through partial retirement`,
          history: { shape: `nested`, depth: 1, support: 2, first: 0, step: 1 },
        },
      ],
    },
    resolve: (history) => history,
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
