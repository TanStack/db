/** Primitive retained-cache timing recipe. The captured31-command history is
 * data in the shared grammar, including its own undefined pageCap and original
 * null-prototype commands. Shifts vary keys/ranks; timing moves one backend edit
 * across active invalidation. The model and production driver stay shared. */
import fc from 'fast-check'
import type { Case, Command } from './refetch-ordered-prefix-driver-oracle'

export const retainedCacheHistory = fc.record({
  fresh: fc.boolean(),
  idShift: fc.integer({ min: 0, max: 12 }),
  rankShift: fc.integer({ min: 0, max: 3 }),
  functionKey: fc.boolean(),
  pageCap: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
})
export type RetainedCacheHistory =
  typeof retainedCacheHistory extends fc.Arbitrary<infer H> ? H : never
export function resolveRetainedCacheHistory(h: RetainedCacheHistory): Case {
  const raw: Array<Command> = [
    {
      type: 'flip',
      id: 0,
    },
    {
      type: 'flip',
      id: 4,
    },
    {
      type: 'delete',
      id: 0,
    },
    {
      type: 'upsert',
      id: 0,
      rank: 0,
    },
    {
      type: 'upsert',
      id: 3,
      rank: 1,
    },
    {
      type: 'upsert',
      id: 4,
      rank: 2,
    },
    {
      type: 'flip',
      id: 2,
    },
    {
      type: 'invalidate',
    },
    {
      type: 'upsert',
      id: 2,
      rank: 1,
    },
    {
      type: 'hold',
      kind: 'update',
      id: 5,
    },
    {
      type: 'refetch',
    },
    {
      type: 'release',
    },
    {
      type: 'hold',
      kind: 'update',
      id: 3,
    },
    {
      type: 'flip',
      id: 4,
    },
    {
      type: 'flip',
      id: 0,
    },
    {
      type: 'upsert',
      id: 2,
      rank: 2,
    },
    {
      type: 'upsert',
      id: 0,
      rank: 0,
    },
    {
      type: 'observe',
      id: 2,
    },
    {
      type: 'invalidate',
    },
    {
      type: 'upsert',
      id: 6,
      rank: 3,
    },
    {
      type: 'upsert',
      id: 1,
      rank: 3,
    },
    {
      type: 'refetch',
    },
    {
      type: 'release',
    },
    {
      type: 'upsert',
      id: 2,
      rank: 3,
    },
    {
      type: 'delete',
      id: 6,
    },
    {
      type: 'delete',
      id: 3,
    },
    {
      type: 'invalidate',
    },
    {
      type: 'upsert',
      id: 6,
      rank: 1,
    },
    {
      type: 'hold',
      kind: 'update',
      id: 7,
    },
    {
      type: 'refetch',
    },
    {
      type: 'release',
    },
  ]
  const nullPrototypeCommands = new Set([
    5, 6, 9, 12, 14, 16, 20, 23, 24, 27, 28,
  ])
  const history = raw.map((command, index) => {
    const result: Command = Object.assign(
      nullPrototypeCommands.has(index) ? Object.create(null) : {},
      command,
    )
    if ('id' in result) result.id += h.idShift
    if (result.type === 'upsert') result.rank += h.rankShift
    return result
  })
  if (h.fresh) [history[7], history[8]] = [history[8]!, history[7]!]
  return {
    scenario: {
      encoding: 'cursor',
      functionKey: h.functionKey,
      terms: 1,
      orderKey: 'rank',
      pageCap: h.pageCap,
      limit: 1,
      offset: 0,
    },
    initial: [
      { id: 2 + h.idShift, rank: 2 + h.rankShift, marked: true },
      { id: h.idShift, rank: h.rankShift, marked: false },
    ],
    history,
  }
}
