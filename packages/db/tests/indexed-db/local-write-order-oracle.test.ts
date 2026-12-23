/**
 * This oracle owns the durable order of one IndexedDB Collection's automatic
 * writes, checked on the raw store, on a peer Collection, and on a fresh
 * restore after every handler decision. It owns `createCollection`,
 * `createIndexedDB`, and `indexedDBCollectionOptions`.
 *
 * ```ts
 * c.insert(a); c.update(1, draft); c.delete(1) // → persist in mutation order, whatever order their handlers settle in
 * tx.when(`settled`)                           // → rejects, with no durable effect, when its handler rejects; later accepted writes still persist
 *                                              // → fulfills only once every earlier write's handler has decided
 * ```
 *
 * Automatic writes from one Collection persist in mutation order, independently
 * of handler completion order. This is the maintainer-approved local ordering
 * law. Rejected handlers contribute no durable effect and do not stop later
 * accepted writes. Each successful batch still owns one native transaction.
 *
 * The reference folds authored whole-row effects, omitting rejected positions.
 * It does not read handler payloads, adapter versions or persistence callbacks.
 * The bounded grammar crosses three edits of one key, disjoint keys, and
 * update/delete/reinsert with all six handler completion orders and all eight
 * accept/reject masks, after no peer work or an ordered peer update, deletion,
 * or replacement. After every handler decision, only the contiguous decided
 * prefix can have durable effects. The peer and a fresh restore must expose that
 * prefix; accepted callers beyond it cannot report persistence. Local optimistic
 * state is compared only after all handlers settle; its intermediate publication
 * law belongs to optimistic-history-oracle.ts and pending-history-oracle.test.ts.
 * Cross-Collection and manual acceptance ordering are not
 * specified here. harness.ts controls handlers and observes raw durable rows.
 */
import { expect } from 'vitest'
import { oracleProperty } from '../oracle-config'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter'
import { initial } from './local-write-support'
import {
  Channel,
  assertRows,
  deferred,
  readStore,
  seed,
  withHarness,
} from './harness'
import type { Row } from './harness'

type Effect = { key: number; row: Row | undefined }
const grammars: Record<string, Array<Effect>> = {
  sameKey: [
    { key: 1, row: { id: 1, name: 'A' } },
    { key: 1, row: { id: 1, name: 'B' } },
    { key: 1, row: { id: 1, name: 'C' } },
  ],
  disjoint: [
    { key: 1, row: { id: 1, name: 'A' } },
    { key: 2, row: { id: 2, name: 'B' } },
    { key: 3, row: { id: 3, name: 'C' } },
  ],
  reinsert: [
    { key: 1, row: { id: 1, name: 'A' } },
    { key: 1, row: undefined },
    { key: 1, row: { id: 1, name: 'C' } },
  ],
}
const orders = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
]
function expectedRows(effects: Array<Effect>, mask: number, before = initial) {
  const rows = new Map(before.map((row) => [row.id, row]))
  // Author order determines the durable fold. Completion order is absent.
  effects.forEach((effect, index) => {
    if (!(mask & (1 << index))) return
    if (effect.row) rows.set(effect.key, effect.row)
    else rows.delete(effect.key)
  })
  return [...rows.values()]
}
// expectedRows is the model: the durable fold of the authored effects that the
// mask accepts, in author order, from the rows that the peer action leaves.

type WriteOrderHistory = {
  kind: string
  peerAction: 'none' | 'update' | 'delete' | 'replace'
  order: Array<number>
  mask: number
}

async function persistInMutationOrder({
  kind,
  peerAction,
  order,
  mask,
}: WriteOrderHistory) {
  const effects = grammars[kind]!
  await withHarness(async (h) => {
    await seed(h.db, 'items', initial)
    const gates = effects.map(() => deferred()),
      entered = effects.map(() => deferred())
    let slot = 0
    const handler = () => {
      const index = slot++
      entered[index]!.resolve()
      return gates[index]!.promise
    }
    const c = await h.open('items', {
      onInsert: handler,
      onUpdate: handler,
      onDelete: handler,
    })
    const peer = await h.open('items', { db: await h.connect() })
    const outcomes = []
    const succeeded = new Set<number>()
    for (const [index, effect] of effects.entries()) {
      const tx = effect.row
        ? c.has(effect.key)
          ? c.update(effect.key, (row) => {
              row.name = effect.row!.name
            })
          : c.insert({ ...effect.row })
        : c.delete(effect.key)
      outcomes.push(
        tx.when(`settled`).then(
          () => {
            succeeded.add(index)
            return true
          },
          () => false,
        ),
      )
      await entered[index]!.promise
    }
    // Peer persistence completes while all local handlers are held. Its
    // authored effect is therefore the durable base for ordered local
    // acceptance. This composes source work with several pending intents
    // without assigning a winner to unordered cross-Collection writes.
    const peerRow = { id: 1, name: 'peer' }
    const beforeLocal =
      peerAction === 'replace'
        ? [peerRow]
        : peerAction === 'delete'
          ? initial.slice(1)
          : peerAction === 'update'
            ? [peerRow, initial[1]!]
            : initial
    if (peerAction === 'update')
      await peer
        .update(1, (row) => {
          row.name = 'peer'
        })
        .when(`settled`)
    if (peerAction === 'delete') await peer.delete(1).when(`settled`)
    if (peerAction === 'replace') await peer.utils.importData([peerRow])
    await Channel.deliver()
    assertRows(
      (await readStore<Row>(h.db, 'items')).rows,
      beforeLocal,
      'peer persistence before local decisions',
    )
    const decided = new Set<number>()
    try {
      for (const index of order) {
        if (mask & (1 << index)) gates[index]!.resolve()
        else gates[index]!.reject(new Error(`reject ${index}`))
        decided.add(index)
        // This is an author-prefix computation, not a second queue. The
        // first undecided position bounds which effects may be durable.
        let prefix = 0
        while (decided.has(prefix)) prefix++
        await Promise.all(outcomes.slice(0, prefix))
        const durable = await readStore<Row>(h.db, 'items')
        const expected = expectedRows(
          effects.slice(0, prefix),
          mask,
          beforeLocal,
        )
        const cut = `decision ${index}, decided prefix ${prefix}`
        assertRows(durable.rows, expected, cut + ': durable')
        expect(
          [...succeeded].every((position) => position < prefix),
          cut + ': no later success',
        ).toBe(true)
        await Channel.deliver()
        assertRows(peer.values(), expected, cut + ': peer')
        const restored = await h.open()
        assertRows(restored.values(), expected, cut + ': fresh restore')
        await restored.cleanup()
      }
    } finally {
      // A hostile implementation may fail at an intermediate cut. Release
      // the remaining handlers without losing that primary assertion.
      gates.forEach((gate) => gate.resolve())
      await Promise.all(outcomes)
    }
    expect(await Promise.all(outcomes)).toEqual(
      effects.map((_, index) => !!(mask & (1 << index))),
    )
    await Channel.deliver()
    const expected = expectedRows(effects, mask, beforeLocal)
    assertRows(
      (await readStore<Row>(h.db, 'items')).rows,
      expected,
      'all handlers settled: durable',
    )
    for (const subject of [c, peer, await h.open()])
      assertRows(
        subject.values(),
        expected,
        'all handlers settled: public and restore',
      )
  })
}

oracleProperty({
  id: `indexeddb.local-write-order`,
  law: {
    statement: `Automatic writes from one Collection persist in mutation order, independently of handler completion order; rejected handlers contribute no durable effect and do not stop later accepted writes.`,
    authority: `The maintainer-approved local ordering law stated above`,
    limits: `Three edit grammars of three effects, four peer actions, all six handler completion orders and all eight accept/reject masks; cross-Collection and manual acceptance ordering are not specified.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexed-db.ts#createIndexedDB',
    'src/indexed-db.ts#indexedDBCollectionOptions',
  ],
  histories: Object.keys(grammars).flatMap((kind) =>
    (['none', 'update', 'delete', 'replace'] as const).flatMap((peerAction) =>
      orders.flatMap((order) =>
        Array.from({ length: 8 }, (_, mask): WriteOrderHistory => ({
          kind,
          peerAction,
          order,
          mask,
        })),
      ),
    ),
  ),
  label: ({ kind, peerAction, order, mask }) =>
    `${kind} persists accepted effects after peer ${peerAction} in mutation order (${order.join(',')}; mask ${mask})`,
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`indexeddb.local-write-order`, plan, observe, () =>
      persistInMutationOrder(plan.history),
    ),
  check: forwardAssertionJudgment,
})
