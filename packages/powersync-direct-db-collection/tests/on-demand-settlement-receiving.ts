import { untilOnDemandStream } from '../../db-adapter-conformance/tests/on-demand-streams-driver'
import {
  authoredStreamIdentity,
  streamRows,
} from '../../db-adapter-conformance/tests/on-demand-streams-oracle'
import type {
  EstablishingScope,
  SettlementPremise,
  SettlementScopeCut,
} from '../../db-adapter-conformance/tests/on-demand-settlement-premise-oracle'
import type {
  OnDemandStreamsHistory,
  StreamRow,
} from '../../db-adapter-conformance/tests/on-demand-streams-oracle'
import type {
  LoadSubsetOptions,
  SyncAppliedReceipt,
  SyncConfig,
} from '@tanstack/db'
import type { StreamError } from '@powersync/standalone-client'
import type { PersistedTx } from '../../db-sqlite-persistence-core/src'

type BeforeApplicationHistory = Extract<
  OnDemandStreamsHistory,
  { kind: `settlement`; timing: `before-application` }
>
type Receipt = {
  id: number
  lease: number
  receipt: SyncAppliedReceipt
  settled: boolean
  truncate: boolean
}
type Lease = {
  id: number
  options: LoadSubsetOptions
  released: boolean
  synchronized: boolean
}
type Sync = SyncConfig<StreamRow, string>[`sync`]

// A single logical left demand supplies a complete keyed row cohort at the
// success checkpoint. During that input, a source commit with that cohort and
// the current mapper/lease identifies the establishing receipt. It is the
// replacement for cold persisted startup, or a row commit for an already
// confirmed baseline or a successor to the unwrapped source's replacement.
// Two matching commits leave the premise ambiguous and fail the driver.
export function createOnDemandSettlementReceiving(
  history: BeforeApplicationHistory,
  persisted: boolean,
  replay: boolean,
) {
  const keys = new Set(streamRows(history).map((row) => row.id))
  const holdPredecessor = persisted && !history.baseline && !replay
  const sameCohort = (actual: ReadonlySet<string>) =>
    actual.size === keys.size && [...keys].every((key) => actual.has(key))
  let mapped: LoadSubsetOptions | undefined
  const leases: Array<Lease> = []
  const receipts: Array<Receipt> = []
  let delivery: number | undefined
  let held: SettlementScopeCut | undefined
  let error: SettlementPremise[`error`] | undefined
  let retiredLease: number | undefined
  const successorErrors = new Set<unknown>()
  let heldStorage = false
  let releaseGate = () => {}

  const isCurrent = (lease: Lease) =>
    !lease.released && !lease.options.signal?.aborted
  const snapshot = (establishing: EstablishingScope): SettlementScopeCut => ({
    establishing,
    currentLeases: leases.filter(isCurrent).map((lease) => lease.id),
    synchronizedLeases: leases
      .filter((lease) => lease.synchronized)
      .map(({ id }) => id),
    pendingReceipts: receipts
      .filter((receipt) => !receipt.settled)
      .map(({ id }) => id),
  })

  return {
    mapped: (options: LoadSubsetOptions) => {
      mapped = options
    },
    acquire: () => {
      if (!mapped)
        throw new Error(`Direct SDK lease has no originating mapper input`)
      const lease = {
        id: leases.length + 1,
        options: mapped,
        released: false,
        synchronized: false,
      }
      leases.push(lease)
      mapped = undefined
      return lease
    },
    beginDelivery: (version: number) => {
      delivery = version
    },
    onError: (lease: Lease, cause: StreamError) => {
      if (delivery !== 1) return
      const identity = authoredStreamIdentity(cause.stream)
      if (!cause.messages.includes(`rejected-1-${identity}`)) return
      if (
        retiredLease !== undefined &&
        lease.id !== retiredLease &&
        isCurrent(lease)
      )
        successorErrors.add(cause)
      if (held && !error)
        error = { ...snapshot(held.establishing), receivingLease: lease.id }
    },
    wrapSync:
      (sync: Sync): Sync =>
      (params) => {
        let batch: { keys: Set<string>; truncate: boolean } | undefined
        return sync({
          ...params,
          begin: (options) => {
            batch = { keys: new Set(), truncate: options?.snapshot === true }
            return params.begin(options)
          },
          write: (message) => {
            if (batch)
              batch.keys.add(
                message.type === `delete` && `key` in message
                  ? message.key
                  : message.value.id,
              )
            return params.write(message)
          },
          truncate: (options) => {
            if (batch) batch.truncate = true
            return params.truncate(options)
          },
          commit: (signal) => {
            const authored = batch
            batch = undefined
            // A synchronous truncate can retire its lease inside the commit.
            const current = leases.filter(isCurrent)
            const receipt = params.commit(signal)
            if (
              delivery === 0 &&
              authored &&
              sameCohort(authored.keys) &&
              current.length === 1
            ) {
              const record = {
                id: receipts.length + 1,
                lease: current[0]!.id,
                receipt,
                settled: receipt === true,
                truncate: authored.truncate,
              }
              receipts.push(record)
              if (receipt !== true) {
                const settle = () => {
                  record.settled = true
                }
                void receipt.then(settle, settle)
              }
            }
            return receipt
          },
        })
      },
    receiveStorageResponse: (
      name: string,
      args: ReadonlyArray<unknown>,
      result: unknown,
    ) => {
      if (
        !holdPredecessor ||
        delivery !== 0 ||
        heldStorage ||
        name !== `applyCommittedTx` ||
        !(result instanceof Promise)
      )
        return result
      const tx = args[1] as PersistedTx | undefined
      if (
        !tx ||
        tx.truncate ||
        !sameCohort(new Set(tx.mutations.map(({ key }) => String(key))))
      )
        return result

      // Only the response delivery is held. The real storage operation runs
      // and propagates its own value or failure. The next accepted turn needs
      // this response before it can hand the first replacement to core.
      heldStorage = true
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      return result.then(async (value) => {
        await gate
        return value
      })
    },
    releaseStorageResponse: () => releaseGate(),
    recordHeld: () => {
      const current = leases.filter(isCurrent)
      if (
        current.length !== 1 ||
        !current[0]?.synchronized ||
        (holdPredecessor && !heldStorage)
      )
        throw new Error(
          `The authored input did not establish one current synchronized lease`,
        )
      const lease = current[0]
      const matching = receipts.filter(
        (receipt) =>
          receipt.lease === lease.id && receipt.truncate === holdPredecessor,
      )
      if (matching.length !== 1 || matching[0]?.settled)
        throw new Error(
          `The current lease did not have one pending establishing receipt`,
        )
      held = snapshot({ lease: lease.id, receipt: matching[0]!.id })
    },
    report: (): SettlementPremise => {
      if (!held || !error)
        throw new Error(
          `The authored stream error did not reach the observed application window`,
        )
      return { held, error }
    },
    waitForColdRetirement: async () => {
      const replacement = receipts.filter((receipt) => receipt.truncate)
      if (replacement.length !== 1)
        throw new Error(`Cold replay did not have one establishing replacement`)
      const first = replacement[0]!
      await untilOnDemandStream(
        () => first.settled,
        `the cold replacement settles during the optimistic hold`,
        () => ({ receipt: first.id, lease: first.lease }),
      )
      await first.receipt
      if (leases.some(isCurrent))
        throw new Error(
          `Cold replay retained an acquisition through the replacement cut`,
        )
      retiredLease = first.lease
    },
    confirmsColdSuccessorFailure: (failure: unknown) =>
      successorErrors.has(failure),
  }
}
