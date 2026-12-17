// Instrument only: factual completion for one existing primary prefix history.
// It has no backend ledger, expected row, coverage classifier or product verdict.
import { vi } from 'vitest'
import { getLoadSubsetDemandKey } from '@tanstack/db'
import type { Command, Run } from './refetch-ordered-prefix-driver-oracle'

type PublicIdle = {
  sourceLoading: boolean
  windowLoading: boolean
  sourceSubscribers: number
  windowSubscribers: number
  queries: Array<{ fetchStatus: string; status: string; hasPromise: boolean }>
}
type ResultFact = {
  boundary: string
  result: `calling` | `true` | `promise` | `threw`
  outcome: `calling` | `pending` | `fulfilled` | `rejected` | `threw`
  error?: unknown
}
export type PrefixCompletion = ReturnType<typeof createPrefixCompletion>
export function createPrefixCompletion(
  observe: (checkpoint: string, value: unknown) => void,
) {
  const originals = new Set<Promise<unknown>>()
  const results: Array<ResultFact> = []
  const notifications: Array<{
    kind: `call` | `event`
    queuedBefore: boolean
  }> = []
  let notificationPending = false
  let controlled = false
  let draining = false
  let activity = 0
  let readPublicIdle: (() => PublicIdle) | undefined
  let currentFetches: () => ReadonlyArray<Promise<unknown>> = () => []
  const changed = () => {
    activity++
  }

  // Return the exact original value. Register before invocation and preserve
  // every original thrown/rejected value without a replacement receipt.
  function result<T extends true | Promise<unknown>>(
    boundary: string,
    original: () => T,
  ): T {
    const fact: ResultFact = {
      boundary,
      result: `calling`,
      outcome: `calling`,
    }
    results.push(fact)
    changed()
    let value: T
    try {
      value = original()
    } catch (error) {
      fact.result = `threw`
      fact.outcome = `threw`
      fact.error = error
      changed()
      throw error
    }
    fact.result = value === true ? `true` : `promise`
    fact.outcome = value === true ? `fulfilled` : `pending`
    if (value !== true) {
      const promise: Promise<unknown> = value
      originals.add(promise)
      void promise.then(
        () => {
          fact.outcome = `fulfilled`
          changed()
        },
        (error: unknown) => {
          fact.outcome = `rejected`
          fact.error = error
          changed()
        },
      )
    }
    return value
  }
  const snapshot = () => ({
    results: results.map((fact) => ({ ...fact })),
    notifications: notifications.map((fact) => ({ ...fact })),
    notificationPending,
    activity,
    timers: controlled ? vi.getTimerCount() : undefined,
    publicIdle: readPublicIdle?.(),
  })
  async function checkpoint(label: string): Promise<void> {
    if (!controlled || draining || !readPublicIdle)
      throw new Error(`Prefix completion needs one owned host-clock drain`)
    draining = true
    try {
      for (;;) {
        const before = activity
        let completed = false
        const requested = Promise.allSettled([
          ...originals,
          ...currentFetches(),
        ])
        void requested.then(() => {
          completed = true
        })
        // The native scheduler gets a turn even when the timeout queue is
        // empty. Children registered by a parent require another snapshot.
        await vi.runAllTimersAsync()
        if (activity !== before || vi.getTimerCount() !== 0) continue
        const idle = readPublicIdle()
        const qualified = () =>
          completed &&
          !notificationPending &&
          results.every((fact) => fact.outcome === `fulfilled`) &&
          !idle.sourceLoading &&
          !idle.windowLoading &&
          idle.sourceSubscribers > 0 &&
          idle.windowSubscribers > 0 &&
          idle.queries.every((query) => query.fetchStatus === `idle`)
        if (!qualified()) {
          observe(`diagnostic prefix incomplete ${label}`, snapshot())
          throw new Error(
            `Prefix history did not establish its completed observation cut`,
          )
        }
        await requested
        const finalActivity = activity
        await vi.runAllTimersAsync()
        if (activity !== finalActivity || vi.getTimerCount() !== 0) continue
        const final = readPublicIdle()
        if (
          notificationPending ||
          final.sourceLoading ||
          final.windowLoading ||
          final.sourceSubscribers <= 0 ||
          final.windowSubscribers <= 0 ||
          final.queries.some((query) => query.fetchStatus !== `idle`) ||
          results.some((fact) => fact.outcome !== `fulfilled`)
        ) {
          observe(`diagnostic prefix incomplete ${label}`, snapshot())
          throw new Error(`Prefix final host turn did not preserve completion`)
        }
        observe(`diagnostic prefix completed ${label}`, {
          ...snapshot(),
          originalResultsSettled: completed,
          finalHostTurnAddedNoWork: true,
        })
        return
      }
    } finally {
      draining = false
    }
  }
  return {
    result,
    changed,
    snapshot,
    checkpoint,
    admission(label: string, facts: unknown): void {
      observe(`diagnostic prefix admission ${label}`, { ...snapshot(), facts })
    },
    get controlled() {
      return controlled
    },
    startClock(
      read: () => PublicIdle,
      fetches: () => ReadonlyArray<Promise<unknown>>,
    ): void {
      if (controlled || vi.isFakeTimers())
        throw new Error(
          `Prefix completion clock must start on the original host`,
        )
      readPublicIdle = read
      currentFetches = fetches
      vi.useFakeTimers({ toFake: [`setTimeout`, `clearTimeout`] })
      controlled = true
    },
    restoreClock(): void {
      if (controlled) {
        vi.useRealTimers()
        controlled = false
      }
    },
    invalidate(original: () => void): void {
      const queuedBefore = notificationPending
      notifications.push({ kind: `call`, queuedBefore })
      notificationPending = true
      changed()
      try {
        original()
      } catch (error) {
        notificationPending = queuedBefore
        changed()
        throw error
      }
    },
    delivered(): void {
      notifications.push({ kind: `event`, queuedBefore: notificationPending })
      notificationPending = false
      changed()
    },
    async operation<T>(label: string, original: () => Promise<T>): Promise<T> {
      const value = result(label, original)
      await checkpoint(label)
      return value
    },
  }
}

// Passive plain-data facts at the actual primary comparison cuts. Request IR
// objects are represented by demandKey, not supplied as unsupported data.
export function recordPrefixFacts(
  run: Run,
  checkpoint: string,
  command: Command | undefined,
  completion: PrefixCompletion,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  observe(`diagnostic primary facts ${checkpoint}`, {
    command: command?.type,
    window: run.windowIds(),
    source: [...run.loadedRows().values()],
    backend: [...run.backend.values()],
    markers: [...run.markers],
    reports: run.reports(),
    acquisitions: run.acquisitions.map((options) => ({
      demandKey: getLoadSubsetDemandKey(options),
      refetch: options.refetch === true,
      cursor: options.cursor !== undefined,
      offset: options.offset,
      limit: options.limit,
    })),
    answers: run.providerAnswers.map((answer) => ({
      demandKey: getLoadSubsetDemandKey(answer.options),
      rows: answer.rows.map((row) => ({ ...row })),
      physicalPages: answer.physicalPages,
      exhausted: answer.exhausted,
      acquisitionCountAtAnswer: answer.acquisitionCountAtAnswer,
    })),
    completion: completion.snapshot(),
  })
}
