/**
 * Trace edits for the conformance oracles' calibrations. A calibration hands
 * its check a wrong observation; these helpers build one from a clean trace of
 * the history the calibration names, so the check must reject a plausible
 * wrong adapter rather than a hand-written trace.
 */
import type { Observation } from '../oracle-property'

/**
 * Replace the value recorded at `checkpoint` with `edit` of a copy of it. A
 * trace without that checkpoint gives `undefined`, which the calibration
 * runner reports as a calibration that corrupted nothing.
 */
export const corruptAt =
  <T>(checkpoint: string, edit: (value: T) => unknown) =>
  (trace: ReadonlyArray<Observation>): Array<Observation> | undefined =>
    trace.some((entry) => entry.checkpoint === checkpoint)
      ? trace.map((entry) =>
          entry.checkpoint === checkpoint
            ? { ...entry, value: edit(structuredClone(entry.value) as T) }
            : entry,
        )
      : undefined
