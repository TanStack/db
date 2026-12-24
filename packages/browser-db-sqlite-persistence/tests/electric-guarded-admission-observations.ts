import type { HealthProblem } from '@tanstack/db'
import type { ElectricAdmissionErrorFrame } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'

export type RecordedSourceCause = { value: unknown }

/** The marker belongs to an authored HTTP attempt, not an expected error text. */
function attemptMarker(value: unknown): string | undefined {
  if (!value || typeof value !== `object` || !(`headers` in value)) return
  const headers = value.headers
  if (
    !headers ||
    typeof headers !== `object` ||
    !(`x-oracle-attempt` in headers)
  )
    return
  return typeof headers[`x-oracle-attempt`] === `string`
    ? headers[`x-oracle-attempt`]
    : undefined
}

/**
 * Compare identities inside the host before JSON transport. Recording names,
 * codes or HTTP statuses alone cannot distinguish a cloned failure value.
 */
export function recordElectricErrorFrame(
  problem: HealthProblem | null | undefined,
  source: RecordedSourceCause | undefined,
): ElectricAdmissionErrorFrame {
  return {
    present: problem != null,
    causeMatchesSource:
      problem != null && source !== undefined && problem.cause === source.value,
    marker: attemptMarker(problem?.cause),
    at: problem?.at,
    entries:
      problem?.errors.map((entry) => ({
        causeMatchesSource:
          source !== undefined && entry.cause === source.value,
        marker: attemptMarker(entry.cause),
        at: entry.at,
      })) ?? [],
  }
}
