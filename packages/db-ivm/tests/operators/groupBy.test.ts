import { describe, expect, test } from 'vitest'
import { D2 } from '../../src/d2.js'
import { MultiSet } from '../../src/multiset.js'
import {
  avg,
  count,
  groupBy,
  max,
  median,
  min,
  mode,
  sum,
} from '../../src/operators/groupBy.js'
import { output } from '../../src/operators/index.js'
import { serializeValue } from '../../src/utils.js'
import { hash } from '../../src/hashing/index.js'

describe(`Operators`, () => {
  describe(`GroupBy operation`, () => {
    test(`with no aggregate`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category })),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 20 }, 1],
          [{ category: `B`, amount: 30 }, 1],
        ]),
      )
      graph.run()

      // Verify we have the latest message
      expect(latestMessage).not.toBeNull()

      const result = latestMessage.getInner()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B` }),
            {
              category: `B`,
            },
          ],
          1,
        ],
      ]

      expect(result).toEqual(expectedResult)
    })

    test(`with single sum aggregate`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          total: sum((data) => data.amount),
        }),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 20 }, 1],
          [{ category: `B`, amount: 30 }, 1],
        ]),
      )
      graph.run()

      // Verify we have the latest message
      expect(latestMessage).not.toBeNull()

      const result = latestMessage.getInner()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              total: 30,
              category: `A`,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B` }),
            {
              total: 30,
              category: `B`,
            },
          ],
          1,
        ],
      ]

      expect(result).toEqual(expectedResult)
    })

    test(`does not reserve an aggregate name for its original group key`, () => {
      const graph = new D2()
      const input = graph.newInput<{ category: string }>()
      let latestMessage: MultiSet<unknown> | undefined

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          __original_key__: count(),
        }),
        output((message) => {
          latestMessage = message
        }),
      )
      graph.finalize()
      input.sendData(
        new MultiSet([
          [{ category: `A` }, 1],
          [{ category: `A` }, 1],
        ]),
      )
      graph.run()

      expect(latestMessage?.getInner()).toEqual([
        [
          [
            serializeValue({ category: `A` }),
            { category: `A`, __original_key__: 2 },
          ],
          1,
        ],
      ])
    })

    test(`with sum and count aggregates`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        region: string
        amount: number
      }>()
      let latestMessage: any = null
      const messages: Array<MultiSet<any>> = []

      input.pipe(
        groupBy(
          (data) => ({
            category: data.category,
            region: data.region,
          }),
          {
            total: sum((data) => data.amount),
            count: count(),
          },
        ),
        output((message) => {
          latestMessage = message
          messages.push(message)
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 10 }, 1],
          [{ category: `A`, region: `East`, amount: 20 }, 1],
          [{ category: `A`, region: `West`, amount: 30 }, 1],
          [{ category: `B`, region: `East`, amount: 40 }, 1],
        ]),
      )
      graph.run()

      // Verify we have the latest message
      expect(latestMessage).not.toBeNull()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              total: 30,
              count: 2,
              category: `A`,
              region: `East`,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `A`, region: `West` }),
            {
              total: 30,
              count: 1,
              category: `A`,
              region: `West`,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B`, region: `East` }),
            {
              total: 40,
              count: 1,
              category: `B`,
              region: `East`,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedResult)

      // --- Add a new record ---
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 15 }, 1],
          [{ category: `B`, region: `West`, amount: 25 }, 1],
        ]),
      )

      graph.run()

      const expectedAddResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 30,
              count: 2,
            },
          ],
          -1,
        ],
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 45,
              count: 3,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B`, region: `West` }),
            {
              category: `B`,
              region: `West`,
              total: 25,
              count: 1,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedAddResult)

      // --- Delete a record ---
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 20 }, -1], // Remove one of the A/East records
        ]),
      )
      graph.run()

      const expectedDeleteResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 45,
              count: 3,
            },
          ],
          -1,
        ],
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 25,
              count: 2,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedDeleteResult)
    })

    test(`with count (only not-null values)`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number | null
      }>()
      let latestMessage: any = null
      const messages: Array<MultiSet<any>> = []

      input.pipe(
        groupBy(
          (data) => ({
            category: data.category,
          }),
          {
            countNotNull: count((data) => data.amount),
            count: count(),
          },
        ),
        output((message) => {
          latestMessage = message
          messages.push(message)
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `B`, amount: 10 }, 1],
          [{ category: `A`, amount: null }, 1],
          [{ category: `B`, amount: null }, 1],
        ]),
      )

      graph.run()

      // Verify we have the latest message
      expect(latestMessage).not.toBeNull()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              countNotNull: 1,
              count: 2,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B` }),
            {
              category: `B`,
              countNotNull: 1,
              count: 2,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedResult)
    })

    test(`with avg and count aggregates`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null
      const messages: Array<MultiSet<any>> = []

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          average: avg((data) => data.amount),
          count: count(),
        }),
        output((message) => {
          latestMessage = message
          messages.push(message)
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 20 }, 1],
          [{ category: `B`, amount: 30 }, 1],
        ]),
      )
      graph.run()

      // Verify we have the latest message
      expect(latestMessage).not.toBeNull()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              average: 15,
              count: 2,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B` }),
            {
              category: `B`,
              average: 30,
              count: 1,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedResult)

      // --- Add a new record ---
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 30 }, 1],
          [{ category: `C`, amount: 50 }, 1],
        ]),
      )
      graph.run()

      const expectedAddResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              average: 15,
              count: 2,
            },
          ],
          -1,
        ],
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              average: 20,
              count: 3,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `C` }),
            {
              category: `C`,
              average: 50,
              count: 1,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedAddResult)

      // --- Delete a record ---
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, -1], // Remove the first A record
        ]),
      )
      graph.run()

      const expectedDeleteResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              average: 20,
              count: 3,
            },
          ],
          -1,
        ],
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              average: 25,
              count: 2,
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedDeleteResult)
    })

    test(`with min and max aggregates`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
        date: Date
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          minimum: min((data) => data.amount),
          maximum: max((data) => data.amount),
          min_date: min((data) => data.date),
          max_date: max((data) => data.date),
        }),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10, date: new Date(`2025/12/13`) }, 1],
          [{ category: `A`, amount: 20, date: new Date(`2025/12/15`) }, 1],
          [{ category: `A`, amount: 5, date: new Date(`2025/12/12`) }, 1],
          [{ category: `B`, amount: 30, date: new Date(`2025/12/12`) }, 1],
          [{ category: `B`, amount: 15, date: new Date(`2025/12/13`) }, 1],
        ]),
      )

      // Run the graph to process all messages
      graph.run()

      expect(latestMessage).not.toBeNull()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              minimum: 5,
              maximum: 20,
              min_date: new Date(`2025/12/12`),
              max_date: new Date(`2025/12/15`),
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B` }),
            {
              category: `B`,
              minimum: 15,
              maximum: 30,
              min_date: new Date(`2025/12/12`),
              max_date: new Date(`2025/12/13`),
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedResult)
    })

    // Contract for callers, not a replay witness: the generated groupBy law in
    // incrementalization-law-oracle.property.test.ts compares JSON values and
    // cannot see -0 or Date identity. groupBy's reduce keeps a group's
    // contributions in an Index keyed by the hash of each row's record of
    // pre-mapped aggregate inputs. Rows whose records hash equal share one
    // entry, which sums their multiplicities and keeps the instance it was
    // last given, a retraction's included. The hash
    // treats -0 as 0 and equal Dates as one value. So after a delete, min and
    // max return a value hash-equal to a remaining member's, not necessarily
    // that member's instance. This holds while every member has positive
    // multiplicity: min and max do not look at multiplicities. An aggregate
    // input that tells the rows apart keeps their records apart. The query
    // compiler adds one for min and max: an exact-value key that separates -0
    // from 0 and gives each object its row key. A distinct remaining value is
    // returned as is. For -0/0 and equal Dates, hash equality is all the
    // contract promises, so those cases only show the result stays in the
    // remaining value's class; the distinct and per-row cases are the ones a
    // wrong value fails.
    //
    // The group's row after the delete is integrated from the output's
    // multiplicities by hash, keeping the instance of the latest insertion: a
    // retraction is a new object. Whether a hash-equal row is published again
    // is not part of this.
    const extremes = (
      deletedValue: number | Date,
      keptValue: number | Date,
      options: { deletedFirst?: boolean; perRowInput?: boolean } = {},
    ) => {
      const { deletedFirst = true, perRowInput = false } = options
      const graph = new D2()
      const input = graph.newInput<{
        g: string
        id: number
        v: number | Date
      }>()
      const rows = new Map<string | number, { row: unknown; count: number }>()
      input.pipe(
        groupBy((row) => ({ g: row.g }), {
          lo: min((row) => row.v),
          hi: max((row) => row.v),
          ...(perRowInput ? { id: max((row) => row.id) } : {}),
        }),
        output((message) => {
          for (const [[, row], multiplicity] of message.getInner()) {
            const entry = rows.get(hash(row)) ?? { row, count: 0 }
            entry.count += multiplicity
            if (multiplicity > 0) entry.row = row
            rows.set(hash(row), entry)
          }
        }),
      )
      graph.finalize()
      const deleted = { g: `x`, id: 1, v: deletedValue }
      const kept = { g: `x`, id: 2, v: keptValue }
      input.sendData(
        new MultiSet(
          deletedFirst
            ? [
                [deleted, 1],
                [kept, 1],
              ]
            : [
                [kept, 1],
                [deleted, 1],
              ],
        ),
      )
      graph.run()
      input.sendData(new MultiSet([[deleted, -1]]))
      graph.run()
      const present = [...rows.values()].filter((entry) => entry.count !== 0)
      expect(
        present.map((entry) => entry.count),
        `one row for the group`,
      ).toEqual([1])
      return present[0]!.row as { lo: unknown; hi: unknown }
    }

    test(`min and max after a delete return a value hash-equal to the remaining one`, () => {
      for (const deletedFirst of [true, false]) {
        for (const [deleted, kept] of [
          [-0, 0],
          [0, -0],
        ] as const) {
          const zero = extremes(deleted, kept, { deletedFirst })
          expect(hash(zero.lo)).toBe(hash(kept))
          expect(hash(zero.hi)).toBe(hash(kept))
        }
        const keptDate = new Date(5)
        const date = extremes(new Date(5), keptDate, { deletedFirst })
        expect(hash(date.lo)).toBe(hash(keptDate))
        expect(hash(date.hi)).toBe(hash(keptDate))

        // A distinct remaining value is returned as is, whether the delete
        // removes the minimum or the maximum.
        expect(extremes(1, 2, { deletedFirst })).toMatchObject({ lo: 2, hi: 2 })
        expect(extremes(2, 1, { deletedFirst })).toMatchObject({ lo: 1, hi: 1 })
        const distinct = new Date(6)
        const distinctDates = extremes(new Date(5), distinct, { deletedFirst })
        expect(distinctDates.lo).toBe(distinct)
        expect(distinctDates.hi).toBe(distinct)
        const earlier = new Date(5)
        const earlierDates = extremes(new Date(6), earlier, { deletedFirst })
        expect(earlierDates.lo).toBe(earlier)
        expect(earlierDates.hi).toBe(earlier)

        // An input that differs per row keeps the records apart, so the
        // remaining instance comes back.
        const exactDate = new Date(5)
        const exact = extremes(new Date(5), exactDate, {
          deletedFirst,
          perRowInput: true,
        })
        expect(exact.lo).toBe(exactDate)
        expect(exact.hi).toBe(exactDate)
        for (const [deleted, kept] of [
          [-0, 0],
          [0, -0],
        ] as const) {
          const zero = extremes(deleted, kept, {
            deletedFirst,
            perRowInput: true,
          })
          expect(Object.is(zero.lo, kept)).toBe(true)
          expect(Object.is(zero.hi, kept)).toBe(true)
        }
      }
    })

    test(`a retraction cancels its insert when it holds an equal array subclass`, () => {
      // The hash treats an array subclass like an array, so the retraction
      // below must meet the plain-array insert and remove it.
      class Sub extends Array<number> {}
      const graph = new D2()
      const input = graph.newInput<{ k: Array<number>; v: number }>()
      const groups = new Map<string, number>()
      input.pipe(
        groupBy((row) => ({ k: row.k }), {
          lo: min((row) => row.v),
          n: count((row) => row.v),
        }),
        output((message) => {
          for (const [[, row], multiplicity] of message.getInner()) {
            const tally = `${row.lo}:${row.n}`
            groups.set(tally, (groups.get(tally) ?? 0) + multiplicity)
          }
        }),
      )
      graph.finalize()
      input.sendData(
        new MultiSet([
          [{ k: [1], v: 5 }, 1],
          [{ k: [1], v: 9 }, 1],
        ]),
      )
      graph.run()
      input.sendData(new MultiSet([[{ k: Sub.from([1]), v: 5 }, -1]]))
      graph.run()
      expect(
        [...groups].filter(([, multiplicity]) => multiplicity !== 0),
      ).toEqual([[`9:1`, 1]])
    })

    test(`a group reports the key of a current member, not of a deleted one`, () => {
      // The two Maps serialize to one group key but hash differently, so
      // their contributions must not merge. After the first row is deleted,
      // the group's key comes from the row that remains.
      const first = new Map([
        [`a`, 1],
        [`b`, 2],
      ])
      const second = new Map([
        [`b`, 2],
        [`a`, 1],
      ])
      expect(serializeValue({ k: first })).toBe(serializeValue({ k: second }))
      expect(hash({ k: first })).not.toBe(hash({ k: second }))

      const graph = new D2()
      const input = graph.newInput<{ id: number; key: Map<string, number> }>()
      // A retraction is a new object, so output rows are tallied by content:
      // the count and which Map the row holds.
      const rows = new Map<string, number>()
      input.pipe(
        groupBy((row) => ({ k: row.key }), {
          n: count((row) => row.id),
        }),
        output((message) => {
          for (const [[, row], multiplicity] of message.getInner()) {
            const tally = `${row.n}:${row.k === first ? `first` : `second`}`
            rows.set(tally, (rows.get(tally) ?? 0) + multiplicity)
          }
        }),
      )
      graph.finalize()
      const deleted = { id: 1, key: first }
      const kept = { id: 2, key: second }
      input.sendData(
        new MultiSet([
          [deleted, 1],
          [kept, 1],
        ]),
      )
      graph.run()
      input.sendData(new MultiSet([[deleted, -1]]))
      graph.run()

      const present = [...rows]
        .filter(([, multiplicity]) => multiplicity !== 0)
        .map(([tally, multiplicity]) => [tally, multiplicity])
      expect(present).toEqual([[`1:second`, 1]])
    })

    test(`min and max can return the deleted instance of a hash-equal value`, () => {
      // Current behavior, fixed so a db-ivm change alerts the compiler owner.
      // The delete's retraction is the last record the shared entry gets, so
      // its instance, the deleted value, is the one that comes back, in either
      // insertion order.
      for (const deletedFirst of [true, false]) {
        for (const deleted of [-0, 0]) {
          const zero = extremes(deleted, deleted === 0 ? -0 : 0, {
            deletedFirst,
          })
          expect(Object.is(zero.lo, deleted)).toBe(true)
          expect(Object.is(zero.hi, deleted)).toBe(true)
        }
        const deletedDate = new Date(5)
        const date = extremes(deletedDate, new Date(5), { deletedFirst })
        expect(date.lo).toBe(deletedDate)
        expect(date.hi).toBe(deletedDate)
      }
    })

    // These are readable replay witnesses. The generated groupBy law lives in
    // incrementalization-law-oracle.property.test.ts.
    test(`min and max reduce keep 0, 0n, and empty string as extremes`, () => {
      const minNum = min<number>()
      const maxNum = max<number>()
      const minStr = min<string>()
      const minBig = min<bigint>()
      const maxBig = max<bigint>()

      if (
        !(`reduce` in minNum) ||
        !(`reduce` in maxNum) ||
        !(`reduce` in minStr) ||
        !(`reduce` in minBig) ||
        !(`reduce` in maxBig)
      ) {
        throw new Error(`Expected direct min/max aggregates`)
      }

      expect(
        minNum.reduce([
          [undefined, 1],
          [5, 1],
          [0, 1],
        ]),
      ).toBe(0)
      expect(
        minNum.reduce([
          [0, 1],
          [3, 1],
        ]),
      ).toBe(0)
      expect(
        maxNum.reduce([
          [undefined, 1],
          [-2, 1],
          [0, 1],
          [-1, 1],
        ]),
      ).toBe(0)
      expect(
        maxNum.reduce([
          [0, 1],
          [-1, 1],
        ]),
      ).toBe(0)
      expect(
        minStr.reduce([
          [`b`, 1],
          [``, 1],
        ]),
      ).toBe(``)
      expect(
        minStr.reduce([
          [``, 1],
          [`a`, 1],
        ]),
      ).toBe(``)
      expect(
        minBig.reduce([
          [5n, 1],
          [0n, 1],
        ]),
      ).toBe(0n)
      expect(
        maxBig.reduce([
          [-2n, 1],
          [0n, 1],
        ]),
      ).toBe(0n)
    })

    test(`with min and max aggregates including a zero amount`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          minimum: min((data) => data.amount),
          maximum: max((data) => data.amount),
        }),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 0 }, 1],
          [{ category: `A`, amount: 7 }, 1],
        ]),
      )
      graph.run()

      expect(latestMessage.getInner()).toEqual([
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              minimum: 0,
              maximum: 10,
            },
          ],
          1,
        ],
      ])
    })

    test(`with median and mode aggregates`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          middle: median((data) => data.amount),
          mostFrequent: mode((data) => data.amount),
        }),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Initial data with pattern designed to test median and mode
      input.sendData(
        new MultiSet([
          // Category A: [10, 20, 20, 30, 50]
          // Median: 20, Mode: 20
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 20 }, 2], // Added twice to test mode
          [{ category: `A`, amount: 30 }, 1],
          [{ category: `A`, amount: 50 }, 1],

          // Category B: [5, 10, 15, 20]
          // Median: 12.5 (average of 10 and 15), Mode: 5, 10, 15, 20 (all appear once)
          [{ category: `B`, amount: 5 }, 1],
          [{ category: `B`, amount: 10 }, 1],
          [{ category: `B`, amount: 15 }, 1],
          [{ category: `B`, amount: 20 }, 1],
        ]),
      )

      // Run the graph to process all messages
      graph.run()

      expect(latestMessage).not.toBeNull()

      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              middle: 20,
              mostFrequent: 20,
            },
          ],
          1,
        ],
        [
          [
            serializeValue({ category: `B` }),
            {
              category: `B`,
              middle: 12.5,
              mostFrequent: 5, // First encountered value with highest frequency (all values appear once)
            },
          ],
          1,
        ],
      ]

      expect(latestMessage.getInner()).toEqual(expectedResult)
    })

    test(`complete group removal with sum aggregate`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          total: sum((data) => data.amount),
        }),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 20 }, 1],
          [{ category: `B`, amount: 30 }, 1],
          [{ category: `C`, amount: 40 }, 1],
        ]),
      )
      graph.run()

      // Verify initial state
      expect(latestMessage).not.toBeNull()
      let result = latestMessage.getInner()
      expect(result).toHaveLength(3) // Should have 3 groups

      // Find the group for category A
      const categoryAGroup = result.find(
        ([key]: any) => key[0] === serializeValue({ category: `A` }),
      )
      expect(categoryAGroup).toBeDefined()
      expect(categoryAGroup[0][1].total).toBe(30) // Sum of 10 + 20

      // Now remove ALL records from category A
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, -1],
          [{ category: `A`, amount: 20 }, -1],
        ]),
      )
      graph.run()

      // After removing all A records, the group should be completely removed
      // NOT return a group with total: 0
      result = latestMessage.getInner()

      // The result should contain the removal of the old group
      // but NOT the creation of a new group with total: 0
      const expectedResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              total: 30,
            },
          ],
          -1, // This should be removed
        ],
      ]

      expect(result).toEqual(expectedResult)

      // Verify no new group with total: 0 was created by checking that
      // we don't have any positive weight entries for category A
      const positiveCategoryAEntries = result.filter(
        ([key, , weight]: any) =>
          key[0] === serializeValue({ category: `A` }) && weight > 0,
      )
      expect(positiveCategoryAEntries).toHaveLength(0)
    })

    test(`complete group removal with multiple aggregates`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        region: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy(
          (data) => ({
            category: data.category,
            region: data.region,
          }),
          {
            total: sum((data) => data.amount),
            count: count(),
            average: avg((data) => data.amount),
          },
        ),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 10 }, 1],
          [{ category: `A`, region: `East`, amount: 20 }, 1],
          [{ category: `A`, region: `West`, amount: 30 }, 1],
          [{ category: `B`, region: `East`, amount: 40 }, 1],
        ]),
      )
      graph.run()

      // Verify initial state
      expect(latestMessage).not.toBeNull()
      let result = latestMessage.getInner()
      expect(result).toHaveLength(3) // Should have 3 groups

      // Find the group for category A, region East
      const categoryAEastGroup = result.find(
        ([key]: any) =>
          key[0] === serializeValue({ category: `A`, region: `East` }),
      )
      expect(categoryAEastGroup).toBeDefined()
      expect(categoryAEastGroup[0][1]).toEqual({
        category: `A`,
        region: `East`,
        total: 30, // 10 + 20
        count: 2,
        average: 15, // 30 / 2
      })

      // Now remove ALL records from category A, region East
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 10 }, -1],
          [{ category: `A`, region: `East`, amount: 20 }, -1],
        ]),
      )
      graph.run()

      // After removing all A/East records, that group should be completely removed
      // NOT return a group with total: 0, count: 0, average: 0 (or NaN)
      result = latestMessage.getInner()

      // The result should contain the removal of the old group
      const expectedResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 30,
              count: 2,
              average: 15,
            },
          ],
          -1, // This should be removed
        ],
      ]

      expect(result).toEqual(expectedResult)

      // Verify no new group with zero/empty values was created
      const positiveCategoryAEastEntries = result.filter(
        ([key, , weight]: any) =>
          key[0] === serializeValue({ category: `A`, region: `East` }) &&
          weight > 0,
      )
      expect(positiveCategoryAEastEntries).toHaveLength(0)
    })

    test(`group removal and re-addition with sum aggregate`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy((data) => ({ category: data.category }), {
          total: sum((data) => data.amount),
        }),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Step 1: Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, 1],
          [{ category: `A`, amount: 20 }, 1],
          [{ category: `B`, amount: 30 }, 1],
        ]),
      )
      graph.run()

      // Verify initial state
      expect(latestMessage).not.toBeNull()
      let result = latestMessage.getInner()
      expect(result).toHaveLength(2) // Should have 2 groups

      // Find the group for category A
      const categoryAGroup = result.find(
        ([key]: any) => key[0] === serializeValue({ category: `A` }),
      )
      expect(categoryAGroup).toBeDefined()
      expect(categoryAGroup[0][1].total).toBe(30) // Sum of 10 + 20

      // Step 2: Remove ALL records from category A
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 10 }, -1],
          [{ category: `A`, amount: 20 }, -1],
        ]),
      )
      graph.run()

      // Verify group A is completely removed
      result = latestMessage.getInner()
      const expectedRemovalResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              total: 30,
            },
          ],
          -1, // Group should be removed
        ],
      ]
      expect(result).toEqual(expectedRemovalResult)

      // Step 3: Re-add records to category A with different values
      input.sendData(
        new MultiSet([
          [{ category: `A`, amount: 50 }, 1],
          [{ category: `A`, amount: 25 }, 1],
        ]),
      )
      graph.run()

      // Verify group A is recreated with correct new aggregate values
      result = latestMessage.getInner()
      const expectedReAdditionResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              total: 75, // 50 + 25 (new values, not the old 30)
            },
          ],
          1, // New group should be added
        ],
      ]
      expect(result).toEqual(expectedReAdditionResult)

      // Step 4: Verify no lingering effects by adding more data
      input.sendData(new MultiSet([[{ category: `A`, amount: 15 }, 1]]))
      graph.run()

      // Verify aggregate is updated correctly from the new baseline
      result = latestMessage.getInner()
      const expectedUpdateResult = [
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              total: 75, // Previous total
            },
          ],
          -1, // Remove old state
        ],
        [
          [
            serializeValue({ category: `A` }),
            {
              category: `A`,
              total: 90, // 75 + 15
            },
          ],
          1, // Add new state
        ],
      ]
      expect(result).toEqual(expectedUpdateResult)
    })

    test(`group removal and re-addition with multiple aggregates`, () => {
      const graph = new D2()
      const input = graph.newInput<{
        category: string
        region: string
        amount: number
      }>()
      let latestMessage: any = null

      input.pipe(
        groupBy(
          (data) => ({
            category: data.category,
            region: data.region,
          }),
          {
            total: sum((data) => data.amount),
            count: count(),
            average: avg((data) => data.amount),
            minimum: min((data) => data.amount),
            maximum: max((data) => data.amount),
          },
        ),
        output((message) => {
          latestMessage = message
        }),
      )

      graph.finalize()

      // Step 1: Initial data
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 10 }, 1],
          [{ category: `A`, region: `East`, amount: 20 }, 1],
          [{ category: `A`, region: `East`, amount: 30 }, 1],
          [{ category: `B`, region: `West`, amount: 100 }, 1],
        ]),
      )
      graph.run()

      // Verify initial state
      expect(latestMessage).not.toBeNull()
      let result = latestMessage.getInner()
      expect(result).toHaveLength(2) // Should have 2 groups

      // Find the group for category A, region East
      const categoryAEastGroup = result.find(
        ([key]: any) =>
          key[0] === serializeValue({ category: `A`, region: `East` }),
      )
      expect(categoryAEastGroup).toBeDefined()
      expect(categoryAEastGroup[0][1]).toEqual({
        category: `A`,
        region: `East`,
        total: 60, // 10 + 20 + 30
        count: 3,
        average: 20, // 60 / 3
        minimum: 10,
        maximum: 30,
      })

      // Step 2: Remove ALL records from category A, region East
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 10 }, -1],
          [{ category: `A`, region: `East`, amount: 20 }, -1],
          [{ category: `A`, region: `East`, amount: 30 }, -1],
        ]),
      )
      graph.run()

      // Verify group is completely removed
      result = latestMessage.getInner()
      const expectedRemovalResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 60,
              count: 3,
              average: 20,
              minimum: 10,
              maximum: 30,
            },
          ],
          -1, // Group should be removed
        ],
      ]
      expect(result).toEqual(expectedRemovalResult)

      // Step 3: Re-add records to category A, region East with completely different values
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 5 }, 1],
          [{ category: `A`, region: `East`, amount: 15 }, 1],
          [{ category: `A`, region: `East`, amount: 40 }, 1],
          [{ category: `A`, region: `East`, amount: 40 }, 1], // Duplicate to test aggregates properly
        ]),
      )
      graph.run()

      // Verify group is recreated with correct new aggregate values
      result = latestMessage.getInner()
      const expectedReAdditionResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 100, // 5 + 15 + 40 + 40 (completely new calculation)
              count: 4,
              average: 25, // 100 / 4
              minimum: 5, // New minimum
              maximum: 40, // New maximum
            },
          ],
          1, // New group should be added
        ],
      ]
      expect(result).toEqual(expectedReAdditionResult)

      // Step 4: Remove some records and verify aggregates update correctly
      input.sendData(
        new MultiSet([
          [{ category: `A`, region: `East`, amount: 40 }, -1], // Remove one of the 40s
        ]),
      )
      graph.run()

      // Verify aggregates are updated correctly from the new baseline
      result = latestMessage.getInner()
      const expectedPartialRemovalResult = [
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 100,
              count: 4,
              average: 25,
              minimum: 5,
              maximum: 40,
            },
          ],
          -1, // Remove old state
        ],
        [
          [
            serializeValue({ category: `A`, region: `East` }),
            {
              category: `A`,
              region: `East`,
              total: 60, // 5 + 15 + 40 (one 40 removed)
              count: 3,
              average: 20, // 60 / 3
              minimum: 5, // Still 5
              maximum: 40, // Still 40 (one remains)
            },
          ],
          1, // Add new state
        ],
      ]
      expect(result).toEqual(expectedPartialRemovalResult)
    })

    test(`suppresses downstream emissions when updates leave aggregates unchanged and emits on real changes`, () => {
      class TagA {
        v: number
        constructor(v: number) {
          this.v = v
        }
      }
      class TagB {
        v: number
        constructor(v: number) {
          this.v = v
        }
      }

      const graph = new D2()
      const input = graph.newInput<{
        id: string
        group: string
        tag: TagA | TagB
        val: number
        volatile: number
      }>()
      const emissions: Array<
        Array<[[string, Record<string, unknown>], number]>
      > = []

      input.pipe(
        groupBy((row) => ({ group: row.group, tag: row.tag }), {
          cnt: count((r) => r.id),
          total: sum((r) => r.val),
          lo: min((r) => r.val),
          hi: max((r) => r.val),
          mean: avg((r) => r.val),
        }),
        output((msg) => emissions.push(msg.getInner())),
      )
      graph.finalize()

      const tagA = new TagA(1)
      input.sendData(
        new MultiSet([
          [{ id: `a`, group: `g1`, tag: tagA, val: 10, volatile: 0 }, 1],
          [{ id: `b`, group: `g1`, tag: tagA, val: 20, volatile: 0 }, 1],
        ]),
      )
      graph.run()
      expect(emissions).toHaveLength(1)

      // 1. Updating a non-aggregated field cancels at exact net-zero: no emission.
      input.sendData(
        new MultiSet([
          [{ id: `a`, group: `g1`, tag: tagA, val: 10, volatile: 0 }, -1],
          [{ id: `a`, group: `g1`, tag: tagA, val: 10, volatile: 99 }, 1],
        ]),
      )
      graph.run()
      expect(emissions).toHaveLength(1)

      // 2. Swapping row values keeps all aggregates identical: structuralOutput suppresses emission.
      input.sendData(
        new MultiSet([
          [{ id: `a`, group: `g1`, tag: tagA, val: 10, volatile: 99 }, -1],
          [{ id: `a`, group: `g1`, tag: tagA, val: 20, volatile: 99 }, 1],
          [{ id: `b`, group: `g1`, tag: tagA, val: 20, volatile: 0 }, -1],
          [{ id: `b`, group: `g1`, tag: tagA, val: 10, volatile: 0 }, 1],
        ]),
      )
      graph.run()
      expect(emissions).toHaveLength(1)

      // 3. Real aggregate change emits -1/+1.
      input.sendData(
        new MultiSet([
          [{ id: `a`, group: `g1`, tag: tagA, val: 20, volatile: 99 }, -1],
          [{ id: `a`, group: `g1`, tag: tagA, val: 30, volatile: 99 }, 1],
        ]),
      )
      graph.run()
      expect(emissions).toHaveLength(2)
      expect(emissions[1]![1]![0][1]).toMatchObject({
        group: `g1`,
        cnt: 2,
        total: 40,
        lo: 10,
        hi: 30,
        mean: 20,
      })

      // 4. Key prototype change (TagA -> TagB) emits -1/+1 with new prototype.
      const tagB = new TagB(1)
      input.sendData(
        new MultiSet([
          [{ id: `a`, group: `g1`, tag: tagA, val: 30, volatile: 99 }, -1],
          [{ id: `a`, group: `g1`, tag: tagB, val: 30, volatile: 99 }, 1],
          [{ id: `b`, group: `g1`, tag: tagA, val: 10, volatile: 0 }, -1],
          [{ id: `b`, group: `g1`, tag: tagB, val: 10, volatile: 0 }, 1],
        ]),
      )
      graph.run()
      expect(emissions).toHaveLength(3)
      expect(emissions[2]![1]![0][1].tag).toBeInstanceOf(TagB)
    })
  })
})
