/**
 * Actual fixed-source adapter entries are Work, even before their answers.
 * Existing underfilled-source bounds and exact-demand distinctness are
 * prefix-closed: a later answer cannot undo an excessive or repeated entry.
 * This recorder does not judge overlap, elapsed time or transport activity.
 * Invocation return and Promise settlement are separate observations.
 *
 * The primary ordered-work owner supplies the independent window model and
 * the accepted bound domain. The fixture holds a first violating attempt so
 * that its recorded entry can be judged without waiting for an endless chain.
 *
 * AuthoredEpoch labels changes to the fixture's authored window and row table.
 * Its phases are observation phases, not Collection or subscription status,
 * and its counters are not production generation tokens. Invocation and pending
 * lists remain diagnostic; neither creates an overlap law.
 */
import { createDeferred } from '../../src/deferred.js'
import { requestFingerprint } from './ordered-work-support.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-config.js'

export type AuthoredEpoch = {
  authoredWindowEpoch: number
  authoredDataEpoch: number
  phase: 'initial' | 'warm' | 'admission' | 'optimistic' | 'settled' | 'cleanup'
}
export type EntryRules = {
  distinct: boolean
  total?: number
  ordered?: number
  unordered?: number
}
export type ProviderEntry = AuthoredEpoch & {
  sequence: number
  fingerprint: string
  ordered: boolean
  invoking: Array<number>
  pending: Array<number>
  judged: boolean
}
export type EntryFailure = {
  law: string
  checkpoint: 'actual root adapter entry'
  difference: string
  sequence: number
}
type Observe = (checkpoint: string, value: unknown) => void

const sameEpoch = (left: AuthoredEpoch, right: AuthoredEpoch) =>
  left.authoredWindowEpoch === right.authoredWindowEpoch &&
  left.authoredDataEpoch === right.authoredDataEpoch

// N and the applicable domain come from authored history, never loader state.
// Preserve duplicates in the ledger; a request-keyed map would erase this law.
export function firstEntryFailure(
  entries: ReadonlyArray<ProviderEntry>,
  rules: EntryRules,
): EntryFailure | undefined {
  const seen: Array<ProviderEntry> = []
  for (const entry of entries) {
    if (!entry.judged) continue
    const prior = seen.filter((other) => sameEpoch(other, entry))
    const current = [...prior, entry]
    const fail = (law: string, difference: string): EntryFailure => ({
      law,
      checkpoint: 'actual root adapter entry',
      difference,
      sequence: entry.sequence,
    })
    if (
      rules.distinct &&
      prior.some((other) => other.fingerprint === entry.fingerprint)
    )
      return fail(
        'distinct ordered source demand',
        `Repeated exact semantic demand ${entry.fingerprint}`,
      )
    if (rules.total !== undefined && current.length > rules.total)
      return fail(
        'bounded fixed-source adapter work',
        `${current.length} root adapter entries exceed ${rules.total}`,
      )
    const ordered = current.filter((other) => other.ordered).length
    if (rules.ordered !== undefined && ordered > rules.ordered)
      return fail(
        'bounded ordered adapter work',
        `${ordered} ordered entries exceed ${rules.ordered}`,
      )
    const unordered = current.length - ordered
    if (rules.unordered !== undefined && unordered > rules.unordered)
      return fail(
        'bounded unordered adapter work',
        `${unordered} unordered entries exceed ${rules.unordered}`,
      )
    seen.push(entry)
  }
  return undefined
}

export function entryFacts(
  observations: ReadonlyArray<Observation>,
): Array<ProviderEntry> {
  return observations
    .filter((entry) => entry.checkpoint === 'actual root adapter entry')
    .map((entry) => entry.value as ProviderEntry)
}

export function entryVerdict(
  observations: ReadonlyArray<Observation>,
  rules: EntryRules,
): Verdict | undefined {
  const failure = firstEntryFailure(entryFacts(observations), rules)
  return failure ? { kind: 'violation', ...failure } : undefined
}

/**
 * A pending first violating attempt is held before answering. Every preceding
 * successful answer remains complete. Stopping rejects the held attempt and
 * joins all started work; no cleanup answer is reported as successful.
 */
export class ProviderEntryProbe {
  readonly firstViolation = createDeferred<EntryFailure>()
  private readonly release = createDeferred<void>()
  private readonly entries: Array<ProviderEntry> = []
  private readonly invoking: Array<number> = []
  private readonly pending = new Set<number>()
  private readonly work = new Set<Promise<unknown>>()
  // Raw failures stay outside data observations, including arbitrary values.
  private readonly failures: Array<unknown> = []
  get rawFailures(): ReadonlyArray<unknown> {
    return this.failures
  }
  private stopping = false
  private first?: EntryFailure
  private epoch: AuthoredEpoch = {
    authoredWindowEpoch: 0,
    authoredDataEpoch: 0,
    phase: 'initial',
  }

  constructor(
    private readonly observe: Observe,
    private readonly rules: EntryRules,
  ) {}

  setEpoch(epoch: AuthoredEpoch): void {
    this.epoch = { ...epoch }
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work)
    void work.then(
      () => this.work.delete(work),
      () => this.work.delete(work),
    )
    return work
  }

  invoke(
    options: LoadSubsetOptions,
    answer: (sequence: number) => true | Promise<void>,
  ): true | Promise<void> {
    if (this.stopping)
      throw new DOMException('Provider-entry history cleanup', 'AbortError')
    const entry: ProviderEntry = {
      ...this.epoch,
      sequence: this.entries.length,
      fingerprint: requestFingerprint(options),
      ordered: options.orderBy !== undefined,
      invoking: [...this.invoking],
      pending: [...this.pending],
      judged: this.epoch.phase === 'initial' || this.epoch.phase === 'warm',
    }
    this.entries.push(entry)
    this.pending.add(entry.sequence)
    this.observe('actual root adapter entry', entry)
    const failure = firstEntryFailure(this.entries, this.rules)
    if (failure && !this.first) {
      this.first = failure
      this.firstViolation.resolve(failure)
    }
    this.invoking.push(entry.sequence)
    let result: true | Promise<void>
    try {
      result = failure
        ? this.release.promise.then(() => {
            if (this.stopping || options.signal?.aborted)
              throw new DOMException(
                'Provider-entry history cleanup',
                'AbortError',
              )
            const answered = answer(entry.sequence)
            return answered === true ? undefined : answered
          })
        : answer(entry.sequence)
    } catch (error) {
      this.pending.delete(entry.sequence)
      this.failures.push(error)
      this.observe('root adapter invocation threw', {
        sequence: entry.sequence,
      })
      this.observe('root adapter load settled', {
        sequence: entry.sequence,
        outcome: 'threw',
      })
      throw error
    } finally {
      this.invoking.pop()
    }
    this.observe('root adapter invocation returned', {
      sequence: entry.sequence,
    })
    if (result instanceof Promise)
      return this.track(
        result.then(
          (value) => {
            this.pending.delete(entry.sequence)
            this.observe('root adapter load settled', {
              sequence: entry.sequence,
              outcome: 'fulfilled',
            })
            return value
          },
          (error: unknown) => {
            this.pending.delete(entry.sequence)
            this.failures.push(error)
            this.observe('root adapter load settled', {
              sequence: entry.sequence,
              outcome: 'rejected',
            })
            throw error
          },
        ),
      )
    this.pending.delete(entry.sequence)
    this.observe('root adapter load settled', {
      sequence: entry.sequence,
      outcome: 'literal result',
    })
    return result
  }

  answer(sequence: number, rows: ReadonlyArray<number>): void {
    this.observe('authored complete root answer', { sequence, rows: [...rows] })
  }

  receipt(sequence: number | undefined, immediate: boolean): void {
    if (sequence !== undefined)
      this.observe('root answer commit receipt', { sequence, immediate })
  }

  applied(sequence: number | undefined, rows: ReadonlyArray<number>): void {
    if (sequence !== undefined)
      this.observe('complete root answer applied', {
        sequence,
        rows: [...rows],
      })
  }

  async initialCut(
    complete: Promise<unknown>,
  ): Promise<'settled' | 'entry violation'> {
    this.track(complete)
    const cut = await Promise.race([
      complete.then(() => 'settled' as const),
      this.firstViolation.promise.then(() => 'entry violation' as const),
    ])
    this.observe('selected initial provider cut', { kind: cut })
    return cut
  }

  stop(): void {
    this.stopping = true
    this.epoch = { ...this.epoch, phase: 'cleanup' }
    this.release.resolve(undefined)
  }

  async join(): Promise<void> {
    // Each tracked Promise already has a rejection handler. Teardown outcomes
    // remain diagnostic; none can stand in for the recorded entry judgment.
    const settled = await Promise.allSettled([...this.work])
    for (const result of settled)
      if (result.status === 'rejected') this.failures.push(result.reason)
    this.observe(
      'provider-entry cleanup joined',
      settled.map((result) => ({
        outcome: result.status,
      })),
    )
  }
}
