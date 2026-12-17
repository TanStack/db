import { IR } from '@tanstack/db'
import { describe, expect, it } from 'vitest'
import { recordCursorRequests } from './ordered-window-request-recording'

const current = [
  `?select=*&order=score.asc.nullsfirst&score=eq.20`,
  `?select=*&order=score.asc.nullsfirst%2Cid.asc&score=eq.20&offset=0&limit=2`,
  `?select=*&order=score.asc.nullsfirst%2Cid.asc&score=eq.20&offset=2&limit=2`,
  `?select=*&order=score.asc.nullsfirst%2Cid.asc&score=eq.20&offset=4&limit=1`,
]
const from = [
  `?select=*&order=score.asc.nullsfirst&limit=4&score=gt.20`,
  `?select=*&order=score.asc.nullsfirst%2Cid.asc&limit=2&score=gt.20&offset=0`,
  `?select=*&order=score.asc.nullsfirst%2Cid.asc&limit=2&score=gt.20&offset=2`,
]
const barrier = `?select=*&score=eq.29`
const cursor = {
  whereCurrent: new IR.Func<boolean>(`eq`, [
    new IR.PropRef<number>([`score`]),
    new IR.Value(20),
  ]),
  whereFrom: new IR.Func<boolean>(`gt`, [
    new IR.PropRef<number>([`score`]),
    new IR.Value(20),
  ]),
}
const record = (searches: ReadonlyArray<string>) =>
  recordCursorRequests(
    searches.map(
      (search) => new URL(search, `http://localhost/query_once_rows`),
    ),
    cursor,
  )
// These are the two real-stack CI recordings, retaining every search string.
const first = [
  current[0]!,
  from[0]!,
  from[1]!,
  current[1]!,
  from[2]!,
  current[2]!,
  current[3]!,
  barrier,
]
const second = [
  current[0]!,
  from[0]!,
  current[1]!,
  from[1]!,
  current[2]!,
  from[2]!,
  current[3]!,
  barrier,
]

function* interleavings(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): Generator<Array<string>> {
  if (left.length === 0) yield [...right]
  else if (right.length === 0) yield [...left]
  else {
    for (const rest of interleavings(left.slice(1), right))
      yield [left[0]!, ...rest]
    for (const rest of interleavings(left, right.slice(1)))
      yield [right[0]!, ...rest]
  }
}

describe(`cursor request recording`, () => {
  it(`retains exact request occurrences within ordered phases`, () => {
    expect(record(first)).toEqual([{ current, from }, barrier])
  })

  it(`accepts both observed sibling schedules`, () => {
    expect(record(first)).toEqual(record(second))
  })

  it(`accepts every interleaving that preserves each branch`, () => {
    const reference = record(first)
    let schedules = 0
    for (const searches of interleavings(current, from)) {
      expect(record([...searches, barrier])).toEqual(reference)
      schedules++
    }
    expect(schedules).toBe(35)
  })

  it.each([
    [`missing request`, first.filter((_, index) => index !== 3)],
    [`duplicate request`, [...first.slice(0, 4), first[3]!, ...first.slice(4)]],
    [
      `wrong filter`,
      first.map((s, i) => (i === 3 ? s.replace(`eq.20`, `eq.21`) : s)),
    ],
    [
      `wrong order`,
      first.map((s, i) => (i === 3 ? s.replace(`%2Cid.asc`, ``) : s)),
    ],
    [
      `wrong limit`,
      first.map((s, i) => (i === 3 ? s.replace(`limit=2`, `limit=1`) : s)),
    ],
    [
      `wrong offset`,
      first.map((s, i) => (i === 3 ? s.replace(`offset=0`, `offset=2`) : s)),
    ],
    [
      `reversed current pages`,
      [
        current[0]!,
        from[0]!,
        current[2]!,
        current[1]!,
        from[1]!,
        from[2]!,
        current[3]!,
        barrier,
      ],
    ],
    [
      `reversed following pages`,
      [
        current[0]!,
        from[0]!,
        from[2]!,
        current[1]!,
        from[1]!,
        current[2]!,
        current[3]!,
        barrier,
      ],
    ],
    [`crossed barrier`, [...first.slice(0, -2), barrier, first.at(-2)!]],
    [`crossed phase`, [barrier, ...first.slice(0, -1)]],
  ] as const)(`retains a distinguishing recording for %s`, (_name, wrong) => {
    expect(record(wrong)).not.toEqual(record(first))
  })

  it(`derives the branches from the authored column, direction, and boundary`, () => {
    const other = {
      whereCurrent: new IR.Func<boolean>(`eq`, [
        new IR.PropRef([`rank`]),
        new IR.Value(7),
      ]),
      whereFrom: new IR.Func<boolean>(`lt`, [
        new IR.PropRef([`rank`]),
        new IR.Value(7),
      ]),
    }
    const searches = [
      `?rank=eq.7`,
      `?rank=lt.7`,
      `?rank=eq.7&offset=2`,
      `?rank=lt.7&offset=2`,
    ]
    const urls = (values: Array<string>) =>
      values.map((search) => new URL(search, `http://localhost/rows`))
    expect(recordCursorRequests(urls(searches), other)).toEqual(
      recordCursorRequests(
        urls([searches[1]!, searches[0]!, searches[3]!, searches[2]!]),
        other,
      ),
    )
    expect(recordCursorRequests(urls(searches), cursor)).not.toEqual(
      recordCursorRequests(
        urls([searches[1]!, searches[0]!, searches[3]!, searches[2]!]),
        cursor,
      ),
    )
  })
})
