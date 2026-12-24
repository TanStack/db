/**
 * The primary session comparison runs before a real host restores fresh runs.
 * The receiving driver matches each authored transaction ID to the actual
 * notice at both coordinators, then drains each wrapper's apply work. Cuts
 * retain source, peer and durable reads at that boundary. Request/notice
 * provenance remains raw diagnostic data; it never supplies model expectations.
 */
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import { describeOracleCleanupError } from '../../db/tests/oracle-cleanup'
import { runSessionHistory } from '../../db/tests/sync-metadata-session-oracle'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import { recreationPlan } from './sync-metadata-recreation-history-oracle'
import { metadataRecreationDiagnosticFailure } from './sync-metadata-recreation-faults'
import type {
  SessionDiagnostic,
  SessionDriver,
  SessionObservationCut,
} from '../../db/tests/sync-metadata-session-oracle'
import type { MetadataRecreationHistory } from './sync-metadata-recreation-history-oracle'
import type { observeMetadataFreshRuns } from './sync-metadata-fresh-run-driver'
import type {
  MetadataReceivingProvenance,
  MetadataSourceCommit,
} from './sync-metadata-session-receiving-driver'

/**
 * Deliberate wrong receivers for the recreation calibrations. A revival
 * fault shows the dropped metadata write again from the recreation's commit
 * (`late-durable-revival`: only from the history's last commit). The
 * `durable-revival-then-*` faults add a later failure after that first
 * mismatch: a later authored commit throws, a later flush throws a nested
 * AggregateError, or the cold restore rejects. `setup-failure` rejects the
 * receiver before any action runs. The recorder must keep the earliest
 * mismatch beside each later failure, keep comparing later cuts, and never
 * report an unstarted run as a completed one.
 */
export type RecreationFault =
  | `peer-revival`
  | `durable-revival`
  | `durable-revival-then-action`
  | `durable-revival-then-flush`
  | `durable-revival-then-cold`
  | `late-durable-revival`
  | `setup-failure`
/** The value a revival fault shows for the row's dropped metadata write. */
const revived = { revived: true }
export async function recordMetadataRecreation(
  history: MetadataRecreationHistory,
  createDriver: () => Promise<
    SessionDriver & {
      sourceCommits?: () => ReadonlyArray<MetadataSourceCommit>
      receivingProvenance?: () => MetadataReceivingProvenance
    }
  >,
  coldRestore?: () => ReturnType<typeof observeMetadataFreshRuns>,
  fault?: RecreationFault,
) {
  const cuts: Array<
    SessionObservationCut & {
      storedRows?: Record<string, unknown>
      storedRowMetadata?: Record<string, unknown>
    }
  > = []
  let readDurable: () => {
    storedRows?: Record<string, unknown>
    storedRowMetadata?: Record<string, unknown>
  } = () => ({})
  const cleanupErrors: Array<string> = []
  const recordingDiagnostics: Array<SessionDiagnostic> = []
  const { actions, recreationStep } = recreationPlan(history)
  const recreationCommit = actions
    .slice(0, recreationStep + 1)
    .filter((action) => action.type === `commit`).length
  const lastCommit = actions.filter((action) => action.type === `commit`).length
  let commits = 0
  const durableRevival = () =>
    (fault?.startsWith(`durable-revival`) === true &&
      commits >= recreationCommit) ||
    (fault === `late-durable-revival` && commits >= lastCommit)
  const restore =
    fault === `durable-revival-then-cold`
      ? () => Promise.reject(new Error(`injected cold restore failure`))
      : coldRestore
  let sourceCommits: () => ReadonlyArray<MetadataSourceCommit> = () => []
  let receivingProvenance: (() => MetadataReceivingProvenance) | undefined
  let driverCreated = false as boolean
  let result: Awaited<ReturnType<typeof runSessionHistory>>
  try {
    result = await runSessionHistory(
      sessionGrammarPaths[history.path],
      actions,
      async () => {
        if (fault === `setup-failure`)
          throw new TypeError(`injected source setup failure`)
        const driver = await createDriver()
        driverCreated = true
        sourceCommits = driver.sourceCommits ?? (() => [])
        readDurable = () => ({
          ...(driver.storedRows ? { storedRows: driver.storedRows() } : {}),
          ...(driver.storedRowMetadata
            ? { storedRowMetadata: driver.storedRowMetadata() }
            : {}),
        })
        receivingProvenance = driver.receivingProvenance
        return {
          ...driver,
          ...(driver.peerReplica
            ? {
                peerReplicaCheckpoint: `each-step` as const,
                peerReplica: () => {
                  const replica = driver.peerReplica!()
                  return fault === `peer-revival` && commits >= recreationCommit
                    ? {
                        ...replica,
                        rowMetadata: {
                          ...replica.rowMetadata,
                          [history.key]: revived,
                        },
                      }
                    : replica
                },
              }
            : {}),
          commit: async () => {
            await driver.commit()
            commits++
            if (
              fault === `durable-revival-then-action` &&
              commits === recreationCommit + 1
            )
              throw new Error(`injected later action failure`)
          },
          ...(fault === `durable-revival-then-flush`
            ? {
                flush: async () => {
                  await driver.flush()
                  if (commits > recreationCommit)
                    metadataRecreationDiagnosticFailure(`flush`)
                },
              }
            : {}),
          ...(driver.storedRowMetadata
            ? {
                storedRowMetadata: () => {
                  const metadata = driver.storedRowMetadata!()
                  return durableRevival()
                    ? { ...metadata, [history.key]: revived }
                    : metadata
                },
              }
            : {}),
          ...(driver.storedMetadataTrace
            ? {
                storedMetadataTrace: () => {
                  const trace = driver.storedMetadataTrace!()
                  return durableRevival()
                    ? trace.map((entry, index) =>
                        index === trace.length - 1
                          ? { ...entry, [history.key]: revived }
                          : entry,
                      )
                    : trace
                },
              }
            : {}),
          cleanup: async () => {
            try {
              await driver.cleanup()
            } catch (error) {
              cleanupErrors.push(describeOracleCleanupError(error))
              recordingDiagnostics.push({
                step: actions.length,
                checkpoint: `cleanup`,
                error: captureMetadataDiagnosticError(error),
              })
            }
          },
        }
      },
      (cut) =>
        cuts.push(
          structuredClone({
            ...cut,
            ...(`failure` in cut
              ? { failure: captureMetadataDiagnosticError(cut.failure) }
              : {}),
            ...readDurable(),
          }),
        ),
      true,
    )
  } catch (error) {
    recordingDiagnostics.push({
      step: -1,
      checkpoint: `recording`,
      error: captureMetadataDiagnosticError(error),
    })
    result = {
      mismatch: cuts.find((cut) => cut.mismatch)?.mismatch,
      steps: new Set(
        cuts
          .filter((cut) => cut.step >= 0 && cut.action !== `settle`)
          .map((cut) => cut.step),
      ).size,
      recoveryInputs: [],
    }
  }
  let cold: Awaited<ReturnType<typeof observeMetadataFreshRuns>> | undefined
  try {
    cold = driverCreated && restore ? await restore() : undefined
  } catch (error) {
    recordingDiagnostics.push({
      step: actions.length,
      checkpoint: `cold restore`,
      error: captureMetadataDiagnosticError(error),
    })
  }
  for (const error of cold?.cleanupDiagnostics ?? [])
    recordingDiagnostics.push({
      step: actions.length,
      checkpoint: `fresh-run cleanup`,
      error,
    })
  return {
    ...result,
    diagnostics: [...(result.diagnostics ?? []), ...recordingDiagnostics],
    cuts,
    cold,
    sourceCommits: sourceCommits(),
    receivingProvenance: receivingProvenance?.(),
    cleanupErrors: [...cleanupErrors, ...(cold?.cleanupErrors ?? [])],
  }
}
export type MetadataRecreationResult = Awaited<
  ReturnType<typeof recordMetadataRecreation>
>
