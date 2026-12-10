import { describe, expect, it } from 'vitest'
import { getLazyLoadTargets } from '../../../src/query/compiler/lazy-targets.js'
import {
  CollectionRef,
  Func,
  PropRef,
  QueryRef,
  UnionFrom,
} from '../../../src/query/ir.js'
import type { QueryIR } from '../../../src/query/ir.js'
import type { CollectionImpl } from '../../../src/collection/index.js'

describe(`lazy load target identity`, () => {
  const collection = { id: `items` } as CollectionImpl

  function targetsForAlias(alias: string) {
    const source = new CollectionRef(collection, alias)
    const inner: QueryIR = {
      from: source,
    }
    const query: QueryIR = {
      from: new QueryRef(inner, `selected`),
    }

    return {
      source,
      targets: getLazyLoadTargets(
        query,
        source,
        new PropRef([`selected`, `id`]),
      ),
    }
  }

  it.each([`inner`, `other`])(
    `retains source identity through the projected source alias %s`,
    (alias) => {
      const { source, targets } = targetsForAlias(alias)
      expect(targets).toEqual([
        { sourceId: source.sourceId, collection, path: [`id`] },
      ])
    },
  )

  it(`retains dotted and nested paths from one lazy source`, () => {
    const source = new CollectionRef(collection, `item`)
    const from = new UnionFrom([
      source,
      new CollectionRef({ id: `other` } as CollectionImpl, `other`),
    ])
    const query: QueryIR = { from }

    const targets = getLazyLoadTargets(
      query,
      from,
      new Func(`coalesce`, [
        new PropRef([`item`, `a.b`]),
        new PropRef([`item`, `a`, `b`]),
      ]),
    )

    expect(targets.map(({ path }) => path)).toEqual([[`a.b`], [`a`, `b`]])
  })
})
