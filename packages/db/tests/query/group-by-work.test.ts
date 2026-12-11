import { describe, expect, it, vi } from 'vitest'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { count, max, sum } from '../../src/query/builder/functions.js'
import { mockSyncCollectionOptions } from '../utils.js'
import {
  countIteratorSteps,
  createCommentCount,
} from './group-by-work-fixtures.js'

describe(`group representative work`, () => {
  it.each([16, 1024, 5000])(
    `encodes changed contributions, not all %s retained members`,
    async (size) => {
      const source = createCollection(
        mockSyncCollectionOptions<{ id: number; value: number }>({
          id: `group-work-${size}`,
          getKey: (row) => row.id,
          initialData: Array.from({ length: size }, (_, id) => ({
            id,
            value: 1,
          })),
        }),
      )
      const grouped = createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .groupBy(({ row }) => row.value)
          .select(({ row }) => ({ value: row.value, count: count(row.id) })),
      )
      try {
        await grouped.preload()
        for (const type of [`insert`, `delete`] as const) {
          const spy = vi.spyOn(JSON, `stringify`)
          let calls: number
          try {
            source.utils.begin()
            source.utils.write({ type, value: { id: size, value: 1 } })
            source.utils.commit()
            calls = spy.mock.calls.length
          } finally {
            spy.mockRestore()
          }
          // Encoding the stable input keys scales with the delta, not the
          // retained group size.
          expect(calls).toBeLessThanOrEqual(4)
          expect(grouped.toArray).toMatchObject([
            { value: 1, count: size + (type === `insert` ? 1 : 0) },
          ])
        }
      } finally {
        await grouped.cleanup()
        await source.cleanup()
      }
    },
  )
})

describe(`grouped aggregate work per change`, () => {
  // The group's representative must not serialize a large binary group
  // value's bytes. The group key still encodes them once; that cost predates
  // this law and is tracked in the review record.
  it(`encodes a large binary group value's bytes at most once`, async () => {
    const bytes = new Uint8Array(1024 * 1024)
    const source = createCollection(
      mockSyncCollectionOptions<{ id: number; value: Uint8Array }>({
        id: `group-binary-work-${Math.random()}`,
        getKey: (row) => row.id,
        initialData: [{ id: 1, value: bytes }],
      }),
    )
    const grouped = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .groupBy(({ row }) => row.value)
        .select(({ row }) => ({ value: row.value, count: count(row.id) })),
    )
    try {
      await grouped.preload()
      const stringify = JSON.stringify
      let fullEncodings = 0
      JSON.stringify = function (...args: Parameters<typeof stringify>) {
        const result = stringify.apply(JSON, args)
        if (result.length >= bytes.length) fullEncodings++
        return result
      } as typeof stringify
      try {
        source.utils.begin()
        source.utils.write({ type: `insert`, value: { id: 2, value: bytes } })
        source.utils.commit()
      } finally {
        JSON.stringify = stringify
      }
      expect(grouped.toArray[0]?.count).toBe(2)
      expect(fullEncodings).toBeLessThanOrEqual(1)
    } finally {
      await grouped.cleanup()
      await source.cleanup()
    }
  })

  // The route representative no longer distinguishes members, so every
  // member of one correlation route contributes the same value. These
  // histories check that retraction, emptying, refilling, an unmatched
  // correlation key, and a parent change still publish the model's count.
  it(`keeps include counts exact through retraction and refill`, async () => {
    const fixture = createCommentCount(3)
    const { comments, issues, write, commentCount } = fixture
    try {
      await fixture.counts.preload()
      expect(commentCount(1)).toBe(3)
      // Retract the member that arrived first.
      write(comments, `delete`, { id: 0, issueId: 1 })
      expect(commentCount(1)).toBe(2)
      // Empty the group, then refill it.
      write(comments, `delete`, { id: 1, issueId: 1 })
      write(comments, `delete`, { id: 2, issueId: 1 })
      expect(commentCount(1)).toBeUndefined()
      write(comments, `insert`, { id: 0, issueId: 1 })
      write(comments, `insert`, { id: 5, issueId: 1 })
      expect(commentCount(1)).toBe(2)
      // A null correlation key joins no issue.
      write(comments, `insert`, { id: 6, issueId: null })
      expect(commentCount(1)).toBe(2)
      expect(commentCount(2)).toBeUndefined()
      // Move a member between routes.
      write(comments, `update`, { id: 5, issueId: 2 })
      expect(commentCount(1)).toBe(1)
      expect(commentCount(2)).toBe(1)
      // A parent change keeps the child count.
      write(issues, `update`, { id: 1, title: `renamed` })
      expect(fixture.counts.get(1)).toMatchObject({ title: `renamed` })
      expect(commentCount(1)).toBe(1)
    } finally {
      await fixture.counts.cleanup()
      await issues.cleanup()
      await comments.cleanup()
    }
  })
})

/**
 * # Does a retraction cancel its insert when the argument is rebuilt?
 *
 * Law: an insert followed by the matching delete leaves a grouped aggregate
 * with the work it had before, however many such cycles ran. A query that
 * reads its source through an inline subquery rebuilds the projected objects
 * each time the subquery runs, so the retraction carries a new object for the
 * same row. A contribution keyed by that object's instance would never cancel,
 * and every later change would visit the leftover contributions.
 *
 * Observation: the iterator steps of one insert-and-delete cycle, measured
 * after 10 cycles and after 300 cycles, with the published `max` and `sum`
 * equal to the model's values at each checkpoint.
 */
describe(`retraction of a rebuilt aggregate argument`, () => {
  it(`keeps cycle work constant for max and sum over a rebuilt value`, async () => {
    const source = createCollection(
      mockSyncCollectionOptions<{ id: number; g: number; x: number }>({
        id: `rebuilt-argument-${Math.random()}`,
        getKey: (row) => row.id,
        initialData: [
          { id: 1, g: 1, x: 1 },
          { id: 2, g: 1, x: 5 },
        ],
      }),
    )
    const grouped = createLiveQueryCollection((q) =>
      q
        .from({
          s: q.from({ row: source }).select(({ row }) => ({
            id: row.id,
            g: row.g,
            x: row.x,
            box: { x: row.x },
          })),
        })
        .groupBy(({ s }) => s.g)
        .select(({ s }) => ({
          g: s.g,
          hi: max(s.x),
          total: sum(s.x),
          boxed: max(s.box as never),
        })),
    )
    const cycle = () =>
      countIteratorSteps(() => {
        for (const type of [`insert`, `delete`] as const) {
          source.utils.begin()
          source.utils.write({ type, value: { id: 99, g: 1, x: 7 } })
          source.utils.commit()
        }
      })
    try {
      await grouped.preload()
      for (let i = 0; i < 9; i++) cycle()
      const early = cycle()
      for (let i = 0; i < 289; i++) cycle()
      const late = cycle()
      expect(grouped.toArray).toMatchObject([{ g: 1, hi: 5, total: 6 }])
      expect(late).toBe(early)
    } finally {
      await grouped.cleanup()
      await source.cleanup()
    }
  })
})
