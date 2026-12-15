import { describe, expectTypeOf, it } from 'vitest'
import { createCollection } from '../../db/src/collection/index'
import { mockSyncCollectionOptions } from '../../db/tests/utils'
import { useLiveQuery } from '../src/useLiveQuery.svelte.js'
import type { OutputWithVirtual } from '../../db/tests/utils'

type Person = {
  id: string
  name: string
}

describe(`useLiveQuery type assertions`, () => {

  it(`preserves findOne cardinality`, () => {
    const collection = createCollection(
      mockSyncCollectionOptions<Person>({
        id: `test-find-one-svelte`,
        getKey: (person: Person) => person.id,
        initialData: [],
      }),
    )

    const result = useLiveQuery((q) => q.from({ collection }).findOne())

    const data: OutputWithVirtual<Person> | undefined = result.data
    expectTypeOf(data).toEqualTypeOf<OutputWithVirtual<Person> | undefined>()
  })
})
