/**
 * Shared receiving recorder for the session owner's guarded-cancellation law.
 * It computes no expected row, metadata, receipt, or continuation result.
 * Holds surround the original coordinator call/result; actual notices establish
 * peer delivery. Only an explicit later row-and-token read counts as a restore.
 */
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import { describeOracleCleanupError } from '../../db/tests/oracle-cleanup'
import {
  cancellationSeed,
  cancellationToken,
  cancellationValue,
} from './sync-metadata-guarded-cancellation-oracle'
import type {
  CancellationCheckpoint,
  CancellationHistory,
} from './sync-metadata-guarded-cancellation-oracle'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type {
  SessionObservation,
  SessionPeerReplica,
} from '../../db/tests/sync-metadata-session-oracle'
import type {
  MetadataReceivingDriver,
  MetadataSourceReply,
} from './sync-metadata-session-receiving-driver'
import type { PersistedTx } from '../src/persisted'
import type { observeMetadataFreshRuns } from './sync-metadata-fresh-run-driver'

export type CancellationCut = {
  order: number
  durableOrder?: number
  checkpoint: CancellationCheckpoint
  source: SessionObservation
  status: string
  peer: SessionPeerReplica
  peerCursor: unknown
  sourceCommits: ReturnType<MetadataReceivingDriver[`sourceCommits`]>
  sourceInputs: ReturnType<MetadataReceivingDriver[`sourceOperationPrefix`]>
  durable?: Awaited<
    ReturnType<MetadataReceivingDriver[`readSourceOperationEvidence`]>
  >[`snapshot`]
  signalAborted: boolean
}
export type CancellationResult = {
  cuts: Array<CancellationCut>
  proof: {
    roles?: ReadonlyArray<boolean>
    target?: ReturnType<MetadataReceivingDriver[`receivingTarget`]>
    submitted?: PersistedTx
    reply?: MetadataSourceReply
    readDependency?: unknown
    accepted?: boolean
    events: Partial<
      Record<
        | `commit`
        | `seed`
        | `replyReleased`
        | `cancel`
        | `optimisticReleased`
        | `successor`,
        number
      >
    >
    cancelled: boolean
  }
  publications: Array<{ order: number; rows: Record<string, unknown> }>
  failure?: MetadataDiagnosticError
  successorFailure?: MetadataDiagnosticError
  sameFailure?: boolean
  restore?: unknown
  fresh?: Awaited<ReturnType<typeof observeMetadataFreshRuns>>
  completed: boolean
  diagnostics: Array<{ checkpoint: string; error: MetadataDiagnosticError }>
  cleanupErrors: Array<string>
}

export async function runGuardedCancellation(
  h: CancellationHistory,
  createDriver: () => Promise<MetadataReceivingDriver>,
  fresh: () => Promise<NonNullable<CancellationResult[`fresh`]>>,
): Promise<CancellationResult> {
  const result: CancellationResult = {
    cuts: [],
    proof: { cancelled: false, events: {} },
    publications: [],
    completed: false,
    diagnostics: [],
    cleanupErrors: [],
  }
  const controller = new AbortController()
  let driver: MetadataReceivingDriver | undefined
  let hold:
    ReturnType<MetadataReceivingDriver[`holdSourceCommitReply`]> | undefined
  let capture:
    ReturnType<MetadataReceivingDriver[`captureSourcePublications`]> | undefined
  const pending: Array<Promise<void>> = []
  let firstFailure: unknown
  let secondFailure: unknown
  let checkpoint = `receiving setup`
  let observationOrder = 0
  const event = (name: keyof CancellationResult[`proof`][`events`]) => {
    result.proof.events[name] ??= observationOrder++
  }
  const record = async (cut: CancellationCheckpoint) => {
    checkpoint = cut
    // Freeze the source/peer cut before a diagnostic read can admit more work.
    const source = structuredClone(driver!.observe())
    const status = driver!.sourceStatus()
    const peer = structuredClone(driver!.peerReplica!())
    const peerCursor = structuredClone(driver!.peerSourceCursor())
    const observation: CancellationCut = {
      order: observationOrder++,
      checkpoint: cut,
      source,
      status,
      peer,
      peerCursor,
      sourceCommits: driver!.sourceCommits(),
      sourceInputs: driver!.sourceOperationPrefix(),
      signalAborted: controller.signal.aborted,
    }
    // Retain source reads even if the following diagnostic storage read fails.
    result.cuts.push(observation)
    try {
      const { snapshot } = await driver!.readSourceOperationEvidence()
      observation.durable = snapshot
    } finally {
      observation.durableOrder = observationOrder++
    }
  }
  const applySeed = () => {
    event(`seed`)
    const input = cancellationSeed(h)
    driver!.seed!(1, input.row, input.metadata)
  }
  const cancel = () => {
    event(`cancel`)
    controller.abort()
    result.proof.cancelled = controller.signal.aborted
  }
  try {
    driver = await createDriver()
    driver.startMetadataReceivingRecording()
    result.proof.roles = driver.leaderRoles()
    result.proof.target = driver.receivingTarget()
    await record(`baseline`)
    capture = driver.captureSourcePublications((rows) => {
      result.publications.push({ order: observationOrder++, rows })
    })
    if (h.seed === `before`) applySeed()
    if (h.phase === `after-accepted`) {
      driver.hold(false)
      await driver.flush()
    }
    hold = driver.holdSourceCommitReply({
      beforeWriter: h.phase === `before-writer`,
      ordinary: !h.guarded,
    })
    driver.begin()
    if (h.guarded) driver.expectSourceProgress(undefined)
    driver.collectionSet(`cursor`, cancellationToken(h))
    if (h.effect === `replace`) {
      driver.truncate()
      driver.insert(
        2,
        { id: 2, v: cancellationValue(h, h.repeats - 1) },
        undefined,
      )
    } else
      for (let index = 0; index < h.repeats; index++) {
        const value = cancellationValue(h, index)
        if (h.effect === `row`) driver.update(1, { id: 1, v: value }, undefined)
        else driver.rowSet(1, value)
      }
    if (h.phase === `pre-aborted`) cancel()
    event(`commit`)
    const acceptance = driver.commitWithSignal(controller.signal)
    const commit = acceptance.catch((error: unknown) => {
      firstFailure = error
      result.failure = captureMetadataDiagnosticError(error)
    })
    pending.push(commit)
    if (h.phase !== `pre-aborted`) {
      if (h.phase === `before-writer`) {
        result.proof.submitted = await hold.submitted
        await record(`before coordinator invocation`)
        cancel()
        await record(`cancelled before coordinator invocation`)
        hold.releaseWriter()
      }
      result.proof.reply = await hold.reached
      result.proof.submitted ??= await hold.submitted
      if (
        result.proof.reply.outcome === `returned` &&
        result.proof.reply.response.ok
      )
        await driver.waitForSourcePeerTransaction(result.proof.reply.request)
      if (h.seed === `during`) applySeed()
      await record(`durable result held`)
      if (h.successor !== `none`) {
        driver.begin()
        if (
          h.successor === `read-dependent` ||
          (h.successor === `dependent` && h.path === `full`)
        )
          result.proof.readDependency = driver.observe().collection.cursor
        const sameKey =
          h.successor === `dependent` || h.successor === `same-key-independent`
        const value = {
          id: sameKey ? 1 : 2,
          v: { successor: h.value },
        }
        if (h.successor === `truncate`) driver.truncate()
        else if (sameKey) driver.update(1, value, undefined)
        else driver.insert(2, value, undefined)
        event(`successor`)
        pending.push(
          Promise.resolve(driver.commit()).catch((error: unknown) => {
            secondFailure = error
            result.successorFailure = captureMetadataDiagnosticError(error)
          }),
        )
        await record(`successor queued`)
      }
      if (h.phase === `after-accepted`) {
        event(`replyReleased`)
        hold.release()
        await acceptance
        result.proof.accepted = true
        await record(`core accepted`)
        cancel()
        event(`optimisticReleased`)
        await driver.release()
      } else if (h.phase === `after-durable`) {
        cancel()
        await record(`cancelled with result held`)
      }
      event(`replyReleased`)
      hold.release()
    }
    await Promise.all(pending)
    result.sameFailure =
      firstFailure !== undefined && firstFailure === secondFailure
    // The deciding receipt's continuation ran. No restore or new source input
    // has been admitted merely to make this cut agree with durable storage.
    await record(`source settled`)
    capture.stop()
    capture = undefined
    if (driver.sourceStatus() !== `crashed`) {
      result.restore = await driver.restoreSourceProgress(`cursor`)
      await record(`row-and-token restored`)
    }
    result.completed = true
  } catch (error) {
    result.diagnostics.push({
      checkpoint,
      error: captureMetadataDiagnosticError(error),
    })
  } finally {
    hold?.release()
    capture?.stop()
    if (driver) {
      try {
        await driver.release()
      } catch (error) {
        result.cleanupErrors.push(describeOracleCleanupError(error))
      }
      await Promise.allSettled(pending)
      // A dependent-suffix crash is an expected public result. End its source
      // before the shared fixture's drain can submit an invalid empty commit.
      try {
        await driver.stopSource()
      } catch (error) {
        result.cleanupErrors.push(describeOracleCleanupError(error))
      }
      try {
        await driver.cleanup()
      } catch (error) {
        result.cleanupErrors.push(describeOracleCleanupError(error))
      }
    }
  }
  try {
    result.fresh = await fresh()
  } catch (error) {
    result.diagnostics.push({
      checkpoint: `fresh restore`,
      error: captureMetadataDiagnosticError(error),
    })
  }
  return result
}
