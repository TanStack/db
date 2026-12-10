/** Shared registration data; native hosts supply only the production driver. */
import { pass, violation } from '../../db/tests/oracle-property'
import {
  atomicReloadConstructions,
  atomicReloadExpected,
  atomicReloadHistoryFor,
  atomicReloadReadModes,
  atomicReloadRetirementConstructions,
  atomicReloadRetirementHistory,
  atomicReloadRetirementState,
  atomicReloadRetirementViolations,
  atomicReloadState,
  atomicReloadViolations,
} from './atomic-subset-reload-oracle'
import type {
  Observation,
  OraclePropertyOptions,
} from '../../db/tests/oracle-property'
import type {
  AtomicReloadHistory,
  AtomicReloadResult,
  AtomicReloadSnapshot,
} from './atomic-subset-reload-oracle'

export function atomicSubsetReloadOptions(
  run: (history: AtomicReloadHistory) => Promise<AtomicReloadResult>,
  readModes: ReadonlyArray<
    AtomicReloadHistory[`readMode`]
  > = atomicReloadReadModes,
): Omit<
  OraclePropertyOptions<
    AtomicReloadHistory,
    ReadonlyArray<AtomicReloadSnapshot>,
    AtomicReloadHistory
  >,
  `id` | `owns`
> {
  const resultOf = (trace: ReadonlyArray<Observation>) =>
    trace[0]?.value as AtomicReloadResult | undefined
  const constructions = atomicReloadConstructions.filter(({ readMode }) =>
    readModes.includes(readMode),
  )
  return {
    law: {
      statement: `Every full reload publishes collection metadata and both active demands from one authored durable revision, never a hybrid of atomic peer commits.`,
      authority: `R5-007 in oracle-coverage.md (#1846, 510cb538c), the #2096 four-oracle review's retained multi-read gap, and the glossary's coherent public snapshot/publication law.`,
      limits: `Native storage with controlled matching coordinator delivery; two on-demand filtered, offset-window or cursor demands, an intervening atomic peer commit or native reset/replacement reusing the same row version, ordinary full reload, full-reload gap, or real reset. No protected seeds, concurrent receiver-source writes, or native transport claim. Native atomic reads have one post-read boundary; legacy metadata and subset seam attribution is challenged separately.`,
    },
    histories: {
      arbitrary: atomicReloadHistoryFor(readModes),
      runs: 4,
      fixedSeeds: [5007],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
    },
    model: (history) => [
      atomicReloadExpected(history, 1),
      atomicReloadExpected(history, 2),
    ],
    driver: async (history, observe) =>
      observe(`native full-reload publications`, await run(history)),
    check: (history, trace, model) => {
      const result = resultOf(trace)
      if (!result)
        return violation(`native full reload`, `missing receiver observations`)
      // Preserve a wrong public result ahead of missing reach or teardown.
      const failures = atomicReloadViolations(history, result, model)
      if (failures.length)
        return violation(
          `reload publication`,
          failures.join(`\n`),
          `atomic reload`,
        )
      const required = atomicReloadState(history)
      if (
        !result.reached.includes(required) ||
        result.intervention !==
          (history.readMode === `atomic` ? `atomic` : history.cut)
      )
        return violation(
          `complete generated reload history`,
          `missing ${required}`,
          `atomic reload reach`,
        )
      if (result.cleanupErrors?.length)
        return violation(`receiver cleanup`, result.cleanupErrors.join(`\n`))
      return pass
    },
    reached: (_history, trace) => resultOf(trace)?.reached ?? [],
    calibrations: [
      // v87 rejected neither corruption under the old check. Each clean
      // legacy profile now reaches its actual seam before atomic credit is
      // substituted. Keep the separately exercised native profile distinct.
      ...constructions
        .filter(
          ({ name, readMode }) =>
            name.includes(`filtered`) && readMode === `legacy`,
        )
        .map((construction) => ({
          name: `an atomic read cannot supply the legacy seam ${construction.name}`,
          history: { constructed: construction.name },
          law: `atomic reload reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((observation) => ({
              ...observation,
              value: {
                ...(observation.value as AtomicReloadResult),
                intervention: `atomic`,
              },
            })),
        })),
      ...constructions
        .filter(
          ({ name, readMode }) =>
            name.includes(`filtered`) && readMode === `atomic`,
        )
        .map((construction) => ({
          name: `a legacy seam cannot supply the atomic profile ${construction.name}`,
          history: { constructed: construction.name },
          law: `atomic reload reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((point) => ({
              ...point,
              value: {
                ...(point.value as AtomicReloadResult),
                intervention: `metadata`,
              },
            })),
        })),
      ...constructions.map((construction) => ({
        name: `a completed reload cannot omit ${construction.name}`,
        history: { constructed: construction.name },
        law: `atomic reload reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((observation) => ({
            ...observation,
            value: {
              ...(observation.value as AtomicReloadResult),
              reached: [],
            },
          })),
      })),
      {
        name: `one row from the next revision cannot join older metadata`,
        history: { constructed: constructions[0]!.name },
        law: `atomic reload`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((observation) => {
            const result = observation.value as AtomicReloadResult
            return {
              ...observation,
              value: {
                ...result,
                observations: result.observations.map((sample) => ({
                  ...sample,
                  rows: sample.rows.map((row, index) =>
                    index === 0 ? { ...row, value: row.value + 1 } : row,
                  ),
                })),
              },
            }
          }),
      },
    ],
    timeout: 60_000,
  }
}

/**
 * Same native receiving loop, separate lifetime judgment. Correct rows cannot
 * excuse fresh adapter work from an ended sync run. Both an ordinary peer
 * commit and reset ABA force the held after-certificate to differ.
 */
export function atomicSubsetReloadRetirementOptions(
  run: (history: AtomicReloadHistory) => Promise<AtomicReloadResult>,
): Omit<
  OraclePropertyOptions<AtomicReloadHistory, 0, AtomicReloadHistory>,
  `id` | `owns`
> {
  const resultOf = (trace: ReadonlyArray<Observation>) =>
    trace[0]?.value as AtomicReloadResult | undefined
  return {
    law: {
      statement: `Cleanup synchronously retires the receiving sync run: a completed certificate read may return, but retrying it cannot start another adapter read after cleanup begins.`,
      authority: `The glossary's cleanup and cleanup-start laws; the persisted owner's existing ended-run storage-admission fence.`,
      limits: `The shared native reload histories through a valid legacy scoped adapter, with its second position-only snapshot withheld after native completion. The driver starts cleanup, releases that snapshot, and awaits the actual hydration scope and cleanup before counting read entries. Already started reads may finish; no transport cancellation or private-turn deadline is required.`,
    },
    histories: {
      arbitrary: atomicReloadRetirementHistory,
      runs: 4,
      fixedSeeds: [50071],
      states: atomicReloadRetirementConstructions.flatMap(
        ({ enters }) => enters,
      ),
      constructed: atomicReloadRetirementConstructions,
    },
    model: () => 0 as const,
    driver: async (history, observe) =>
      observe(`native reload cleanup`, await run(history)),
    check: (history, trace, expectedReadStarts) => {
      const result = resultOf(trace)
      if (!result)
        return violation(
          `native reload cleanup`,
          `missing receiver observations`,
        )
      const failures = atomicReloadRetirementViolations(
        result,
        expectedReadStarts,
      )
      if (failures.length)
        return violation(
          `adapter admission after cleanup start`,
          failures.join(`\n`),
          `atomic reload retirement`,
        )
      const required = atomicReloadRetirementState(history)
      if (
        !result.reached.includes(required) ||
        result.intervention !== history.cut
      )
        return violation(
          `complete generated retirement history`,
          `missing ${required}`,
          `atomic reload retirement reach`,
        )
      if (result.cleanupErrors?.length)
        return violation(`receiver cleanup`, result.cleanupErrors.join(`\n`))
      return pass
    },
    reached: (_history, trace) => resultOf(trace)?.reached ?? [],
    calibrations: [
      ...atomicReloadRetirementConstructions
        .filter(({ name }) => name.includes(`filtered`))
        .map((construction) => ({
          name: `cleanup cannot credit the opposite seam ${construction.name}`,
          history: { constructed: construction.name },
          law: `atomic reload retirement reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((observation) => {
              const result = observation.value as AtomicReloadResult
              return {
                ...observation,
                value: {
                  ...result,
                  intervention:
                    result.intervention === `metadata` ? `subset` : `metadata`,
                },
              }
            }),
        })),
      ...atomicReloadRetirementConstructions.map((construction) => ({
        name: `a completed retirement cannot omit ${construction.name}`,
        history: { constructed: construction.name },
        law: `atomic reload retirement reach`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((observation) => ({
            ...observation,
            value: {
              ...(observation.value as AtomicReloadResult),
              reached: [],
            },
          })),
      })),
      {
        name: `one adapter read after cleanup violates retirement`,
        history: { constructed: atomicReloadRetirementConstructions[0]!.name },
        law: `atomic reload retirement`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((observation) => {
            const result = observation.value as AtomicReloadResult
            return {
              ...observation,
              value: {
                ...result,
                retirement: {
                  ...result.retirement!,
                  readsStartedAfterCleanup: [`loadResumeSnapshot`],
                },
              },
            }
          }),
      },
    ],
    timeout: 60_000,
  }
}
