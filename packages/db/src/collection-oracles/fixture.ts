import { reportFixtureCapture } from './fixture-artifact.js'
import type { FixtureDiagnostics } from './fixture-artifact.js'
import type {
  OracleComment as Comment,
  OraclePost as Post,
  CollectionOracleFixture as SeedDataResult,
  OracleUser as User,
} from './types.js'

/**
 * Capture the rows before the backend receives them. The returned function
 * is `CollectionOracleConfig.fixture`: every call returns a detached copy, so
 * no test or adapter can change the authority that the oracles predict from.
 * `diagnostics` writes one `[db-e2e-fixture]` line that records the rows, so a
 * failed run can be replayed with the same data.
 */
export function captureSeedData(
  seedData: SeedDataResult,
  diagnostics?: FixtureDiagnostics,
): () => SeedDataResult {
  const authority = structuredClone(seedData)
  // Every judgment matches rows by id, so a repeated id would make it pair
  // a public row with either fixture row.
  for (const table of [`users`, `posts`, `comments`] as const) {
    const ids = authority[table].map((row) => row.id)
    if (new Set(ids).size !== ids.length)
      throw new Error(`The fixture's ${table} repeat an id`)
  }
  if (diagnostics) reportFixtureCapture(authority, diagnostics)
  return () => structuredClone(authority)
}

// Cache UUIDs for deterministic behavior across test runs
const uuidCache = new Map<string, string>()

/**
 * Generate deterministic valid UUIDs for testing
 */
function generateId(prefix: string, index: number): string {
  const key = `${prefix}-${index}`
  if (!uuidCache.has(key)) {
    // Generate a real UUID but make it deterministic for the same prefix+index
    const hex = index.toString(16).padStart(8, `0`)
    // Create a valid UUID v4 format
    uuidCache.set(
      key,
      `${hex.slice(0, 8)}-0000-4000-8000-${hex.padStart(12, `0`)}`,
    )
  }
  return uuidCache.get(key)!
}

/**
 * Generate the rows that the backend holds when the oracles start. Load
 * them into the backend unchanged, then pass the result of
 * `captureSeedData` as `CollectionOracleConfig.fixture`. Dates are relative to
 * the current time, so the rows differ between runs; the captured copy is the
 * authority for each run.
 *
 * Data characteristics:
 * - ~100 users with varied attributes
 * - ~100 posts distributed across users
 * - ~100 comments distributed across posts
 * - Mix of null/non-null values
 * - Various string cases (uppercase, lowercase, special chars)
 * - Date ranges (past, present, future)
 * - Numeric ranges (negative, zero, positive)
 * - Some soft-deleted records
 */
export function generateSeedData(): SeedDataResult {
  const users: Array<User> = []
  const posts: Array<Post> = []
  const comments: Array<Comment> = []

  const now = new Date()
  const oneDay = 24 * 60 * 60 * 1000
  const oneYear = 365 * oneDay

  // Generate 100 users with varied distributions
  for (let i = 0; i < 100; i++) {
    const id = generateId(`user`, i)

    // Name variations for collation testing
    const names = [
      `Alice ${i}`,
      `bob ${i}`,
      `Charlie ${i}`,
      `DIANA ${i}`,
      `Eve ${i}`,
      `Frank ${i}`,
      `Grace ${i}`,
      `henry ${i}`,
      `Ivy ${i}`,
      `Jack ${i}`,
      `Kate ${i}`,
      `liam ${i}`,
      `Mia ${i}`,
      `Noah ${i}`,
      `Olivia ${i}`,
      `PAUL ${i}`,
      `Quinn ${i}`,
      `Rose ${i}`,
      `sam ${i}`,
      `Tina ${i}`,
      `Ursula ${i}\nNewline`,
    ]
    const name = names[i % names.length]

    // Email: 70% have emails, 30% null
    const email = i % 10 < 7 ? `user${i}@example.com` : null

    // Age distribution: 18-80, with some edge cases
    const age = i === 0 ? 0 : i === 1 ? -5 : i === 2 ? 150 : 18 + (i % 63)

    // IsActive: 80% true, 20% false
    const isActive = i % 5 !== 0

    // CreatedAt: distributed over past year
    const createdAt = new Date(now.getTime() - Math.random() * oneYear)

    // Metadata: 40% have metadata, 60% null
    const metadata =
      i % 5 < 2 ? { score: i * 10, level: Math.floor(i / 10) } : null

    // DeletedAt: 10% soft deleted
    const deletedAt =
      i % 10 === 0
        ? new Date(now.getTime() - Math.random() * oneDay * 30)
        : null

    users.push({
      id: id,
      name: name!,
      email,
      age,
      isActive,
      createdAt,
      metadata,
      deletedAt,
    })
  }

  // Generate 100 posts distributed across users
  for (let i = 0; i < 100; i++) {
    const id = generateId(`post`, i)

    // Distribute posts across users (some users have multiple posts)
    const userId = users[i % users.length]!.id

    // Title variations
    const titles = [
      `Introduction to ${i}`,
      `Deep Dive: Topic ${i}`,
      `Quick Guide ${i}`,
      `ANNOUNCEMENT: ${i}`,
      `tutorial ${i}`,
      `Best Practices ${i}`,
    ]
    const title = titles[i % titles.length]!

    // Content: 70% have content, 30% null
    const content =
      i % 10 < 7
        ? `This is the content for post ${i}. Lorem ipsum dolor sit amet.`
        : null

    // ViewCount: varied distribution
    const viewCount = i === 0 ? 0 : i === 1 ? -10 : i * 42

    // LargeViewCount: BigInt field with values exceeding MAX_SAFE_INTEGER for some posts
    // This tests BigInt serialization in predicates
    // Base value: 9007199254740992n (Number.MAX_SAFE_INTEGER + 1)
    const largeViewCount =
      i < 10
        ? BigInt(`9007199254740992`) + BigInt(i) // First 10 posts have very large values
        : BigInt(i * 1000) // Other posts have smaller bigint values

    // PublishedAt: 80% published, 20% null (drafts)
    const publishedAt =
      i % 5 !== 0 ? new Date(now.getTime() - Math.random() * oneYear) : null

    // DeletedAt: 5% soft deleted
    const deletedAt =
      i % 20 === 0
        ? new Date(now.getTime() - Math.random() * oneDay * 10)
        : null

    posts.push({
      id,
      userId,
      title,
      content,
      viewCount,
      largeViewCount,
      publishedAt,
      deletedAt,
    })
  }

  // Generate 100 comments distributed across posts
  for (let i = 0; i < 100; i++) {
    const id = generateId(`comment`, i)

    // Distribute comments across posts (some posts have multiple comments)
    const postId = posts[i % posts.length]!.id
    const userId = users[(i * 3) % users.length]!.id

    // Text variations
    const texts = [
      `Great post! Comment ${i}`,
      `I disagree with comment ${i}`,
      `question about ${i}`,
      `AMAZING WORK ${i}`,
      `thanks for sharing ${i}`,
      `Very helpful comment ${i}`,
    ]
    const text = texts[i % texts.length]!

    // CreatedAt: distributed over past 6 months
    const createdAt = new Date(now.getTime() - Math.random() * (oneYear / 2))

    // DeletedAt: 8% soft deleted
    const deletedAt =
      i % 13 === 0 ? new Date(now.getTime() - Math.random() * oneDay * 5) : null

    comments.push({
      id,
      postId,
      userId,
      text,
      createdAt,
      deletedAt,
    })
  }

  return {
    users,
    posts,
    comments,
    userIds: users.map((u) => u.id),
    postIds: posts.map((p) => p.id),
    commentIds: comments.map((c) => c.id),
  }
}
