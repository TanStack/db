/**
 * Reload law (e) applies at both waits before election reservation: the shared
 * scheduler and the writer Web Lock. The original owner retains its scheduler
 * histories. This companion adds complete startup followed by disposal during
 * the actual writer wait, plus the adjacent live election. It adds no deadline
 * or rollback obligation for a reservation that already entered storage.
 *
 * The shared owner supplies the independent budget model, production loop,
 * and comparison. This grammar uses one to four eager Collections. Managed
 * claims and schema changes remain with the owner's other histories.
 */
import fc from 'fast-check'
import { pass, violation } from '../../db/tests/oracle-property'
import {
  derivedFacts,
  expectedReload,
  reloadViolations,
  reloadWriterContentFields,
  reloadWriterWaitTermViolations,
  reloadWriterWaitViolations,
} from './reload-class-oracle'
import type {
  Observation,
  OraclePropertyOptions,
} from '../../db/tests/oracle-property'
import type {
  ReloadHistory,
  ReloadObservation,
  ReloadWriterWaitObservation,
} from './reload-class-oracle'

type History = ReloadWriterWaitHistory
const state = (lifecycle: Lifecycle, count: number) =>
  reloadWriterWaitState(lifecycle, count)
type Lifecycle = `none` | `dispose-while-waiting`
export type ReloadWriterWaitHistory = ReloadHistory & {
  writerWait: true
  writerWaitRequired: string
}
export const reloadWriterWaitState = (lifecycle: Lifecycle, count: number) =>
  `${lifecycle === `none` ? `live` : `disposed`} election waits for writer lock with ${count} Collections`
const profiles = ([`none`, `dispose-while-waiting`] as const).flatMap(
  (lifecycle) =>
    [1, 2, 3, 4].map((count) => ({
      lifecycle,
      count,
      name: state(lifecycle, count),
    })),
)
const inputs = fc.record({
  collections: fc.array(
    fc.record({
      kind: fc.constant(`eager` as const),
      missing: fc.subarray([...derivedFacts]),
      schemaChange: fc.constant(false),
    }),
    { minLength: 1, maxLength: 4 },
  ),
  databaseDamage: fc.constant(`none` as const),
  grantTasks: fc.constantFrom(1 as const, 2 as const, 5 as const),
  statementLatency: fc.constantFrom(0 as const, 1 as const),
  need: fc.constant(`none` as const),
  lifecycle: fc.constantFrom(`none` as const, `dispose-while-waiting` as const),
})
const arbitrary = inputs.map(
  (input): History => ({
    ...input,
    writerWait: true,
    writerWaitRequired: state(input.lifecycle, input.collections.length),
  }),
  (value: unknown) => {
    if (
      !value ||
      typeof value !== `object` ||
      !(`writerWait` in value) ||
      value.writerWait !== true ||
      !(`writerWaitRequired` in value)
    )
      throw new Error(`missing writer-wait construction`)
    const { writerWait: _wait, writerWaitRequired, ...input } = value as History
    if (
      !inputs.canShrinkWithoutContext(input) ||
      writerWaitRequired !==
        state(input.lifecycle as Lifecycle, input.collections.length)
    )
      throw new Error(`invalid writer-wait construction`)
    return input
  },
)

type Result = {
  failures: ReadonlyArray<string>
  writerWait?: ReloadWriterWaitObservation
  diagnostics?: ReloadObservation[`writerWaitDiagnostics`]
}
const resultOf = (trace: ReadonlyArray<Observation>) =>
  trace[0]?.value as Result | undefined
function reached(history: History, result: Result | undefined) {
  const actual = result?.writerWait
  return actual?.startupComplete &&
    actual.seededEvidence &&
    actual.drained &&
    actual.pendingWriters === history.collections.length &&
    actual.reservationsBeforeRelease === 0 &&
    actual.disposedBeforeRelease ===
      (history.lifecycle === `dispose-while-waiting`)
    ? [state(history.lifecycle as Lifecycle, history.collections.length)]
    : []
}

export function reloadWriterWaitOptions(
  receive: (history: ReloadHistory) => Promise<ReloadObservation>,
): Omit<OraclePropertyOptions<History, null, History>, `id` | `owns`> {
  return {
    law: {
      statement: `An election disposed during its actual writer-lock wait reserves no durable term; its live neighbor reserves exactly once after release. Both preserve completed startup work and stored rows.`,
      authority: `Reload-class oracle law (e), including tab close while terms wait in merged PR #2219.`,
      limits: `One to four eager Collections, complete startup before disposal, no data writes during the held writer lock. No managed-claim, schema-reset, already-entered reservation rollback, or wall-clock completion claim.`,
    },
    histories: {
      arbitrary,
      fixedSeeds: [22191],
      runs: 12,
      states: profiles.map(({ name }) => name),
      constructed: profiles.map(({ name, lifecycle, count }) => ({
        name,
        enters: [name],
        build: (history: History): History => ({
          ...history,
          lifecycle,
          collections: Array.from({ length: count }, (_, index) => ({
            ...history.collections[index % history.collections.length]!,
          })),
          writerWaitRequired: name,
        }),
      })),
    },
    model: () => null,
    driver: async (history, observe) => {
      const actual = await receive(history)
      if (process.env.RELOAD_ORACLE_DEBUG)
        console.log(`RELOAD_WRITER_WAIT`, JSON.stringify({ history, actual }))
      // SQL identities and interleavings are incidental. Preserve the shared
      // owner's complete judgment and the exact lower-boundary certificates.
      observe(`writer callbacks drained`, {
        failures: reloadViolations(
          history,
          actual,
          expectedReload(history, actual),
        ),
        writerWait: actual.writerWait,
        diagnostics: actual.writerWaitDiagnostics,
      } satisfies Result)
    },
    reached: (history, trace) => reached(history, resultOf(trace)),
    check: (history, trace) => {
      const result = resultOf(trace)
      const termFailures = reloadWriterWaitTermViolations(
        history,
        result?.writerWait,
      )
      const failures = result
        ? [
            ...result.failures,
            ...reloadWriterWaitViolations(history, result.writerWait),
          ]
        : [`missing observation`]
      const diagnostics = result?.diagnostics ?? []
      const withDiagnostics = (verdict: ReturnType<typeof violation>) => ({
        ...verdict,
        ...(diagnostics.length
          ? {
              cause: new AggregateError(
                diagnostics,
                `Secondary writer-wait receiving failures`,
              ),
            }
          : {}),
      })
      if (termFailures.length)
        return withDiagnostics(
          violation(
            `writer callbacks drained`,
            termFailures.join(`; `),
            `writer-wait durable term`,
          ),
        )
      if (failures.length)
        return withDiagnostics(
          violation(
            `writer callbacks drained`,
            failures.join(`; `),
            `reload writer-wait work and durability`,
          ),
        )
      if (diagnostics.length)
        throw new AggregateError(diagnostics, `Writer-wait receiving failed`)
      if (!reached(history, result).includes(history.writerWaitRequired))
        return violation(
          `writer callbacks drained`,
          `missing ${history.writerWaitRequired}`,
          `writer-wait reach`,
        )
      const cut = result?.writerWait
      if (
        !cut ||
        cut.finalTerms.length !== history.collections.length ||
        cut.reopenedTerms.length !== history.collections.length ||
        [cut.contents.after, cut.contents.reopened].some(
          (contents) =>
            contents?.length !== history.collections.length ||
            contents.some((content) =>
              reloadWriterContentFields.some(
                (field) => content[field] === undefined,
              ),
            ),
        )
      )
        return violation(
          `writer callbacks drained`,
          `missing final storage reopen`,
          `writer-wait reach`,
        )
      return pass
    },
    calibrations: [
      {
        name: `a live election cannot regress its durable term`,
        history: { constructed: state(`none`, 1) },
        law: `writer-wait durable term`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            const lower = result.writerWait!.baselineTerms.map(
              (term) => term - 1,
            )
            return {
              ...entry,
              value: {
                ...result,
                writerWait: {
                  ...result.writerWait!,
                  finalTerms: lower,
                  reopenedTerms: [...lower],
                },
              },
            }
          }),
      },
      ...profiles.map(({ name }) => ({
        name: `a label alone cannot witness ${name}`,
        history: { constructed: name },
        law: `reload writer-wait work and durability`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => ({
            ...entry,
            value: { ...(entry.value as Result), writerWait: undefined },
          })),
      })),
      ...([`term`, `reopened term`, `metadata`] as const).map((fault) => ({
        name: `live writer wait cannot hide changed ${fault}`,
        history: { constructed: state(`none`, 1) },
        law:
          fault === `metadata`
            ? `reload writer-wait work and durability`
            : `writer-wait durable term`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            const cut = result.writerWait!
            return {
              ...entry,
              value: {
                ...result,
                writerWait: {
                  ...cut,
                  ...(fault === `term`
                    ? { finalTerms: [...cut.baselineTerms] }
                    : fault === `reopened term`
                      ? {
                          reopenedTerms: cut.reopenedTerms.map(
                            (value) => value + 1,
                          ),
                        }
                      : {
                          contents: {
                            ...cut.contents,
                            reopened: cut.contents.before.map((content) => ({
                              ...content,
                              metadata: [{ key: `wrong`, value: `wrong` }],
                            })),
                          },
                        }),
                },
              },
            }
          }),
      })),
      {
        name: `a later diagnostic cannot erase the captured durable term mismatch`,
        history: { constructed: state(`none`, 1) },
        law: `writer-wait durable term`,
        driver: async (
          history: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) => {
          const actual = await receive({
            ...history,
            writerWaitDiagnosticFault: `term`,
          })
          observe(`writer callbacks drained`, {
            failures: reloadViolations(
              history,
              actual,
              expectedReload(history, actual),
            ),
            writerWait: actual.writerWait,
            diagnostics: actual.writerWaitDiagnostics,
          } satisfies Result)
        },
      },
      // The receiver measures the durable cut first and reads diagnostics
      // after it. A later diagnostic failure, including one that interrupts
      // the second Collection's read, must not replace the measured mismatch
      // with a receiving error or a pass.
      ...(
        [
          { fault: `contents`, collections: 1 },
          { fault: `partial-term`, collections: 2 },
          { fault: `partial-contents`, collections: 2 },
        ] as const
      ).map(({ fault, collections }) => ({
        name: `a later diagnostic cannot erase the captured ${fault} mismatch`,
        history: { constructed: state(`none`, collections) },
        law: fault.endsWith(`term`)
          ? `writer-wait durable term`
          : `reload writer-wait work and durability`,
        difference: fault.endsWith(`term`)
          ? `durable election term`
          : `writer-wait election changed durable rows, metadata, row version or reset epoch`,
        driver: async (
          history: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) => {
          const actual = await receive({
            ...history,
            writerWaitDiagnosticFault: fault,
          })
          observe(`writer callbacks drained`, {
            failures: reloadViolations(
              history,
              actual,
              expectedReload(history, actual),
            ),
            writerWait: actual.writerWait,
            diagnostics: actual.writerWaitDiagnostics,
          } satisfies Result)
        },
      })),
      // A cut that proves the wait but lacks one Collection's final storage
      // reopen has not shown that the election left storage unchanged.
      ...([`final term`, `reopened content`] as const).map((omitted) => ({
        name: `a writer-wait cut cannot omit a Collection's ${omitted}`,
        history: { constructed: state(`none`, 2) },
        law: `writer-wait reach`,
        difference: `missing final storage reopen`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            const result = entry.value as Result
            const cut = result.writerWait!
            return {
              ...entry,
              value: {
                ...result,
                writerWait:
                  omitted === `final term`
                    ? {
                        ...cut,
                        finalTerms: cut.finalTerms.slice(0, -1),
                        reopenedTerms: cut.reopenedTerms.slice(0, -1),
                      }
                    : {
                        ...cut,
                        contents: {
                          ...cut.contents,
                          reopened: cut.contents.reopened?.map(
                            (content, index) =>
                              index === 0
                                ? { ...content, rows: undefined }
                                : content,
                          ),
                        },
                      },
              },
            }
          }),
      })),
    ],
    timeout: 120_000,
  }
}
