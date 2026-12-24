/** Ownership of held HTTP delivery belongs to the receiving fixture. A refused
 * control must leave its response available for cleanup to release. These
 * helpers do not classify source messages or compute expected source rows. */
export type HeldElectricResponse = {
  complete: boolean
  changes: ReadonlyArray<unknown>
  release: () => void
}

export function takeCompletingElectricResponse<T extends HeldElectricResponse>(
  pending: Array<T>,
  requireWrite = false,
): T {
  const held = pending[0]
  if (!held?.complete || (requireWrite && held.changes.length === 0))
    throw new Error(
      requireWrite
        ? `expected a completing response at the fault position`
        : `expected one complete held callback`,
    )
  pending.shift()
  return held
}

export function releaseHeldElectricResponses<T extends HeldElectricResponse>(
  pending: Array<T>,
): void {
  for (const held of pending.splice(0)) held.release()
}
