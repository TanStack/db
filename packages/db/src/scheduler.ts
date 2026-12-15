import { codedMessage, devBuild } from './error-message'

/**
 * Identifier used to scope scheduled work. Maps to a transaction id for live queries.
 */
export type SchedulerContextId = string | symbol

/**
 * Options for {@link Scheduler.schedule}. Jobs are identified by `jobId` within a context
 * and may declare dependencies.
 */
interface ScheduleOptions {
  contextId?: SchedulerContextId
  jobId: unknown
  dependencies?: Iterable<unknown>
  run: () => void
}

/**
 * State per context. `readyQueue` (with a head index for O(1) dequeue) holds
 * jobs whose queued dependencies have drained; `dependents` and `unmetCounts`
 * implement Kahn's topological order in O(V + E). A job leaves `jobs` before
 * its callback runs, so work queued by that callback is a fresh pending
 * dependency; `completed` tracks jobs that finished in this context so
 * transitive dependency pulls do not re-walk settled DAG ancestors.
 */
interface SchedulerContextState {
  readyQueue: Array<unknown>
  readyHead: number
  queuedReady: Set<unknown>
  jobs: Map<unknown, () => void>
  dependencies: Map<unknown, Set<unknown>>
  dependents: Map<unknown, Set<unknown>>
  unmetCounts: Map<unknown, number>
  completed: Set<unknown>
  runningJob: { id: unknown } | undefined
}

/**
 * Scoped scheduler that coalesces work by context and job.
 *
 * - **context** (e.g. transaction id) defines the batching boundary; work is queued until flushed.
 * - **job id** deduplicates work within a context; scheduling the same job replaces the previous run function.
 * - Without a context id, work executes immediately.
 *
 * Callers manage their own state; the scheduler only orchestrates execution order.
 */
export class Scheduler {
  private contexts = new Map<SchedulerContextId, SchedulerContextState>()
  /**
   * Get or create the state bucket for a context.
   */
  private getOrCreateContext(
    contextId: SchedulerContextId,
  ): SchedulerContextState {
    let context = this.contexts.get(contextId)
    if (!context) {
      context = {
        readyQueue: [],
        readyHead: 0,
        queuedReady: new Set(),
        jobs: new Map(),
        dependencies: new Map(),
        dependents: new Map(),
        unmetCounts: new Map(),
        completed: new Set(),
        runningJob: undefined,
      }
      this.contexts.set(contextId, context)
    }
    return context
  }

  /**
   * Whether `jobId` is already queued or has already completed in `contextId`.
   * Transitive dependency pulls use this to keep DAG scheduling O(V + E).
   */
  hasScheduledOrCompleted(
    contextId: SchedulerContextId,
    jobId: unknown,
  ): boolean {
    const context = this.contexts.get(contextId)
    return (
      context !== undefined &&
      (context.jobs.has(jobId) || context.completed.has(jobId))
    )
  }

  /**
   * Schedule work. Without a context id, executes immediately.
   * Otherwise queues the job to be flushed once dependencies are satisfied.
   * Scheduling the same jobId again replaces the previous run function.
   */
  schedule({ contextId, jobId, dependencies, run }: ScheduleOptions): void {
    if (typeof contextId === `undefined`) {
      run()
      return
    }

    const context = this.getOrCreateContext(contextId)
    const wasQueued = context.jobs.has(jobId)
    context.completed.delete(jobId)
    context.jobs.set(jobId, run)

    // Maintain the exact invariant for every queued job `W`:
    //   unmetCounts.get(W) === |{ dep in dependencies.get(W) : jobs.has(dep) }|
    // Because `jobId` just entered `jobs` (from absent/running/completed), every
    // queued waiter depending on `jobId` now has one more unmet prerequisite.
    if (!wasQueued) {
      const waiters = context.dependents.get(jobId)
      if (waiters) {
        for (const waiter of waiters) {
          if (context.jobs.has(waiter)) {
            context.unmetCounts.set(
              waiter,
              (context.unmetCounts.get(waiter) ?? 0) + 1,
            )
          }
        }
      }
    }

    // Update dependencies and reverse waiter edges
    if (dependencies) {
      const previousDeps = context.dependencies.get(jobId)
      if (previousDeps) {
        for (const oldDep of previousDeps) {
          const waiters = context.dependents.get(oldDep)
          if (waiters) {
            waiters.delete(jobId)
            if (waiters.size === 0) context.dependents.delete(oldDep)
          }
        }
      }

      const depSet = new Set<unknown>(dependencies)
      depSet.delete(jobId)
      context.dependencies.set(jobId, depSet)

      let unmet = 0
      for (const dep of depSet) {
        let waiters = context.dependents.get(dep)
        if (!waiters) {
          waiters = new Set()
          context.dependents.set(dep, waiters)
        }
        waiters.add(jobId)
        if (context.jobs.has(dep)) unmet++
      }
      context.unmetCounts.set(jobId, unmet)
    } else if (!context.dependencies.has(jobId)) {
      context.dependencies.set(jobId, new Set())
      context.unmetCounts.set(jobId, 0)
    }

    if (
      (context.unmetCounts.get(jobId) ?? 0) === 0 &&
      !context.queuedReady.has(jobId)
    ) {
      context.queuedReady.add(jobId)
      context.readyQueue.push(jobId)
    }
  }

  /**
   * Flush all queued work for a context in O(V + E) topological order.
   * Throws if queued jobs remain with unmet dependencies (dependency cycle).
   */
  flush(contextId: SchedulerContextId): void {
    const context = this.contexts.get(contextId)
    if (!context) return

    const {
      readyQueue,
      queuedReady,
      jobs,
      dependencies,
      dependents,
      unmetCounts,
      completed,
    } = context

    while (context.readyHead < readyQueue.length) {
      const jobId = readyQueue[context.readyHead++]!
      queuedReady.delete(jobId)

      const run = jobs.get(jobId)
      if (!run) continue
      if ((unmetCounts.get(jobId) ?? 0) > 0) continue

      jobs.delete(jobId)
      unmetCounts.delete(jobId)
      const deps = dependencies.get(jobId)
      if (deps) {
        for (const dep of deps) {
          const waiters = dependents.get(dep)
          if (waiters) {
            waiters.delete(jobId)
            if (waiters.size === 0) dependents.delete(dep)
          }
        }
        dependencies.delete(jobId)
      }

      // Preserve the exact `unmetCounts` invariant immediately when `jobId`
      // leaves `jobs`: decrement every currently queued waiter now, keep their
      // reverse edges in `dependents` (so a cross-job or mid-run re-queue of
      // `jobId` still blocks them), and enqueue any ready waiters in `finally`
      // once `run()` settles (even if `run()` throws).
      const preRunWaiters = dependents.get(jobId)
      if (preRunWaiters) {
        for (const waiter of preRunWaiters) {
          if (!jobs.has(waiter)) continue
          unmetCounts.set(
            waiter,
            Math.max(0, (unmetCounts.get(waiter) ?? 1) - 1),
          )
        }
      }

      // A reentrant schedule now owns a fresh pending job; finishing this
      // callback must not mark that replacement as complete.
      const prevRunning = context.runningJob
      context.runningJob = { id: jobId }
      try {
        run()
      } finally {
        context.runningJob = prevRunning
        if (!jobs.has(jobId)) {
          completed.add(jobId)
          const waiters = dependents.get(jobId)
          if (waiters) {
            for (const waiter of waiters) {
              if (!jobs.has(waiter)) continue
              if (
                (unmetCounts.get(waiter) ?? 0) === 0 &&
                !queuedReady.has(waiter)
              ) {
                queuedReady.add(waiter)
                readyQueue.push(waiter)
              }
            }
          }
        }
      }
    }

    if (jobs.size > 0) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Scheduler detected unresolved dependencies for context ${String(
              contextId,
            )}.`
          : codedMessage(161, { contextId }),
      )
    }

    this.contexts.delete(contextId)
  }

  /** Clear all scheduled jobs for a context. */
  clear(contextId: SchedulerContextId): void {
    this.contexts.delete(contextId)
  }
}

export const transactionScopedScheduler = new Scheduler()

let activePublicationContext: SchedulerContextId | undefined
let activePublicationFailure: { error: unknown } | undefined

function getActivePublicationFailure(): { error: unknown } | undefined {
  return activePublicationFailure
}

/**
 * Returns the Collection publication that currently owns synchronous change
 * delivery. Live-query jobs use it to coalesce all source subscriptions that
 * observe one committed batch.
 */
export function getActivePublicationContext(): SchedulerContextId | undefined {
  return activePublicationContext
}

/** Report a listener failure after the whole publication graph has drained. */
export function recordPublicationError(error: unknown): void {
  if (activePublicationContext === undefined) throw error
  activePublicationFailure ??= { error }
}

/**
 * Runs one synchronous Collection publication inside a scheduler context.
 * Nested publications share the outer context, so downstream live queries run
 * only after every subscriber to the original committed batch has observed it.
 */
export function withPublicationContext<T>(publish: () => T): T {
  if (activePublicationContext !== undefined) return publish()

  const contextId = Symbol(`collection-publication`)
  activePublicationContext = contextId
  activePublicationFailure = undefined
  let result!: T
  let listenerFailure: { error: unknown } | undefined
  try {
    result = publish()
    transactionScopedScheduler.flush(contextId)
    listenerFailure = getActivePublicationFailure()
  } catch (error) {
    try {
      transactionScopedScheduler.clear(contextId)
    } catch {
      // Keep the earlier publication or graph failure.
    }
    // Keep the first reported failure, including one from an earlier listener.
    const publicationFailure = getActivePublicationFailure()
    if (publicationFailure) {
      throw publicationFailure.error
    }
    throw error
  } finally {
    activePublicationContext = undefined
    activePublicationFailure = undefined
  }
  if (listenerFailure) throw listenerFailure.error
  return result
}
