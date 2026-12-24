import { whenSyncAccepted } from '@tanstack/db'
import { deferred } from '../../electric-db-collection/tests/sdk-http'
import type { HealthProblem } from '@tanstack/db'
import type {
  CausalOutageCut,
  CausalOutageFault,
  CausalOutageHealthEvent,
  CausalOutageHistory,
  CausalOutageReceipt,
  CausalOutageRow,
  CausalOutageValue,
} from '../../electric-db-collection/tests/electric-causal-outage-oracle'

/**
 * Host-local identity and original-receipt recorder. Its error objects and rows
 * are authored inputs; it computes no expected health or recovery outcome.
 */
export function createCausalOutageObservations(
  history: CausalOutageHistory,
  fault?: CausalOutageFault,
) {
  const initial: CausalOutageRow = {
    id: history.key,
    label: `initial:${history.label}`,
  }
  const older: CausalOutageRow = {
    id: history.key,
    label: `older:${history.label}`,
  }
  const recovery: CausalOutageRow = {
    id: history.key,
    label: `recovery:${history.label}`,
  }
  const first = new TypeError(`authored outage A:${history.label}`)
  const second =
    history.errorValues === `reused`
      ? first
      : new TypeError(`authored outage B:${history.label}`)
  const identities = new Map<unknown, CausalOutageValue>([
    [first, history.errorValues === `reused` ? `shared` : `A`],
    [second, history.errorValues === `reused` ? `shared` : `B`],
  ])
  const valueOf = (value: unknown): CausalOutageValue =>
    identities.get(value) ?? `unknown`
  const reports: Array<CausalOutageValue> = []
  const received = { U1: false, U2: false }
  const u1Framing: CausalOutageCut[`u1Framing`] = []
  const fetchValues: Partial<Record<`A` | `B`, { value: unknown }>> = {}
  const failuresRejected = { A: 0, B: 0 }
  let receiptOrdinal = 0
  let duplicated = false
  const receiptLog: NonNullable<CausalOutageCut[`receipts`]> = []
  const registered = {
    baseline: deferred<void>(),
    U1: deferred<void>(),
    U2: deferred<void>(),
  }
  type Receipt = Parameters<typeof whenSyncAccepted>[0]
  const receipts: Partial<
    Record<
      `baseline` | `U1` | `U2`,
      { original: Receipt; recorded: CausalOutageReceipt }
    >
  > = {}
  const frameOf = (
    problem: HealthProblem | null | undefined,
  ): CausalOutageCut[`frame`] => ({
    present: problem != null,
    value: problem == null ? undefined : valueOf(problem.cause),
    at: problem?.at,
    entries:
      problem?.errors.map(({ cause, at }) => ({ value: valueOf(cause), at })) ??
      [],
  })
  return {
    initial,
    older,
    recovery,
    failure: (outage: `A` | `B`) => (outage === `A` ? first : second),
    report: (value: unknown) => {
      reports.push(valueOf(value))
    },
    received: (response: `U2`) => {
      received[response] = true
    },
    u1Response: (complete: boolean) => {
      u1Framing.push(complete ? `complete` : `partial`)
      if (complete) received.U1 = true
    },
    fetchFailure: (outage: `A` | `B`, value: unknown) => {
      failuresRejected[outage]++
      fetchValues[outage] ??= { value }
    },
    receipt: function receipt(
      original: Receipt,
      written: ReadonlyArray<CausalOutageRow>,
    ) {
      const id = ++receiptOrdinal
      const response = written.some(({ label }) => label === recovery.label)
        ? `U2`
        : written.some(({ label }) => label === older.label)
          ? `U1`
          : !receipts.baseline &&
              written.some(({ label }) => label === initial.label)
            ? `baseline`
            : undefined
      const recorded: NonNullable<CausalOutageCut[`receipts`]>[number] = {
        id,
        response,
        writes: written.length,
        completedResponseReceived:
          response === `baseline` ||
          (response !== undefined && received[response]),
        accepted: `pending`,
        applied: `pending`,
      }
      receiptLog.push(recorded)
      void Promise.resolve(whenSyncAccepted(original)).then(
        () => {
          recorded.accepted = `fulfilled`
        },
        () => {
          recorded.accepted = `rejected`
        },
      )
      void Promise.resolve(original).then(
        () => {
          recorded.applied = `fulfilled`
        },
        () => {
          recorded.applied = `rejected`
        },
      )
      // Retain every actual commit, including empty reservations and legal
      // duplicate deliveries. The first establishing receipt stays the hold's
      // identity; a later receipt cannot substitute for its application.
      if (response && !receipts[response]) {
        receipts[response] = { original, recorded }
        registered[response].resolve()
      }
      // The duplicate fault delivers U1's held batch again, already applied.
      if (
        fault === `duplicate held receipt` &&
        response === `U1` &&
        !duplicated
      ) {
        duplicated = true
        receipt(Promise.resolve(), written)
      }
    },
    registered: (response: `baseline` | `U1` | `U2`) =>
      registered[response].promise,
    accepted: (response: `U1` | `U2`) => {
      const receipt = receipts[response]
      if (!receipt)
        throw new Error(`The establishing ${response} receipt was not recorded`)
      return Promise.resolve(whenSyncAccepted(receipt.original))
    },
    applied: (response: `baseline` | `U1` | `U2`) => {
      const receipt = receipts[response]
      if (!receipt)
        throw new Error(`The establishing ${response} receipt was not recorded`)
      return Promise.resolve(receipt.original)
    },
    healthEvent: (collection: {
      base: { values: () => Iterable<CausalOutageRow> }
      status: string
      health: {
        error?: HealthProblem | null
        failureReason?: HealthProblem | null
      }
    }): CausalOutageHealthEvent => ({
      rows: Array.from(collection.base.values(), ({ id, label }) => ({
        id,
        label,
      })).sort((a, b) => a.id - b.id),
      status: collection.status,
      terminalError: collection.health.error != null,
      frame: frameOf(collection.health.failureReason),
      reports: [...reports],
      failuresRejected: { ...failuresRejected },
      u1Received: received.U1,
      u2Received: received.U2,
    }),
    snapshot: (
      problem: HealthProblem | null | undefined,
    ): Pick<
      CausalOutageCut,
      | `reports`
      | `frame`
      | `failuresRejected`
      | `u1Received`
      | `u1Framing`
      | `fetchValuesSame`
      | `u2Received`
      | `u1`
      | `u2`
      | `receipts`
    > => ({
      reports: [...reports],
      failuresRejected: { ...failuresRejected },
      u1Received: received.U1,
      u1Framing: [...u1Framing],
      fetchValuesSame:
        fetchValues.A && fetchValues.B
          ? fetchValues.A.value === fetchValues.B.value
          : undefined,
      u2Received: received.U2,
      u1: receipts.U1 && { ...receipts.U1.recorded },
      u2: receipts.U2 && { ...receipts.U2.recorded },
      receipts: receiptLog.map((receipt) => ({ ...receipt })),
      frame: frameOf(problem),
    }),
  }
}
