import type { Collection } from '../../src/collection/index.js'

/**
 * Observe actual Collection event ownership without replacing its callbacks.
 * Both supported removal paths, the returned handle and public off(), retire
 * the same registration. The recorder prescribes no active listener count.
 * Its caller chooses a capture interval and a cut before source cleanup, so
 * the source's eventual teardown cannot hide a consumer's retained listener.
 */
export function recordSourceEventResources(
  source: Pick<Collection, `on` | `off`>,
  names: ReadonlyArray<string>,
) {
  const originalOn = source.on
  const originalOff = source.off
  const registrations = new Map<
    object,
    { name: string; callback: unknown; release: () => void }
  >()
  let capturing = true
  source.on = ((...args: Parameters<typeof originalOn>) => {
    const [name, callback] = args
    const release = Reflect.apply(originalOn, source, args) as () => void
    if (!capturing || !names.includes(name)) return release
    // EventEmitter.on deduplicates the same callback under the same event.
    // Recording both handles as separate registrations would invent a leak.
    const existing = [...registrations].find(
      ([, entry]) => entry.name === name && entry.callback === callback,
    )
    const registration = existing?.[0] ?? {}
    const trackedRelease = () => {
      release()
      registrations.delete(registration)
    }
    registrations.set(registration, {
      name,
      callback,
      release: trackedRelease,
    })
    return trackedRelease
  }) as typeof originalOn
  source.off = ((...args: Parameters<typeof originalOff>) => {
    Reflect.apply(originalOff, source, args)
    const [name, callback] = args
    for (const [registration, entry] of registrations)
      if (entry.name === name && entry.callback === callback)
        registrations.delete(registration)
  }) as typeof originalOff
  return {
    stopCapture() {
      capturing = false
    },
    retained() {
      return [...registrations.values()].map(({ name }) => name).sort()
    },
    releaseRemaining() {
      const failures: Array<unknown> = []
      for (const { release } of [...registrations.values()]) {
        try {
          release()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          `Source event registration cleanup failed.`,
          { cause: failures[0] },
        )
    },
    restore() {
      source.on = originalOn
      source.off = originalOff
    },
  }
}
