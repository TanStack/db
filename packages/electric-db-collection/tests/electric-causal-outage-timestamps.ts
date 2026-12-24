import type {
  CausalOutageCut,
  CausalOutageHealthEvent,
  CausalOutageRecording,
} from './electric-causal-outage-oracle'

/**
 * Repeat executions have different clock origins and elapsed gaps. One
 * injective, order-preserving renaming over the entire recording retains
 * timestamp equality, order and ties, including problem/entry inconsistencies.
 * The caller logs the untouched recording before applying this projection.
 */
export function projectCausalOutageTimestamps(
  recording: CausalOutageRecording,
): CausalOutageRecording {
  const frames = [
    ...recording.trace.flatMap((cut) => [
      cut.frame,
      ...cut.healthEvents.map((event) => event.frame),
    ]),
    ...(recording.tail?.healthEvents.map((event) => event.frame) ?? []),
  ]
  const timestamps = new Set<number>()
  for (const frame of frames)
    for (const at of [frame.at, ...frame.entries.map((entry) => entry.at)])
      if (at !== undefined && Number.isFinite(at)) timestamps.add(at)
  const ranks = new Map(
    [...timestamps]
      .sort((left, right) => left - right)
      .map((at, rank) => [at, rank]),
  )
  const projectTime = (at: number) => ranks.get(at) ?? at
  const projectFrame = (frame: CausalOutageCut[`frame`]) => ({
    ...frame,
    ...(frame.at === undefined ? {} : { at: projectTime(frame.at) }),
    entries: frame.entries.map((entry) => ({
      ...entry,
      at: projectTime(entry.at),
    })),
  })
  const projectEvent = (event: CausalOutageHealthEvent) => ({
    ...event,
    frame: projectFrame(event.frame),
  })
  return {
    ...recording,
    trace: recording.trace.map((cut) => ({
      ...cut,
      frame: projectFrame(cut.frame),
      healthEvents: cut.healthEvents.map(projectEvent),
    })),
    ...(recording.tail
      ? {
          tail: {
            ...recording.tail,
            healthEvents: recording.tail.healthEvents.map(projectEvent),
          },
        }
      : {}),
  }
}
