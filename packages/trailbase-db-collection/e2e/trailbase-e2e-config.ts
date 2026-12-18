/**
 * The TrailBase collection configuration that this package's e2e suites and
 * collection oracles run against: real TrailBase collections in eager and
 * on-demand mode over a TrailBase server whose tables start from the
 * captured fixture and change only through the configured mutations.
 */

import { expect, inject } from 'vitest'
import { BTreeIndex, createCollection } from '@tanstack/db'
import { initClient } from 'trailbase'
import { trailBaseCollectionOptions } from '../src/trailbase'
import {
  captureSeedData,
  generateSeedData,
} from '../../db-collection-e2e/src/index'
import type { Client } from 'trailbase'
import type { SeedDataResult } from '../../db-collection-e2e/src/index'
import type { TrailBaseSyncMode } from '../src/trailbase'
import type {
  Comment,
  E2ETestConfig,
  Post,
  User,
} from '../../db-collection-e2e/src/types'
import type { Collection } from '@tanstack/db'

declare module 'vitest' {
  export interface ProvidedContext {
    baseUrl: string
  }
}

function parseUuid(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '')

  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID: ${uuid}`)
  }

  return Uint8Array.from(
    Array.from({ length: 16 }, (_, index) =>
      Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
    ),
  )
}

function stringifyUuid(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    throw new Error(`UUID bytes must be 16 bytes, got ${bytes.length}`)
  }

  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}
// / Decode a "url-safe" base64 string to bytes.
function urlSafeBase64Decode(base64: string): Uint8Array {
  return Uint8Array.from(
    atob(base64.replace(/_/g, '/').replace(/-/g, '+')),
    (c) => c.charCodeAt(0),
  )
}

// / Encode an arbitrary string input as a "url-safe" base64 string.
function urlSafeBase64Encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\//g, '_')
    .replace(/\+/g, '-')
}

function parseTrailBaseId(id: string): string {
  return stringifyUuid(urlSafeBase64Decode(id))
}

function toTrailBaseId(id: string): string {
  return urlSafeBase64Encode(parseUuid(id))
}

/**
 * TrailBase record types matching the camelCase schema
 * Column names match the app types, only types differ for storage
 */
interface UserRecord {
  id: string // base64 encoded UUID
  name: string
  email: string | null // stored behind its length, read through parse only
  age: number
  isActive: number // SQLite INTEGER (0/1) for boolean
  createdAt: string // ISO date string
  metadata: string | null // JSON stored as string
  deletedAt: string | null // ISO date string
}

interface PostRecord {
  id: string
  userId: string
  title: string
  content: string | null
  viewCount: number
  largeViewCount: string // BigInt as string
  publishedAt: string | null
  deletedAt: string | null
}

interface CommentRecord {
  id: string
  postId: string
  userId: string
  text: string
  createdAt: string
  deletedAt: string | null
}

/**
 * Serialize functions - transform app types to DB storage types
 * ID is base64 encoded for TrailBase BLOB storage
 */
/**
 * The backend stores an email behind its length (`17:user1@example.com`),
 * and the collection reads it back through `parse` alone, without a
 * `serialize`: the type allows it, because the stored and the app form are
 * both strings. The stored form neither equals nor sorts as the email does
 * (`17:user2@…` before `18:user10@…`), so a filter or order on the column
 * cannot be sent as is. A row the collection itself writes keeps the bare
 * email, which holds no colon, and `parse` reads it unchanged.
 */
const storedEmail = (email: string | null) =>
  email === null ? null : `${email.length}:${email}`
const parseEmail = (email: string | null) =>
  email === null ? null : email.slice(email.indexOf(`:`) + 1)

/** The stored form of each User field present in `user`; others stay out. */
function serializeUserFields(user: Partial<User>): Partial<UserRecord> {
  const record: Partial<UserRecord> = {}
  if (user.id !== undefined) record.id = user.id
  if (user.name !== undefined) record.name = user.name
  if (user.email !== undefined) record.email = storedEmail(user.email)
  if (user.age !== undefined) record.age = user.age
  if (user.isActive !== undefined) record.isActive = user.isActive ? 1 : 0
  if (user.createdAt !== undefined)
    record.createdAt = user.createdAt.toISOString()
  if (user.metadata !== undefined)
    record.metadata = user.metadata ? JSON.stringify(user.metadata) : null
  if (user.deletedAt !== undefined)
    record.deletedAt = user.deletedAt ? user.deletedAt.toISOString() : null
  return record
}

const serializeUser = (user: User) => serializeUserFields(user) as UserRecord

const serializePost = (post: Post): PostRecord => ({
  ...post,
  largeViewCount: post.largeViewCount.toString(),
  publishedAt: post.publishedAt ? post.publishedAt.toISOString() : null,
  deletedAt: post.deletedAt ? post.deletedAt.toISOString() : null,
})

const serializeComment = (comment: Comment): CommentRecord => ({
  ...comment,
  createdAt: comment.createdAt.toISOString(),
  deletedAt: comment.deletedAt ? comment.deletedAt.toISOString() : null,
})

/**
 * Helper to create a set of collections for a given sync mode
 */
function createCollectionsForSyncMode(
  client: Client,
  testId: string,
  syncMode: TrailBaseSyncMode,
  suffix: string,
  own: (collection: { cleanup: () => Promise<void> }) => void,
) {
  const usersRecordApi = client.records<UserRecord>(`users_e2e`)
  const postsRecordApi = client.records<PostRecord>(`posts_e2e`)
  const commentsRecordApi = client.records<CommentRecord>(`comments_e2e`)

  const usersCollection = createCollection(
    trailBaseCollectionOptions({
      id: `trailbase-e2e-users-${suffix}-${testId}`,
      recordApi: usersRecordApi,
      getKey: (item: User) => item.id,
      startSync: true,
      syncMode,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      parse: {
        id: parseTrailBaseId,
        email: parseEmail,
        isActive: (isActive) => Boolean(isActive),
        createdAt: (createdAt) => new Date(createdAt),
        metadata: (m) => (m ? JSON.parse(m) : null),
        deletedAt: (d) => (d ? new Date(d) : null),
      },
      serialize: {
        id: toTrailBaseId,
        isActive: (a) => (a ? 1 : 0),
        createdAt: (c) => c.toISOString(),
        metadata: (m) => (m ? JSON.stringify(m) : null),
        deletedAt: (d) => (d ? d.toISOString() : null),
      },
    }),
  )
  own(usersCollection)

  const postsCollection = createCollection(
    trailBaseCollectionOptions({
      id: `trailbase-e2e-posts-${suffix}-${testId}`,
      recordApi: postsRecordApi,
      getKey: (item: Post) => item.id,
      startSync: true,
      syncMode,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      parse: {
        id: parseTrailBaseId,
        largeViewCount: (l) => BigInt(l),
        publishedAt: (v) => (v ? new Date(v) : null),
        deletedAt: (d) => (d ? new Date(d) : null),
      },
      serialize: {
        id: toTrailBaseId,
        largeViewCount: (v) => v.toString(),
        publishedAt: (v) => (v ? v.toISOString() : null),
        deletedAt: (d) => (d ? d.toISOString() : null),
      },
    }),
  )
  own(postsCollection)

  const commentsCollection = createCollection(
    trailBaseCollectionOptions({
      id: `trailbase-e2e-comments-${suffix}-${testId}`,
      recordApi: commentsRecordApi,
      getKey: (item: Comment) => item.id,
      startSync: true,
      syncMode,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      parse: {
        id: parseTrailBaseId,
        createdAt: (v) => new Date(v),
        deletedAt: (d) => (d ? new Date(d) : null),
      },
      serialize: {
        id: toTrailBaseId,
        createdAt: (v) => v.toISOString(),
        deletedAt: (d) => (d ? d.toISOString() : null),
      },
    }),
  )
  own(commentsCollection)

  return {
    users: usersCollection as Collection<User>,
    posts: postsCollection as Collection<Post>,
    comments: commentsCollection as Collection<Comment>,
  }
}

async function initialCleanup(client: Client) {
  console.log(`Cleaning up existing records...`)

  const commentsRecordApi = client.records<CommentRecord>(`comments_e2e`)
  // list() returns one page, so delete until a page comes back empty.
  for (let page = 0; page < 100; page++) {
    const existingComments = await commentsRecordApi.list({})
    if (existingComments.records.length === 0) break
    for (const comment of existingComments.records) {
      try {
        await commentsRecordApi.delete(comment.id)
      } catch {
        /* ignore */
      }
    }
  }

  const postsRecordApi = client.records<PostRecord>(`posts_e2e`)
  // list() returns one page, so delete until a page comes back empty.
  for (let page = 0; page < 100; page++) {
    const existingPosts = await postsRecordApi.list({})
    if (existingPosts.records.length === 0) break
    for (const post of existingPosts.records) {
      try {
        await postsRecordApi.delete(post.id)
      } catch {
        /* ignore */
      }
    }
  }

  const usersRecordApi = client.records<UserRecord>(`users_e2e`)
  // list() returns one page, so delete until a page comes back empty.
  for (let page = 0; page < 100; page++) {
    const existingUsers = await usersRecordApi.list({})
    if (existingUsers.records.length === 0) break
    for (const user of existingUsers.records) {
      try {
        await usersRecordApi.delete(user.id)
      } catch {
        /* ignore */
      }
    }
  }

  console.log(`Cleanup complete`)
}

async function setupInitialData(client: Client, seedData: SeedDataResult) {
  const errors: Array<unknown> = []
  const usersRecordApi = client.records<UserRecord>(`users_e2e`)
  const postsRecordApi = client.records<PostRecord>(`posts_e2e`)
  const commentsRecordApi = client.records<CommentRecord>(`comments_e2e`)

  // Insert seed data - we provide the ID so the original UUIDs are preserved
  console.log(`Inserting ${seedData.users.length} users...`)
  let userErrors = 0
  for (const user of seedData.users) {
    try {
      const serialized = serializeUser(user)
      if (userErrors === 0)
        console.log('First user data:', JSON.stringify(serialized))
      await usersRecordApi.create(serialized)
    } catch (e) {
      errors.push(e)
      userErrors++
      if (userErrors <= 3) console.error('User insert error:', e)
    }
  }
  console.log(
    `Inserted users: ${seedData.users.length - userErrors} success, ${userErrors} errors`,
  )
  console.log(`First user ID: ${seedData.users.at(0)?.id}`)

  console.log(`Inserting ${seedData.posts.length} posts...`)
  let postErrors = 0
  for (const post of seedData.posts) {
    try {
      await postsRecordApi.create(serializePost(post))
    } catch (e) {
      errors.push(e)
      postErrors++
      if (postErrors <= 3) console.error('Post insert error:', e)
    }
  }
  console.log(
    `Inserted posts: ${seedData.posts.length - postErrors} success, ${postErrors} errors`,
  )

  console.log(`Inserting ${seedData.comments.length} comments...`)
  let commentErrors = 0
  for (const comment of seedData.comments) {
    try {
      await commentsRecordApi.create(serializeComment(comment))
    } catch (e) {
      errors.push(e)
      commentErrors++
      if (commentErrors <= 3) console.error('Comment insert error:', e)
    }
  }
  console.log(
    `Inserted comments: ${seedData.comments.length - commentErrors} success, ${commentErrors} errors`,
  )
  if (errors.length > 0)
    throw new AggregateError(errors, 'TrailBase fixture insertions failed')
}

/**
 * Clean and seed the TrailBase tables, then return `getConfig`, which builds
 * fresh collections over them and hands each to `own` for cleanup.
 * `registration` names the caller.
 */
export async function createTrailBaseE2E(registration: string) {
  const baseUrl = inject(`baseUrl`)
  const client = initClient(baseUrl)
  // Wipe all pre-existing data, e.g. when using a persistent TB instance.
  await initialCleanup(client)

  const seedData = generateSeedData()
  const fixture = captureSeedData(seedData, {
    registration,
    provider: 'TrailBase SDK with test service',
  })
  await setupInitialData(client, seedData)

  async function getConfig(
    own: (collection: { cleanup: () => Promise<void> }) => void,
  ): Promise<E2ETestConfig> {
    // Create collections with different sync modes
    const testId = Date.now().toString(16)

    const onDemandCollections = createCollectionsForSyncMode(
      client,
      testId,
      `on-demand`,
      `ondemand`,
      own,
    )

    // On-demand collections are marked ready immediately
    await Promise.all([
      onDemandCollections.users.preload(),
      onDemandCollections.posts.preload(),
      onDemandCollections.comments.preload(),
    ])

    const eagerCollections = createCollectionsForSyncMode(
      client,
      testId,
      `eager`,
      `eager`,
      own,
    )

    // Wait for eager collections to sync (they need to fetch all data before marking ready)
    // console.log('Calling preload on eager collections...')
    await Promise.all([
      eagerCollections.users.preload(),
      eagerCollections.posts.preload(),
      eagerCollections.comments.preload(),
    ])
    expect(eagerCollections.posts.size).toEqual(seedData.posts.length)
    expect(eagerCollections.comments.size).toEqual(seedData.comments.length)

    // NOTE: One of the tests deletes a user :/
    expect(eagerCollections.users.size).toBeGreaterThanOrEqual(
      seedData.users.length - 1,
    )

    const usersRecordApi = client.records<UserRecord>(`users_e2e`)
    const postsRecordApi = client.records<PostRecord>(`posts_e2e`)

    return {
      fixture,
      collections: {
        eager: {
          users: eagerCollections.users,
          posts: eagerCollections.posts,
          comments: eagerCollections.comments,
        },
        onDemand: {
          users: onDemandCollections.users,
          posts: onDemandCollections.posts,
          comments: onDemandCollections.comments,
        },
      },
      hasReplicationLag: true, // TrailBase has async subscription-based sync
      mutations: {
        insertUser: async (user) => {
          // Insert with the provided ID (base64-encoded UUID)
          await usersRecordApi.create(serializeUser(user))
          // ID is preserved from the user object
        },
        updateUser: async (id, updates) => {
          await usersRecordApi.update(id, serializeUserFields(updates))
        },
        deleteUser: async (id) => {
          await usersRecordApi.delete(id)
        },
        insertPost: async (post) => {
          // Insert with the provided ID
          await postsRecordApi.create(serializePost(post))
        },
        deletePost: async (id) => {
          await postsRecordApi.delete(id)
        },
      },
      setup: async () => {},
      teardown: async () => {
        await Promise.all([
          eagerCollections.users.cleanup(),
          eagerCollections.posts.cleanup(),
          eagerCollections.comments.cleanup(),
          onDemandCollections.users.cleanup(),
          onDemandCollections.posts.cleanup(),
          onDemandCollections.comments.cleanup(),
        ])
      },
    }
  }

  return { getConfig }
}
