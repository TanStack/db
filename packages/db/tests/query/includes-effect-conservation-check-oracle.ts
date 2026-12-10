import { differs, pass, violation } from '../oracle-config.js'
import {
  checkGroupedProjection,
  checkPredicateInterval,
  checkWeightedFacade,
  groupedProjectionLaw,
  predicateIntervalLaw,
  weightedFacadeLaw,
} from './includes-projection-conservation-check-oracle.js'
import type {
  GroupedProjectionHistory,
  PredicateIntervalHistory,
  WeightedFacadeHistory,
  groupedProjectionModel,
  predicateIntervalModel,
  weightedFacadeModel,
} from './includes-projection-conservation-check-oracle.js'
import type { Observation } from '../oracle-config.js'

/**
 * This receiving judgment uses the existing weighted/predicate model and signed
 * comparison. Actual Effect events are an observation adapter, not a second
 * query model. Each public channel must independently refine the same source
 * facts at every cut. No allocation count beyond source support is selected.
 *
 * The extra law here comes directly from DeltaEvent: enter adds an absent key,
 * exit removes its last value, and update carries its last value as previousValue.
 * Previously delivered fixture records retain their count. Constant-result
 * fixture functions use the shared exact-reference/immutable-result check.
 * Grouped predicate rows also contain a live Collection: only their selected id
 * is judged here, so this does not freeze that Collection's changing contents.
 */
export type EffectWeightedHistory = Omit<WeightedFacadeHistory, `kind`> & {
  kind: `record` | `reference`
}
type Event = {
  type: `enter` | `update` | `exit`
  key: string | number
  value: unknown
  previousValue?: unknown
}
type EffectCut = {
  error: unknown
  disposed: boolean
  events: Array<Event | null | undefined>
  retained: Array<{ reference: number; initial: unknown; current: unknown }>
}
const channels = [`batch`, `named`] as const

function effectTrace(trace: ReadonlyArray<Observation>, channel: string) {
  return trace
    .filter(
      ({ checkpoint }) =>
        !channels.some((candidate) => checkpoint.startsWith(`${candidate}/`)) ||
        checkpoint.startsWith(`${channel}/`),
    )
    .map((entry) => ({
      ...entry,
      checkpoint: entry.checkpoint.startsWith(`${channel}/`)
        ? entry.checkpoint.slice(channel.length + 1)
        : entry.checkpoint,
      value:
        entry.checkpoint === `reach` && typeof entry.value === `string`
          ? entry.value.replace(/^effect\//, ``)
          : entry.value,
    }))
}

export function checkEffectChannel(
  trace: ReadonlyArray<Observation>,
  law: string,
) {
  const rows = new Map<string | number, unknown>()
  const retained = new Map<number, unknown>()
  for (const { checkpoint, value } of trace) {
    if (!checkpoint.startsWith(`batch/`) && !checkpoint.startsWith(`named/`))
      continue
    const cut = value as EffectCut | null | undefined
    if (!cut || !Array.isArray(cut.events) || !Array.isArray(cut.retained))
      return violation(
        checkpoint,
        `The actual Effect channel did not supply its callback observations.`,
        law,
      )
    const failedCut = differs(
      checkpoint,
      law,
      { error: cut.error, disposed: cut.disposed },
      { error: null, disposed: false },
      `The Effect receiving cut failed before semantic comparison.`,
    )
    if (failedCut) return failedCut
    for (const event of cut.events) {
      if (
        !event ||
        ![`enter`, `exit`, `update`].includes(event.type) ||
        ![`number`, `string`].includes(typeof event.key)
      )
        return violation(
          checkpoint,
          `Effect delivered a malformed public event.`,
          law,
        )
      const present = rows.has(event.key)
      if (event.type === `enter`) {
        if (present)
          return violation(
            checkpoint,
            `Effect entered an already active key.`,
            law,
          )
      } else {
        if (!present)
          return violation(checkpoint, `Effect changed an absent key.`, law)
        const mismatch = differs(
          checkpoint,
          law,
          event.type === `update` ? event.previousValue : event.value,
          rows.get(event.key),
          `Effect did not retire the prior delivered value.`,
        )
        if (mismatch) return mismatch
      }
      if (event.type === `exit`) rows.delete(event.key)
      else rows.set(event.key, event.value)
    }
    for (const entry of cut.retained) {
      if (!retained.has(entry.reference))
        retained.set(entry.reference, entry.initial)
      const initial = retained.get(entry.reference)
      const changedCapture = differs(
        checkpoint,
        law,
        entry.initial,
        initial,
        `The retained record's first capture changed.`,
      )
      if (changedCapture) return changedCapture
      const changedValue = differs(
        checkpoint,
        law,
        entry.current,
        initial,
        `A previously delivered fixture record changed.`,
      )
      if (changedValue) return changedValue
    }
    for (const reference of retained.keys()) {
      if (!cut.retained.some((entry) => entry.reference === reference))
        return violation(
          checkpoint,
          `A prior record is missing its immutable-value observation.`,
          law,
        )
    }
  }
  return pass
}

export function checkEffectWeighted(
  history: EffectWeightedHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof weightedFacadeModel>,
) {
  const premise = differs(
    `effect callback path`,
    weightedFacadeLaw,
    trace.find(({ checkpoint }) => checkpoint === `effect callback path`)
      ?.value,
    true,
  )
  if (premise) return premise
  for (const channel of channels) {
    const continuity = checkEffectChannel(
      trace.filter(({ checkpoint }) => checkpoint.startsWith(`${channel}/`)),
      weightedFacadeLaw,
    )
    if (continuity.kind !== `pass`) return continuity
    const checked = checkWeightedFacade(
      history,
      effectTrace(trace, channel),
      model,
    )
    if (checked.kind !== `pass`) return checked
  }
  return pass
}

export function checkEffectPredicate(
  history: PredicateIntervalHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof predicateIntervalModel>,
) {
  const premise = differs(
    `effect callback path`,
    predicateIntervalLaw,
    trace.find(({ checkpoint }) => checkpoint === `effect callback path`)
      ?.value,
    true,
  )
  if (premise) return premise
  for (const channel of channels) {
    const continuity = checkEffectChannel(
      trace.filter(({ checkpoint }) => checkpoint.startsWith(`${channel}/`)),
      predicateIntervalLaw,
    )
    if (continuity.kind !== `pass`) return continuity
    const checked = checkPredicateInterval(
      history,
      effectTrace(trace, channel),
      model,
    )
    if (checked.kind !== `pass`) return checked
  }
  return pass
}

export function checkEffectGrouped(
  history: GroupedProjectionHistory,
  trace: ReadonlyArray<Observation>,
  model: ReturnType<typeof groupedProjectionModel>,
) {
  const premise = differs(
    `effect callback path`,
    groupedProjectionLaw,
    trace.find(({ checkpoint }) => checkpoint === `effect callback path`)
      ?.value,
    true,
  )
  if (premise) return premise
  for (const channel of channels) {
    const continuity = checkEffectChannel(
      trace.filter(({ checkpoint }) => checkpoint.startsWith(`${channel}/`)),
      groupedProjectionLaw,
    )
    if (continuity.kind !== `pass`) return continuity
    const checked = checkGroupedProjection(
      history,
      effectTrace(trace, channel),
      model,
    )
    if (checked.kind !== `pass`) return checked
  }
  return pass
}
