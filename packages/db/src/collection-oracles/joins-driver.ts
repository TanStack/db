/**
 * The production driver of `joinsOracle`. It keeps the adapter's eager
 * Users and Posts observed, inserts the history's owned rows through the
 * consumer's `mutations`, and waits until the eager collections hold them,
 * so the backend has them before the join loads. An on-demand collection
 * reads its own stream, and a preload that an earlier subset covers shows
 * its current rows, so the driver also waits until each on-demand source
 * the history reads holds the owned rows (owned-delivery.ts). Then it builds
 * the join with the public query API, awaits `preload()`, and records the
 * query's `[key, row]` entries with every present side encoded. It records
 * the fixture and the owned rows, the input the model reads. Finally it
 * deletes the owned rows and waits until the eager and the on-demand
 * collections drop them, so the next history starts from the fixture. A
 * production error, or owned rows that never arrive, is recorded as
 * `error`. The driver imports nothing from the oracle framework, so the
 * WebView witness runs it too.
 */
import { createLiveQueryCollection, eq, isUndefined, not } from '../index.js'
import { PUBLIC_ROWS } from './options.js'
import {
  EXTRA_FIELDS,
  encodeFields,
  encodeRow,
  expressionOf,
  virtualProperties,
} from './predicates-driver.js'
import { appliedFilters, commentFields } from './joins-model-oracle.js'
import { ownedId } from './owned-ids.js'
import { untilDropped, watchOwned } from './owned-delivery.js'
import type { Collection } from '../collection/index.js'
import type { BasicExpression } from '../query/ir.js'
import type { Row } from './predicates-driver.js'
import type {
  JoinAlias,
  JoinChoice,
  JoinFilter,
  JoinHistory,
  JoinSources,
  JoinedRow,
} from './joins-model-oracle.js'
import type { EncodedRow } from './predicates-model-oracle.js'
import type {
  CollectionOracleConfig,
  GetCollectionOracleConfig,
  OraclePost,
  OracleUser,
} from './types.js'

const aliases: ReadonlyArray<JoinAlias> = [`user`, `post`, `comment`]

const encodeSide = (alias: JoinAlias, row: object): EncodedRow =>
  alias === `user`
    ? encodeRow(`users`, row)
    : alias === `post`
      ? encodeRow(`posts`, row)
      : encodeFields(commentFields, row)

/**
 * A joined result row as data: each present side, encoded, and under
 * `EXTRA_FIELDS` any field of the result itself that is neither a side nor
 * a live-query virtual property.
 */
export function encodeJoined(row: object): JoinedRow {
  const source = row as Record<string, unknown>
  const joined: JoinedRow = {}
  for (const alias of aliases) {
    const side = source[alias]
    if (side !== undefined) joined[alias] = encodeSide(alias, side as object)
  }
  const extra = Object.keys(source).filter(
    (key) => !aliases.includes(key as JoinAlias) && !virtualProperties.has(key),
  )
  if (extra.length > 0) joined[EXTRA_FIELDS] = extra.sort()
  return joined
}

async function until(
  condition: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The history's owned rows, with ids derived from the history. */
function ownedRows(
  history: JoinHistory,
  fixtureUsers: ReadonlyArray<OracleUser>,
): { users: Array<OracleUser>; posts: Array<OraclePost> } {
  const users = Array.from({ length: history.ownedUsers }, (_, k) => ({
    id: ownedId(history, `user ${k}`),
    name: `Owned ${k}`,
    email: null,
    age: 43 + k,
    isActive: k % 2 === 0,
    createdAt: new Date(`2024-03-04T05:06:07.123Z`),
    metadata: { owned: k },
    deletedAt: null,
  }))
  const posts = history.ownedPosts.map((post, j) => ({
    id: ownedId(history, `post ${j}`),
    // An owned parent that the history does not insert is a missing User.
    userId:
      post.parent.kind === `owned`
        ? (users[post.parent.index]?.id ?? ownedId(history, `parent ${j}`))
        : post.parent.kind === `fixture`
          ? fixtureUsers[post.parent.index % fixtureUsers.length]!.id
          : ownedId(history, `parent ${j}`),
    title: `Owned post ${j}`,
    content: j % 2 === 0 ? `owned content ${j}` : null,
    viewCount: post.viewCount,
    largeViewCount: 9007199254740993n + BigInt(j),
    publishedAt: new Date(`2024-06-07T08:09:10.321Z`),
    deletedAt: null,
  }))
  return { users, posts }
}

// The builder's types follow each source's row type; this driver names
// sides and fields by string, so it addresses refs as records of fields.
type Refs = Record<string, Row>
interface JoinBuilder {
  join: (
    source: Record<string, unknown>,
    on: (refs: Refs) => BasicExpression<boolean>,
    type?: string,
  ) => JoinBuilder
  where: (filter: (refs: Refs) => BasicExpression<boolean>) => JoinBuilder
  orderBy: (
    value: (refs: Refs) => unknown,
    options: Record<string, unknown>,
  ) => JoinBuilder
  offset: (count: number) => JoinBuilder
  limit: (count: number) => JoinBuilder
}

function filterOf(
  filter: JoinFilter,
  refs: Refs,
  fixture: JoinSources[`fixture`],
): BasicExpression<boolean> {
  if (filter.kind === `absent`) {
    const absent = isUndefined(refs[filter.alias] as never)
    return filter.negated ? not(absent) : absent
  }
  return expressionOf(
    filter.predicate,
    refs[filter.alias]!,
    fixture[`${filter.alias}s`],
  )
}

function buildJoin(
  config: CollectionOracleConfig,
  history: JoinHistory,
  fixture: JoinSources[`fixture`],
) {
  const source = (table: `users` | `posts` | `comments`) =>
    config.collections[history.modes[table]][table] as unknown as Collection<
      Record<string, unknown>
    >
  return createLiveQueryCollection((q) => {
    const from = q.from({ user: source(`users`) })
    // A `default` join omits the type argument, as `.join(source, on)`.
    const typeArg = (choice: JoinChoice) =>
      choice === `default` ? [] : ([choice] as const)
    let builder = (from as unknown as JoinBuilder).join(
      { post: source(`posts`) },
      ({ user, post }) => eq(user!.id!, post!.userId!),
      ...typeArg(history.postJoin),
    )
    if (history.commentJoin !== null)
      builder = builder.join(
        { comment: source(`comments`) },
        ({ post, comment }) => eq(post!.id!, comment!.postId!),
        ...typeArg(history.commentJoin),
      )
    for (const filter of appliedFilters(history))
      builder = builder.where((refs) => filterOf(filter, refs, fixture))
    const order = history.order
    if (order !== null) {
      builder = builder.orderBy((refs) => refs[order.alias]![order.field], {
        direction: order.direction,
        nulls: order.nulls,
        stringSort: `lexical`,
      })
      if (order.offset > 0) builder = builder.offset(order.offset)
      if (order.limit !== null) builder = builder.limit(order.limit)
    }
    return builder as unknown as typeof from
  })
}

export async function observeJoinQuery(
  getConfig: GetCollectionOracleConfig,
  history: JoinHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const config = await getConfig()
  const seed = config.fixture()
  const fixture = {
    users: seed.users.map((row) => encodeRow(`users`, row)),
    posts: seed.posts.map((row) => encodeRow(`posts`, row)),
    comments: seed.comments.map((row) => encodeFields(commentFields, row)),
  }
  observe(`fixture`, fixture)
  const { eager } = config.collections
  const owned = ownedRows(history, seed.users)
  const cleanups: Array<() => Promise<void>> = []
  const watches: Array<Collection<Record<string, unknown>>> = []
  const onDemand = (table: `users` | `posts`) =>
    config.collections.onDemand[table] as unknown as Collection<
      Record<string, unknown>
    >
  let query: ReturnType<typeof createLiveQueryCollection> | undefined
  try {
    // Eager mode can pause at zero subscribers: keep both sources observed
    // while the owned rows arrive and leave.
    for (const collection of [eager.users, eager.posts]) {
      const backing = createLiveQueryCollection((q) =>
        q.from({ row: collection as unknown as Collection<object> }),
      )
      cleanups.push(() => backing.cleanup())
      await backing.preload()
    }
    for (const user of owned.users)
      cleanups.push(async () => {
        await config.mutations.deleteUser(user.id)
        await until(
          () => !eager.users.has(user.id),
          `an owned User was not removed`,
        )
        if (!(await untilDropped(onDemand(`users`), [user.id])))
          throw new Error(
            `an owned User was not removed from the on-demand collection`,
          )
      })
    for (const post of owned.posts)
      cleanups.push(async () => {
        await config.mutations.deletePost(post.id)
        await until(
          () => !eager.posts.has(post.id),
          `an owned Post was not removed`,
        )
        if (!(await untilDropped(onDemand(`posts`), [post.id])))
          throw new Error(
            `an owned Post was not removed from the on-demand collection`,
          )
      })
    for (const user of owned.users)
      await config.mutations.insertUser(structuredClone(user))
    for (const post of owned.posts)
      await config.mutations.insertPost(structuredClone(post))
    await until(
      () =>
        owned.users.every((user) => eager.users.has(user.id)) &&
        owned.posts.every((post) => eager.posts.has(post.id)),
      `the owned rows did not arrive in the eager collections`,
    )
    // The law promises the rows in the collections the history reads.
    for (const table of [`users`, `posts`] as const) {
      const ids = owned[table].map((row) => row.id)
      if (history.modes[table] !== `onDemand` || ids.length === 0) continue
      const watch = await watchOwned(onDemand(table), ids)
      watches.push(watch)
      await until(
        () => ids.every((id) => watch.has(id)),
        `the owned rows did not arrive in the on-demand collections`,
      )
    }
    observe(`owned`, {
      users: owned.users.map((row) => encodeRow(`users`, row)),
      posts: owned.posts.map((row) => encodeRow(`posts`, row)),
    })
    query = buildJoin(config, history, fixture)
    await query.preload()
    observe(
      PUBLIC_ROWS,
      [...query.entries()].map(([key, row]) => [
        String(key),
        encodeJoined(row as object),
      ]),
    )
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  } finally {
    // Owned rows leave while the query still observes them, as the old
    // witness did, so no later history inherits a cached subset that holds
    // them; the query and the backing observers go last.
    const releases = [
      ...cleanups.slice(2).reverse(),
      ...(query ? [() => query!.cleanup()] : []),
      ...watches.map((watch) => () => watch.cleanup()),
      ...cleanups.slice(0, 2).reverse(),
    ]
    for (const release of releases) {
      try {
        await release()
      } catch (error) {
        observe(
          `cleanup error`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
}
