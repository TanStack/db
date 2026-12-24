import { violation } from './oracle-property.js'
import type { Observation, Verdict } from './oracle-property.js'

/**
 * Required reach judges each history, including a constructed history drawn
 * inside the generated unit. Campaign totals cannot supply a missing cut.
 * ORC-015 is the authority. A semantic mismatch keeps its original law and
 * checkpoint even when the interrupted history also lacks a later marker.
 * Markers are recorded only after the named production boundary was entered.
 */
export function requirePublicationReach(
  observations: ReadonlyArray<Observation>,
  judgment: Verdict,
  required: ReadonlyArray<string>,
  law: string,
): Verdict {
  if (judgment.kind !== `pass`) return judgment
  const entered = new Set(
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  )
  const missing = required.filter((state) => !entered.has(state))
  return missing.length === 0
    ? judgment
    : violation(
        `required publication reach`,
        `missing ${missing.join(`, `)}`,
        law,
      )
}
