import type { Collection } from '@tanstack/db'
import type {
  CollectionOracleConfig,
  OracleComment as Comment,
  OraclePost as Post,
  OracleUser as User,
} from '@tanstack/db/collection-oracles'

export type {
  CollectionOracleFixture as SeedDataResult,
  OracleComment as Comment,
  OraclePost as Post,
  OracleUser as User,
} from '@tanstack/db/collection-oracles'

/**
 * Configuration for the repository's own backend suites. It is the public
 * collection-oracle configuration plus what the non-oracle suites use:
 * lifecycle hooks and Electric's progressive controls.
 */
export interface E2ETestConfig extends CollectionOracleConfig {
  collections: CollectionOracleConfig[`collections`] & {
    progressive?: {
      users: Collection<User>
      posts: Collection<Post>
      comments: Collection<Comment>
    }
  }

  // Helper to get txid for Electric txid tracking tests (Electric only)
  getTxid?: () => Promise<number | null>

  // Indicates if the backend has replication lag (e.g., Electric sync)
  // When true, tests will wait for mutations to propagate before proceeding
  hasReplicationLag?: boolean

  // Test control for progressive mode (Electric only)
  // Allows explicit control over when initial sync completes for deterministic testing
  progressiveTestControl?: {
    releaseInitialSync: () => void
  }

  // Lifecycle hooks
  setup: () => Promise<void>
  teardown: () => Promise<void>
  beforeEach?: () => Promise<void>
  afterEach?: () => Promise<void>
}

/**
 * Database client interface (pg Client)
 */
export interface DbClient {
  connect: () => Promise<void>
  end: () => Promise<void>
  query: (
    sql: string,
    values?: Array<unknown>,
  ) => Promise<{ rows: Array<unknown> }>
}
