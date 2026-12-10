/** Deliberate receiving faults; independent of recorder/error transport code. */
import type { SessionDriver } from '../../db/tests/sync-metadata-session-oracle'

export type MetadataRecreationDiagnosticFault =
  | `peer-then-flush`
  | `peer-then-action`
  | `peer-then-cold`
  | `peer-then-cleanup`
  | `peer-then-settle`
  | `peer-then-main-cleanup`
  | `flush`
  | `settle`
  | `cleanup`
  | `main cleanup`
  | `cold restore`

export function metadataRecreationDiagnosticFailure(checkpoint: string): never {
  throw new AggregateError(
    [new RangeError(`nested ${checkpoint} member`)],
    `later ${checkpoint} failure`,
    { cause: new TypeError(`${checkpoint} cause`) },
  )
}

export function withMetadataRecreationDiagnosticFault<T extends SessionDriver>(
  driver: T,
  fault: MetadataRecreationDiagnosticFault | undefined,
  recreationCommit: number,
  key: number,
): T {
  if (!fault) return driver
  let commits = 0
  return {
    ...driver,
    ...(driver.peerReplica &&
    (fault === `peer-then-flush` ||
      fault === `peer-then-action` ||
      fault === `peer-then-cold` ||
      fault === `peer-then-cleanup` ||
      fault === `peer-then-settle` ||
      fault === `peer-then-main-cleanup`)
      ? {
          // A wrong peer revives the metadata write that decision 23 drops
          // once the row is recreated without metadata.
          peerReplica: () => {
            const actual = driver.peerReplica!()
            return commits >= recreationCommit
              ? {
                  ...actual,
                  rowMetadata: {
                    ...actual.rowMetadata,
                    [key]: { revived: true },
                  },
                }
              : actual
          },
        }
      : {}),
    commit: async () => {
      await driver.commit()
      commits++
      if (fault === `peer-then-action` && commits === recreationCommit + 1)
        metadataRecreationDiagnosticFailure(`action`)
    },
    flush: async () => {
      await driver.flush()
      // A peer fault's later diagnostic follows the recreation's commit, so
      // the peer comparison at the recreation runs first.
      if (
        (fault === `peer-then-flush` && commits > recreationCommit) ||
        (fault === `flush` && commits >= recreationCommit)
      )
        metadataRecreationDiagnosticFailure(`flush`)
    },
    settle: async () => {
      const result = await driver.settle()
      if (fault === `settle` || fault === `peer-then-settle`)
        metadataRecreationDiagnosticFailure(`settle`)
      return result
    },
    cleanup: async () => {
      await driver.cleanup()
      if (fault === `cleanup` || fault === `peer-then-cleanup`)
        metadataRecreationDiagnosticFailure(`cleanup`)
    },
  }
}
