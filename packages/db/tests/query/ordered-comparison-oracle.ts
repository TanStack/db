/**
 * The ordered-query migration keeps the existing independent models and their
 * assertion sites. This adapter registers that same judgment with the native
 * property runner; it supplies no new reference answer or coverage claim.
 * Only an assertion thrown at an explicitly wrapped comparison is forwarded.
 * Runtime, setup, and cleanup errors retain their original identity and path.
 */
import { comparisonCheckpoint } from '../oracle-assertion-adapter.js'
import type { Observation, Verdict } from '../oracle-property.js'

const comparisons = new WeakMap<Error, string>()
const comparisonLaws = new WeakMap<object, string>()
const failures = new WeakMap<object, unknown>()
type RecordedJudgment = { type: `ordered comparison`; verdict: Verdict }

/** Forward an explicitly authored judgment error without changing its identity. */
export function rejectAt(
  checkpoint: string,
  error: Error,
  law?: string,
): never {
  comparisons.set(error, checkpoint)
  if (law !== undefined) comparisonLaws.set(error, law)
  throw error
}

function comparisonFailed(checkpoint: string, error: unknown): never {
  if (error instanceof Error && error.name === `AssertionError`)
    comparisons.set(error, checkpoint)
  throw error
}

/** Mark the original assertion object, including an awaited matcher failure. */
export function compareAt<T>(checkpoint: string, compare: () => T): T {
  try {
    const result = compare()
    if (result instanceof Promise)
      return result.catch((error: unknown) =>
        comparisonFailed(checkpoint, error),
      ) as T
    return result
  } catch (error) {
    return comparisonFailed(checkpoint, error)
  }
}

function comparisonLaw(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  return comparisonLaws.get(error) ?? comparisonLaw(error.cause)
}

export async function observeComparison(
  history: object,
  observe: (checkpoint: string, value: unknown) => void,
  run: () => unknown,
): Promise<void> {
  failures.delete(history)
  try {
    await run()
    observe(`existing comparison`, {
      type: `ordered comparison`,
      verdict: { kind: `pass` },
    } satisfies RecordedJudgment)
  } catch (error) {
    const checkpoint = comparisonCheckpoint(error, comparisons)
    if (checkpoint === undefined) throw error
    failures.set(history, error)
    const law = comparisonLaw(error)
    observe(checkpoint, {
      type: `ordered comparison`,
      verdict: {
        kind: `violation`,
        // The pinned runner preserves only the verdict's law while shrinking.
        // Include this exact public cut so a smaller history cannot exchange
        // a preload window failure for a later prefix or work failure.
        ...(law === undefined ? {} : { law: `${law} at ${checkpoint}` }),
        checkpoint,
        difference: error instanceof Error ? error.message : String(error),
      },
    } satisfies RecordedJudgment)
    throw error
  }
}

// The model here is the recorded result of the original independent semantic
// judgment. The wrapper does not substitute a second model for that judgment.
export function recordedComparison(
  history: object,
  observations: ReadonlyArray<Observation>,
): Verdict {
  // Reach, transport and other public facts can precede the judgment. Only
  // this adapter's explicit envelope supplies a verdict; ordinary metadata
  // cannot become a verdict merely because it was observed first.
  const judgment = observations.find(
    ({ value }) =>
      typeof value === `object` &&
      value !== null &&
      `type` in value &&
      value.type === `ordered comparison`,
  )?.value as RecordedJudgment | undefined
  const result = judgment?.verdict
  // With no judgment, a driver's original error must decide. The framework
  // rethrows it after this prefix is accepted; this does not accept a history.
  if (result === undefined) return { kind: `pass` }
  return result.kind === `pass`
    ? result
    : { ...result, cause: failures.get(history) }
}
