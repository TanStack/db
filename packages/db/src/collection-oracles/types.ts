import type { Collection } from '../collection/index.js'
import type { LoadSubsetOptions } from '../types.js'

/**
 * The rows of the shared collection-oracle fixture. A backend stores them
 * with these field names and value types, and a collection adapter delivers
 * them unchanged: `Date` stays a `Date`, `bigint` stays a `bigint`, and
 * `null` stays `null`.
 */
export interface OracleUser {
  id: string // UUID
  name: string // For collation testing
  email: string | null
  age: number
  isActive: boolean
  createdAt: Date
  metadata: Record<string, unknown> | null // JSON field
  deletedAt: Date | null // Soft delete
}

export interface OraclePost {
  id: string
  userId: string // FK to User
  title: string
  content: string | null
  viewCount: number
  largeViewCount: bigint // BIGINT field for testing large number serialization
  publishedAt: Date | null
  deletedAt: Date | null
}

export interface OracleComment {
  id: string
  postId: string // FK to Post
  userId: string // FK to User
  text: string
  createdAt: Date
  deletedAt: Date | null
}

/** The complete initial backend contents that the oracles predict from. */
export interface CollectionOracleFixture {
  users: Array<OracleUser>
  posts: Array<OraclePost>
  comments: Array<OracleComment>
  userIds: Array<string>
  postIds: Array<string>
  commentIds: Array<string>
}

/** One collection per fixture table, all created with the same sync mode. */
export interface CollectionOracleTables {
  users: Collection<OracleUser>
  posts: Collection<OraclePost>
  comments: Collection<OracleComment>
}

/**
 * Writes that the backend performs outside the collection. The oracles call
 * them to change the source of truth, then wait for the adapter to deliver
 * the change through sync. Each promise resolves when the backend has
 * accepted the write; it need not wait for the collection to receive it.
 */
export interface CollectionOracleMutations {
  insertUser: (user: OracleUser) => Promise<void>
  /** Change the named fields of an existing User; the others stay. The
   * oracles always name at least one field. */
  updateUser: (id: string, updates: Partial<OracleUser>) => Promise<void>
  deleteUser: (id: string) => Promise<void>
  insertPost: (post: OraclePost) => Promise<void>
  deletePost: (id: string) => Promise<void>
}

/**
 * What an adapter supplies to run the collection oracles against its
 * backend.
 *
 * - `fixture` returns the exact rows that the backend held when the
 *   collections were created. Capture it with `captureSeedData` before the
 *   backend receives the rows. It is the authority for every expected
 *   result, so it must never be read back from a collection.
 * - `collections.eager` and `collections.onDemand` read the same backend
 *   tables in the two sync modes. An adapter that has only one mode passes
 *   the same kind of collection for both.
 * - `mutations` writes to the backend directly.
 */
export interface CollectionOracleConfig {
  // Exact initial test input, detached on every read; never collection output.
  fixture: () => CollectionOracleFixture
  collections: {
    eager: CollectionOracleTables
    onDemand: CollectionOracleTables
  }
  mutations: CollectionOracleMutations
}

/**
 * Returns the configuration for one test. An adapter can return the same
 * collections for every test, or build fresh ones each time.
 */
export type GetCollectionOracleConfig = () => Promise<CollectionOracleConfig>

/**
 * A configuration whose backend reports the subset requests it receives,
 * for `paginationRequestsOracle`.
 *
 * - `backendRequests` returns the requests that the backend of the
 *   on-demand collections received since the last call, oldest first, and
 *   forgets them. Record each request where the backend receives it, after
 *   the adapter's translation, as the `LoadSubsetOptions` it stands for
 *   (`where`, `orderBy`, `limit`). A Query Collection's `queryFn` receives
 *   them as `ctx.meta.loadSubsetOptions`; an adapter that sends SQL or URL
 *   parameters translates them back.
 */
export interface CollectionOracleRequestsConfig extends CollectionOracleConfig {
  backendRequests: () => Array<LoadSubsetOptions>
}

export type GetCollectionOracleRequestsConfig =
  () => Promise<CollectionOracleRequestsConfig>
