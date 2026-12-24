/**
 * This oracle owns the row metadata that a persisted commit carries in its
 * durable replay, checked on what `getPersistedTxRowMetadataMutations(tx)`
 * returns. It owns `src/persisted.ts#deleteRowMetadataMutation` and
 * `src/persisted.ts#getPersistedTxRowMetadataMutations`.
 *
 * ```ts
 * getPersistedTxRowMetadataMutations({ mutations, rowMetadataMutations })
 * // → each typed key's effective metadata write: `set` with its value, or `delete`
 * // → no write for a key whose row was deleted after its inline write
 * // → the explicit `rowMetadataMutations` write for any key it names
 * // → keys `1` and `'1'` stay distinct
 * ```
 *
 * A commit's row metadata travels with its durable replay. An inline write
 * before a row delete is gone. An explicit metadata write is later than the
 * batch's inline writes, including one on a row that no longer exists.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import { getPersistedTxRowMetadataMutations } from '../src'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import type { PersistedRowMetadataMutation, PersistedTx } from '../src'

const keys = [1, `1`, `other`] as const
const commands = [`set`, `clear`, `plain`, `delete row`] as const
type Key = (typeof keys)[number]
type RowCommand = { key: Key; command: (typeof commands)[number] }
type NamedWrite = { key: Key; command: `set` | `clear` }

const route = [
  `no metadata writes`,
  `delete without earlier writes`,
  `delete after writes to two typed keys`,
  `inline clear and set on typed keys`,
  `named writes override inline writes`,
  `named writes without inline writes`,
] as const
const plans: Record<
  (typeof route)[number],
  {
    inline: Array<RowCommand>
    named: Array<NamedWrite> | undefined
  }
> = {
  'no metadata writes': {
    inline: [{ key: 1, command: `plain` }],
    named: undefined,
  },
  'delete without earlier writes': {
    inline: [{ key: 1, command: `delete row` }],
    named: [],
  },
  'delete after writes to two typed keys': {
    inline: [
      { key: 1, command: `set` },
      { key: `1`, command: `set` },
      { key: 1, command: `delete row` },
    ],
    named: [],
  },
  'inline clear and set on typed keys': {
    inline: [
      { key: 1, command: `clear` },
      { key: `1`, command: `set` },
    ],
    named: undefined,
  },
  'named writes override inline writes': {
    inline: [
      { key: 1, command: `set` },
      { key: `1`, command: `set` },
    ],
    named: [
      { key: 1, command: `clear` },
      { key: `other`, command: `set` },
    ],
  },
  'named writes without inline writes': {
    inline: [{ key: 1, command: `delete row` }],
    named: [{ key: 1, command: `set` }],
  },
}

type TransportHistory = {
  inline: Array<RowCommand>
  named: Array<NamedWrite> | undefined
  rank: number
}
const transportLaw = `the replay carries each typed key's effective metadata write`
const payload = (rank: number, key: Key) => ({ rank, key })
const ordered = (writes: Array<PersistedRowMetadataMutation>) =>
  [...writes].sort((a, b) =>
    `${typeof a.key}:${a.key}`.localeCompare(`${typeof b.key}:${b.key}`),
  )

oracleProperty<TransportHistory, unknown>({
  id: `persistence.row-metadata-transport`,
  law: {
    statement: `Replay carries each typed key's effective metadata operation. A later row deletion removes an earlier inline operation. The explicit metadata layer supplies the last operation for any key it names.`,
    authority: `Sync metadata session decisions D11 and D16 and the PersistedTx metadata protocol.`,
    limits: `Three typed keys, up to eight inline commands, and at most one explicit metadata write per key. The native receiving owner separately checks SQLite and the Collection.`,
  },
  owns: [
    `src/persisted.ts#deleteRowMetadataMutation`,
    `src/persisted.ts#getPersistedTxRowMetadataMutations`,
  ],
  histories: {
    arbitrary: fc.record({
      inline: fc.array(
        fc.record({
          key: fc.constantFrom(...keys),
          command: fc.constantFrom(...commands),
        }),
        { maxLength: 8 },
      ),
      named: fc.option(
        fc.uniqueArray(
          fc.record({
            key: fc.constantFrom(...keys),
            command: fc.constantFrom(`set` as const, `clear` as const),
          }),
          { selector: ({ key }) => key, maxLength: keys.length },
        ),
        { nil: undefined },
      ),
      rank: fc.integer({ min: 1, max: 100 }),
    }),
    fixedSeeds: [2_220_084],
    runs: 15,
    states: route,
    constructed: route.map((name) => ({
      name,
      enters: [name],
      build: ({ rank }) => ({ rank, ...plans[name] }),
    })),
  },
  model: ({ named, inline, rank }) => {
    const expected: Array<PersistedRowMetadataMutation> = []
    const newestFirst = [...inline].reverse()
    for (const key of keys) {
      const latest =
        named?.find((event) => event.key === key) ??
        newestFirst.find(
          (event) => event.key === key && event.command !== `plain`,
        )
      if (latest?.command === `set`)
        expected.push({ type: `set`, key, value: payload(rank, key) })
      if (latest?.command === `clear`) expected.push({ type: `delete`, key })
    }
    return ordered(expected)
  },
  driver: ({ inline, named, rank }, observe) => {
    const mutations: PersistedTx[`mutations`] = inline.map(
      ({ key, command }) =>
        command === `delete row`
          ? { type: `delete`, key, value: { id: key } }
          : {
              type: `update`,
              key,
              value: { id: key },
              metadataChanged: command !== `plain`,
              metadata: command === `clear` ? undefined : payload(rank, key),
            },
    )
    const rowMetadataMutations: PersistedTx[`rowMetadataMutations`] =
      named?.map(({ key, command }) =>
        command === `set`
          ? { type: `set`, key, value: payload(rank, key) }
          : { type: `delete`, key },
      )
    try {
      const actual = getPersistedTxRowMetadataMutations({
        mutations,
        rowMetadataMutations,
      })
      observe(
        `replay metadata`,
        Array.isArray(actual) ? ordered(actual) : actual,
      )
    } catch (error) {
      observe(`replay metadata`, {
        error: error instanceof Error ? error.name : String(error),
      })
    }
    const cell = route.find((name) =>
      isDeepStrictEqual(plans[name], { inline, named }),
    )
    if (cell) observe(`replay shape`, cell)
  },
  reached: (_, trace) =>
    trace.flatMap(({ checkpoint, value }) =>
      checkpoint === `replay shape` ? [value as string] : [],
    ),
  check: (_, trace, expected) =>
    differs(
      `replay metadata`,
      transportLaw,
      trace.find(({ checkpoint }) => checkpoint === `replay metadata`)?.value,
      expected,
    ) ?? pass,
})
