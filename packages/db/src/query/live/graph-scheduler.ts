import {
  getActivePublicationContext,
  transactionScopedScheduler,
} from '../../scheduler.js'
import { getActiveTransaction } from '../../transactions.js'
import type { SchedulerContextId } from '../../scheduler.js'

export type GraphDependency = {
  scheduleGraphRun: (options?: { contextId?: SchedulerContextId }) => void
}

/** Schedule source graphs before a consumer in the same transaction turn. */
export function scheduleQueryGraphRun(
  jobId: unknown,
  dependencies: Iterable<GraphDependency>,
  run: () => void,
  dependencyContext?: SchedulerContextId,
): void {
  const contextId =
    dependencyContext ??
    getActiveTransaction()?.id ??
    getActivePublicationContext()
  const deps = [...dependencies]
  if (contextId !== undefined) {
    if (transactionScopedScheduler.markTraversedDeps(contextId, jobId, deps)) {
      // Only a dependent pulling this graph supplies a context. Direct
      // input may arrive after the graph ran, even in the same publication.
      // Let the scheduler coalesce it with any still-queued turn.
      if (dependencyContext !== undefined) return
    } else {
      for (const dep of deps) dep.scheduleGraphRun({ contextId })
    }
  }
  transactionScopedScheduler.schedule({
    contextId,
    jobId,
    dependencies: deps,
    run,
  })
}
