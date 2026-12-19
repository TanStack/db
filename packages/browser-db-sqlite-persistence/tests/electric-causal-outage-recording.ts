import {
  describeOracleCleanupError,
  retainOracleCleanupObservation,
} from '../../db/tests/oracle-cleanup'
import type {
  CausalOutageCut,
  CausalOutageFault,
  CausalOutageHealthEvent,
  CausalOutagePhase,
  CausalOutageRecording,
  CausalOutageRow,
} from '../../electric-db-collection/tests/electric-causal-outage-oracle'

/**
 * Receiving mechanics only. Record public/source facts before the existing
 * durable read, and keep every health announcement between those observations.
 * A later body/read failure travels beside the finite prefix instead of
 * preventing the shared comparison from seeing it. No expected frame lives here.
 */
type CausalOutageReceivingHost = {
  publicSnapshot: () => Omit<
    CausalOutageCut,
    `phase` | `healthEvents` | `durableRows`
  >
  healthSnapshot: () => CausalOutageHealthEvent
  subscribeHealth: (record: () => void) => () => void
  readDurable: () => Promise<Array<CausalOutageRow>>
  afterRead?: (phase: CausalOutagePhase) => void | Promise<void>
}

export async function recordCausalOutageBody(
  host: CausalOutageReceivingHost,
  body: (sample: (phase: CausalOutagePhase) => Promise<void>) => Promise<void>,
): Promise<CausalOutageRecording> {
  const phases: Array<CausalOutagePhase> = [
    `outage A`,
    `U1 held`,
    `later failures`,
    `U1 applied`,
    `U2 applied`,
  ]
  const trace: CausalOutageRecording[`trace`] = []
  let events: Array<CausalOutageHealthEvent> = []
  let pendingPhase: CausalOutagePhase = `outage A`
  let afterCut = false
  let durablePhase: CausalOutagePhase | undefined
  const stop = host.subscribeHealth(() => events.push(host.healthSnapshot()))
  return retainOracleCleanupObservation(async () => {
    let bodyFailure: string | undefined
    try {
      await body(async (phase) => {
        const cut: CausalOutageCut = {
          ...host.publicSnapshot(),
          phase,
          healthEvents: events,
        }
        events = []
        trace.push(cut)
        const index = phases.indexOf(phase)
        pendingPhase = phases[index + 1] ?? phase
        afterCut = index === phases.length - 1
        durablePhase = phase
        const durable = await host.readDurable()
        if (host.afterRead) await host.afterRead(phase)
        cut.durableRows = durable
        durablePhase = undefined
      })
    } catch (error) {
      if (!trace.length && !events.length) throw error
      const checkpoint = durablePhase
        ? `after ${durablePhase} public/source capture, before its durable observation was recorded`
        : afterCut
          ? `after ${pendingPhase}`
          : `before ${pendingPhase}`
      bodyFailure = `Receiving body failed ${checkpoint}: ${describeOracleCleanupError(error)}`
    }
    return {
      trace,
      cleanupErrors: [],
      ...(bodyFailure ? { bodyFailure } : {}),
      ...(events.length || (bodyFailure && trace.length < phases.length)
        ? { tail: { phase: pendingPhase, healthEvents: [...events], afterCut } }
        : {}),
    }
  }, [stop])
}

/** Fault hooks calibrate this receiving boundary without editing production. */
export function causalOutageFaultHooks(
  fault: CausalOutageFault | undefined,
  transientHealth: () => void,
) {
  const transient =
    fault === `transient health` ||
    fault === `transient health then later observation failure`
  const originalNow = Date.now
  if (transient) {
    const fixed = Date.now()
    Date.now = () => fixed
  }
  return {
    // The same clock value makes the settled frame identical after a real
    // clear/re-report. Only the actual public announcements expose the fault.
    afterOutage: () => {
      if (transient) transientHealth()
    },
    // The receiver's own faults wrap the host's real durable read and health
    // subscription; the first durable read is outage A's.
    host: (host: CausalOutageReceivingHost): CausalOutageReceivingHost => {
      let reads = 0
      return {
        ...host,
        afterRead: (phase: CausalOutagePhase) => {
          if (
            phase === `U2 applied` &&
            (fault === `later observation failure` ||
              fault === `transient health then later observation failure`)
          )
            throw new Error(
              `Authored causal outage receiving failure after final durable read`,
            )
        },
        readDurable: async () => {
          if (
            reads++ === 0 &&
            (fault === `durable read failure at outage A` ||
              fault ===
                `durable read failure at outage A then unsubscribe failure`)
          )
            throw new Error(
              `Authored causal outage durable read failure at outage A`,
            )
          return host.readDurable()
        },
        subscribeHealth: (record) => {
          const stop = host.subscribeHealth(record)
          return fault === `unsubscribe failure` ||
            fault ===
              `durable read failure at outage A then unsubscribe failure`
            ? () => {
                stop()
                throw new Error(
                  `Authored causal outage health unsubscribe failure`,
                )
              }
            : stop
        },
      }
    },
    restoreClock: () => {
      if (transient) Date.now = originalNow
    },
  }
}
