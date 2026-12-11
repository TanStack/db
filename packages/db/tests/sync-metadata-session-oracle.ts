import { fc } from '@fast-check/vitest'

/**
 * # What does a sync source read back, and what do consumers see?
 *
 * A sync function writes rows and metadata through `begin`, `write`,
 * `metadata.row`, `metadata.collection`, `truncate`, and `commit`. This oracle
 * judges what the same sync run reads back through `metadata.row.get`,
 * `metadata.collection.get`, and `metadata.collection.list`, and which rows
 * consumers see through `collection.base`.
 *
 * ## The borrowed laws
 *
 * The contract borrows standard consistency theory. One sync run is one
 * session. Every sync transaction is an independent transaction, including
 * one begun while another is open. The API has no transaction handle, so
 * `write`, `truncate`, `commit`, and abort act on the innermost open
 * transaction.
 *
 * - Commit order. A transaction's writes take effect together at its commit,
 *   so accepted transactions apply in commit order, each transaction's
 *   writes in issue order. Each key holds one current value, the last write
 *   in that order (Terry et al. 1994, §3.4, monotonic writes, with commit as
 *   a transaction's write time).
 * - Read your writes (Terry §3.1) and own reads (Adya 1999, §3.1.2): a read
 *   includes every accepted write of the session and every write of its
 *   open transactions, in serialization order: accepted transactions in
 *   commit order, then the open transactions in begin order. The innermost
 *   transaction's own writes therefore win. An inner transaction commits
 *   before the transactions it began inside, so once it commits, their open
 *   writes are ordered after its writes. A read can then change from the
 *   inner write to an outer one without a new write. The set of writes it
 *   includes still only grows (monotonic reads, Terry §3.2), except at an abort.
 * - A held accepted transaction is still the session's write. A persisting
 *   optimistic transaction delays when consumers see it, never what the
 *   source reads.
 * - Aborts: an abort discards only the aborted transaction's writes. A
 *   transaction committed inside it stays accepted. An inner transaction
 *   reads the open writes of the transactions it began inside, so an outer
 *   abort can leave a committed transaction that read an aborted write
 *   (Adya's G1a). The maintainer accepted these reads with independent
 *   transactions; the oracle does not judge what an inner transaction wrote
 *   because of them.
 * - Atomic visibility (Bailis et al. 2014, monotonic atomic view): consumers
 *   see each transaction all at once.
 * - Applied receipts (`SyncConfig.commit`): a receipt settles when its
 *   transaction applies.
 * - Seeds come from another writer. A hydration seed is a snapshot older than
 *   every source write (Thomas's write rule). Row data and row metadata are
 *   separate objects. Once a committed source write has written an object
 *   (an insert, update, delete, or truncate for row data; an explicit write,
 *   an insert's implicit clear, a delete, or a truncate for metadata), a
 *   seed that arrives later is ignored for that object. A seed that arrives
 *   while the source's transaction is open sits beneath that transaction,
 *   as the maintainer's answer on an open insert ("seeds are older") put it. A source insert
 *   names the whole row and its metadata: it replaces a seeded row, without
 *   a duplicate-key error, and an insert without metadata clears the seed's
 *   metadata. A source update merges over the row as it stands when the
 *   update is written, a seed included, so only a partial update's merge
 *   base depends on arrival order. An insert equal to a row the source itself
 *   wrote is an equal re-insert and keeps its metadata; over a row that only
 *   a seed supplied it is an insert. Among seeds of a row that no source
 *   write has written, the latest seed wins whole, metadata included
 *   (`db-client-hydration-authority-oracle.test.ts`).
 * - Keeping metadata is not writing it (D9 and D18). Updates and equal
 *   re-inserts without explicit metadata leave durable metadata alone, both
 *   locally and across named peer updates (D5/D11). A named current-run
 *   metadata write is source-written (D11); under unknown writes, differing
 *   stored metadata may become source-written (D15 and D18).
 * - Metadata written for a missing row stays in this sync run until a source
 *   deletes the row (D16). It is not durable. Recreating the row without a
 *   metadata write cannot make that run-only value durable (D9/D18), and a
 *   named peer row update without a metadata write preserves it.
 *
 * Authority: maintainer decisions of 2026-10-22 to borrow standard theory and
 * to place seeds beneath source writes (D4, D5, and its clarification "b");
 * the decision of 2026-10-23 to keep sync transactions independent, which
 * withdrew closed nesting (D2) because handler and listener write-backs
 * share the sync API with the source; the glossary
 * entries for accepted sync transactions and the exposed authoritative base;
 * and the row-metadata write rules of 2026-10-05 for implicit metadata.
 * Decisions 9, 11, 14, 15, 16 and 18 are recorded in
 * `docs/contributing/oracle-reviews/2026-10-22-sync-metadata-session.md`.
 *
 * ## Limits
 *
 * The oracle does not judge `list()` order, live queries, change events, or
 * the error an invalid transaction's commit rejects with. Stale runs and
 * writes without an open transaction are fixed boundary witnesses, not
 * generated histories. Only the `seeds-full` and `persisted-peers-full`
 * grammars use full row updates. The `persisted-peers` grammars add a second tab's
 * source through its notices; no other grammar has a peer, and a peer's write
 * reaches this tab only at a point where the wrapper has no durable step or
 * storage read in flight. Only the peer grammars model storage, so only they
 * compare stored rows after settlement. Durable metadata is also compared
 * after each action whose storage I/O is not held, and after settlement.
 * A restart reads storage, but this oracle's claim ends with one sync run. A
 * source update of an absent row is not a legal history (the change-message
 * protocol), so it is not generated; it arises only when an inner
 * transaction's update commits ahead of the enclosing write it relied on.
 * The native receiver records successful pull responses without replay details
 * only after their hydration task completes a storage read and application.
 * It completes each source commit's correlated notice and
 * recovery before the next authored action, then compares the same model's
 * D15 storage observation. The companion `sync-metadata-recovery-oracle.ts`
 * uses this same model and source comparison for held response, storage-read
 * and captured-row application cuts, crossed with seeds, peer writes and
 * cleanup. Arbitrary overlapping recoveries, cache claim expiry, persisted
 * cache generation rotation and the necessity of gap detection remain outside
 * these bounded schedules.
 */

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

/**
 * Two source rows and five collection metadata keys separate per-key,
 * cross-key, and prefix behaviour. Two keys sit under the `gc:` prefix; `gc:`
 * equals the prefix, and `gc` is a proper prefix of it, so `list('gc:')` must
 * include the first and exclude the second. The hold is a persisting
 * optimistic insert of a fixture key that source actions never name.
 */
export const sessionRowKeys = [1, 2] as const
export const sessionCollectionKeys = [
  `cursor`,
  `gc:a`,
  `gc:b`,
  `gc:`,
  `gc`,
] as const
export const sessionPrefix = `gc:`
export type SessionRowKey = (typeof sessionRowKeys)[number]
export type SessionCollectionKey = (typeof sessionCollectionKeys)[number]
export type SessionSeed = {
  key: SessionRowKey
  narrow?: boolean
  bare?: boolean
}

export type SessionAction =
  | { type: `begin` }
  | { type: `commit` }
  | { type: `cancel` }
  /**
   * Aborts the signal of the newest outermost transaction committed during
   * the read hold, which the wrapper still buffers. The wrapper accepts a
   * transaction when it hands it to core, so the transaction is abandoned
   * there (decision 21).
   */
  | { type: `abandon` }
  | { type: `rowSet`; key: SessionRowKey }
  | { type: `rowDelete`; key: SessionRowKey }
  | {
      type: `upsert`
      key: SessionRowKey
      metadata: boolean
      /**
       * Forces an `update` operation even when the row is not yet hydrated in
       * core (on-demand baseline recovery over a cached durable row).
       */
      forceUpdate?: boolean
    }
  | { type: `reinsert`; key: SessionRowKey; metadata: boolean }
  | { type: `remove`; key: SessionRowKey }
  | { type: `truncate` }
  | {
      type: `collectionSet`
      key: SessionCollectionKey
      undefinedValue?: boolean
    }
  | { type: `collectionDelete`; key: SessionCollectionKey }
  | {
      type: `hold`
      store?: boolean
      read?: boolean
      readFails?: boolean
      /** A local insert remains persisting until the read releases. */
      optimistic?: boolean
    }
  | { type: `release` }
  /**
   * Unloads the active on-demand subset demand so subsequent peer reloads
   * validate accepted keys against storage without admitting unseen rows.
   */
  | { type: `retireDemand` }
  | ({ type: `seed` } & SessionSeed)
  | { type: `insertOverSeed`; key: SessionRowKey; metadata: boolean }
  | { type: `conflictingInsert`; key: SessionRowKey; metadata: boolean }
  | {
      type: `peer`
      key: SessionRowKey
      notice: PeerNotice
      /**
       * A row notice whose row keeps the `v` this tab's accepted row has and
       * drops its other fields, so merging it over that row changes nothing
       * while the whole row replaces it.
       */
      keepsValue?: boolean
      /**
       * A reload notice whose peer transaction deleted `key` from storage
       * before sending `requiresFullReload: true`.
       */
      deletes?: boolean
      /**
       * A reset after which the resetting tab writes back the rows and
       * metadata storage held, so the reset's reload finds what this tab
       * holds.
       */
      rewrites?: boolean
      /** A hydration seed delivered by this reload's public truncate callback. */
      seedDuringReload?: SessionSeed
    }

/**
 * How another tab's source write reaches this tab: a notice that names the
 * row with its metadata (`row`), a row update that keeps metadata without
 * writing it (`rowUpdate`), its metadata alone (`metadata`), or its delete
 * (`delete`), a notice that names no keys and makes this tab reload every
 * row from storage (`reload`), or a reset of storage (`collection:reset`).
 * Model-only term: a peer is another tab; its notice is the `tx:committed`
 * or `collection:reset` message.
 */
export type PeerNotice =
  `row` | `rowUpdate` | `metadata` | `delete` | `reload` | `reset`

/**
 * A grammar profile fixes which actions the grammar may choose and the nesting depth.
 * `flat` histories are the issue's domain: no transaction begins while one
 * is open. `nested` histories begin transactions inside open ones. `seeds`
 * add a second writer; `seeds-full` repeats it under full row updates, and
 * `nested-seeds` crosses seeds with nested transactions. Each grammar is its own
 * oracle property.
 */
export type SessionGrammar = {
  name: string
  maxDepth: number
  seeds: boolean
  /**
   * Whether `hold` may instead hold a wrapping sync's durable step. The model
   * treats both kinds alike: neither changes what the source reads.
   */
  storeHold?: boolean
  /**
   * Whether `hold` may instead keep a wrapping sync's storage read in
   * flight. The wrapper buffers a transaction committed then until the read
   * ends. Like the other holds, it changes nothing the source reads.
   */
  readHold?: boolean
  /**
   * Whether `collectionSet` may store `undefined`. `get` cannot tell such a
   * key from an absent one, but `list()` includes it. The persisted grammar
   * excludes it: stored collection metadata must be bindable.
   */
  undefinedValues?: boolean
  /**
   * Whether the Collection uses `rowUpdateMode: 'full'`. An update then
   * replaces the row instead of merging over it, so a source insert of a
   * seeded row drops the seed's other fields. Other grammars use `'partial'`.
   */
  fullRows?: boolean
  /**
   * Whether the grammar favours row writes to row 1 inside nested
   * transactions, so an inner write often lands ahead of an enclosing write
   * to the same row and an outer transaction becomes invalid.
   */
  conflicts?: boolean
  /**
   * Whether row 1 is in the persisted cache when the run starts. A cached
   * row is a snapshot older than every source write, so the model holds it
   * as a seed accepted before any action (decision of 2026-10-23).
   */
  cached?: boolean
  /**
   * Whether row 1 is in durable storage when the run starts, but on-demand
   * hydration has not loaded it into core yet. A failed local read recovers
   * its durable baseline as a seed beneath buffered partial updates (D4/D9/D18).
   */
  unhydratedCached?: boolean
  /**
   * Whether an insert over a different row replaces it, as the persisted
   * wrapper's inserts do (maintainer decision C1 of 2026-10-23; the SQLite
   * persistence plan's duplicate-key safety). Core instead makes the
   * transaction invalid. The insert still clears metadata, as an insert.
   */
  insertsReplace?: boolean
  /**
   * Whether the Collection loads on demand, with a demand for every row
   * active from the start. A reset then keeps a held `DbClient` seed until
   * the replayed demand replaces it (decision 19).
   */
  onDemand?: boolean
  /**
   * Whether the grammar favours row writes that keep metadata: upserts and
   * re-inserts without metadata, over metadata writes, removes, and inserts
   * over a seeded row, which clear it. No action is excluded. A row's
   * metadata then often stays a seed's after the source wrote the row and
   * an equal re-insert kept it.
   */
  keepsMetadata?: boolean
  /**
   * Whether another tab's source writes the rows too. Its notices reach this
   * tab through the persisted coordinator (decisions 11, 13, and 15).
   */
  peers?: boolean
}

export const flatGrammar: SessionGrammar = {
  name: `flat`,
  maxDepth: 1,
  seeds: false,
  undefinedValues: true,
}
export const nestedGrammar: SessionGrammar = {
  name: `nested`,
  maxDepth: 3,
  seeds: false,
  undefinedValues: true,
}
export const seedGrammar: SessionGrammar = {
  name: `seeds`,
  maxDepth: 1,
  seeds: true,
  undefinedValues: true,
}
export const nestedSeedGrammar: SessionGrammar = {
  name: `nested-seeds`,
  maxDepth: 3,
  seeds: true,
  undefinedValues: true,
}
export const nestedConflictGrammar: SessionGrammar = {
  name: `nested-conflicts`,
  maxDepth: 3,
  seeds: false,
  undefinedValues: true,
  conflicts: true,
}
export const seedFullGrammar: SessionGrammar = {
  name: `seeds-full`,
  maxDepth: 1,
  seeds: true,
  undefinedValues: true,
  fullRows: true,
}
export const persistedFlatGrammar: SessionGrammar = {
  name: `persisted-flat`,
  maxDepth: 1,
  seeds: false,
  storeHold: true,
  insertsReplace: true,
}
export const persistedNestedGrammar: SessionGrammar = {
  name: `persisted-nested`,
  maxDepth: 3,
  seeds: false,
  storeHold: true,
  insertsReplace: true,
}
export const persistedConflictGrammar: SessionGrammar = {
  name: `persisted-conflicts`,
  maxDepth: 3,
  seeds: false,
  storeHold: true,
  insertsReplace: true,
  conflicts: true,
}
export const persistedCachedGrammar: SessionGrammar = {
  name: `persisted-cached`,
  maxDepth: 2,
  seeds: false,
  storeHold: true,
  insertsReplace: true,
  cached: true,
}
export const persistedSeedGrammar: SessionGrammar = {
  name: `persisted-seeds`,
  maxDepth: 1,
  seeds: true,
  storeHold: true,
  insertsReplace: true,
}
/**
 * Seeds crossed with nested transactions through the persisted wrapper, with
 * the conflict grammar's weighting: an inner re-insert of an enclosing row can
 * commit first and land on a seeded row. The cached row and the favoured
 * metadata-keeping writes let a row's metadata stay a seed's after the
 * source wrote the row, so a later seed can replace it.
 */
/**
 * Source writes while a storage read is in flight, nested, through the
 * persisted wrapper: a read hold keeps an on-demand load open, so the wrapper
 * buffers transactions committed during it.
 */
export const persistedReadGrammar: SessionGrammar = {
  name: `persisted-reads`,
  maxDepth: 2,
  seeds: false,
  storeHold: true,
  readHold: true,
  insertsReplace: true,
}
/**
 * The read-hold grammar with `DbClient` seeds and the cached row, which a demand for
 * every row loads at the start: a transaction the wrapper buffers during a
 * read may have its signal aborted after it commits, which abandons it.
 */
export const persistedReadSeedGrammar: SessionGrammar = {
  ...persistedReadGrammar,
  name: `persisted-reads-seeds`,
  seeds: true,
  cached: true,
  onDemand: true,
}
/**
 * On-demand read-hold grammar where row 1 starts in durable storage without
 * initial demand hydration. A failed local subset read recovers row 1's
 * durable baseline beneath buffered partial updates without promoting cached
 * seed metadata into a source write (D4/D9/D18).
 */
export const persistedReadUnhydratedGrammar: SessionGrammar = {
  ...persistedReadSeedGrammar,
  name: `persisted-reads-unhydrated`,
  cached: false,
  unhydratedCached: true,
}
export const persistedNestedSeedGrammar: SessionGrammar = {
  name: `persisted-nested-seeds`,
  maxDepth: 2,
  seeds: true,
  storeHold: true,
  insertsReplace: true,
  conflicts: true,
  cached: true,
  keepsMetadata: true,
}
/**
 * Another tab's source writes beside this tab's source, its seeds, the cached
 * row, and nested transactions, through the persisted wrapper.
 */
export const persistedPeerGrammar: SessionGrammar = {
  name: `persisted-peers`,
  maxDepth: 2,
  seeds: true,
  storeHold: true,
  insertsReplace: true,
  cached: true,
  peers: true,
}
/**
 * The same under full row updates: an update replaces its row, so storage
 * keeps no field the update dropped, neither the stored row's nor a seed's.
 */
export const persistedPeerFullGrammar: SessionGrammar = {
  ...persistedPeerGrammar,
  name: `persisted-peers-full`,
  fullRows: true,
}
/**
 * The same on demand, with a demand for every row: a reset keeps a held
 * `DbClient` seed and deletes every other row (decision 19).
 */
export const persistedPeerOnDemandGrammar: SessionGrammar = {
  ...persistedPeerGrammar,
  name: `persisted-peers-on-demand`,
  onDemand: true,
}

const anyRowKey = fc.constantFrom(...sessionRowKeys)

/** The cached row and metadata a `cached` grammar starts with. */
export const cachedRow = { id: 1, v: `cached`, seeded: `cached` }
export const cachedMetadata = { cached: true }

/** A model at the start of a run on this grammar. */
export function createSessionModel(grammar: SessionGrammar): SessionModel {
  const model = new SessionModel(
    grammar.fullRows,
    grammar.insertsReplace === true,
    grammar.onDemand === true,
  )
  if (grammar.cached === true)
    model.seed(1, cachedRow, { present: true, value: cachedMetadata }, true)
  else if (grammar.unhydratedCached === true)
    model.seedStorageOnly(1, cachedRow, {
      present: true,
      value: cachedMetadata,
    })
  return model
}
const collectionKeyArbitrary = fc.constantFrom(...sessionCollectionKeys)

/**
 * An action arbitrary that recognizes its own actions. `read` recovers the
 * generating input from an action, and the action must be exactly the one
 * that input builds, field for field. So a history built outside fast-check,
 * such as a constructed history that splices a regime's prefix into a
 * generated one, is a member of the grammar's language
 * (`canShrinkWithoutContext`) and shrinks like a generated history. The
 * unmapper is not used to generate: every seed draws the same histories as
 * the plain `map` did.
 */
function actionOf<TInput>(
  source: fc.Arbitrary<TInput>,
  build: (input: TInput) => SessionAction,
  read: (action: Readonly<Record<string, unknown>>) => TInput,
): fc.Arbitrary<SessionAction> {
  return source.map(build, (value) => {
    if (typeof value !== `object` || value === null)
      throw new Error(`not a session action`)
    const input = read(value as Readonly<Record<string, unknown>>)
    if (!sameAction(build(input), value))
      throw new Error(`not an action this arbitrary builds`)
    return input
  })
}

/** Whether two actions have the same fields and values, in any key order. */
function sameAction(left: object, right: object): boolean {
  const fields = (action: object) =>
    JSON.stringify(
      Object.entries(action).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
  return fields(left) === fields(right)
}

/** An action without fields, such as `begin`. */
function bareAction(
  type: `begin` | `commit` | `cancel` | `truncate` | `release` | `abandon`,
): fc.Arbitrary<SessionAction> {
  return actionOf(
    fc.constant(type),
    () => ({ type }),
    () => type,
  )
}

/**
 * Weights favour transaction boundaries and holds, because the laws concern
 * what happens across commits: most generated writes then land inside an open
 * transaction, and most histories commit more than once during a hold.
 */
export function sessionActionArbitrary(
  grammar: SessionGrammar,
): fc.Arbitrary<SessionAction> {
  // The conflict grammar multiplies row writes and names row 1 three times as
  // often as row 2.
  const rows = grammar.conflicts === true ? 3 : 1
  const rowKeyArbitrary =
    grammar.conflicts === true
      ? fc.constantFrom<SessionRowKey>(1, 1, 1, 2)
      : anyRowKey
  const weighted = (
    weight: number,
    arbitrary: fc.Arbitrary<SessionAction>,
  ): fc.WeightedArbitrary<SessionAction> => ({ weight, arbitrary })
  const metadataArbitrary =
    grammar.keepsMetadata === true
      ? fc.constantFrom(false, false, false, false, false, false, false, true)
      : fc.boolean()
  const keyed = (type: `rowSet` | `rowDelete` | `remove`) =>
    actionOf(
      rowKeyArbitrary,
      (key) => ({ type, key }),
      (action) => action.key as SessionRowKey,
    )
  const keyedWithMetadata = (
    type: `upsert` | `reinsert` | `insertOverSeed` | `conflictingInsert`,
    metadata: fc.Arbitrary<boolean>,
  ) =>
    actionOf(
      fc.tuple(rowKeyArbitrary, metadata),
      ([key, value]) => ({ type, key, metadata: value }),
      (action) =>
        [action.key as SessionRowKey, action.metadata as boolean] as [
          SessionRowKey,
          boolean,
        ],
    )
  const actions: Array<fc.WeightedArbitrary<SessionAction>> = [
    weighted(4, bareAction(`begin`)),
    weighted(4, bareAction(`commit`)),
    weighted(1, bareAction(`cancel`)),
    weighted(grammar.keepsMetadata === true ? 1 : 2, keyed(`rowSet`)),
    weighted(1, keyed(`rowDelete`)),
    weighted(
      grammar.keepsMetadata === true ? 4 * rows : 2 * rows,
      keyedWithMetadata(`upsert`, metadataArbitrary),
    ),
    weighted(rows, keyedWithMetadata(`reinsert`, metadataArbitrary)),
    weighted(grammar.keepsMetadata === true ? 1 : rows, keyed(`remove`)),
    weighted(1, bareAction(`truncate`)),
    // The conflict grammar leaves collection metadata to the other grammars.
    ...(grammar.conflicts === true
      ? []
      : [
          weighted(
            2,
            actionOf(
              fc.tuple(collectionKeyArbitrary, fc.integer({ min: 0, max: 5 })),
              ([key, roll]) => ({
                type: `collectionSet` as const,
                key,
                ...(grammar.undefinedValues && roll === 0
                  ? { undefinedValue: true }
                  : {}),
              }),
              (action) =>
                [
                  action.key as SessionCollectionKey,
                  action.undefinedValue === true ? 0 : 1,
                ] as [SessionCollectionKey, number],
            ),
          ),
          weighted(
            1,
            actionOf(
              collectionKeyArbitrary,
              (key) => ({ type: `collectionDelete` as const, key }),
              (action) => action.key as SessionCollectionKey,
            ),
          ),
        ]),
    weighted(
      3,
      grammar.readHold === true
        ? actionOf(
            fc.constantFrom(`core`, `store`, `read`),
            (kind) => ({
              type: `hold` as const,
              store: kind === `store`,
              read: kind === `read`,
            }),
            (action) =>
              action.read === true
                ? `read`
                : action.store === true
                  ? `store`
                  : `core`,
          )
        : grammar.storeHold
          ? actionOf(
              fc.boolean(),
              (store) => ({ type: `hold` as const, store }),
              (action) => action.store as boolean,
            )
          : actionOf(
              fc.constant(`hold` as const),
              (type) => ({ type }),
              () => `hold` as const,
            ),
    ),
    weighted(1, bareAction(`release`)),
    ...(grammar.readHold === true
      ? // Legal only just after a commit during a read, so it weighs more.
        [weighted(8, bareAction(`abandon`))]
      : []),
  ]
  if (grammar.seeds || grammar.cached === true)
    actions.push(
      weighted(
        grammar.keepsMetadata === true ? 1 : 2,
        keyedWithMetadata(`insertOverSeed`, fc.boolean()),
      ),
    )
  if (grammar.seeds)
    actions.push(
      weighted(
        4,
        actionOf(
          fc.tuple(
            rowKeyArbitrary,
            fc.boolean(),
            fc.integer({ min: 0, max: 3 }),
          ),
          ([key, narrow, roll]) => ({
            type: `seed` as const,
            key,
            narrow,
            ...(roll === 0 ? { bare: true } : {}),
          }),
          (action) =>
            [
              action.key as SessionRowKey,
              action.narrow as boolean,
              action.bare === true ? 0 : 1,
            ] as [SessionRowKey, boolean, number],
        ),
      ),
    )
  if (grammar.peers === true)
    actions.push(
      weighted(
        4,
        actionOf(
          fc.tuple(
            rowKeyArbitrary,
            fc.constantFrom<PeerNotice>(
              `row`,
              `rowUpdate`,
              `metadata`,
              `delete`,
              `reload`,
              `reset`,
            ),
            fc.integer({ min: 0, max: 2 }),
          ),
          ([key, notice, roll]) => ({
            type: `peer` as const,
            key,
            notice,
            ...(notice === `row` && roll === 0 ? { keepsValue: true } : {}),
            ...(notice === `reset` && roll === 0 ? { rewrites: true } : {}),
          }),
          (action) =>
            [
              action.key as SessionRowKey,
              action.notice as PeerNotice,
              action.keepsValue === true || action.rewrites === true ? 0 : 1,
            ] as [SessionRowKey, PeerNotice, number],
        ),
      ),
    )
  // A fresh insert over a row the source wrote names a different row. Core
  // rejects it as a duplicate whatever holds or seeds there are; where
  // inserts replace, it replaces that row.
  actions.push(
    weighted(1, keyedWithMetadata(`conflictingInsert`, metadataArbitrary)),
  )
  return fc.oneof(...actions)
}

export function sessionHistoryArbitrary(
  grammar: SessionGrammar,
): fc.Arbitrary<Array<SessionAction>> {
  return fc.array(sessionActionArbitrary(grammar), {
    minLength: 12,
    maxLength: 48,
    size: `medium`,
  })
}

/**
 * A source insert can be visible to an inner transaction before it commits.
 * The inner equal re-insert keeps metadata without writing it (D9 and D18).
 * A later named or unknown-author reload follows its own rules (D11, D15 and
 * D18); keeping a value in this tab does not make that value durable.
 *
 * This constructive subgrammar rebuilds the #2281 metadata prefix and varies
 * both keys, seed shape/metadata and arrival, explicit metadata, repeated
 * re-inserts, a core hold, the enclosing transaction's ending, and named
 * versus full-reload notices. Every action is legal in the peer grammars. Store
 * and read holds are excluded because their pending work blocks peer notices.
 * The general session grammar continues to cover their independent laws.
 */
export const seedReinsertReloadInputArbitrary = fc.record({
  key: fc.constantFrom(...sessionRowKeys),
  bare: fc.boolean(),
  narrow: fc.boolean(),
  seedInside: fc.boolean(),
  outerMetadata: fc.boolean(),
  innerMetadata: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 3 }),
  hold: fc.boolean(),
  ending: fc.constantFrom(`open`, `commit`, `cancel`),
  notice: fc.constantFrom(`row` as const, `reload` as const),
})
/** The choices one seed/re-insert/reload history is built from. */
export type SeedReinsertReloadInput =
  typeof seedReinsertReloadInputArbitrary extends fc.Arbitrary<infer T>
    ? T
    : never

/** The actions of one seed/re-insert/reload history, from its choices. */
export function seedReinsertReloadHistory(
  input: SeedReinsertReloadInput,
): Array<SessionAction> {
  const seed: SessionAction = {
    type: `seed`,
    key: input.key,
    bare: input.bare,
    narrow: input.narrow,
  }
  return [
    ...(input.hold ? [{ type: `hold` as const }] : []),
    ...(input.seedInside
      ? [{ type: `begin` as const }, seed]
      : [seed, { type: `begin` as const }]),
    { type: `insertOverSeed`, key: input.key, metadata: input.outerMetadata },
    { type: `begin` },
    ...Array.from({ length: input.repeats }, (): SessionAction => ({
      type: `reinsert`,
      key: input.key,
      metadata: input.innerMetadata,
    })),
    { type: `commit` },
    ...(input.ending === `open`
      ? []
      : [{ type: input.ending } as SessionAction]),
    { type: `peer`, key: input.key === 1 ? 2 : 1, notice: input.notice },
  ]
}

export const seedReinsertReloadHistoryArbitrary: fc.Arbitrary<
  Array<SessionAction>
> = seedReinsertReloadInputArbitrary.map(seedReinsertReloadHistory)

/** The source report is input to the same model and comparison as generation. */
export const seedReinsertReloadReplay: Array<SessionAction> = [
  { type: `begin` },
  { type: `seed`, key: 1, narrow: false, bare: true },
  { type: `insertOverSeed`, key: 1, metadata: false },
  { type: `begin` },
  { type: `reinsert`, key: 1, metadata: false },
  { type: `commit` },
  { type: `peer`, key: 2, notice: `reload` },
]

/**
 * D9 separates keeping metadata in this tab from writing it. D18 says that
 * storing a row over a DbClient seed stores only the row; D15 lets an unknown
 * reload expose differing durable metadata. Cross updates and equal re-inserts
 * with implicit keeps and explicit writes before that later reload can erase
 * the distinction. Every generated batch contains each conditional premise;
 * the seed shape, timing and repeats still vary. Every batch includes no
 * notice, a named notice and a full reload for each write/seed/metadata case,
 * so a random campaign cannot omit the unknown-author observation cut.
 */
export const keptMetadataDurabilityInputArbitrary = fc.record({
  narrow: fc.boolean(),
  seedInside: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 3 }),
})

/** Every write/seed/metadata/notice case of one batch, from its choices. */
export function keptMetadataDurabilityBatch(input: {
  narrow: boolean
  seedInside: boolean
  repeats: number
}) {
  return ([`update`, `reinsert`, `inner-reinsert`] as const).flatMap((write) =>
    [false, true].flatMap((bare) =>
      [false, true].flatMap((metadata) =>
        ([`none`, `row`, `reload`] as const).map((notice) => {
          const seed: SessionAction = {
            type: `seed`,
            key: 1,
            bare,
            narrow: input.narrow,
          }
          const history: Array<SessionAction> = [
            ...(input.seedInside
              ? [{ type: `begin` as const }, seed]
              : [seed, { type: `begin` as const }]),
            {
              type: write === `inner-reinsert` ? `insertOverSeed` : `upsert`,
              key: 1,
              metadata: false,
            },
          ]
          if (write !== `update`) {
            if (write === `reinsert`) history.push({ type: `commit` })
            history.push({ type: `begin` })
            for (let index = 0; index < input.repeats; index++)
              history.push({ type: `reinsert`, key: 1, metadata })
          } else if (metadata) history.push({ type: `rowSet`, key: 1 })
          history.push({ type: `commit` })
          if (notice !== `none`) history.push({ type: `peer`, key: 2, notice })
          return { write, bare, metadata, notice, history }
        }),
      ),
    ),
  )
}

export const keptMetadataDurabilityHistoriesArbitrary =
  keptMetadataDurabilityInputArbitrary.map(keptMetadataDurabilityBatch)

/**
 * D15 resolves an unknown notice for the rows whose durable state was
 * observed. D18 keeps later hydration metadata through named notices on
 * those keys. A held seed can still hide its durable row (D13); the first
 * named row update then needs the deferred comparison.
 */
export const peerMetadataObservationInputArbitrary = fc.record({
  narrow: fc.boolean(),
  earlierSeed: fc.boolean(),
})

const peerMetadataObservationCases = [
  `unrelated named notice keeps the newest seed`,
  `same-key row update keeps the newest seed`,
  `fresh unknown notice imports changed metadata`,
  `named row update resolves a previously held seed`,
] as const

const peerObservationState = (
  premise: (typeof peerMetadataObservationCases)[number],
  bare: boolean,
) => `${premise}: ${bare ? `bare` : `metadata`} seed`

export const peerMetadataObservationStates =
  peerMetadataObservationCases.flatMap((premise) =>
    [false, true].map((bare) => peerObservationState(premise, bare)),
  )

export function peerMetadataObservationBatch({
  narrow,
  earlierSeed,
}: {
  narrow: boolean
  earlierSeed: boolean
}) {
  const unknown: SessionAction = { type: `peer`, key: 2, notice: `reload` }
  const rowOnly: SessionAction = { type: `peer`, key: 1, notice: `rowUpdate` }
  const unrelated: SessionAction = {
    type: `peer`,
    key: 2,
    notice: `row`,
    keepsValue: true,
  }
  return [true, false].flatMap((bare) => {
    const seed: SessionAction = { type: `seed`, key: 1, bare, narrow }
    const oppositeSeed: SessionAction = { ...seed, bare: !bare }
    const resolved = [
      unknown,
      rowOnly,
      ...(earlierSeed ? [oppositeSeed] : []),
      seed,
    ]
    const histories = [
      [...resolved, unrelated],
      [...resolved, rowOnly],
      [...resolved, unknown],
      [seed, unknown, unrelated, rowOnly, oppositeSeed],
    ]
    return peerMetadataObservationCases.map((premise, index) => ({
      name: peerObservationState(premise, bare),
      history: histories[index]!,
    }))
  })
}

/** Read a completed history's premise from the notice order and seed shape. */
export function peerMetadataObservationReached(
  history: ReadonlyArray<SessionAction>,
): string | undefined {
  const [first, second] = history
  const last = history.at(-1)
  const unknown = (action: SessionAction | undefined) =>
    action?.type === `peer` && action.key === 2 && action.notice === `reload`
  const rowOnly = (action: SessionAction | undefined) =>
    action?.type === `peer` && action.key === 1 && action.notice === `rowUpdate`
  const unrelated = (action: SessionAction | undefined) =>
    action?.type === `peer` && action.key === 2 && action.notice === `row`
  if (
    first?.type === `seed` &&
    first.key === 1 &&
    unknown(second) &&
    unrelated(history[2]) &&
    rowOnly(history[3]) &&
    last?.type === `seed` &&
    last.key === 1 &&
    last.bare !== first.bare
  )
    return peerObservationState(
      peerMetadataObservationCases[3],
      first.bare === true,
    )

  const seed = history.at(-2)
  if (
    !unknown(first) ||
    !rowOnly(second) ||
    seed?.type !== `seed` ||
    seed.key !== 1
  )
    return undefined
  const bare = seed.bare === true
  if (unrelated(last))
    return peerObservationState(peerMetadataObservationCases[0], bare)
  if (rowOnly(last))
    return peerObservationState(peerMetadataObservationCases[1], bare)
  if (unknown(last))
    return peerObservationState(peerMetadataObservationCases[2], bare)
  return undefined
}

/**
 * A later explicit write can repair a wrong implicit durable keep. Cross both
 * seed metadata forms with immediate writes and writes queued behind a store
 * hold. Releasing that hold may complete both commits before the next action
 * cut, so the controlled driver records each completed durable transaction.
 * All histories run through the same model and comparison, without fixed answers.
 */
export const queuedMetadataRepairInputArbitrary = fc.record({
  narrow: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 3 }),
})

/** The four seed-metadata and hold cases of one batch, from its choices. */
export function queuedMetadataRepairBatch({
  narrow,
  repeats,
}: {
  narrow: boolean
  repeats: number
}) {
  return [false, true].flatMap((bare) =>
    [false, true].map((held) => {
      const history: Array<SessionAction> = [
        { type: `seed`, key: 1, bare, narrow },
        ...(held ? [{ type: `hold` as const, store: true }] : []),
        { type: `begin` },
        { type: `insertOverSeed`, key: 1, metadata: false },
        { type: `begin` },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `reinsert`,
          key: 1,
          metadata: false,
        })),
        { type: `commit` },
        { type: `begin` },
        { type: `rowSet`, key: 1 },
        { type: `commit` },
        ...(held ? [{ type: `release` as const }] : []),
      ]
      return { bare, held, history }
    }),
  )
}

export const queuedMetadataRepairHistoriesArbitrary =
  queuedMetadataRepairInputArbitrary.map(queuedMetadataRepairBatch)

/**
 * D16 keeps metadata written while a row is missing in this run, without
 * storing it. An enclosing update can recreate the row after an inner delete
 * commits first. Keeping that metadata still does not write it (D9/D18).
 * Named writes of the same key replace it (D11), unknown writes use D15, and
 * source deletes and truncates clear it. Each batch includes these boundaries
 * and immediate/core-held implicit/explicit writes. Repetition varies the
 * missing-row value. The source-truncate prefix removes the prior seed and
 * creates a source row before reconstructing the same nested history.
 */
export const missingRowMetadataCases: ReadonlyArray<{
  name: string
  held?: boolean
  metadata?: boolean
  priorTruncate?: boolean
  tail: ReadonlyArray<SessionAction>
}> = [
  ...[false, true].flatMap((held) =>
    [false, true].map((metadata) => ({
      name: `${held ? `core held` : `immediate`}: ${metadata ? `explicit` : `kept`}`,
      held,
      metadata,
      tail: [{ type: `peer`, key: 2, notice: `row` }] as Array<SessionAction>,
    })),
  ),
  ...[false, true].map((held) => ({
    name: `after source truncate: ${held ? `core held` : `immediate`}`,
    held,
    priorTruncate: true,
    tail: [{ type: `peer`, key: 2, notice: `row` }] as Array<SessionAction>,
  })),
  {
    name: `peer row replaces metadata`,
    tail: [{ type: `peer`, key: 1, notice: `row` }],
  },
  {
    name: `peer row update keeps metadata`,
    tail: [{ type: `peer`, key: 1, notice: `rowUpdate` }],
  },
  {
    name: `peer metadata replaces metadata`,
    tail: [{ type: `peer`, key: 1, notice: `metadata` }],
  },
  {
    name: `unknown writes replace metadata`,
    tail: [{ type: `peer`, key: 2, notice: `reload` }],
  },
  {
    name: `peer delete clears metadata`,
    tail: [{ type: `peer`, key: 1, notice: `delete` }],
  },
  {
    name: `source delete clears metadata`,
    tail: [
      { type: `begin` },
      { type: `remove`, key: 1 },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `row` },
    ],
  },
  {
    name: `source truncate clears metadata`,
    tail: [
      { type: `begin` },
      { type: `truncate` },
      { type: `commit` },
      { type: `peer`, key: 2, notice: `row` },
    ],
  },
]

/** How many times the missing row's metadata is written in each case. */
export const missingRowMetadataRepeatsArbitrary = fc.integer({ min: 1, max: 3 })

/** Every missing-row case of one batch, from its repeat count. */
export function missingRowMetadataBatch(repeats: number) {
  return missingRowMetadataCases.map(
    ({ name, held, metadata, priorTruncate, tail }) => {
      const history: Array<SessionAction> = [
        ...(priorTruncate
          ? [
              { type: `begin` as const },
              { type: `truncate` as const },
              { type: `commit` as const },
              { type: `begin` as const },
              { type: `upsert` as const, key: 1 as const, metadata: false },
              { type: `commit` as const },
            ]
          : []),
        ...(held ? [{ type: `hold` as const }] : []),
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: metadata === true },
        { type: `begin` },
        { type: `remove`, key: 1 },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `rowSet`,
          key: 1,
        })),
        { type: `commit` },
        { type: `commit` },
        ...(held ? [{ type: `release` as const }] : []),
        ...tail,
      ]
      return { name, history }
    },
  )
}

export const missingRowMetadataHistoriesArbitrary =
  missingRowMetadataRepeatsArbitrary.map(missingRowMetadataBatch)

/**
 * Read holds buffer committed source transactions until the storage read ends
 * (D12/D21). An abandoned commit must never touch durable storage (D21), while
 * a late seed judged against it stays ignored (D22). When a local subset read
 * fails, baseline recovery for a buffered partial update must not promote
 * cached seed metadata into a durable write or block later seeds (D4/D9/D18).
 *
 * Each batch crosses both seed metadata forms with:
 * - buffered implicit keep + explicit repair applied after read completion,
 * - buffered explicit write abandoned before handoff (including a late seed),
 * - a partial update abandoned during a failed read while an optimistic
 *   insert also delays core publication,
 * - failed local subset read recovering a cached row under a partial update,
 *   followed by a later `DbClient` seed (testing D9/D18 seed authority and
 *   zero spurious durable metadata mutation), and
 * - failed local subset read with an explicit metadata write (control), and
 * - ordinary partial updates against unhydrated storage, with and without a
 *   seed that supplied the source row's merge base (D4/D5).
 */
export const readHoldDurabilityInputArbitrary = fc.record({
  narrow: fc.boolean(),
  repeats: fc.integer({ min: 1, max: 3 }),
})

export const readHoldDurabilityCaseNames = [
  `applied keep then explicit repair: metadata seed`,
  `applied keep then explicit repair: bare seed`,
  `abandoned explicit write: metadata seed`,
  `abandoned explicit write: bare seed`,
  `abandoned partial update after a failed read with a pending optimistic insert`,
  `failed read over seeded row: implicit keep (metadata seed)`,
  `failed read over seeded row: implicit keep (bare seed)`,
  `failed read unhydrated baseline recovery: implicit keep`,
  `failed read unhydrated baseline recovery: explicit metadata`,
  `failed read over unhydrated bare seed: implicit keep`,
  `failed read after late metadata seed on unhydrated row: implicit keep`,
  `failed read after late bare seed on unhydrated row: implicit keep`,
  `failed read after partial source update without a seed: implicit keep`,
  `unhydrated partial updates: early seed`,
  `unhydrated partial updates: late seed`,
  `unhydrated partial updates: no seed`,
] as const

export function readHoldDurabilityBatch({
  narrow,
  repeats,
}: {
  narrow: boolean
  repeats: number
}): Array<{
  name: string
  grammar: SessionGrammar
  history: Array<SessionAction>
  preloadDemand: boolean
}> {
  const repeatedReinserts = Array.from(
    { length: repeats },
    (): SessionAction => ({
      type: `reinsert`,
      key: 1,
      metadata: false,
    }),
  )
  return [
    ...[false, true].map((bare) => ({
      name: `applied keep then explicit repair: ${bare ? `bare` : `metadata`} seed`,
      grammar: persistedReadSeedGrammar,
      preloadDemand: true,
      history: [
        { type: `seed`, key: 1, bare, narrow },
        { type: `hold`, store: false, read: true },
        { type: `begin` },
        { type: `insertOverSeed`, key: 1, metadata: false },
        { type: `begin` },
        ...repeatedReinserts,
        { type: `commit` },
        { type: `cancel` },
        { type: `begin` },
        { type: `rowSet`, key: 1 },
        { type: `commit` },
        { type: `release` },
      ] as Array<SessionAction>,
    })),
    ...[false, true].map((bare) => ({
      name: `abandoned explicit write: ${bare ? `bare` : `metadata`} seed`,
      grammar: persistedReadSeedGrammar,
      preloadDemand: true,
      history: [
        { type: `seed`, key: 1, bare, narrow },
        { type: `hold`, store: false, read: true },
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: true },
        { type: `commit` },
        { type: `seed`, key: 1, bare: !bare, narrow },
        { type: `abandon` },
        { type: `release` },
      ] as Array<SessionAction>,
    })),
    {
      name: `abandoned partial update after a failed read with a pending optimistic insert`,
      grammar: persistedReadUnhydratedGrammar,
      preloadDemand: false,
      history: [
        { type: `hold`, read: true, readFails: true, optimistic: true },
        { type: `begin` },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `upsert`,
          key: 1,
          metadata: false,
          forceUpdate: true,
        })),
        { type: `commit` },
        { type: `abandon` },
        { type: `release` },
      ],
    },
    // Already-present seeded row whose hydration seed cleared after a
    // metadata-free source update: a subsequent failed local read must not
    // overwrite its DbClient seed metadata with stale cached storage.
    ...[false, true].map((bare) => ({
      name: `failed read over seeded row: implicit keep (${bare ? `bare` : `metadata`} seed)`,
      grammar: persistedReadSeedGrammar,
      preloadDemand: true,
      history: [
        { type: `seed`, key: 1, bare, narrow },
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: false },
        { type: `commit` },
        { type: `hold`, store: false, read: true, readFails: true },
        { type: `begin` },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `upsert`,
          key: 1,
          metadata: false,
        })),
        { type: `commit` },
        { type: `release` },
        { type: `seed`, key: 1, bare: !bare, narrow },
      ] as Array<SessionAction>,
    })),
    // Failed local read on an unloaded on-demand Collection with cached row 1:
    // buffered partial update recovers cached row 1 via prependHydrationRows.
    // Under D9/D18, implicit keep must leave row 1's metadata as a seed so the
    // later DbClient seed replaces it and durable metadata stays unchanged.
    {
      name: `failed read unhydrated baseline recovery: implicit keep`,
      grammar: persistedReadUnhydratedGrammar,
      preloadDemand: false,
      history: [
        { type: `hold`, store: false, read: true, readFails: true },
        { type: `begin` },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `upsert`,
          key: 1,
          metadata: false,
          forceUpdate: true,
        })),
        { type: `commit` },
        { type: `release` },
        { type: `seed`, key: 1, bare: false, narrow },
        { type: `seed`, key: 1, bare: true, narrow },
        { type: `hold`, store: false, read: true, readFails: true },
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: false },
        { type: `commit` },
        { type: `release` },
      ],
    },
    {
      name: `failed read unhydrated baseline recovery: explicit metadata`,
      grammar: persistedReadUnhydratedGrammar,
      preloadDemand: false,
      history: [
        { type: `hold`, store: false, read: true, readFails: true },
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: true, forceUpdate: true },
        { type: `commit` },
        { type: `release` },
        { type: `seed`, key: 1, bare: false, narrow },
      ],
    },
    // Bare DbClient seed on an unhydrated row followed by a source row update
    // and then a failed local read: noteBaselineHydrated must preserve the bare
    // seed's absent metadata instead of re-seeding stale cached storage.
    {
      name: `failed read over unhydrated bare seed: implicit keep`,
      grammar: persistedReadUnhydratedGrammar,
      preloadDemand: false,
      history: [
        { type: `seed`, key: 1, bare: true, narrow },
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: false },
        { type: `commit` },
        { type: `hold`, store: false, read: true, readFails: true },
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: false },
        { type: `commit` },
        { type: `release` },
      ],
    },
    // A partial source update can own the row while a later DbClient seed
    // still owns its metadata. Recovery must keep both the seed's value and
    // its absence, including when a bare seed has no value to distinguish
    // it from an unobserved metadata baseline.
    ...[`metadata`, `bare`, `none`].map((seed) => ({
      name:
        seed === `none`
          ? `failed read after partial source update without a seed: implicit keep`
          : `failed read after late ${seed} seed on unhydrated row: implicit keep`,
      grammar: persistedReadUnhydratedGrammar,
      preloadDemand: false,
      history: [
        { type: `begin` },
        { type: `upsert`, key: 1, metadata: false, forceUpdate: true },
        { type: `commit` },
        ...(seed === `none`
          ? []
          : [{ type: `seed` as const, key: 1, bare: seed === `bare`, narrow }]),
        { type: `hold`, store: false, read: true, readFails: true },
        { type: `begin` },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `upsert`,
          key: 1,
          metadata: false,
        })),
        { type: `commit` },
        { type: `release` },
      ] as Array<SessionAction>,
    })),
    ...([`early seed`, `late seed`, `no seed`] as const).map((order) => {
      const seed = { type: `seed`, key: 1, bare: true, narrow } as const
      return {
        name: `unhydrated partial updates: ${order}`,
        grammar: persistedReadUnhydratedGrammar,
        preloadDemand: false,
        history: [
          ...(order === `early seed` ? [seed] : []),
          { type: `begin` },
          { type: `upsert`, key: 1, metadata: false, forceUpdate: true },
          { type: `commit` },
          ...(order === `late seed` ? [seed] : []),
          { type: `begin` },
          ...Array.from({ length: repeats }, (): SessionAction => ({
            type: `upsert`,
            key: 1,
            metadata: false,
          })),
          { type: `commit` },
        ] as Array<SessionAction>,
      }
    }),
  ]
}

export const readHoldDurabilityHistoriesArbitrary =
  readHoldDurabilityInputArbitrary.map(readHoldDurabilityBatch)

/**
 * Retired on-demand subsets validate already-accepted rows against durable
 * storage (`validationRows`), including rows that a core hold keeps out of
 * `collection.base`. A peer delete, update, or metadata change observed via a
 * full reload must converge after the hold releases (D11/D15), while an
 * unrelated named notice must preserve run-only metadata (D16/D18).
 */
const retiredDemandHeldRowCases: ReadonlyArray<{
  name: string
  tail: ReadonlyArray<SessionAction>
}> = [
  {
    name: `core-held row deleted by peer reload`,
    tail: [{ type: `peer`, key: 2, notice: `reload`, deletes: true }],
  },
  {
    name: `core-held row updated by peer reload`,
    tail: [{ type: `peer`, key: 2, notice: `reload` }],
  },
  {
    name: `core-held row metadata updated by peer metadata notice`,
    tail: [{ type: `peer`, key: 2, notice: `metadata` }],
  },
  {
    name: `core-held row keeps metadata on peer metadata-free update`,
    tail: [{ type: `peer`, key: 2, notice: `rowUpdate` }],
  },
]

const retiredDemandReinsertCases = [
  {
    name: `observed changed row keeps metadata on equal source reinsert`,
    notice: { type: `peer`, key: 1, notice: `reload` },
  },
  {
    name: `unmodified cache seed clears metadata on source insert`,
    notice: { type: `peer`, key: 2, notice: `reload`, deletes: true },
  },
] as const

export const retiredDemandStates = [
  ...retiredDemandHeldRowCases.map(({ name }) => name),
  ...retiredDemandReinsertCases.map(({ name }) => name),
]

export const retiredDemandHeldRowInputArbitrary = fc.integer({ min: 1, max: 3 })

export function retiredDemandHeldRowBatch(repeats: number): Array<{
  name: string
  history: Array<SessionAction>
}> {
  return [
    ...retiredDemandReinsertCases.map(({ name, notice }) => ({
      name,
      history: [
        { type: `retireDemand` as const },
        notice,
        { type: `begin` as const },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `reinsert`,
          key: 1,
          metadata: false,
        })),
        { type: `commit` as const },
      ],
    })),
    ...retiredDemandHeldRowCases.map(({ name, tail }) => ({
      name,
      history: [
        { type: `retireDemand` as const },
        { type: `hold` as const, store: false },
        { type: `begin` as const },
        ...Array.from({ length: repeats }, (): SessionAction => ({
          type: `upsert`,
          key: 2,
          metadata: true,
        })),
        { type: `commit` as const },
        ...tail,
        { type: `release` as const },
      ],
    })),
  ]
}

/**
 * A finished run owes the actual notice and its consequence. In the reinsert
 * cases, a reload either changes the accepted cached row or leaves it equal.
 * D15 establishes source authority only in the first case, so D9's implicit
 * metadata keep must distinguish these histories at the next source insert.
 */
export function retiredDemandReached(
  history: ReadonlyArray<SessionAction>,
): string | undefined {
  if (history[0]?.type !== `retireDemand`) return undefined
  const event = history[1]
  if (event?.type === `peer`) {
    const writes = history.slice(3, -1)
    if (
      event.notice !== `reload` ||
      history[2]?.type !== `begin` ||
      history.at(-1)?.type !== `commit` ||
      writes.length === 0 ||
      !writes.every(
        (action) =>
          action.type === `reinsert` && action.key === 1 && !action.metadata,
      )
    )
      return undefined
    return retiredDemandReinsertCases.find(
      ({ notice }) =>
        notice.key === event.key &&
        (`deletes` in notice && notice.deletes) === (event.deletes === true),
    )?.name
  }
  const notice = history.at(-2)
  // This construction has a single frame. A truncate would bypass the hold
  // and a remove may leave no row for the notice to change.
  const writes = history.slice(3, -3)
  const lastRowWrite = writes
    .filter((action) => action.type === `upsert` || action.type === `remove`)
    .reverse()
    .find((action) => action.key === 2)
  if (
    event?.type !== `hold` ||
    event.store ||
    event.read ||
    history[2]?.type !== `begin` ||
    history.at(-3)?.type !== `commit` ||
    history.at(-1)?.type !== `release` ||
    notice?.type !== `peer` ||
    notice.key !== 2 ||
    writes.some(
      (action) => action.type !== `upsert` && action.type !== `remove`,
    ) ||
    lastRowWrite?.type !== `upsert` ||
    !lastRowWrite.metadata
  )
    return undefined
  return retiredDemandHeldRowCases.find(
    ({ tail: [expected] }) =>
      expected?.type === `peer` &&
      expected.notice === notice.notice &&
      expected.deletes === notice.deletes,
  )?.name
}

export const retiredDemandHeldRowHistoriesArbitrary =
  retiredDemandHeldRowInputArbitrary.map(retiredDemandHeldRowBatch)

/**
 * This classifier records a completed implicit re-insert across a full reload
 * while the enclosing write remains unaccepted. "Kept" names that implicit
 * operation, not a promise to promote its metadata into storage. The shared
 * model separately judges unknown-author observations under D15. This reach
 * classifier uses only the grammar and completed comparison, never production
 * metadata values.
 * Only key 1 starts with cached metadata, so only its bare seed distinguishes
 * a stale cache value from absence. Both receiving drivers use these premises.
 */
export function completedSeedReinsertReloadRegime(
  history: ReadonlyArray<SessionAction>,
  result: { mismatch: SessionMismatch | undefined; steps: number },
):
  | `completed kept bare seed reload`
  | `completed kept non-bare seed reload`
  | undefined {
  const last = history.at(-1)!
  const seed = history.find((action) => action.type === `seed`)
  const keptSeedReload =
    last.type === `peer` &&
    last.notice === `reload` &&
    history.some((action) => action.type === `reinsert`) &&
    history.every(
      (action) => action.type !== `reinsert` || action.metadata === false,
    ) &&
    history.filter((action) => action.type === `commit`).length === 1
  if (
    !result.mismatch &&
    result.steps === history.length &&
    keptSeedReload &&
    seed?.type === `seed`
  ) {
    if (seed.bare === true && seed.key === 1)
      return `completed kept bare seed reload`
    if (seed.bare === false) return `completed kept non-bare seed reload`
  }
  return undefined
}

/**
 * The regimes that a legal history reaches, read from the model as it
 * replays. The campaign reach test requires each law's premise.
 */
export function historyRegimes(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
): Set<string> {
  const model = createSessionModel(grammar)
  const regimes = new Set<string>()
  let reading = false
  // Under full row updates an update can drop a field its row had; the
  // settled storage check then reads what storage kept of that row. The drop
  // counts once an outermost commit accepts it.
  let pendingDrop = false
  // After a notice that names no keys, this tab cannot tell who wrote a row
  // until it reads or writes it (decisions 13 and 15).
  let afterUnknownReload = false
  // Rows whose held metadata a seed changed after the latest unknown reload,
  // with no later source write or notice for that row. Only for these rows
  // does a held/stored difference come from a seed's unstored metadata (D18);
  // a source metadata write over a missing row also differs from storage.
  const unstoredSeeds = new Set<SessionRowKey>()
  for (const [step, action] of history.entries()) {
    if (!isLegal(grammar, model, action)) continue
    if (action.type === `hold` && action.read === true) reading = true
    if (action.type === `release`) reading = false
    if (reading && writesSource(action) && model.depth > 0)
      regimes.add(`write during a storage read`)
    // A read hold over rows the source already committed reads them back.
    if (
      action.type === `hold` &&
      action.read === true &&
      sessionRowKeys.some((key) => model.sourceWroteRow(key))
    )
      regimes.add(`storage read of a stored row`)
    const before = {
      held: model.heldTransactions,
      depth: model.depth,
      invalidations: model.invalidations,
      replacedConflicts: model.replacedConflicts,
      invalid: model.depth > 0 && model.innermostInvalid,
      seedOnlyRow:
        `key` in action &&
        typeof action.key === `number` &&
        model.depth > 0 &&
        !model.innermostInvalid &&
        model.sourceRow(action.key).present &&
        !model.sourceWroteRow(action.key),
      heldSeed: action.type === `peer` && model.holdsDbClientSeed(action.key),
      anyHeldSeed: sessionRowKeys.some((key) => model.holdsDbClientSeed(key)),
      openInsert: action.type === `peer` && model.hasOpenInsert(action.key),
      // A seed changed another row's metadata without storing it (D18), so
      // storage differs from this tab for a row the earlier reload read.
      namedBesideUnstoredSeed:
        action.type === `peer` &&
        action.notice !== `reload` &&
        action.notice !== `reset` &&
        afterUnknownReload &&
        sessionRowKeys.some((key) => {
          if (key === action.key || !unstoredSeeds.has(key)) return false
          const held = model.observe().rowMetadata[key]
          const stored = model.storedRowMetadata()[key]
          return JSON.stringify(held) !== JSON.stringify(stored)
        }),
      writesEnclosingRow:
        model.depth >= 2 &&
        (action.type === `upsert` ||
          action.type === `reinsert` ||
          action.type === `remove` ||
          action.type === `insertOverSeed` ||
          action.type === `conflictingInsert`) &&
        model.enclosingWroteRow(action.key),
    }
    const prior =
      action.type === `upsert` ? model.sourceRow(action.key) : absent
    const metadataBefore =
      action.type === `seed`
        ? JSON.stringify(model.observe().rowMetadata[action.key])
        : undefined
    void planAction(model, action, { s: step })(modelOnly)
    if (action.type === `seed`) {
      if (
        afterUnknownReload &&
        JSON.stringify(model.observe().rowMetadata[action.key]) !==
          metadataBefore
      )
        unstoredSeeds.add(action.key)
    } else if (action.type === `truncate`) unstoredSeeds.clear()
    else if (action.type === `peer`) {
      if (action.notice === `reload` || action.notice === `reset`)
        unstoredSeeds.clear()
      else unstoredSeeds.delete(action.key)
    } else if (
      writesSource(action) &&
      `key` in action &&
      typeof action.key === `number`
    )
      unstoredSeeds.delete(action.key)
    const next = action.type === `upsert` ? model.sourceRow(action.key) : absent
    if (
      action.type === `upsert` &&
      prior.present &&
      next.present &&
      Object.keys(prior.value as object).some(
        (field) => !(field in (next.value as object)),
      )
    )
      pendingDrop = true
    if (model.depth === 0) {
      if (action.type === `commit` && pendingDrop)
        regimes.add(`accepted update drops a field`)
      pendingDrop = false
    }
    if (before.held >= 2) regimes.add(`read with two held transactions`)
    if (model.depth > 0 && model.heldTransactions >= 1)
      regimes.add(`open transaction over a held transaction`)
    if (action.type === `commit` && before.depth >= 2) {
      regimes.add(`nested commit`)
      if (model.isHolding) regimes.add(`nested commit during a hold`)
    }
    if (action.type === `cancel` && model.lastCancelKeptInnerCommit)
      regimes.add(`abort keeps an inner commit`)
    if (
      before.seedOnlyRow &&
      (action.type === `insertOverSeed` || action.type === `reinsert`)
    )
      regimes.add(`source insert over a seeded row`)
    if (before.seedOnlyRow && action.type === `upsert`)
      regimes.add(`source update over a seeded row`)
    if (action.type === `conflictingInsert`) {
      regimes.add(`duplicate source insert`)
      if (model.isHolding) regimes.add(`duplicate source insert during a hold`)
      if (model.hasSeed(action.key))
        regimes.add(`duplicate source insert over a seeded row`)
    }
    if (model.invalidations > before.invalidations)
      regimes.add(`transaction invalidated`)
    if (model.replacedConflicts > before.replacedConflicts)
      regimes.add(`insert replaces a different row`)
    if (before.writesEnclosingRow)
      regimes.add(`inner write to an enclosing row`)
    if (before.invalid && action.type === `commit`)
      regimes.add(`commit of an invalid transaction`)
    if (before.invalid && writesSource(action))
      regimes.add(`write to an invalid transaction`)
    if (action.type === `truncate` && model.isHolding)
      regimes.add(`truncate during a hold`)
    if (action.type === `seed`) {
      regimes.add(`seed`)
      if (model.hasSourceInsert(action.key))
        regimes.add(`seed under a source insert`)
      if (model.hasOpenRowUpdate(action.key))
        regimes.add(`seed under an open update`)
      if (model.keptByAcceptedReinsert(action.key))
        regimes.add(`seed under a kept re-insert`)
      if (action.bare === true) regimes.add(`seed without metadata`)
    }
    if (action.type === `peer`) {
      regimes.add(`peer ${action.notice} notice`)
      if (before.heldSeed)
        regimes.add(
          action.notice === `reload`
            ? `full reload over a held seed`
            : action.notice === `rowUpdate`
              ? `peer row update over a held seed`
              : `named peer write over a held seed`,
        )
      if (before.openInsert) regimes.add(`peer write during an open insert`)
      if (action.notice === `reset` && before.anyHeldSeed)
        regimes.add(`reset over a held seed`)
      if (action.rewrites === true) regimes.add(`reset that rewrites its rows`)
      if (model.isHolding) regimes.add(`peer write during a hold`)
      if (before.namedBesideUnstoredSeed)
        regimes.add(`named notice beside a seed's unstored metadata`)
      if (action.notice === `reload`) afterUnknownReload = true
    }
    if (action.type === `reinsert`) regimes.add(`equal re-insert`)
    if (action.type === `collectionSet` && action.undefinedValue === true)
      regimes.add(`undefined collection value`)
    if (action.type === `cancel`) regimes.add(`cancel`)
    if (action.type === `abandon`) regimes.add(`abort after commit`)
    if (action.type === `hold`)
      regimes.add(action.store === true ? `store hold` : `core hold`)
  }
  return regimes
}

/**
 * Regime constructions: for each regime that a persisted production path's
 * property requires, a short prefix of legal actions that enters it from a
 * fresh session. A constructed history is that prefix spliced in front of a
 * generated history and trimmed to the grammar's length bounds, so the rest
 * of the history stays random and the history shrinks like a generated one.
 * `historyRegimes` decides whether a built history entered its regime, so a
 * prefix that stops entering it fails its construction, not silently.
 *
 * Each prefix uses only actions the grammar generates; `hold` takes the
 * grammar's own shape (core, store, or read hold).
 */
const sessionHold = (
  grammar: SessionGrammar,
  kind: `core` | `store` | `read`,
): SessionAction =>
  grammar.readHold === true
    ? { type: `hold`, store: kind === `store`, read: kind === `read` }
    : grammar.storeHold === true
      ? { type: `hold`, store: kind === `store` }
      : { type: `hold` }
const begin: SessionAction = { type: `begin` }
const commit: SessionAction = { type: `commit` }
const release: SessionAction = { type: `release` }
const upsert = (key: SessionRowKey, metadata: boolean): SessionAction => ({
  type: `upsert`,
  key,
  metadata,
})
const seedOf = (key: SessionRowKey): SessionAction => ({
  type: `seed`,
  key,
  narrow: false,
})
const peerOf = (key: SessionRowKey, notice: PeerNotice): SessionAction => ({
  type: `peer`,
  key,
  notice,
})
// Two transactions committed during a core hold stay held there. The second
// begins over the first, and the release follows both.
const heldPair = (grammar: SessionGrammar): Array<SessionAction> => [
  sessionHold(grammar, `core`),
  begin,
  upsert(1, false),
  commit,
  begin,
  upsert(2, false),
  commit,
  release,
]
export const regimeConstructions = {
  'store hold': (grammar) => [sessionHold(grammar, `store`)],
  'core hold': (grammar) => [sessionHold(grammar, `core`), release],
  'open transaction over a held transaction': heldPair,
  'read with two held transactions': heldPair,
  seed: () => [seedOf(1)],
  'nested commit': () => [begin, begin, commit, commit],
  'nested commit during a hold': (grammar) => [
    sessionHold(grammar, `core`),
    begin,
    begin,
    commit,
    commit,
    release,
  ],
  'source insert over a seeded row': () => [
    begin,
    { type: `insertOverSeed`, key: 1, metadata: false },
    commit,
  ],
  'source update over a seeded row': () => [begin, upsert(1, false), commit],
  'inner write to an enclosing row': () => [
    begin,
    upsert(1, false),
    begin,
    upsert(1, false),
    commit,
    commit,
  ],
  // Row 2, which no grammar caches: the outer write is an insert, and the
  // inner write to the same row that commits first makes it land on a
  // different row.
  'insert replaces a different row': () => [
    begin,
    upsert(2, false),
    begin,
    upsert(2, false),
    commit,
    commit,
  ],
  'duplicate source insert': () => [
    begin,
    upsert(1, false),
    commit,
    begin,
    { type: `conflictingInsert`, key: 1, metadata: false },
    commit,
  ],
  'write during a storage read': (grammar) => [
    sessionHold(grammar, `read`),
    begin,
    { type: `rowSet`, key: 1 },
    commit,
    release,
  ],
  'storage read of a stored row': (grammar) => [
    begin,
    upsert(1, true),
    commit,
    sessionHold(grammar, `read`),
    release,
  ],
  'abort after commit': (grammar) => [
    sessionHold(grammar, `read`),
    begin,
    upsert(2, false),
    commit,
    { type: `abandon` },
    release,
  ],
  'peer row notice': () => [peerOf(2, `row`)],
  'peer metadata notice': () => [
    begin,
    upsert(2, true),
    commit,
    peerOf(2, `metadata`),
  ],
  'peer delete notice': () => [
    begin,
    upsert(2, true),
    commit,
    peerOf(2, `delete`),
  ],
  'peer reload notice': () => [peerOf(2, `reload`)],
  'peer reset notice': () => [peerOf(1, `reset`)],
  'named peer write over a held seed': () => [seedOf(2), peerOf(2, `row`)],
  'peer row update over a held seed': () => [
    seedOf(1),
    peerOf(1, `rowUpdate`),
    seedOf(1),
  ],
  'full reload over a held seed': () => [seedOf(2), peerOf(2, `reload`)],
  // Row 1 starts cached with metadata. The source updates it without
  // metadata, which keeps that metadata (D9/D18); a full reload reads it
  // unchanged. A bare seed then replaces the metadata this tab holds, which
  // storage does not receive (D18), and a notice names only row 2. Only
  // after a notice that names its keys does a reload keep a seed's metadata
  // (decision 18), so row 1 keeps the bare seed's absence.
  "named notice beside a seed's unstored metadata": () => [
    begin,
    upsert(1, false),
    commit,
    peerOf(2, `reload`),
    { type: `seed`, key: 1, narrow: false, bare: true },
    peerOf(2, `row`),
  ],
  'peer write during an open insert': () => [
    begin,
    upsert(2, false),
    peerOf(2, `row`),
    commit,
  ],
  'peer write during a hold': (grammar) => [
    sessionHold(grammar, `core`),
    peerOf(2, `row`),
    release,
  ],
  'reset over a held seed': () => [seedOf(2), peerOf(1, `reset`)],
  'reset that rewrites its rows': () => [
    { type: `peer`, key: 1, notice: `reset`, rewrites: true },
  ],
  'accepted update drops a field': () => [
    begin,
    upsert(1, true),
    commit,
    begin,
    upsert(1, false),
    commit,
  ],
  'seed under a kept re-insert': () => [
    begin,
    upsert(1, false),
    { type: `reinsert`, key: 1, metadata: false },
    commit,
    seedOf(1),
  ],
} satisfies Record<
  string,
  (grammar: SessionGrammar) => ReadonlyArray<SessionAction>
>
/** A regime that a persisted production path's property requires. */
export type ConstructedRegime = keyof typeof regimeConstructions

/**
 * A generated history with the regime's prefix in front, trimmed to the
 * session grammar's 12 to 48 actions.
 */
export function constructRegime(
  grammar: SessionGrammar,
  regime: ConstructedRegime,
  generated: ReadonlyArray<SessionAction>,
): Array<SessionAction> {
  return [...regimeConstructions[regime](grammar), ...generated].slice(0, 48)
}

/** Whether an action writes through the open transaction. */
function writesSource(action: SessionAction): boolean {
  return ![
    `begin`,
    `commit`,
    `cancel`,
    `abandon`,
    `hold`,
    `release`,
    `retireDemand`,
    `seed`,
    `peer`,
  ].includes(action.type)
}

// ---------------------------------------------------------------------------
// Independent model
// ---------------------------------------------------------------------------

/**
 * The model keeps an event log rather than transaction write sets. Every
 * source write appends one event naming its transaction frame; a frame
 * records only its status. A read places the session's writes in
 * serialization order and folds them, so the expected value follows
 * directly from the laws: accepted transactions and seeds in the order they
 * were accepted, then the open transactions in begin order, each
 * transaction's events in issue order. The last write to an object wins;
 * a seed counts only beneath every source write to its object. Production
 * instead scans queued transaction write sets. The two structures differ on
 * purpose.
 *
 * An insert's kind follows the row before it in that order (the row-metadata
 * rules of 2026-10-05 and decision D5): over an absent row, or a row that
 * only seeds supplied, it is an insert, and one without metadata clears the
 * row's metadata; over an equal row the source wrote it is an equal
 * re-insert and keeps it. A seed is older than every source write, so a seed
 * accepted after the insert was written does not by itself change its kind,
 * nor does an open transaction's write that merges over it. A transaction
 * that commits after the seed, ordered before the insert, can merge over it,
 * and the insert then lands on the row that write left (decision 10). An open transaction's kinds follow the order as it changes; a commit
 * fixes them in the order as the transaction read it, before it moves ahead
 * of the transactions it began inside (decision 14).
 * When an inner transaction commits first, an enclosing transaction's insert
 * can land on a different row that the source wrote. That transaction is then
 * invalid, as a duplicate-key insert would be: no read includes its writes,
 * it ignores later writes, a truncate included, and its commit rejects.
 * Grammars whose inserts replace (the persisted wrapper) keep the transaction,
 * and the insert replaces that row and clears its metadata.
 *
 * The source and consumers read different layers of the same order. The
 * source reads every accepted transaction and seed, applied or held, and its
 * open transactions, because accepted work always applies and the source's
 * session includes it. Consumers read only applied transactions and applied
 * seeds, because a hold or an open transaction delays what they see.
 */
type ObjectStore = `row` | `rowMetadata` | `collection`
type ModelValue = { present: false } | { present: true; value: unknown }
const absent: ModelValue = { present: false }

type InsertKind = `insert` | `reinsert` | `duplicate`
type ModelWrite = {
  frame: number
  /** When the write was issued, to tell it from a later seed. */
  seq: number
  truncate: false
  store: ObjectStore
  key: string | number
  value: ModelValue
  /**
   * How a row write meets the row before it. Under partial row updates an
   * `update` merges its fields over that row, a seed included. An
   * `insert`, and every write under full row updates, replaces it.
   */
  rowWrite?: `insert` | `update`
  /** An insert without metadata, which clears it unless it re-inserts. */
  clears?: boolean
  /** An insert's kind, fixed when its transaction commits. */
  kind?: InsertKind
}
/**
 * A truncate; a schema reset on demand keeps the rows and metadata of the
 * `DbClient` seeds it holds (decision 20).
 */
type ModelTruncate = {
  frame: number
  seq: number
  truncate: true
  keeps?: ReadonlySet<string | number>
}
type ModelEvent = ModelTruncate | ModelWrite

// The model keeps events to tell when metadata last had evidence from
// storage. A comparison can settle the metadata without a source write.
type StorageEvidence =
  { compared: ReadonlyArray<SessionRowKey> } | { wrote: SessionRowKey }

/** Whether an event truncates this row's data and metadata. */
function truncatesRow(event: ModelEvent, key: string | number): boolean {
  return event.truncate && event.keeps?.has(key) !== true
}

type FrameStatus = `open` | `invalid` | `accepted` | `applied` | `aborted`
type ModelFrame = {
  status: FrameStatus
  /** Whether a transaction begun inside this one committed while it was open. */
  innerCommitted: boolean
}
type ModelSeed = {
  key: SessionRowKey
  row: unknown
  metadata: ModelValue
  applied: boolean
  seq: number
  /**
   * A previous run's stored row (decision 9) rather than a `DbClient` seed.
   * Both are seeds; only a `DbClient` seed holds its row when a notice names
   * no keys, and only a stored row is in storage.
   */
  cached: boolean
  /**
   * The objects a source write had written when the seed arrived. A seed is
   * judged then (decision 22), so a write abandoned later does not revive it.
   */
  lost?: { row: boolean; rowMetadata: boolean }
}
/** One step of the serialization order: a source write or a seed. */
type ModelEntry = { event: ModelEvent } | { seed: ModelSeed }

export type SessionObservation = {
  rowMetadata: Record<string, unknown>
  collection: Record<string, unknown>
  list: Array<[string, unknown]>
  prefixList: Array<[string, unknown]>
  base: Record<string, unknown>
  /**
   * Each `commit()` receipt by commit order: `applied` once its writes are
   * visible, `rejected` once they are abandoned, otherwise `pending`. A
   * receipt that `commit()` returned as `true` counts as `applied`.
   */
  receipts: Array<ReceiptState>
}

export type ReceiptState = `pending` | `applied` | `rejected`

/** Observations encode absence as this marker so `undefined` stays visible. */
export const absentMarker = `<absent>`

export class SessionModel {
  /**
   * Under full row updates an update replaces the row. On demand, a reset
   * keeps a held `DbClient` seed (decision 19).
   */
  constructor(
    private readonly fullRows = false,
    private readonly insertsReplace = false,
    private readonly resetKeepsSeeds = false,
  ) {
    this.durableTrace.push(this.storedRowMetadata())
  }

  /** Whether an insert over a different source row replaces it. */
  get insertsReplaceRows(): boolean {
    return this.insertsReplace
  }

  /** Whether a seed of this row arrived in the session. */
  hasSeed(key: SessionRowKey): boolean {
    return this.sessionEntries().some(
      (entry) => `seed` in entry && entry.seed.key === key,
    )
  }

  private events: Array<ModelEvent> = []
  private frames: Array<ModelFrame> = []
  private openStack: Array<number> = []
  /** Accepted transactions and seeds, in the order they were accepted. */
  private accepted: Array<{ frame: number } | { seed: ModelSeed }> = []
  private holding = false
  private reading = false
  private readFails = false
  /** Outermost transactions committed during the read hold, oldest first. */
  private committedDuringRead: Array<number> = []
  /** Transactions whose durable commit waits until the active read hold ends. */
  private deferredDurableFrames: Array<number> = []
  /** Ordered snapshots of durable row metadata after each completed durable write. */
  private durableTrace: Array<Record<string, unknown>> = []
  /** A transaction whose signal aborted; the read's end abandons it. */
  private abandoning: number | undefined
  /** Whether a reset happened; later notices then reload storage. */
  private fenced = false
  private storageEvidence: Array<StorageEvidence> = []
  private noticesBlocked = false
  /**
   * What a reload restores for each row: storage's row and metadata, which
   * the peer's notices name. Each of this tab's transactions stores the row
   * that this tab shows once it commits, fields a `DbClient` seed supplied
   * included (decision 17), and the metadata it wrote. Row metadata of a row
   * that storage lacks is not durable, but a reload keeps it in this tab
   * until a source deletes the row (decision 16), so it stands here too.
   * Metadata no source wrote in this run is a seed's, and a reload after a
   * notice that names its keys keeps it as this tab shows it (decision 18).
   */
  private storage = new Map<
    SessionRowKey,
    { row: ModelValue; metadata: ModelValue }
  >()

  get depth(): number {
    return this.openStack.length
  }
  get isHolding(): boolean {
    return this.holding
  }
  /** Accepted transactions that have not applied. */
  get heldTransactions(): number {
    return this.accepted.filter(
      (item) =>
        `frame` in item && this.frames[item.frame]!.status !== `applied`,
    ).length
  }
  lastCancelKeptInnerCommit = false
  /** How many transactions have become invalid. */
  invalidations = 0
  /** Where inserts replace: checks that found an insert over a different row. */
  replacedConflicts = 0
  /** The frame each `commit()` closed, in commit order. */
  private committed: Array<number> = []
  private seq = 0

  begin(): void {
    this.frames.push({ status: `open`, innerCommitted: false })
    this.openStack.push(this.frames.length - 1)
  }

  /** Whether the innermost open transaction is invalid. */
  get innermostInvalid(): boolean {
    return this.frames[this.innermost()]?.status === `invalid`
  }

  write(store: ObjectStore, key: string | number, value: ModelValue): void {
    if (this.innermostInvalid) return
    this.events.push({
      frame: this.innermost(),
      seq: this.seq++,
      truncate: false,
      store,
      key,
      value,
    })
  }

  /**
   * A source insert or update of a row's data. An insert names the row's
   * whole metadata, so `clears` marks one written without metadata.
   */
  writeRow(
    key: SessionRowKey,
    row: unknown,
    rowWrite: `insert` | `update`,
    clears = false,
  ) {
    if (this.innermostInvalid) return
    this.events.push({
      frame: this.innermost(),
      seq: this.seq++,
      truncate: false,
      store: `row`,
      key,
      value: { present: true, value: row },
      rowWrite,
      ...(rowWrite === `insert` && clears ? { clears } : {}),
    })
  }

  /** Whether the row is present from source writes alone, ignoring seeds. */
  sourceWroteRow(key: SessionRowKey): boolean {
    const entries = this.sessionEntries().filter((entry) => `event` in entry)
    return this.fold(`row`, key, entries).present
  }

  /**
   * Whether a valid transaction that the innermost one began inside has
   * written this row's data, or truncated. Committing first puts the inner
   * write ahead of that one.
   */
  enclosingWroteRow(key: SessionRowKey): boolean {
    const enclosing = new Set(
      this.openStack
        .slice(0, -1)
        .filter((frame) => this.frames[frame]!.status === `open`),
    )
    return this.events.some(
      (event) =>
        enclosing.has(event.frame) &&
        (event.truncate
          ? truncatesRow(event, key)
          : event.store === `row` && event.key === key),
    )
  }

  /**
   * A truncate discards its transaction's earlier row data and row metadata
   * writes; collection metadata writes stay.
   */
  truncate(): void {
    if (this.innermostInvalid) return
    const frame = this.innermost()
    this.events = this.events.filter(
      (event) =>
        event.frame !== frame || event.truncate || event.store === `collection`,
    )
    this.events.push({ frame, seq: this.seq++, truncate: true })
  }

  /** The row as the source sees it; the driver classifies inserts by it. */
  sourceRow(key: SessionRowKey): ModelValue {
    return this.fold(`row`, key, this.sessionEntries())
  }

  /**
   * Each transaction is independent. A commit accepts it, after every
   * transaction accepted before it and beneath every open one. It applies
   * at once unless a hold is active, and a transaction that truncates
   * applies at once regardless, with everything accepted before it.
   */
  commit(): void {
    const frame = this.innermost()
    this.committed.push(frame)
    if (this.frames[frame]!.status === `invalid`) {
      this.openStack.pop()
      return
    }
    // A commit fixes the kinds its inserts have in the order as it stands.
    const entries = this.sessionEntries()
    entries.forEach((entry, index) => {
      const event = `event` in entry ? entry.event : undefined
      if (event && event.frame === frame && isInsert(event))
        event.kind = this.insertKind(entries, index)
    })
    this.openStack.pop()
    for (const enclosing of this.openStack)
      this.frames[enclosing]!.innerCommitted = true
    this.frames[frame]!.status = `accepted`
    this.accepted.push({ frame })
    if (this.reading && this.openStack.length === 0 && !this.truncates(frame))
      this.committedDuringRead.push(frame)
    if (this.reading) this.deferredDurableFrames.push(frame)
    else {
      this.store(frame)
      this.durableTrace.push(this.storedRowMetadata())
    }
    if (!this.holding || this.truncates(frame)) this.applyAccepted()
    this.invalidateOpen()
  }

  /**
   * A committed transaction stores the row it wrote or truncated and only
   * metadata that it wrote. An equal re-insert keeps metadata without writing
   * it (D9), as an update does (D18); its kind stays fixed at commit (D14).
   */
  private store(frame: number): void {
    const truncates = this.truncates(frame)
    const entries = this.acceptedEntriesUpTo(frame)
    for (const key of sessionRowKeys) {
      const writes = this.events.filter(
        (event) =>
          event.frame === frame && !event.truncate && event.key === key,
      )
      const writesRow =
        truncates ||
        writes.some((event) => !event.truncate && event.store === `row`)
      // An insert names its metadata; an update without metadata keeps it
      // and stores none (decision 18).
      const writesMetadata =
        truncates ||
        writes.some(
          (event) =>
            !event.truncate &&
            (event.store === `rowMetadata` ||
              (event.rowWrite === `insert` && event.kind !== `reinsert`) ||
              !event.value.present),
        )
      if (!writesRow && !writesMetadata) continue
      this.storageEvidence.push({ wrote: key })
      const previous = this.storage.get(key) ?? {
        row: absent,
        metadata: absent,
      }
      // D16's metadata for a missing row exists only in this run. Recreating
      // the durable row cannot revive it without a metadata write (D9/D18).
      // The session events still retain it for source reads.
      const foldedRow = writesRow
        ? this.fold(`row`, key, entries)
        : previous.row
      // A late seed ignored by the source fold cannot displace storage's
      // existing merge base. Only a seed that supplied the row can do that.
      const mergedPartialRow =
        writesRow &&
        !this.fullRows &&
        previous.row.present &&
        foldedRow.present &&
        !truncates &&
        !entries.some((entry, index) =>
          `seed` in entry
            ? entry.seed.key === key &&
              entry.seed.lost?.row !== true &&
              !this.sourceWroteBefore(`row`, key, entries, index)
            : entry.event.truncate
              ? truncatesRow(entry.event, key)
              : entry.event.store === `row` &&
                entry.event.key === key &&
                entry.event.rowWrite !== `update`,
        )
          ? {
              present: true as const,
              value: {
                ...(previous.row.value as object),
                ...(foldedRow.value as object),
              },
            }
          : foldedRow
      this.storage.set(key, {
        row: mergedPartialRow,
        metadata: writesMetadata
          ? this.fold(`rowMetadata`, key, entries)
          : previous.row.present
            ? previous.metadata
            : absent,
      })
    }
  }

  /** An abort discards only the innermost open transaction's own writes. */
  cancel(): void {
    const frame = this.openStack.pop()!
    this.frames[frame]!.status = `aborted`
    this.lastCancelKeptInnerCommit = this.frames[frame]!.innerCommitted
  }

  /**
   * Populates durable storage for a row that on-demand hydration has not yet
   * loaded into core (`unhydratedCached`). Source reads see absence until a
   * failed local read recovers the row's baseline beneath a partial update.
   */
  seedStorageOnly(
    key: SessionRowKey,
    row: unknown,
    metadata: ModelValue,
  ): void {
    this.storage.set(key, { row: { present: true, value: row }, metadata })
    if (this.durableTrace.length === 1)
      this.durableTrace[0] = this.storedRowMetadata()
  }

  hold(blocksNotices = false, reads = false, readFails = false): void {
    this.holding = true
    this.noticesBlocked = blocksNotices
    this.reading = reads
    this.readFails = reads && readFails
  }

  /**
   * Whether the newest transaction is outermost, committed during the read
   * hold, and has no transaction begun after it. A transaction open over a
   * buffered one reads its writes, which makes it a dependent successor that
   * the abort-graph oracle owns.
   */
  get canAbandon(): boolean {
    return (
      this.abandoning === undefined &&
      this.depth === 0 &&
      this.committedDuringRead.at(-1) === this.frames.length - 1
    )
  }

  /** Whether only the read's end may come next, which abandons a commit. */
  get awaitsAbandonment(): boolean {
    return this.abandoning !== undefined
  }

  /**
   * The wrapper accepts a source transaction when it hands it to core, so an
   * abort of the signal while a read still buffers it abandons it when the
   * read ends; until then the source reads it (decision 21). A seed that
   * arrived meanwhile stays judged against it (decision 22). Only the read's
   * end may follow, so no later transaction depends on it here; the
   * abort-graph oracle owns dependent suffixes.
   */
  abandon(): void {
    this.abandoning = this.committedDuringRead.pop()
  }

  release(): void {
    const frame = this.abandoning
    if (frame !== undefined) {
      // Its writes never apply. A seed that arrived after it was judged
      // then, so it keeps every object it had lost (decision 22).
      const entries = this.acceptedEntries()
      entries.forEach((entry, index) => {
        if (`seed` in entry)
          entry.seed.lost = {
            row:
              entry.seed.lost?.row === true ||
              this.sourceWroteBefore(`row`, entry.seed.key, entries, index),
            rowMetadata:
              entry.seed.lost?.rowMetadata === true ||
              this.sourceWroteBefore(
                `rowMetadata`,
                entry.seed.key,
                entries,
                index,
              ),
          }
      })
      this.frames[frame]!.status = `aborted`
      this.accepted = this.accepted.filter(
        (item) => !(`frame` in item && item.frame === frame),
      )
      this.deferredDurableFrames = this.deferredDurableFrames.filter(
        (deferred) => deferred !== frame,
      )
      this.abandoning = undefined
    }
    const deferred = this.deferredDurableFrames
    this.deferredDurableFrames = []
    for (const deferredFrame of deferred) {
      if (this.readFails) {
        const framePosition = this.accepted.findIndex(
          (item) => `frame` in item && item.frame === deferredFrame,
        )
        if (framePosition !== -1) {
          const entriesBefore = this.accepted
            .slice(0, framePosition)
            .flatMap((item) =>
              `frame` in item ? this.frameEntries(item.frame) : [item],
            )
          const updatedKeys = new Set(
            this.events
              .filter(
                (event): event is ModelWrite =>
                  event.frame === deferredFrame &&
                  !event.truncate &&
                  event.store === `row` &&
                  event.rowWrite === `update`,
              )
              .map((event) => event.key as SessionRowKey),
          )
          const seedsToInsert: Array<{ seed: ModelSeed }> = []
          for (const key of updatedKeys) {
            const hasBaselineRow = entriesBefore.some(
              (entry, index) =>
                `seed` in entry &&
                entry.seed.key === key &&
                !this.sourceWroteBefore(`row`, key, entriesBefore, index),
            )
            if (hasBaselineRow) continue
            const stored = this.storage.get(key)
            if (!stored?.row.present) continue
            seedsToInsert.push({
              seed: {
                key,
                row: stored.row.value,
                metadata: stored.metadata,
                seq: -1,
                applied: true,
                cached: true,
              },
            })
          }
          if (seedsToInsert.length > 0)
            this.accepted.splice(0, 0, ...seedsToInsert)
        }
      }
      this.store(deferredFrame)
      this.durableTrace.push(this.storedRowMetadata())
    }
    this.holding = false
    this.noticesBlocked = false
    this.reading = false
    this.readFails = false
    this.committedDuringRead = []
    this.applyAccepted()
  }

  /**
   * Whether a store hold or a read hold is active. The wrapper handles a
   * peer's notice after its durable steps and storage reads, so a notice is
   * delivered only when neither is in flight.
   */
  get blocksPeerNotices(): boolean {
    return this.noticesBlocked
  }

  /**
   * A peer's write is a source write of this run (decision 11). A notice that
   * names its keys lands it after every accepted transaction and beneath the
   * open ones, as an inner commit does, so open inserts are judged against
   * it. A notice that names no keys makes this tab reload storage: a
   * `DbClient` seed this tab holds keeps its row (decision 13), and every
   * other row or metadata that storage holds differently from this tab
   * becomes a source write of the stored value (decision 15). A reset empties
   * storage; every notice after it reloads storage (the reset fence).
   */
  peer(
    key: SessionRowKey,
    notice: PeerNotice,
    value: unknown,
    rowValue: unknown = value,
    rewrites = false,
    deletes = false,
  ): void {
    const row: ModelValue = { present: true, value: { id: key, v: rowValue } }
    const metadata: ModelValue = { present: true, value: { peer: value } }
    if (notice === `reset`) {
      this.reset(rewrites)
      return
    }
    this.stagePeerWrite(key, notice, value, rowValue, deletes)
    // After a reset, a notice in the reset's term may predate it, so this
    // tab reloads storage instead (the reset fence); the peer keeps one term.
    if (notice !== `reload` && !this.fenced) {
      const updatedRow: ModelValue =
        notice === `rowUpdate` ? this.storedRow(key) : row
      const rowUpdateWrites: Array<[ObjectStore, SessionRowKey, ModelValue]> = [
        [`row`, key, updatedRow],
      ]
      if (notice === `rowUpdate` && this.owesStorageMetadataComparison(key)) {
        // The named row update ends the hold that could have hidden this
        // key during the last unknown observation (D13). Compare once against
        // storage under D15. A later named notice cannot reopen that cut (D18).
        this.compareStoredObject(
          rowUpdateWrites,
          `rowMetadata`,
          key,
          this.storage.get(key)?.metadata ?? absent,
          this.fold(`rowMetadata`, key, this.acceptedEntries()),
        )
      }
      this.storageEvidence.push({ wrote: key })
      this.acceptPeerFrame(
        notice === `row`
          ? [
              [`row`, key, row],
              [`rowMetadata`, key, metadata],
            ]
          : notice === `rowUpdate`
            ? rowUpdateWrites
            : notice === `metadata`
              ? [[`rowMetadata`, key, metadata]]
              : [
                  [`row`, key, absent],
                  [`rowMetadata`, key, absent],
                ],
      )
      return
    }
    this.observeUnknownStorage()
  }

  /** D13, D15 and D18. The latest relevant observation decides the debt. */
  private owesStorageMetadataComparison(key: SessionRowKey): boolean {
    for (let index = this.storageEvidence.length - 1; index >= 0; index--) {
      const entry = this.storageEvidence[index]!
      if (`compared` in entry) return !entry.compared.includes(key)
      if (entry.wrote === key) return false
    }
    return false
  }

  /** D15. Equality creates no write. An observed clear is a value here. */
  private compareStoredObject(
    edits: Array<[ObjectStore, SessionRowKey, ModelValue]>,
    store: `row` | `rowMetadata`,
    key: SessionRowKey,
    stored: ModelValue,
    current: ModelValue,
  ): void {
    if (canonical(stored) !== canonical(current))
      edits.push([store, key, stored])
  }

  /**
   * Model projection of a peer's durable write before its notice is delivered.
   * Separating these events permits a recovery read between them. The usual
   * peer action above still performs both in one authored step.
   */
  stagePeerWrite(
    key: SessionRowKey,
    notice: Exclude<PeerNotice, `reset`>,
    value: unknown,
    rowValue: unknown = value,
    deletes = false,
  ): void {
    const row: ModelValue = { present: true, value: { id: key, v: rowValue } }
    const metadata: ModelValue = { present: true, value: { peer: value } }
    // The peer's write reaches storage before its notice.
    const previous = this.storage.get(key) ?? {
      row: absent,
      metadata: absent,
    }
    const mergedRow: ModelValue =
      !this.fullRows && previous.row.present
        ? {
            present: true,
            value: { ...(previous.row.value as object), id: key, v: rowValue },
          }
        : row
    this.storage.set(
      key,
      notice === `metadata`
        ? { row: previous.row, metadata }
        : notice === `rowUpdate`
          ? {
              row: mergedRow,
              metadata: previous.row.present ? previous.metadata : absent,
            }
          : notice === `delete` || (notice === `reload` && deletes)
            ? { row: absent, metadata: absent }
            : { row, metadata },
    )
    this.durableTrace.push(this.storedRowMetadata())
  }

  /**
   * D15: a storage observation without transaction authorship can establish
   * differing durable objects as source writes. A recovery response with no
   * replay details supplies the same information gap as an unnamed notice;
   * it performs no peer write. The fold uses only this model's storage.
   */
  observeUnknownStorage(): void {
    // A held seed keeps the peer's write from this tab until a notice names
    // the row; a write of the row by this tab stores this tab's row over it
    // (decision 17).
    const current = this.acceptedEntries()
    const writes: Array<[ObjectStore, SessionRowKey, ModelValue]> = []
    const compared: Array<SessionRowKey> = []
    for (const other of sessionRowKeys) {
      if (this.holdsDbClientSeed(other)) continue
      const { row: storedRow, metadata: storedMetadata } = this.storage.get(
        other,
      ) ?? { row: absent, metadata: absent }
      const currentRow = this.fold(`row`, other, current)
      // Comparing the durable row or detecting its deletion resolves the
      // uncertainty for this key, even when D15 finds no new write. Held
      // seeds skipped above owe this comparison after their hold ends.
      if (storedRow.present || currentRow.present) compared.push(other)
      // This tab cannot tell what a source wrote, so stored metadata that
      // differs is a source write too (decision 15). Only after a notice that
      // names its keys does a reload keep a seed's metadata (decision 18).
      this.compareStoredObject(writes, `row`, other, storedRow, currentRow)
      this.compareStoredObject(
        writes,
        `rowMetadata`,
        other,
        storedMetadata,
        this.fold(`rowMetadata`, other, current),
      )
    }
    this.storageEvidence.push({ compared })
    if (writes.length > 0) this.acceptPeerFrame(writes)
  }

  /**
   * Another tab empties storage and resets it. This tab reloads the empty
   * storage, a source truncate (decision 15) of its rows, their metadata, and
   * its collection metadata, accepted like a peer's write. Eager, the truncate
   * takes a held `DbClient` seed too. On demand, a held seed keeps its row
   * and metadata until the replayed demand replaces it (decision 19), so the
   * reset instead deletes each other row and row metadata this tab has
   * accepted; a later seed of a row it never saw still applies (decision 20).
   */
  private reset(rewrites: boolean): void {
    // Only rows are durable; metadata of a row storage lacks stood here only
    // for this tab (decision 16), and a reset truncates it.
    for (const key of sessionRowKeys)
      if (!rewrites || !this.storedRow(key).present) this.storage.delete(key)
    this.durableTrace.push(this.storedRowMetadata())
    this.fenced = true
    const keeps = new Set(
      this.resetKeepsSeeds
        ? sessionRowKeys.filter((key) => this.holdsDbClientSeed(key))
        : [],
    )
    // Rows a resetting tab wrote back are stored again, so the reset's
    // reload writes them after its truncate, as source writes.
    const restored = rewrites
      ? sessionRowKeys
          .filter((key) => !keeps.has(key) && this.storedRow(key).present)
          .flatMap((key): Array<[ObjectStore, SessionRowKey, ModelValue]> => [
            [`row`, key, this.storage.get(key)!.row],
            [`rowMetadata`, key, this.storage.get(key)!.metadata],
          ])
      : []
    this.acceptPeerFrame(
      rewrites
        ? restored
        : sessionCollectionKeys.map((key) => [`collection`, key, absent]),
      keeps,
    )
  }

  private acceptPeerFrame(
    writes: ReadonlyArray<[ObjectStore, string | number, ModelValue]>,
    truncateKeeps?: ReadonlySet<string | number>,
  ): void {
    this.frames.push({ status: `accepted`, innerCommitted: false })
    const frame = this.frames.length - 1
    const truncates = truncateKeeps !== undefined
    if (truncates)
      this.events.push({
        frame,
        seq: this.seq++,
        truncate: true,
        keeps: truncateKeeps,
      })
    for (const [store, key, value] of writes)
      this.events.push({
        frame,
        seq: this.seq++,
        truncate: false,
        store,
        key,
        value,
        // A peer's row is whole: this tab reads it from storage or from the
        // notice, which carries the stored row.
        ...(store === `row` && value.present
          ? { rowWrite: `insert` as const, kind: `insert` as const }
          : {}),
      })
    this.accepted.push({ frame })
    // A transaction that truncates applies at once, as a commit's does.
    if (!this.holding || truncates) this.applyAccepted()
    this.invalidateOpen()
  }

  /**
   * Whether a `DbClient` seed holds this row: one was accepted and no source
   * write in this run, this tab's or a peer's named one, has written the
   * row or truncated. A seed is older than every source write (D4).
   */
  holdsDbClientSeed(key: SessionRowKey): boolean {
    const entries = this.acceptedEntries()
    return (
      entries.some(
        (entry) =>
          `seed` in entry &&
          !entry.seed.cached &&
          entry.seed.key === key &&
          entry.seed.lost?.row !== true,
      ) &&
      !entries.some(
        (entry) =>
          `event` in entry &&
          (entry.event.truncate
            ? truncatesRow(entry.event, key)
            : entry.event.store === `row` && entry.event.key === key),
      )
    )
  }

  /** Whether an open transaction has inserted this row. */
  hasOpenInsert(key: SessionRowKey): boolean {
    const open = new Set(this.openStack)
    return this.events.some(
      (event) => open.has(event.frame) && isInsert(event) && event.key === key,
    )
  }

  /** The `v` of the row this tab has accepted, if the row has one. */
  acceptedValue(key: SessionRowKey): { value: unknown } | undefined {
    const row = this.fold(`row`, key, this.acceptedEntries())
    return row.present &&
      typeof row.value === `object` &&
      row.value !== null &&
      `v` in row.value
      ? { value: (row.value as { v: unknown }).v }
      : undefined
  }

  /** The row storage holds; peer actions that name a stored row need one. */
  storedRow(key: SessionRowKey): ModelValue {
    return this.storage.get(key)?.row ?? absent
  }

  /** Each row as storage holds it, which a restart would read. */
  storedRows(): Record<string, unknown> {
    return Object.fromEntries(
      sessionRowKeys.map((key) => [key, encode(this.storedRow(key))]),
    )
  }

  /** Only metadata attached to a durable row survives a restart (D16). */
  storedRowMetadata(): Record<string, unknown> {
    return Object.fromEntries(
      sessionRowKeys.map((key) => [
        key,
        encode(
          this.storedRow(key).present
            ? this.storage.get(key)!.metadata
            : absent,
        ),
      ]),
    )
  }

  /** Ordered durable metadata snapshots recorded at each completed durable write. */
  durableMetadataTrace(): ReadonlyArray<Record<string, unknown>> {
    return this.durableTrace
  }

  /**
   * A seed arrives after every accepted transaction but beneath the open
   * transactions, whose writes have not yet committed.
   */
  seed(
    key: SessionRowKey,
    row: unknown,
    metadata: ModelValue,
    cached = false,
  ): void {
    this.accepted.push({
      seed: { key, row, metadata, applied: false, seq: this.seq++, cached },
    })
    if (cached) {
      this.storage.set(key, { row: { present: true, value: row }, metadata })
      if (this.durableTrace.length === 1)
        this.durableTrace[0] = this.storedRowMetadata()
    }
    if (!this.holding) this.applyAccepted()
    this.invalidateOpen()
  }

  /**
   * An open transaction whose insert now lands on a different row that the
   * source wrote is invalid, and stays invalid. Where inserts replace, the
   * transaction stays valid and the insert replaces that row.
   */
  private invalidateOpen(): void {
    for (const frame of this.openStack) {
      if (this.frames[frame]!.status !== `open`) continue
      if (this.insertsReplace) {
        const entries = this.sessionEntries()
        if (
          entries.some(
            (entry, index) =>
              `event` in entry &&
              entry.event.frame === frame &&
              isInsert(entry.event) &&
              this.insertKind(entries, index) === `duplicate`,
          )
        )
          this.replacedConflicts++
        continue
      }
      const entries = this.sessionEntries()
      const duplicates = entries.some(
        (entry, index) =>
          `event` in entry &&
          entry.event.frame === frame &&
          isInsert(entry.event) &&
          this.insertKind(entries, index) === `duplicate`,
      )
      if (duplicates) {
        this.frames[frame]!.status = `invalid`
        this.invalidations++
      }
    }
  }

  /** Whether an open transaction has updated this row. */
  hasOpenRowUpdate(key: SessionRowKey): boolean {
    const open = new Set(this.openStack)
    return this.events.some(
      (event) =>
        open.has(event.frame) &&
        !event.truncate &&
        event.rowWrite === `update` &&
        event.key === key,
    )
  }

  /** Whether a surviving source insert wrote this row. */
  hasSourceInsert(key: SessionRowKey): boolean {
    return this.sessionEntries().some(
      (entry) =>
        `event` in entry &&
        !entry.event.truncate &&
        entry.event.rowWrite === `insert` &&
        entry.event.key === key,
    )
  }

  /**
   * Whether an accepted source insert kept this row's metadata, and no source
   * write has named it since: an equal re-insert keeps metadata as an update
   * does, without writing it. A seed's metadata then still governs the row.
   */
  keptByAcceptedReinsert(key: SessionRowKey): boolean {
    const entries = this.sessionEntries()
    return (
      !this.sourceWroteBefore(`rowMetadata`, key, entries, entries.length) &&
      entries.some(
        (entry) =>
          `event` in entry &&
          isInsert(entry.event) &&
          entry.event.key === key &&
          this.frames[entry.event.frame]!.status !== `open`,
      )
    )
  }

  observe(): SessionObservation {
    const session = this.sessionEntries()
    const consumers = this.consumerEntries()
    const rowMetadata: Record<string, unknown> = {}
    const base: Record<string, unknown> = {}
    for (const key of sessionRowKeys) {
      rowMetadata[key] = encode(this.fold(`rowMetadata`, key, session))
      base[key] = encode(this.fold(`row`, key, consumers))
    }
    const collection: Record<string, unknown> = {}
    const list: Array<[string, unknown]> = []
    for (const key of sessionCollectionKeys) {
      const value = this.fold(`collection`, key, session)
      // `get` returns undefined for a stored undefined; `list()` still has it.
      collection[key] =
        value.present && value.value !== undefined ? value.value : absentMarker
      if (value.present) list.push([key, value.value])
    }
    // `list()` order is not judged; drivers and the model both sort by key.
    list.sort(([a], [b]) => a.localeCompare(b))
    return {
      rowMetadata,
      collection,
      list,
      prefixList: list.filter(([key]) => key.startsWith(sessionPrefix)),
      base,
      // A receipt settles when its transaction applies (`SyncConfig.commit`),
      // and an invalid transaction's commit rejects.
      receipts: this.committed.map((frame) => {
        const status = this.frames[frame]!.status
        return status === `applied`
          ? `applied`
          : status === `invalid` || status === `aborted`
            ? `rejected`
            : `pending`
      }),
    }
  }

  private innermost(): number {
    return this.openStack.at(-1)!
  }

  private truncates(frame: number): boolean {
    return this.events.some((event) => event.truncate && event.frame === frame)
  }

  private applyAccepted(): void {
    for (const item of this.accepted) {
      if (`frame` in item) this.frames[item.frame]!.status = `applied`
      else item.seed.applied = true
    }
  }

  private frameEntries(frame: number): Array<ModelEntry> {
    return this.events
      .filter((event) => event.frame === frame)
      .map((event) => ({ event }))
  }

  /** The source's serialization order: accepted work, then open transactions. */
  private sessionEntries(): Array<ModelEntry> {
    return [
      ...this.acceptedEntries(),
      ...this.openStack
        .filter((frame) => this.frames[frame]!.status === `open`)
        .flatMap((frame) => this.frameEntries(frame)),
    ]
  }

  /** Accepted transactions and seeds that this tab sees, in order. */
  private acceptedEntries(): Array<ModelEntry> {
    return this.accepted.flatMap((item) =>
      `frame` in item ? this.frameEntries(item.frame) : [item],
    )
  }

  /** Accepted transactions and seeds up through `frame`, in commit order. */
  private acceptedEntriesUpTo(frame: number): Array<ModelEntry> {
    const end = this.accepted.findIndex(
      (item) => `frame` in item && item.frame === frame,
    )
    const slice = end === -1 ? this.accepted : this.accepted.slice(0, end + 1)
    return slice.flatMap((item) =>
      `frame` in item ? this.frameEntries(item.frame) : [item],
    )
  }

  /** Consumers' order: applied transactions and seeds only. */
  private consumerEntries(): Array<ModelEntry> {
    return this.accepted.flatMap((item) =>
      `frame` in item
        ? this.frames[item.frame]!.status === `applied`
          ? this.frameEntries(item.frame)
          : []
        : item.seed.applied
          ? [item]
          : [],
    )
  }

  /**
   * Folds one object newest first. A seed counts only if no source write to
   * the object, or truncate, comes before it in the order.
   */
  private fold(
    store: ObjectStore,
    key: string | number,
    entries: ReadonlyArray<ModelEntry>,
    end = entries.length,
  ): ModelValue {
    for (let index = end - 1; index >= 0; index--) {
      const entry = entries[index]!
      if (`seed` in entry) {
        const seed = entry.seed
        if (
          store === `collection` ||
          seed.key !== key ||
          seed.lost?.[store] === true ||
          this.sourceWroteBefore(store, key, entries, index)
        )
          continue
        return store === `row`
          ? { present: true, value: seed.row }
          : seed.metadata
      }
      const event = entry.event
      if (event.truncate) {
        if (store !== `collection` && truncatesRow(event, key)) return absent
        continue
      }
      if (store === `rowMetadata` && this.clearsMetadata(entries, index, key))
        return absent
      if (event.store !== store || event.key !== key) continue
      if (
        !this.fullRows &&
        event.rowWrite === `update` &&
        event.value.present
      ) {
        const before = this.fold(`row`, key, entries, index)
        if (before.present)
          return {
            present: true,
            value: {
              ...(before.value as object),
              ...(event.value.value as object),
            },
          }
      }
      return event.value
    }
    return absent
  }

  /** Whether a source write to the object comes before `end` in the order. */
  private sourceWroteBefore(
    store: ObjectStore,
    key: string | number,
    entries: ReadonlyArray<ModelEntry>,
    end: number,
  ): boolean {
    return entries
      .slice(0, end)
      .some(
        (entry, index) =>
          `event` in entry &&
          (entry.event.truncate
            ? truncatesRow(entry.event, key)
            : (entry.event.store === store && entry.event.key === key) ||
              (store === `rowMetadata` &&
                this.clearsMetadata(entries, index, key))),
      )
  }

  /** Whether the entry at `index` is an insert that clears `key`'s metadata. */
  private clearsMetadata(
    entries: ReadonlyArray<ModelEntry>,
    index: number,
    key: string | number,
  ): boolean {
    const entry = entries[index]!
    return (
      `event` in entry &&
      isInsert(entry.event) &&
      entry.event.key === key &&
      entry.event.clears === true &&
      this.insertKind(entries, index) !== `reinsert`
    )
  }

  /**
   * An insert's kind against the row before it in the order. A seed
   * accepted after the insert was written counts only beneath a source write
   * to the row that a transaction committed after it, as that write's merge
   * base. An open transaction's own writes over the seed do not count.
   */
  private insertKind(
    entries: ReadonlyArray<ModelEntry>,
    index: number,
  ): InsertKind {
    const event = (entries[index] as { event: ModelWrite }).event
    if (event.kind) return event.kind
    const prefix = entries.slice(0, index)
    const before = prefix.filter(
      (entry, position) =>
        !(`seed` in entry) ||
        entry.seed.seq < event.seq ||
        prefix
          .slice(position + 1)
          .some(
            (later) =>
              `event` in later &&
              !later.event.truncate &&
              later.event.store === `row` &&
              later.event.key === event.key &&
              this.frames[later.event.frame]!.status !== `open`,
          ),
    )
    const row = this.fold(`row`, event.key, before)
    if (
      !row.present ||
      !this.sourceWroteBefore(`row`, event.key, before, before.length)
    )
      return `insert`
    return canonical(row.value) ===
      canonical((event.value as { value: unknown }).value)
      ? `reinsert`
      : `duplicate`
  }
}

function isInsert(event: ModelEvent): event is ModelWrite {
  return !event.truncate && event.rowWrite === `insert`
}

function encode(value: ModelValue): unknown {
  return value.present ? value.value : absentMarker
}

// ---------------------------------------------------------------------------
// Production driver contract
// ---------------------------------------------------------------------------

/**
 * A driver exercises one production path. It performs each action through
 * the public sync API and records the observation at each checkpoint. A
 * thrown error or an unexpected receipt rejection is an observation too, so
 * the comparison can report it as a law violation rather than a crash.
 */
export type SessionDriver = {
  begin: () => void
  commit: () => void | Promise<void>
  cancel: () => void
  rowSet: (key: SessionRowKey, value: unknown) => void
  rowDelete: (key: SessionRowKey) => void
  insert: (key: SessionRowKey, value: unknown, metadata: unknown) => void
  update: (key: SessionRowKey, value: unknown, metadata: unknown) => void
  delete: (key: SessionRowKey) => void
  truncate: () => void
  collectionSet: (key: SessionCollectionKey, value: unknown) => void
  collectionDelete: (key: SessionCollectionKey) => void
  /**
   * `store` holds a wrapping sync's next durable step instead of core;
   * `read` keeps a wrapping sync's storage read in flight (optionally failing
   * when released to exercise baseline recovery for buffered partial updates).
   * `optimistic` starts a persisting local insert alongside that read.
   */
  hold: (
    store: boolean,
    read?: boolean,
    readFails?: boolean,
    optimistic?: boolean,
  ) => void
  release: () => Promise<void>
  /** Unloads the active on-demand subset demand, leaving retired demand. */
  retireDemand?: () => void
  seed?: (key: SessionRowKey, row: unknown, metadata: unknown) => void
  /** Subscribe to the real Collection's public truncate event, for reentry. */
  onTruncate?: (callback: () => void) => () => void
  /** Observe public change callbacks without changing their row judgment. */
  onChange?: (callback: (changes: ReadonlyArray<unknown>) => void) => () => void
  /**
   * Another tab's source writes `row` and `metadata` (or deletes the row)
   * in storage and sends its notice; resolves once this tab has handled it.
   */
  peer?: (
    key: SessionRowKey,
    notice: PeerNotice,
    row: unknown,
    metadata: unknown,
    rewrites: boolean,
    deletes: boolean,
  ) => Promise<void>
  /** Whether a thrown error is core's duplicate-key rejection. */
  isDuplicateKeyError?: (error: unknown) => boolean
  /**
   * Aborts the signal of the newest outermost transaction committed during
   * the read hold. Grammars with read holds use it.
   */
  abandon?: () => void
  observe: () => SessionObservation
  /**
   * Each row as storage holds it. Where a grammar models storage, the settled
   * rows must match the model's: a restart reads them, and a full reload
   * reads them back into this tab.
   */
  storedRows?: () => Record<string, unknown>
  /** Durable metadata, distinct from the source's tab-local seed reads. */
  storedRowMetadata?: () => Record<string, unknown>
  /** Raw completed storage snapshots, including commits drained by one release. */
  storedMetadataTrace?: () => ReadonlyArray<Record<string, unknown>>
  /** Actual host recovery inputs since the previous completed comparison. */
  takeRecoveryInputs?: () => Array<SessionRecoveryInput>
  /** Lets receipt continuations run before an observation. */
  flush: () => Promise<void>
  /** Ends any hold and resolves every receipt; returns unexpected rejections. */
  settle: () => Promise<Array<string>>
  /**
   * When consumers and receipts are compared. `each-step` (the default)
   * requires them at every checkpoint. `final` compares them only after
   * `settle`, for a path that applies asynchronously after its own durable
   * step; source reads are still compared at every checkpoint.
   */
  consumerCheckpoint?: `each-step` | `final`
  cleanup: () => Promise<void>
}

/**
 * Model abstraction: a successful pull response lacks transaction authorship.
 * This records the provider input, not production's reload classification or
 * observed metadata. Drivers must finish its application before returning it.
 */
export type SessionRecoveryInput = {
  type: `unknown-storage-observation`
  fromRowVersion: number
  latestRowVersion: number
}

export type SessionMismatch = {
  step: number
  action: SessionAction | `settle`
  law: string
  expected: unknown
  actual: unknown
  recoveryInputs?: ReadonlyArray<SessionRecoveryInput>
}

// ---------------------------------------------------------------------------
// Refinement check
// ---------------------------------------------------------------------------

/**
 * The runner applies each legal action to the model and the driver, then
 * compares the full observation at the checkpoint after the action returns.
 * Illegal actions for the current model state are skipped, so every
 * generated history is legal: `commit`, `cancel`, and writes need an open
 * transaction; `begin` respects the grammar's depth; `hold` and `release`
 * alternate; `remove` and `reinsert` need the row. A seed is legal at any
 * point, including over a row the source has inserted.
 *
 * An inner transaction may write a row that a transaction it began inside
 * has written, and may truncate. Committing first puts the inner write ahead
 * of the outer one, so a source update can land on a row that is absent in
 * commit order; it then writes its own fields. The outer insert's kind can
 * change, or its transaction become invalid (see the model).
 *
 * Implicit row metadata follows the 2026-10-05 rules. An insert names the
 * row's whole metadata, so one without `metadata` clears it; an update
 * without `metadata` keeps it; a delete clears it. An `upsert` writes a
 * fresh value, so only `reinsert` is an equal re-insert. A source insert
 * replaces a seeded row, and `reinsert` over a row that only a seed supplied
 * is an insert.
 */
export async function runSessionHistory(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
  createDriver: () => Promise<SessionDriver>,
): Promise<{
  mismatch: SessionMismatch | undefined
  steps: number
  recoveryInputs: ReadonlyArray<SessionRecoveryInput>
}> {
  const model = createSessionModel(grammar)
  const driver = await createDriver()
  let mismatch: SessionMismatch | undefined
  let steps = 0
  let primary: unknown
  const recoveryInputs: Array<SessionRecoveryInput> = []
  const applyRecoveryInputs = () => {
    for (const input of driver.takeRecoveryInputs?.() ?? []) {
      recoveryInputs.push(input)
      model.observeUnknownStorage()
    }
  }
  try {
    // Setup can complete a storage observation before any authored action.
    // Consume it against the initial model, never against a later seed/write.
    applyRecoveryInputs()
    for (const [step, action] of history.entries()) {
      if (!isLegal(grammar, model, action)) continue
      steps++
      const value = { s: step }
      let thrown: string | undefined
      let lawError: string | undefined
      try {
        await planAction(model, action, value)(driver)
      } catch (error) {
        thrown = describeError(error)
        if (error instanceof SessionLawError) lawError = error.law
      }
      if (thrown !== undefined) {
        mismatch = {
          step,
          action,
          law: lawError ?? `legal action threw`,
          expected: lawError ? `a duplicate-key error` : `no error`,
          actual: lawError ? `no error` : thrown,
        }
        break
      }
      await driver.flush()
      applyRecoveryInputs()
      mismatch = compare(
        step,
        action,
        model.observe(),
        driver.observe(),
        driver.consumerCheckpoint === `final`,
      )
      // A later explicit write must not hide an earlier wrong durable keep.
      // Store/read holds deliberately postpone this cut until their release.
      if (!mismatch && !model.blocksPeerNotices)
        mismatch = compareStoredMetadata(step, action, grammar, model, driver)
      if (mismatch) break
    }
    if (!mismatch) {
      const rejections = await driver.settle()
      if (model.isHolding) model.release()
      while (model.depth > 0) model.cancel()
      applyRecoveryInputs()
      if (rejections.length > 0)
        mismatch = {
          step: history.length,
          action: `settle`,
          law: `accepted transaction applies`,
          expected: [],
          actual: rejections,
        }
      else
        mismatch = compare(
          history.length,
          `settle`,
          model.observe(),
          driver.observe(),
        )
      if (
        !mismatch &&
        (grammar.peers === true || grammar.readHold === true) &&
        driver.storedRows
      ) {
        const expected = model.storedRows()
        const actual = driver.storedRows()
        if (canonical(expected) !== canonical(actual))
          mismatch = {
            step: history.length,
            action: `settle`,
            law: `storage holds the rows this tab shows once they are durable`,
            expected,
            actual,
          }
      }
      if (!mismatch)
        mismatch = compareStoredMetadata(
          history.length,
          `settle`,
          grammar,
          model,
          driver,
        )
    }
  } catch (error) {
    primary = error
  }
  if (mismatch && recoveryInputs.length)
    mismatch.recoveryInputs = recoveryInputs
  let cleanupFailure: unknown
  try {
    await driver.cleanup()
  } catch (error) {
    cleanupFailure = error ?? new Error(`cleanup failed`)
  }
  if (cleanupFailure !== undefined) {
    // A cleanup failure must not hide the oracle result it follows.
    const first =
      primary ??
      (mismatch ? new Error(describeMismatch(history, mismatch)) : undefined)
    if (first === undefined) throw cleanupFailure
    throw new AggregateError(
      [first, cleanupFailure],
      `oracle run and cleanup failed`,
      {
        cause: first,
      },
    )
  }
  if (primary !== undefined) throw primary
  return { mismatch, steps, recoveryInputs }
}

/** Compare completed durable metadata independently of this tab's source read. */
function compareStoredMetadata(
  step: number,
  action: SessionAction | `settle`,
  grammar: SessionGrammar,
  model: SessionModel,
  driver: SessionDriver,
): SessionMismatch | undefined {
  if (
    (grammar.peers !== true && grammar.readHold !== true) ||
    !driver.storedRowMetadata
  )
    return undefined
  // Empty transactions may stutter. Preserve every change of durable metadata,
  // including a wrong write that a later queued commit repairs during release.
  const changes = (trace: ReadonlyArray<Record<string, unknown>>) =>
    trace.filter(
      (snapshot, index) =>
        index === 0 || canonical(snapshot) !== canonical(trace[index - 1]),
    )
  const expected = driver.storedMetadataTrace
    ? changes(model.durableMetadataTrace())
    : model.storedRowMetadata()
  const actual = driver.storedMetadataTrace
    ? changes(driver.storedMetadataTrace())
    : driver.storedRowMetadata()
  return canonical(expected) === canonical(actual)
    ? undefined
    : {
        step,
        action,
        law: `keeping metadata does not write it to durable storage (decisions 9 and 18)`,
        expected,
        actual,
      }
}

/**
 * A second formulation of hold invisibility, independent of the model. Two
 * production runs execute the same history, one with every `hold` and
 * `release` removed. The source's reads must match at each checkpoint of an
 * action both runs perform: a hold may change when consumers see writes,
 * never what the source reads. The model decides only legality, and removing
 * holds does not change which other actions are legal.
 */
export async function runHoldInvariance(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
  createDriver: () => Promise<SessionDriver>,
): Promise<SessionMismatch | undefined> {
  const held = await createDriver()
  const unheld = await createDriver()
  const model = createSessionModel(grammar)
  let mismatch: SessionMismatch | undefined
  try {
    for (const [step, action] of history.entries()) {
      if (!isLegal(grammar, model, action)) continue
      const value = { s: step }
      let thrown: string | undefined
      try {
        const call = planAction(model, action, value)
        await call(held)
        if (action.type !== `hold` && action.type !== `release`)
          await call(unheld)
      } catch (error) {
        thrown = describeError(error)
      }
      if (thrown !== undefined) {
        mismatch = {
          step,
          action,
          law: `legal action threw`,
          expected: `no error`,
          actual: thrown,
        }
        break
      }
      if (action.type === `hold` || action.type === `release`) continue
      await held.flush()
      await unheld.flush()
      mismatch = compareSource(step, action, unheld.observe(), held.observe())
      if (mismatch) {
        mismatch.law = `a hold does not change source reads (${mismatch.law})`
        break
      }
    }
  } finally {
    await Promise.allSettled([held.settle(), unheld.settle()])
    await Promise.allSettled([held.cleanup(), unheld.cleanup()])
  }
  return mismatch
}

type PlannedCall = { step: number; action: SessionAction; call: DriverCall }

/** The legal actions of a history and their driver calls, planned once. */
function planHistory(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
): Array<PlannedCall> {
  const model = createSessionModel(grammar)
  const planned: Array<PlannedCall> = []
  for (const [step, action] of history.entries()) {
    if (!isLegal(grammar, model, action)) continue
    planned.push({ step, action, call: planAction(model, action, { s: step }) })
  }
  return planned
}

async function performCall(
  driver: SessionDriver,
  { step, action, call }: PlannedCall,
): Promise<SessionMismatch | undefined> {
  try {
    await call(driver)
  } catch (error) {
    return {
      step,
      action,
      law: `legal action threw`,
      expected: `no error`,
      actual: describeError(error),
    }
  }
  await driver.flush()
  return undefined
}

const otherRowKey: SessionRowKey = 2

/** Whether an action names row 2's data or metadata. */
function namesOtherRow(action: SessionAction): boolean {
  return `key` in action && action.key === otherRowKey
}

/** Row 1, the collection metadata, and receipts: what row 2 must not change. */
function withoutOtherRow(observation: SessionObservation): SessionObservation {
  return {
    ...observation,
    rowMetadata: { 1: observation.rowMetadata[1] },
    base: { 1: observation.base[1] },
  }
}

/**
 * A second formulation of per-object independence (read your writes holds
 * per object). Two production runs execute the same legal history, one with
 * every action that names row 2 removed. Row 1's reads, the collection
 * metadata, consumers' view of row 1, and receipts must match at each
 * checkpoint of an action both runs perform. Row 2's actions never change
 * which other actions are legal; `truncate` names every row and stays.
 * Invalidation is per transaction: a row 2 insert that lands on a different
 * row makes its whole transaction invalid, row 1's writes included. Histories
 * where the model invalidates a transaction are therefore not compared.
 */
export async function runKeyIndependence(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
  createDriver: () => Promise<SessionDriver>,
): Promise<SessionMismatch | undefined> {
  if (historyRegimes(grammar, history).has(`transaction invalidated`))
    return undefined
  const both = await createDriver()
  const rowOneOnly = await createDriver()
  let mismatch: SessionMismatch | undefined
  try {
    for (const planned of planHistory(grammar, history)) {
      mismatch = await performCall(both, planned)
      if (mismatch) break
      if (namesOtherRow(planned.action)) continue
      mismatch = await performCall(rowOneOnly, planned)
      if (mismatch) break
      mismatch = compare(
        planned.step,
        planned.action,
        withoutOtherRow(rowOneOnly.observe()),
        withoutOtherRow(both.observe()),
      )
      if (mismatch) {
        mismatch.law = `row 2's writes do not change row 1 (${mismatch.law})`
        break
      }
    }
  } finally {
    await Promise.allSettled([both.settle(), rowOneOnly.settle()])
    await Promise.allSettled([both.cleanup(), rowOneOnly.cleanup()])
  }
  return mismatch
}

/**
 * A second formulation of decisions D4 and D5: a seed is older than every
 * source write, so its arrival time cannot change the outcome. Two
 * production runs perform the same driver calls; the second performs every
 * seed first, in their original order. The source's calls stay what they
 * were, so a source that inserted a row before its seed arrived still calls
 * `insert`. After both runs settle, every observation must match. The model
 * plans the calls with seeds beneath every source write, and a source insert
 * replaces a seeded row, so an equal re-insert planned in arrival order
 * stays equal when the seed moves first. Under partial row updates a seed
 * that arrives after a source update is ignored, while a seed moved first is
 * the update's merge base, so consumers' rows are compared only under full
 * row updates; metadata is compared in every grammar. For the same reason a
 * re-insert planned from the arrival-order row need not equal the row when
 * the seed moves first (decision "b"), so partial grammars drop `reinsert` from
 * both runs.
 */
export async function runSeedOrderInvariance(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
  createDriver: () => Promise<SessionDriver>,
): Promise<SessionMismatch | undefined> {
  const asArrived = await createDriver()
  const seedsFirst = await createDriver()
  const planned = planHistory(
    grammar,
    grammar.fullRows
      ? history
      : history.filter((action) => action.type !== `reinsert`),
  )
  const isSeed = ({ action }: PlannedCall) => action.type === `seed`
  let mismatch: SessionMismatch | undefined
  try {
    for (const next of planned) {
      mismatch = await performCall(asArrived, next)
      if (mismatch) break
    }
    if (!mismatch)
      for (const next of [
        ...planned.filter(isSeed),
        ...planned.filter((other) => !isSeed(other)),
      ]) {
        mismatch = await performCall(seedsFirst, next)
        if (mismatch) break
      }
    if (!mismatch) {
      await Promise.all([asArrived.settle(), seedsFirst.settle()])
      const comparable = (observation: SessionObservation) =>
        grammar.fullRows ? observation : { ...observation, base: {} }
      mismatch = compare(
        history.length,
        `settle`,
        comparable(seedsFirst.observe()),
        comparable(asArrived.observe()),
      )
      if (mismatch)
        mismatch.law = `a seed's arrival time does not change the outcome (${mismatch.law})`
    }
  } finally {
    await Promise.allSettled([asArrived.settle(), seedsFirst.settle()])
    await Promise.allSettled([asArrived.cleanup(), seedsFirst.cleanup()])
  }
  return mismatch
}

const modelOnly: SessionDriver = {
  begin: () => {},
  commit: () => {},
  abandon: () => {},
  cancel: () => {},
  rowSet: () => {},
  rowDelete: () => {},
  insert: () => {},
  update: () => {},
  delete: () => {},
  truncate: () => {},
  collectionSet: () => {},
  collectionDelete: () => {},
  hold: () => {},
  release: () => Promise.resolve(),
  seed: () => {},
  peer: () => Promise.resolve(),
  observe: () => new SessionModel().observe(),
  flush: () => Promise.resolve(),
  settle: () => Promise.resolve([]),
  cleanup: () => Promise.resolve(),
}

/**
 * The model's observation at each checkpoint of a history, keyed by the step
 * index of each legal action. Witness tests use it to check the model against
 * expectations derived by hand from the laws.
 */
export async function modelCheckpoints(
  grammar: SessionGrammar,
  history: ReadonlyArray<SessionAction>,
): Promise<Map<number, SessionObservation>> {
  const model = createSessionModel(grammar)
  const checkpoints = new Map<number, SessionObservation>()
  for (const [step, action] of history.entries()) {
    if (!isLegal(grammar, model, action)) continue
    await planAction(model, action, { s: step })(modelOnly)
    checkpoints.set(step, model.observe())
  }
  return checkpoints
}

function isLegal(
  grammar: SessionGrammar,
  model: SessionModel,
  action: SessionAction,
): boolean {
  // An abandoned commit's read ends next.
  if (model.awaitsAbandonment && action.type !== `release`) return false
  switch (action.type) {
    case `begin`:
      return model.depth < grammar.maxDepth
    case `hold`:
      return !model.isHolding
    case `release`:
      return model.isHolding
    case `retireDemand`:
      return grammar.onDemand === true
    case `abandon`:
      return grammar.readHold === true && model.canAbandon
    case `seed`:
      return grammar.seeds
    case `peer`:
      return (
        grammar.peers === true &&
        !model.blocksPeerNotices &&
        (!action.seedDuringReload ||
          (grammar.seeds && action.notice === `reload`)) &&
        (action.notice === `row` ||
          action.notice === `reload` ||
          action.notice === `reset` ||
          model.storedRow(action.key).present)
      )
    case `insertOverSeed`:
      return (
        (grammar.seeds || grammar.cached === true) &&
        model.depth > 0 &&
        model.sourceRow(action.key).present &&
        !model.sourceWroteRow(action.key)
      )
    case `conflictingInsert`:
      return (
        model.depth > 0 &&
        !model.innermostInvalid &&
        model.sourceWroteRow(action.key)
      )
    case `remove`:
    case `reinsert`:
      return model.depth > 0 && model.sourceRow(action.key).present
    default:
      return model.depth > 0
  }
}

type DriverCall = (driver: SessionDriver) => void | Promise<void>

/**
 * Advances the model by one legal action and returns the matching driver
 * call. The model decides once; the call can be replayed on several drivers.
 */
export function planAction(
  model: SessionModel,
  action: SessionAction,
  value: unknown,
): DriverCall {
  switch (action.type) {
    case `begin`:
      model.begin()
      return (driver) => driver.begin()
    case `commit`:
      model.commit()
      return (driver) => driver.commit()
    case `cancel`:
      model.cancel()
      return (driver) => driver.cancel()
    case `abandon`:
      model.abandon()
      return (driver) => driver.abandon!()
    case `rowSet`:
      model.write(`rowMetadata`, action.key, { present: true, value })
      return (driver) => driver.rowSet(action.key, value)
    case `rowDelete`:
      model.write(`rowMetadata`, action.key, absent)
      return (driver) => driver.rowDelete(action.key)
    case `upsert`: {
      // A row written with metadata also carries field `m`, so rows differ in
      // shape and a full update is distinguishable from a merge.
      const row = action.metadata
        ? { id: action.key, v: value, m: value }
        : { id: action.key, v: value }
      const metadata = action.metadata ? value : undefined
      const present =
        action.forceUpdate === true || model.sourceRow(action.key).present
      model.writeRow(
        action.key,
        row,
        present ? `update` : `insert`,
        metadata === undefined,
      )
      if (metadata !== undefined)
        model.write(`rowMetadata`, action.key, {
          present: true,
          value: metadata,
        })
      return (driver) =>
        present
          ? driver.update(action.key, row, metadata)
          : driver.insert(action.key, row, metadata)
    }
    case `reinsert`: {
      // An insert equal to a row the source itself wrote is an equal
      // re-insert: without metadata it keeps the current value, like an
      // update. Over a row that only a seed supplied it is an insert.
      const current = model.sourceRow(action.key)
      if (!current.present) throw new Error(`reinsert needs a present row`)
      const row = structuredClone(current.value)
      const metadata = action.metadata ? value : undefined
      model.writeRow(action.key, row, `insert`, metadata === undefined)
      if (metadata !== undefined)
        model.write(`rowMetadata`, action.key, {
          present: true,
          value: metadata,
        })
      return (driver) => driver.insert(action.key, row, metadata)
    }
    case `remove`:
      model.write(`row`, action.key, absent)
      model.write(`rowMetadata`, action.key, absent)
      return (driver) => driver.delete(action.key)
    case `truncate`:
      model.truncate()
      return (driver) => driver.truncate()
    case `collectionSet`: {
      const stored = action.undefinedValue === true ? undefined : value
      model.write(`collection`, action.key, { present: true, value: stored })
      return (driver) => driver.collectionSet(action.key, stored)
    }
    case `collectionDelete`:
      model.write(`collection`, action.key, absent)
      return (driver) => driver.collectionDelete(action.key)
    case `hold`:
      model.hold(
        action.store === true || action.read === true,
        action.read === true,
        action.readFails === true,
      )
      return (driver) =>
        driver.hold(
          action.store === true,
          action.read === true,
          action.readFails === true,
          action.optimistic === true,
        )
    case `release`:
      model.release()
      return (driver) => driver.release()
    case `retireDemand`:
      return (driver) => driver.retireDemand?.()
    case `seed`: {
      // A seed usually carries a field the source never writes, so a source
      // update that merges over it keeps it. A narrow seed omits the field,
      // so a later seed of the same key shows whether it replaces the row.
      // A bare seed carries no metadata, so a later seed of the same key
      // shows whether the latest seed wins metadata too.
      const row =
        action.narrow === true
          ? { id: action.key, v: value }
          : { id: action.key, v: value, seeded: value }
      const metadata = action.bare === true ? undefined : value
      model.seed(
        action.key,
        row,
        metadata === undefined ? absent : { present: true, value: metadata },
      )
      return (driver) => driver.seed!(action.key, row, metadata)
    }
    case `conflictingInsert`: {
      // A fresh insert over a row the source wrote. Core rejects it with a
      // duplicate-key error and records nothing; where inserts replace, it
      // replaces the row and, without metadata, clears its metadata.
      const row = action.metadata
        ? { id: action.key, v: value, m: value }
        : { id: action.key, v: value }
      const metadata = action.metadata ? value : undefined
      if (!model.insertsReplaceRows)
        return async (driver) => {
          // The model alone records nothing for a rejected insert.
          if (driver === modelOnly) return
          try {
            await driver.insert(action.key, row, metadata)
          } catch (error) {
            if (driver.isDuplicateKeyError?.(error) === true) return
            throw error
          }
          throw new SessionLawError(
            `a source insert over a different source row is rejected`,
          )
        }
      model.writeRow(action.key, row, `insert`, metadata === undefined)
      if (metadata !== undefined)
        model.write(`rowMetadata`, action.key, {
          present: true,
          value: metadata,
        })
      return (driver) => driver.insert(action.key, row, metadata)
    }
    case `peer`: {
      const kept =
        action.keepsValue === true ? model.acceptedValue(action.key) : undefined
      const rowValue = kept ? kept.value : value
      model.peer(
        action.key,
        action.notice,
        value,
        rowValue,
        action.rewrites === true,
        action.deletes === true,
      )
      // The source write precedes its public truncate callback. Compose the
      // existing seed rule after that write; no production queue or authority
      // classifier contributes to the expected result. This one authored
      // action groups the peer write and the callback's seed at its return cut.
      const seed = action.seedDuringReload
        ? planAction(
            model,
            { type: `seed`, ...action.seedDuringReload },
            { hydration: value },
          )
        : undefined
      return async (driver) => {
        if (driver === modelOnly) return
        let entered = false as boolean
        const stop = seed
          ? driver.onTruncate?.(() => {
              if (entered) return
              entered = true
              seed(driver)
            })
          : undefined
        if (seed && !stop)
          throw new Error(
            `The receiving driver has no public truncate callback`,
          )
        try {
          await driver.peer!(
            action.key,
            action.notice,
            { id: action.key, v: rowValue },
            { peer: value },
            action.rewrites === true,
            action.deletes === true,
          )
          if (seed && !entered)
            throw new Error(
              `The receiving reload never entered its public truncate callback`,
            )
        } finally {
          stop?.()
        }
      }
    }
    case `insertOverSeed`: {
      // A fresh source insert over a row only a seed supplied replaces it.
      const row = action.metadata
        ? { id: action.key, v: value, m: value }
        : { id: action.key, v: value }
      const metadata = action.metadata ? value : undefined
      model.writeRow(action.key, row, `insert`, metadata === undefined)
      if (metadata !== undefined)
        model.write(`rowMetadata`, action.key, {
          present: true,
          value: metadata,
        })
      return (driver) => driver.insert(action.key, row, metadata)
    }
  }
}

/**
 * Each observation field is one public promise. The comparison names the
 * law that the first differing field protects.
 */
function compare(
  step: number,
  action: SessionAction | `settle`,
  expected: SessionObservation,
  actual: SessionObservation,
  sourceOnly = false,
): SessionMismatch | undefined {
  const fields: Array<[keyof SessionObservation, string]> = [
    [`rowMetadata`, `source reads its row metadata (metadata.row.get)`],
    [
      `collection`,
      `source reads its collection metadata (metadata.collection.get)`,
    ],
    [`list`, `source lists its collection metadata (metadata.collection.list)`],
    [`prefixList`, `source lists a prefix (metadata.collection.list(prefix))`],
    [`base`, `consumers see whole applied transactions only (collection.base)`],
    [`receipts`, `a receipt settles when its writes become visible`],
  ]
  for (const [field, law] of fields) {
    if (sourceOnly && (field === `base` || field === `receipts`)) continue
    if (canonical(expected[field]) !== canonical(actual[field]))
      return {
        step,
        action,
        law,
        expected: expected[field],
        actual: actual[field],
      }
  }
  return undefined
}

/** JSON with sorted object keys, so field order is not an observation. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === `object` && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        )
      : item,
  )
}

export function compareSource(
  step: number,
  action: SessionAction | `settle`,
  expected: SessionObservation,
  actual: SessionObservation,
): SessionMismatch | undefined {
  return compare(step, action, expected, actual, true)
}

/** A driver call that observed a production result the law forbids. */
class SessionLawError extends Error {
  constructor(readonly law: string) {
    super(law)
  }
}

function describeError(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error)
}

/**
 * Reports the violated law and history prefix at its observation checkpoint.
 * Recorded host recovery inputs accompany expected and actual values so an
 * input gap remains distinguishable from a wrong model or production result.
 */
export function describeMismatch(
  history: ReadonlyArray<SessionAction>,
  mismatch: SessionMismatch,
): string {
  const trace = history
    .slice(
      0,
      typeof mismatch.action === `string` ? history.length : mismatch.step + 1,
    )
    .map((action) =>
      action.type === `seed`
        ? `seed(${[action.key, action.narrow === true ? `narrow` : ``, action.bare === true ? `bare` : ``].filter(Boolean).join(`,`)})`
        : action.type === `peer`
          ? `peer(${action.key},${action.notice}${action.keepsValue === true ? `,keeps` : ``}${action.seedDuringReload ? `,seed@truncate(${action.seedDuringReload.key})` : ``})`
          : `key` in action
            ? `${action.type}(${action.key})`
            : action.type === `hold` && action.store === true
              ? `hold(store)`
              : action.type,
    )
    .join(` `)
  return [
    `law: ${mismatch.law}`,
    `at step ${mismatch.step} (${typeof mismatch.action === `string` ? mismatch.action : mismatch.action.type})`,
    `history: ${trace}`,
    `expected: ${JSON.stringify(mismatch.expected)}`,
    `actual:   ${JSON.stringify(mismatch.actual)}`,
    ...(mismatch.recoveryInputs?.length
      ? [`host recovery inputs: ${JSON.stringify(mismatch.recoveryInputs)}`]
      : []),
  ].join(`\n`)
}
