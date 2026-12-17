/**
 * The Query collection configuration that this package's backend suites and
 * collection oracles run against: real Query collections in eager and
 * on-demand mode over a finite in-memory backend. The backend starts from the
 * captured fixture and changes only through the configured mutations.
 */
import { BTreeIndex, createCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { queryCollectionOptions } from '../src/query'
import {
  captureSeedData,
  generateSeedData,
} from '../../db-collection-e2e/src/index'
import { applyPredicates, buildQueryKey } from './query-filter'
import type { LoadSubsetOptions } from '@tanstack/db'
import type {
  Comment as E2EComment,
  Post as E2EPost,
  E2ETestConfig,
  User as E2EUser,
} from '../../db-collection-e2e/src/types'

/** A Query e2e configuration and its cache control. */
export type QueryE2EConfig = E2ETestConfig & {
  /**
   * Remove every on-demand subset's Query cache entry that no observer
   * holds. Reacquiring a released subset projects its retained entry under
   * Query's `staleTime` and `gcTime` rules (query-collection.md), so a
   * caller whose histories write the backend between loads calls this
   * before each one.
   */
  dropReleasedSubsets: () => void
  /** The subset requests the on-demand backend received since the last call. */
  backendRequests: () => Array<LoadSubsetOptions>
}

/** A fresh backend and its collections; `registration` names the caller. */
export async function createQueryE2EConfig(
  registration: string,
): Promise<QueryE2EConfig> {
  const fixture = captureSeedData(generateSeedData(), {
    registration,
    provider: 'QueryClient with finite in-memory backend',
  })
  // Backend writes never modify the independently retained initial authority.
  const seedData = fixture()
  // Each request an on-demand queryFn receives, as the backend sees it.
  const requests: Array<LoadSubsetOptions> = []

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 0,
        retry: false,
      },
    },
  })

  // Create REAL Query collections with mock backend queryFn
  const eagerUsers = createCollection(
    queryCollectionOptions({
      id: `query-e2e-users-eager`,
      queryClient,
      queryKey: [`e2e`, `users`, `eager`],
      queryFn: () => {
        // Mock query function that returns seed data
        return Promise.resolve(structuredClone(seedData.users))
      },
      getKey: (item: E2EUser) => item.id,
      startSync: true,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )

  const eagerPosts = createCollection(
    queryCollectionOptions({
      id: `query-e2e-posts-eager`,
      queryClient,
      queryKey: [`e2e`, `posts`, `eager`],
      queryFn: () => {
        return Promise.resolve(structuredClone(seedData.posts))
      },
      getKey: (item: E2EPost) => item.id,
      startSync: true,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )

  const eagerComments = createCollection(
    queryCollectionOptions({
      id: `query-e2e-comments-eager`,
      queryClient,
      queryKey: [`e2e`, `comments`, `eager`],
      queryFn: () => {
        return Promise.resolve(structuredClone(seedData.comments))
      },
      getKey: (item: E2EComment) => item.id,
      startSync: true,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )

  const onDemandUsers = createCollection(
    queryCollectionOptions({
      id: `query-e2e-users-ondemand`,
      queryClient,
      // Function-based queryKey that derives a serializable key from predicate options
      // This ensures different predicates create separate TanStack Query observers
      queryKey: (opts) => buildQueryKey(`users`, opts),
      syncMode: `on-demand`,
      queryFn: (ctx) => {
        const options = ctx.meta?.loadSubsetOptions
        if (options) requests.push(options)
        const filtered = applyPredicates(seedData.users, options)
        return Promise.resolve(structuredClone(filtered))
      },
      getKey: (item: E2EUser) => item.id,
      startSync: false,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )

  const onDemandPosts = createCollection(
    queryCollectionOptions({
      id: `query-e2e-posts-ondemand`,
      queryClient,
      queryKey: (opts) => buildQueryKey(`posts`, opts),
      syncMode: `on-demand`,
      queryFn: (ctx) => {
        const options = ctx.meta?.loadSubsetOptions
        if (options) requests.push(options)
        const filtered = applyPredicates(seedData.posts, options)
        return Promise.resolve(structuredClone(filtered))
      },
      getKey: (item: E2EPost) => item.id,
      startSync: false,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )

  const onDemandComments = createCollection(
    queryCollectionOptions({
      id: `query-e2e-comments-ondemand`,
      queryClient,
      queryKey: (opts) => buildQueryKey(`comments`, opts),
      syncMode: `on-demand`,
      queryFn: (ctx) => {
        const options = ctx.meta?.loadSubsetOptions
        if (options) requests.push(options)
        const filtered = applyPredicates(seedData.comments, options)
        return Promise.resolve(structuredClone(filtered))
      },
      getKey: (item: E2EComment) => item.id,
      startSync: false,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    }),
  )

  // Wait for eager collections to load
  await eagerUsers.preload()
  await eagerPosts.preload()
  await eagerComments.preload()

  // On-demand collections don't start automatically
  await onDemandUsers.preload()
  await onDemandPosts.preload()
  await onDemandComments.preload()

  const refetchUsers = () =>
    Promise.all([eagerUsers.utils.refetch(), onDemandUsers.utils.refetch()])
  const refetchPosts = () =>
    Promise.all([eagerPosts.utils.refetch(), onDemandPosts.utils.refetch()])

  return {
    // Only on-demand subsets: a removed eager entry restarts with a first
    // fetch, and a refetch() during a first fetch joins it, as Query Core
    // does, so a write made then would reach the eager collection only with
    // the next fetch.
    dropReleasedSubsets: () =>
      queryClient.removeQueries({
        queryKey: [`e2e`],
        type: `inactive`,
        predicate: (query) => query.queryKey[2] !== `eager`,
      }),
    backendRequests: () => requests.splice(0),
    fixture,
    collections: {
      eager: {
        users: eagerUsers as any,
        posts: eagerPosts as any,
        comments: eagerComments as any,
      },
      onDemand: {
        users: onDemandUsers as any,
        posts: onDemandPosts as any,
        comments: onDemandComments as any,
      },
    },
    // Mutations write the backend, then refetch its collections, as a
    // mutation handler does (query-collection.md).
    mutations: {
      insertUser: async (user) => {
        seedData.users.push(structuredClone(user))
        await refetchUsers()
      },
      updateUser: async (id, updates) => {
        const userIndex = seedData.users.findIndex((u) => u.id === id)
        if (userIndex !== -1) {
          seedData.users[userIndex] = {
            ...seedData.users[userIndex]!,
            ...structuredClone(updates),
          }
          await refetchUsers()
        }
      },
      deleteUser: async (id) => {
        const userIndex = seedData.users.findIndex((u) => u.id === id)
        if (userIndex !== -1) {
          seedData.users.splice(userIndex, 1)
          await refetchUsers()
        }
      },
      insertPost: async (post) => {
        seedData.posts.push(structuredClone(post))
        await refetchPosts()
      },
      deletePost: async (id) => {
        const postIndex = seedData.posts.findIndex((post) => post.id === id)
        if (postIndex !== -1) {
          seedData.posts.splice(postIndex, 1)
          await refetchPosts()
        }
      },
    },
    setup: async () => {},
    afterEach: async () => {
      // Clean up and restart on-demand collections
      // This validates cleanup() works and each test starts fresh
      await onDemandUsers.cleanup()
      await onDemandPosts.cleanup()
      await onDemandComments.cleanup()

      // Restart sync after cleanup
      onDemandUsers.startSyncImmediate()
      onDemandPosts.startSyncImmediate()
      onDemandComments.startSyncImmediate()

      // Wait for collections to be ready
      await onDemandUsers.preload()
      await onDemandPosts.preload()
      await onDemandComments.preload()
    },
    teardown: async () => {
      await Promise.all([
        eagerUsers.cleanup(),
        eagerPosts.cleanup(),
        eagerComments.cleanup(),
        onDemandUsers.cleanup(),
        onDemandPosts.cleanup(),
        onDemandComments.cleanup(),
      ])
      queryClient.clear()
    },
  }
}
