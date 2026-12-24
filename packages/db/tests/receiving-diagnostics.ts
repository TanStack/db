import type { Verdict } from './oracle-property'

/**
 * Judge the recorded product observation before its receiving diagnostics.
 * A completed counterexample keeps its law and checkpoint. The framework's
 * verdict cause carries failures that happened after that observation. A clean
 * product result with a failed receiver remains a receiving failure.
 */
export function withReceivingDiagnostics(
  verdict: Verdict,
  diagnostics: ReadonlyArray<string>,
): Verdict {
  if (!diagnostics.length) return verdict
  const failures = diagnostics.map((message) => new Error(message))
  if (verdict.kind === `pass`)
    throw new AggregateError(failures, `Oracle receiving failed`)
  return {
    ...verdict,
    cause: new AggregateError(
      verdict.cause === undefined ? failures : [verdict.cause, ...failures],
      `Secondary oracle receiving failures`,
      verdict.cause === undefined ? undefined : { cause: verdict.cause },
    ),
  }
}
