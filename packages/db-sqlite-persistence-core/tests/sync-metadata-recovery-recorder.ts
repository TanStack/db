import type { SessionRecoveryInput } from '../../db/tests/sync-metadata-session-oracle'

/**
 * A completed model input requires a successful hydration task and a storage
 * observation. The observation can be a read in the task or the journal the
 * adapter read for the delivered response. Keep outstanding inputs visible
 * so a skipped task cannot silently produce a green comparison.
 */
export function createRecoveryRecorder() {
  const pending = new Map<SessionRecoveryInput, boolean>()
  const completed: Array<SessionRecoveryInput> = []
  let generation = 0
  return {
    pendingCount: () => pending.size,
    delivered: (input: SessionRecoveryInput, readJournal = false) =>
      pending.set(input, readJournal),
    hydrate: async <T>(task: (read: () => void) => Promise<T>) => {
      const inputs = [...pending]
      const started = generation
      let reads = 0
      const result = await task(() => reads++)
      if (started !== generation) return result
      if (reads === 0 && inputs.some(([, readJournal]) => !readJournal))
        throw new Error(`recovery response completed no storage observation`)
      for (const [input] of inputs) {
        pending.delete(input)
        completed.push(input)
      }
      return result
    },
    take: () => {
      if (pending.size)
        throw new Error(`recovery response was not applied before comparison`)
      return completed.splice(0)
    },
    // Cleanup invalidates the sync run. Its late response supplies no model
    // transition, even when the transport itself completed successfully.
    discard: () => {
      generation++
      pending.clear()
      completed.length = 0
    },
  }
}
